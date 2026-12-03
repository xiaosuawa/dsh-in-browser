/**
 * 单测用的 capd 内存替身：控制面（HTTP/JSON）+ **mux 数据面**（一条 MessagePort 承载全部 TCP 流）。
 *
 * 数据面的帧与 `src/net/mux.ts` 一一对应（`KWM1` 魔数 + 12 B 头）；这里实现 capd 的服务端
 * 半边：
 *   - `OPEN`：在 guest 里 connect 到 127.0.0.1:<port>（只认控制面 `/tcp-listen` 建过的
 *     listener），回 `OPEN_OK`/`OPEN_ERR`；
 *   - `LISTEN {adopt}`：收养控制面已 bind 的 listener，回 `LISTEN_OK`；
 *   - `ACCEPT`：guest 侧发起（或回环）连到被收养的 listener 时，把这条连接交给宿主。
 *
 * 不 mock `NetTransport`：帧形状（magic、streamId、credit、半关闭、ERR 帧）本身就是契约，
 * 只 mock 传输层会漏掉这些。用法见 `net-capd.test.mjs` / `net-tcp-wrap.test.mjs`。
 */

import { EventEmitter } from "node:events";
import { Duplex } from "node:stream";
import { MessageChannel } from "node:worker_threads";

import {
  MUX_ACCEPT,
  MUX_ACCEPT_OK,
  MUX_CLOSE,
  MUX_CREDIT,
  MUX_DATA,
  MUX_ERROR,
  MUX_FIN,
  MUX_LISTEN,
  MUX_LISTEN_CLOSE,
  MUX_LISTEN_ERR,
  MUX_LISTEN_OK,
  MUX_MAGIC,
  MUX_OPEN,
  MUX_OPEN_ERR,
  MUX_OPEN_OK,
  MuxDecoder,
  encodeMuxFrame,
} from "../src/net/mux.ts";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
/** capd 服务端分配的 streamId 必须带最高位（客户端 id 不带，见 `capd/src/mux.rs`）。 */
const SERVER_ID_BIT = 0x8000_0000;
/** mux 的初始 credit 窗口（与 `MUX_DEFAULT_WINDOW` 一致）。 */
const MUX_WINDOW = 256 * 1024;
const EMPTY = new Uint8Array(0);

function okResponse(body) {
  return { status: 200, headers: { "content-type": "application/json" }, body };
}

function emptyResponse() {
  return { status: 204 };
}

function errorResponse(code, message, status = 500) {
  return {
    status,
    headers: { "content-type": "application/json", "x-dsh-cap-error": "1" },
    body: { code, message },
  };
}

function jsonPayload(value) {
  return textEncoder.encode(JSON.stringify(value));
}

function parseJsonPayload(payload) {
  try {
    return JSON.parse(textDecoder.decode(payload));
  } catch {
    return {};
  }
}

/** mux 的写端适配：MockRemote 把 guest 侧的字节/EOF/RST 通过 `push`/`destroy` 交进来。 */
function createMuxChannel(server, streamId) {
  return {
    handshaked: true,
    destroyed: false,
    push(chunk) {
      if (this.destroyed) return;
      if (chunk === null) {
        server.sendFrame(streamId, MUX_FIN, 1, EMPTY);
        return;
      }
      server.sendFrame(
        streamId,
        MUX_DATA,
        0,
        chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk),
      );
    },
    destroy(error) {
      if (this.destroyed) return;
      this.destroyed = true;
      if (error !== undefined && error !== null) {
        // RST：必须走 MUX_ERROR，客户端才会在流上看到 ECONNRESET（MUX_CLOSE 是"正常结束"，
        // tcp_wrap 只从 data/end/error 事件推进，静默关闭会让 socket 永远挂着）。
        server.sendJson(streamId, MUX_ERROR, 0, {
          code: typeof error.code === "string" ? error.code : "ECONNRESET",
          message: error.message ?? String(error),
        });
        return;
      }
      server.sendFrame(streamId, MUX_CLOSE, 0, EMPTY);
    },
  };
}

/** 对端（guest socket）被复位时给宿主的错误。 */
function resetError() {
  return Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
}

/** 数据通道的"guest 侧端点"：测试用它读/写 guest 进程看到的字节。 */
class MockRemote extends EventEmitter {
  #channel = null;
  #pendingOut = [];
  #pendingEnd = false;
  #ended = false;
  #closed = false;
  /**
   * guest 内核里的"对端 socket"：只有连接落在 capd 自己的 listener 上时才有
   * （Node 自己 listen + 自己 connect 的回环）。收到的字节/EOF/RST 要转给对端。
   */
  #loopbackPeer = null;

  chunks = [];
  bytes = new Uint8Array(0);

  setLoopbackPeer(peer) {
    this.#loopbackPeer = peer;
  }

  bindChannel(channel) {
    this.#channel = channel;
    // 绑定之前 guest 已写出的字节：连上数据面之后补发。
    if (this.#pendingOut.length > 0) {
      const pending = this.#pendingOut;
      this.#pendingOut = [];
      for (const chunk of pending) this.#pushToChannel(chunk);
    }
    if (this.#pendingEnd) {
      this.#pendingEnd = false;
      this.#pushEndToChannel();
    }
  }

  get ended() {
    return this.#ended;
  }

  get closed() {
    return this.#closed;
  }

  /** guest 进程写 → Node 侧读到（走 mux 的 DATA 帧）。 */
  write(data) {
    const bytes = typeof data === "string" ? textEncoder.encode(data) : new Uint8Array(data);
    if (this.#closed) return;
    if (this.#channel === null) {
      this.#pendingOut.push(bytes);
      return;
    }
    this.#pushToChannel(bytes);
  }

  end() {
    if (this.#closed) return;
    if (this.#channel === null) {
      this.#pendingEnd = true;
      return;
    }
    this.#pushEndToChannel();
  }

  /** guest 侧 RST：Node 侧应收到 ECONNRESET。 */
  reset() {
    if (this.#closed) return;
    this.#closed = true;
    const channel = this.#channel;
    if (channel !== null && !channel.destroyed) channel.destroy(resetError());
    this.emit("close", true);
  }

  #pushToChannel(bytes) {
    if (this.#closed || this.#channel === null) return;
    this.#channel.push(Buffer.from(bytes));
  }

  #pushEndToChannel() {
    if (this.#closed || this.#channel === null) return;
    this.#channel.push(null);
  }

  #deliver(bytes) {
    if (this.#closed) return;
    const chunk = Buffer.from(bytes);
    this.chunks.push(chunk);
    // 用 Buffer 拼：测试里的 `guest.bytes.toString()` 需要文本，`Uint8Array` 会给出逗号数字。
    this.bytes = Buffer.concat([this.bytes, chunk]);
    this.emit("data", chunk);
  }

  /** Node 侧写入 → guest 收到（追加到测试可断言的字节里）。 */
  receive(bytes) {
    if (this.#ended || this.#closed) return;
    this.#deliver(bytes);
    // 回环：对端 socket 的读侧应该看到同样的字节（capd 在 guest 里 splice 的等价物）。
    this.#loopbackPeer?.#acceptFromPeer(bytes);
  }

  /** Node 侧 FIN（半关闭）。 */
  receiveEnd() {
    if (this.#ended) return;
    this.#ended = true;
    this.emit("end");
    this.#loopbackPeer?.receivePeerEnd();
  }

  receiveClose(reset) {
    if (this.#closed) return;
    this.#closed = true;
    this.emit("close", reset);
    this.#loopbackPeer?.receivePeerClose(reset);
  }

  /** 对端（guest 内核的另一条 socket）送来的数据/EOF/RST。 */
  #acceptFromPeer(bytes) {
    if (this.#closed || this.#ended) return;
    if (this.#channel === null) {
      this.#pendingOut.push(bytes);
      return;
    }
    this.#pushToChannel(bytes);
  }

  receivePeerEnd() {
    if (this.#closed || this.#ended) return;
    if (this.#channel === null) {
      this.#pendingEnd = true;
      return;
    }
    this.#pushEndToChannel();
  }

  receivePeerClose(reset) {
    if (this.#closed) return;
    this.#closed = true;
    if (reset) {
      const channel = this.#channel;
      if (channel !== null && !channel.destroyed) channel.destroy(resetError());
      return;
    }
    this.#pushEndToChannel();
  }

  /** 等到累计收到 `count` 字节（或超时抛错）。 */
  waitForBytes(count, timeoutMs = 2000) {
    if (this.bytes.byteLength >= count) return Promise.resolve(this.bytes);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.removeListener("data", onData);
        reject(
          new Error(
            `mock remote: timeout waiting for ${count} bytes (got ${this.bytes.byteLength})`,
          ),
        );
      }, timeoutMs);
      const onData = () => {
        if (this.bytes.byteLength < count) return;
        clearTimeout(timer);
        this.removeListener("data", onData);
        resolve(this.bytes);
      };
      this.on("data", onData);
      this.once("end", onData);
    });
  }

  /** 等到所有收到的字节匹配 `predicate(bytes)`。 */
  waitFor(predicate, timeoutMs = 2000) {
    if (predicate(this.bytes)) return Promise.resolve(this.bytes);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.removeListener("data", onData);
        reject(
          new Error(
            `mock remote: timeout waiting for condition (received ${this.bytes.byteLength} B)`,
          ),
        );
      }, timeoutMs);
      const onData = () => {
        if (!predicate(this.bytes)) return;
        clearTimeout(timer);
        this.removeListener("data", onData);
        resolve(this.bytes);
      };
      this.on("data", onData);
    });
  }
}

/**
 * mux 服务端（capd 侧替身）：一条假端口上收发 `src/net/mux.ts` 定义的帧。
 *
 * 只在单测里用；真实 capd 的实现在 `packages/capd/src/mux.rs`。
 */
class MockMuxServer {
  #bridge;
  #port = null;
  #decoder = new MuxDecoder();
  #handshaked = false;
  #closed = false;
  /** 本连接上的 streamId → guest 侧端点（OPEN 的出站 socket / ACCEPT 的入站 socket）。 */
  #streams = new Map();
  /** 本连接收养的 capd listener id → 状态。 */
  #listeners = new Map();
  #nextStreamId = SERVER_ID_BIT + 1;

  constructor(bridge) {
    this.#bridge = bridge;
  }

  attach(port) {
    this.#port = port;
    port.onmessage = (event) => this.#onMessage(event.data);
    port.start?.();
  }

  close() {
    this.#closed = true;
    const port = this.#port;
    this.#port = null;
    if (port !== null) {
      port.onmessage = null;
      try {
        port.close();
      } catch {
        /* 已经关了 */
      }
    }
    this.#streams.clear();
    this.#listeners.clear();
  }

  get openStreams() {
    return this.#streams.size;
  }

  /** 模拟 capd 主动断开：给客户端发一条带内通知（与 VM Worker 的 `mux-error` 同形）。 */
  notify(message) {
    const port = this.#port;
    if (port === null) return;
    try {
      port.postMessage(message);
    } catch {
      /* 已经关了 */
    }
  }

  sendFrame(stream, kind, flags, payload) {
    const port = this.#port;
    if (port === null || this.#closed) return;
    const frame = encodeMuxFrame(stream, kind, flags, payload ?? EMPTY);
    try {
      port.postMessage(frame, [frame.buffer]);
    } catch {
      /* 客户端已经关了端口 */
    }
  }

  sendJson(stream, kind, flags, value) {
    this.sendFrame(stream, kind, flags, jsonPayload(value));
  }

  #onMessage(data) {
    if (this.#closed) return;
    if (data instanceof Uint8Array || data instanceof ArrayBuffer) {
      let bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
      if (bytes.byteLength === 0) return;
      if (!this.#handshaked) {
        // 客户端必须先发 `KWM1`；不对就直接断（与 capd 一致）。
        if (MUX_MAGIC.some((byte, index) => bytes[index] !== byte)) {
          this.close();
          return;
        }
        this.#handshaked = true;
        bytes = bytes.subarray(MUX_MAGIC.length);
        if (bytes.byteLength === 0) return;
      }
      this.#decoder.push(bytes);
      for (;;) {
        const frame = this.#decoder.next();
        if (frame === null) return;
        this.#dispatch(frame);
      }
    }
  }

  #dispatch(frame) {
    switch (frame.kind) {
      case MUX_OPEN:
        this.#onOpen(frame);
        return;
      case MUX_LISTEN:
        this.#onListen(frame);
        return;
      case MUX_LISTEN_CLOSE:
        this.#onListenClose(frame);
        return;
      case MUX_DATA:
        this.#onData(frame);
        return;
      case MUX_FIN:
        this.#onFin(frame);
        return;
      case MUX_CLOSE:
        this.#onStreamEnd(frame, false);
        return;
      case MUX_ERROR:
        this.#onStreamEnd(frame, true);
        return;
      case MUX_ACCEPT_OK:
        // 宿主声明的接收窗口：mock 不背压，记下即可。
        this.#bridge.acceptOks += 1;
        return;
      case MUX_CREDIT:
        // 宿主归还的信用：mock 只按需发 DATA，不攒数据。
        return;
      default:
        return;
    }
  }

  #onOpen(frame) {
    const info = parseJsonPayload(frame.payload);
    const port = Number(info.port);
    const host = typeof info.host === "string" ? info.host : "127.0.0.1";
    const injected = this.#bridge.connectError;
    if (injected !== null) {
      this.#bridge.connectError = null;
      this.sendJson(frame.stream, MUX_OPEN_ERR, 0, {
        code: injected.code,
        message: injected.message ?? "connect failed",
      });
      return;
    }
    const listener = this.#bridge.listenerByPort(port);
    if (listener === undefined) {
      this.sendJson(frame.stream, MUX_OPEN_ERR, 0, {
        code: "ECONNREFUSED",
        message: `Connection refused 127.0.0.1:${port}`,
      });
      return;
    }
    const connection = this.#bridge.createConnection(listener);
    this.#bridge.opens.push({ stream: frame.stream, host, port, connection });
    const remote = connection.guestServer;
    this.#streams.set(frame.stream, { remote, listener: null });
    this.sendJson(frame.stream, MUX_OPEN_OK, 0, {
      peer: `127.0.0.1:${port}`,
      local: `127.0.0.1:${connection.localPort}`,
    });
    // 先回 OPEN_OK 再绑定：绑定会立刻把 guest 之前写出的字节发成 DATA 帧，客户端在收到
    // OPEN_OK 之前没有 Duplex，会把它们丢掉。
    remote.bindChannel(createMuxChannel(this, frame.stream));
  }

  #onListen(frame) {
    const info = parseJsonPayload(frame.payload);
    const id = Number(info.adopt);
    const listener = this.#bridge.listeners.get(id);
    if (listener === undefined || listener.closed) {
      this.sendJson(frame.stream, MUX_LISTEN_ERR, 0, {
        code: "ENOENT",
        message: `listener ${String(id)} not found`,
      });
      return;
    }
    const state = { id, port: listener.port, closed: false };
    this.#listeners.set(id, state);
    this.#bridge.muxListens.push({ id, port: listener.port });
    this.sendJson(frame.stream, MUX_LISTEN_OK, 0, { listener: id, port: listener.port });
    // 收养之前已经连上来的连接：现在补发 ACCEPT（与 capd 的 accept 队列一致）。
    for (const connection of listener.pending.splice(0)) this.#deliver(state, connection);
  }

  #onListenClose(frame) {
    const info = parseJsonPayload(frame.payload);
    const id = Number(info.listener ?? frame.stream);
    const state = this.#listeners.get(id);
    if (state !== undefined) {
      state.closed = true;
      this.#listeners.delete(id);
    }
    this.#bridge.muxListensClosed.push(id);
    const listener = this.#bridge.listeners.get(id);
    if (listener !== undefined) listener.pending.length = 0;
  }

  /** guest 侧连到一个被收养的 listener：把连接作为一条新流交给宿主。 */
  #deliver(state, connection) {
    const stream = this.#nextStreamId;
    // 服务端 id 从 `0x8000_0001` 递增（最高位标识"服务端分配"），永远不与客户端 id 撞车。
    this.#nextStreamId += 1;
    this.#streams.set(stream, { remote: connection.guestClient, listener: state.id });
    this.#bridge.accepts.push({ stream, listener: state.id, connection });
    this.sendJson(stream, MUX_ACCEPT, 0, {
      listener: state.id,
      peer: `127.0.0.1:${connection.remotePort}`,
      local: `127.0.0.1:${state.port}`,
      window: MUX_WINDOW,
    });
    // 先发 ACCEPT 再绑定（绑定会把 guest 已经写出的字节立刻发出来；客户端在收到 ACCEPT
    // 之前没有这条流，DATA 会被丢掉）。
    connection.guestClient.bindChannel(createMuxChannel(this, stream));
  }

  /** 控制面把一条新连接交给某个 listener 时由 bridge 调用。 */
  deliver(connection) {
    const listener = connection.listener;
    if (listener === undefined || listener === null) return;
    const state = listener.id === null ? undefined : this.#listeners.get(listener.id);
    if (state === undefined || state.closed) {
      listener.pending.push(connection);
      return;
    }
    this.#deliver(state, connection);
  }

  #onData(frame) {
    const stream = this.#streams.get(frame.stream);
    if (stream === undefined || frame.payload.byteLength === 0) return;
    stream.remote.receive(new Uint8Array(frame.payload));
    // 写入 guest socket 之后回信用（客户端据此放行写回调）。
    const credit = new Uint8Array(4);
    new DataView(credit.buffer).setUint32(0, frame.payload.byteLength, true);
    this.sendFrame(frame.stream, MUX_CREDIT, 0, credit);
  }

  #onFin(frame) {
    const stream = this.#streams.get(frame.stream);
    if (stream === undefined) return;
    stream.remote.receiveEnd();
  }

  #onStreamEnd(frame, isError) {
    const stream = this.#streams.get(frame.stream);
    if (stream === undefined) return;
    this.#streams.delete(frame.stream);
    // 没走过 FIN 就关 = RST（与真 socket 的 destroy 语义一致）。
    stream.remote.receiveClose(isError || stream.remote.ended !== true);
  }
}

/** 一个连接：guest 侧的两个端点（出站连接对 / 入站连接对）。 */
export function createMockCapdBridge(_options = {}) {
  const bridge = {
    /** 测试可改：下一次 OPEN 直接返回这个错误（等价 guest connect 失败）。 */
    connectError: null,
    /** 测试可改：下一次 `/tcp-listen` 直接返回这个错误。 */
    listenError: null,
    /** 测试可改：下一次 `/dns-resolve` 直接返回这个错误。 */
    dnsError: null,
    listeners: new Map(),
    ports: new Map(),
    connections: [],
    /** 控制面收到过的请求（断言"没有走 /tcp-connect"之类）。 */
    requests: [],
    /** mux 记账：OPEN 帧、被收养/关闭的 listener、ACCEPT 帧、ACCEPT_OK 计数。 */
    opens: [],
    accepts: [],
    muxListens: [],
    muxListensClosed: [],
    muxServers: [],
    muxChannels: [],
    acceptOks: 0,
    closed: false,
  };
  let nextListenerId = 1;
  let nextPort = 30_000;
  let connectionSerial = 0;

  const bridgeInternal = {
    listenerByPort(port) {
      const id = bridge.ports.get(port);
      return id === undefined ? undefined : bridge.listeners.get(id);
    },
    createConnection(listener, { remotePort, remoteAddress = "127.0.0.1" } = {}) {
      connectionSerial += 1;
      const id = connectionSerial;
      const guestServer = new MockRemote(); // 出站场景：测试扮演 guest 服务端
      const guestClient = new MockRemote(); // 入站场景：测试扮演 guest 客户端
      const connection = {
        id,
        listener: listener ?? null,
        localPort: 40_000 + id,
        remotePort: remotePort ?? 50_000 + id,
        remoteAddress,
        guestServer,
        guestClient,
        closed: false,
      };
      bridge.connections.push(connection);
      if (listener !== undefined && listener !== null) {
        // 这条连接落在 capd 自己的 listener 上：guest 内核里两个 socket 直连（回环）。
        guestServer.setLoopbackPeer(guestClient);
        guestClient.setLoopbackPeer(guestServer);
        const active = bridge.muxServers.at(-1);
        if (active === undefined) {
          listener.pending.push(connection);
        } else {
          active.deliver(connection);
        }
      }
      return connection;
    },
  };

  // MuxServer 通过 bridge 读状态；把内部函数挂到 bridge 上供它调用。
  bridge.listenerByPort = bridgeInternal.listenerByPort;
  bridge.createConnection = bridgeInternal.createConnection;

  const handleSync = (request) => {
    bridge.requests.push(request);
    if (request.path === "/dns-resolve") {
      if (bridge.dnsError !== null) {
        const error = bridge.dnsError;
        bridge.dnsError = null;
        return errorResponse(error.code, error.message ?? "resolve failed");
      }
      const host = request.body?.host;
      if (typeof host !== "string" || host === "") {
        return errorResponse("EINVAL", "host is required", 400);
      }
      // unkernel 的解析器把域名换成 198.18/15 的占位地址；这里固定一个便于断言。
      return okResponse({ addresses: ["198.18.0.7"] });
    }
    if (request.path === "/tcp-listen") {
      if (bridge.listenError !== null) {
        const error = bridge.listenError;
        bridge.listenError = null;
        return errorResponse(error.code, error.message ?? "listen failed");
      }
      const body = request.body ?? {};
      const port = Number(body.port ?? 0);
      const host = String(body.host ?? "127.0.0.1");
      if (port !== 0 && bridge.ports.has(port)) {
        return errorResponse("EADDRINUSE", `address already in use 127.0.0.1:${port}`);
      }
      let boundPort = port;
      if (boundPort === 0) {
        while (bridge.ports.has(nextPort)) nextPort += 1;
        boundPort = nextPort;
        nextPort += 1;
      }
      const listener = {
        id: nextListenerId,
        host,
        port: boundPort,
        pending: [],
        closed: false,
      };
      nextListenerId += 1;
      bridge.listeners.set(listener.id, listener);
      bridge.ports.set(boundPort, listener.id);
      return okResponse({ listener: listener.id, port: boundPort, address: host });
    }
    if (request.path === "/tcp-unlisten") {
      const id = request.body?.listener;
      const listener = bridge.listeners.get(id);
      if (listener === undefined) return errorResponse("ENOENT", "listener not found", 404);
      listener.closed = true;
      bridge.listeners.delete(id);
      bridge.ports.delete(listener.port);
      listener.pending.length = 0;
      return emptyResponse();
    }
    if (request.path === "/tcp-stats") {
      const active = bridge.muxServers.at(-1);
      return okResponse({
        listeners: bridge.listeners.size,
        liveConnections: active === undefined ? 0 : active.openStreams,
        muxStreams: bridge.opens.length + bridge.accepts.length,
      });
    }
    throw new Error(`mock capd: requestSync does not support ${request.path}`);
  };

  const handleAsync = (request) => {
    // mux 平面下没有长轮询的 accept：所有端点都走同步实现（mock 里没有真实 IO）。
    return Promise.resolve(handleSync(request));
  };

  const control = {
    request(request) {
      return handleAsync(request);
    },
    requestSync(request) {
      return handleSync(request);
    },
  };

  /** 建一条 mux 数据面（VM Worker 的 `net-mux` 等价物）：返回客户端端口，服务端在另一端。 */
  const openMux = async () => {
    if (bridge.closed) throw new Error("mock capd: the mux data plane is closed");
    const channel = new MessageChannel();
    const server = new MockMuxServer(bridge);
    server.attach(channel.port1);
    bridge.muxServers.push(server);
    // VM Worker 接上 vsock 后先回一条 mux-ready（见 `waitForMuxReady`）。服务端端口是
    // port1，客户端拿 port2，所以这条消息必须从 port1 发。
    channel.port1.postMessage({ type: "mux-ready" });
    bridge.muxChannels.push(channel);
    return channel.port2;
  };

  /** 模拟 guest 进程 connect 到某个 listener（入站方向）。 */
  const guestConnect = (port, remoteInfo = {}) => {
    const listener = bridgeInternal.listenerByPort(port);
    if (listener === undefined) {
      throw Object.assign(new Error(`connect ECONNREFUSED 127.0.0.1:${port}`), {
        code: "ECONNREFUSED",
      });
    }
    const connection = bridgeInternal.createConnection(listener, {
      remotePort: remoteInfo.remotePort,
      remoteAddress: remoteInfo.remoteAddress ?? "127.0.0.1",
    });
    return {
      connection,
      /** 测试扮演的 guest 客户端端点。 */
      remote: connection.guestClient,
    };
  };

  bridge.control = control;
  bridge.openMux = openMux;
  bridge.guestConnect = guestConnect;
  bridge.close = () => {
    bridge.closed = true;
    for (const server of bridge.muxServers) server.close();
    bridge.muxServers.length = 0;
    for (const channel of bridge.muxChannels) {
      try {
        channel.port1.close();
      } catch {
        /* 已经关了 */
      }
      try {
        channel.port2.close();
      } catch {
        /* 已经关了 */
      }
    }
    for (const listener of bridge.listeners.values()) listener.closed = true;
    for (const connection of bridge.connections) {
      try {
        connection.guestServer.reset?.();
      } catch {
        /* ignore */
      }
      try {
        connection.guestClient.reset?.();
      } catch {
        /* ignore */
      }
    }
    bridge.listeners.clear();
    bridge.ports.clear();
  };

  return bridge;
}

/**
 * 把 mux 的 `MessageDuplexHandlers` 接到真 `node:stream` 的 `Duplex`。
 *
 * 与 `packages/app/src/runtime-extensions.ts` 里的 `createDuplex` 同形：测试里用它把
 * `CapdTransportOptions.createDuplex` 补上。
 */
export function createNodeDuplex(handlers) {
  return new Duplex({
    read: handlers.read,
    write: handlers.write,
    final: handlers.final,
    destroy: handlers.destroy,
    // 与生产一致：Duplex 自身缓冲 64 KiB，信用窗口 256 KiB（见 mux.ts）。
    readableHighWaterMark: 64 * 1024,
    writableHighWaterMark: 64 * 1024,
  });
}

/** 等待 EventEmitter 的某个事件（带超时，失败信息可读）。 */
export function onceEvent(emitter, event, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      emitter.removeListener(event, onEvent);
      reject(new Error(`timeout waiting for event '${event}' (${timeoutMs} ms)`));
    }, timeoutMs);
    const onEvent = (...args) => {
      clearTimeout(timer);
      resolve(args);
    };
    emitter.once(event, onEvent);
  });
}

/** 等待 `predicate()` 变真（轮询微任务，带超时）。 */
export function waitUntil(predicate, timeoutMs = 2000, label = "condition") {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      let value;
      try {
        value = predicate();
      } catch {
        value = false;
      }
      if (value) {
        resolve(value);
        return;
      }
      if (Date.now() - started > timeoutMs) {
        reject(new Error(`timeout waiting for ${label} (${timeoutMs} ms)`));
        return;
      }
      setTimeout(tick, 2);
    };
    tick();
  });
}

export { MockRemote };
