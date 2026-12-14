/**
 * 单测用的 capd 内存替身：控制面（HTTP/JSON）+ **数据面**（一个 socket 一条 MessagePort）。
 *
 * 数据面的消息与 `src/net/guest-wire.ts` 一一对应；这里实现 capd 的服务端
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

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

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

/** 连接的写端适配：MockRemote 把 guest 侧的字节/EOF/RST 通过 `push`/`destroy` 交进来。 */
/**
 * 把一条连接的 MessagePort 接到 mock 的 guest 端点：`pull` 才发一块，`write` 回 `written`。
 *
 * 与生产侧（`packages/runtime/src/guest-net.ts` 的 `bridgeConnection` + capd 的 `splice`）
 * 同一套语义；MockRemote 自己不看信用窗口，所以这里只做"按拉取发送"。
 */
function bindPort(remote, port) {
  const queue = [];
  let waiting = false;
  let finished = false;
  const channel = {
    destroyed: false,
    push(bytes) {
      if (finished) return;
      queue.push(bytes === null ? null : Buffer.from(bytes));
      flush();
    },
    destroy(error) {
      if (finished) return;
      finished = true;
      channel.destroyed = true;
      try {
        port.postMessage({ k: "error", message: error?.message ?? "connection reset" });
      } catch {
        /* 已经关了 */
      }
    },
  };
  const flush = () => {
    if (!waiting || finished) return;
    const next = queue.shift();
    if (next === undefined) return;
    waiting = false;
    if (next === null) {
      try {
        port.postMessage({ k: "done" });
      } catch {
        /* 已经关了 */
      }
      return;
    }
    const copy = next.buffer.slice(next.byteOffset, next.byteOffset + next.byteLength);
    try {
      port.postMessage({ k: "data", bytes: copy }, [copy]);
    } catch {
      /* 已经关了 */
    }
  };
  port.onmessage = (event) => {
    const message = event.data;
    if (message === null || typeof message !== "object") return;
    switch (message.k) {
      case "pull":
        waiting = true;
        flush();
        return;
      case "write":
        if (finished) return;
        remote.receive(new Uint8Array(message.bytes));
        port.postMessage({ k: "written" });
        return;
      case "end":
        if (finished) return;
        remote.receiveEnd();
        port.postMessage({ k: "written" });
        return;
      case "close":
        finished = true;
        remote.receiveClose(true);
        return;
      default:
        return;
    }
  };
  remote.bindChannel(channel);
  return channel;
}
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

  /** guest 进程写 → Node 侧读到。 */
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
 * 数据面服务端（capd 侧替身）：控制端口上处理 `connect`/`listen`/`unlisten`。
 *
 * 只在单测里用；真实实现在 `packages/capd/src/netproxy.rs`。
 */
class MockNetServer {
  #bridge;
  #control = null;
  #closed = false;
  /** 运行时登记过的 guest 端口（等价 capd 侧 `—net-port` 上的 route）。 */
  #listening = new Set();
  /** 端口还没登记就先到的连接（注册晚于连接的情况）。 */
  #pending = new Map();

  constructor(bridge) {
    this.#bridge = bridge;
  }

  /** 运行时的控制端口（`CapdTransportOptions.openNet`）。 */
  open() {
    const channel = new MessageChannel();
    // 端口默认 ref，会让 `node --test` 的子进程跑完不退出（测试里没有 event loop 需求）。
    channel.port1.unref?.();
    channel.port2.unref?.();
    channel.port1.onmessage = (event) => this.#onControl(event.data);
    channel.port1.start?.();
    this.#control = channel.port1;
    return channel.port2;
  }

  /** 每条连接一对端口（`CapdTransportOptions.createChannel`）。 */
  createChannel() {
    const channel = new MessageChannel();
    channel.port1.unref?.();
    channel.port2.unref?.();
    return { port: channel.port1, other: channel.port2 };
  }

  get openStreams() {
    return this.#bridge.connections.filter((connection) => !connection.closed).length;
  }

  close() {
    this.#closed = true;
    const control = this.#control;
    this.#control = null;
    if (control !== null) {
      control.onmessage = null;
      try {
        control.close();
      } catch {
        /* 已经关了 */
      }
    }
    this.#listening.clear();
    this.#pending.clear();
  }

  send(message, transfer) {
    const control = this.#control;
    if (control === null || this.#closed) return;
    try {
      control.postMessage(message, transfer ?? []);
    } catch (error) {
      // 端口里带 MessagePort 时必须显式 transfer；吞掉会让测试挂成"消息永不出现"。
      console.error("[mock] send failed:", error?.message ?? error);
    }
  }

  #onControl(message) {
    if (this.#closed || message === null || typeof message !== "object") return;
    switch (message.type) {
      case "connect":
        this.#connect(message);
        return;
      case "listen":
        this.#listen(message.port);
        return;
      case "unlisten":
        this.#listening.delete(message.port);
        this.#bridge.unlistens.push({ port: message.port });
        return;
      default:
        return;
    }
  }

  #connect(message) {
    const failure = this.#bridge.connectError;
    if (failure !== null) {
      this.#bridge.connectError = null;
      this.send({
        type: "connect-error",
        id: message.id,
        code: failure.code,
        message: failure.message ?? "connect failed",
      });
      return;
    }
    // guest 内核里的回环：连到本机 listener 时两个 socket 直连（capd 在 guest 里 splice）；
    // 环回地址上没人监听就是真的 ECONNREFUSED（和 guest 内核一致）。
    const listener = this.#bridge.listenerByPort(message.port);
    const loopback = message.host === "localhost" || message.host.startsWith("127.");
    if (listener === undefined && loopback) {
      this.send({
        type: "connect-error",
        id: message.id,
        code: "ECONNREFUSED",
        message: `connect ECONNREFUSED ${message.host}:${String(message.port)}`,
      });
      return;
    }
    const connection =
      listener === undefined
        ? this.#bridge.createOutbound(message.host, message.port)
        : this.#bridge.createConnection(listener, { remotePort: message.port });
    this.send({ type: "connected", id: message.id });
    // 回环时连出的一侧是 guestClient（guestServer 已经交给监听方）。
    bindPort(
      listener === undefined ? connection.guestServer : connection.guestClient,
      message.channel,
    );
  }

  #listen(port) {
    this.#listening.add(port);
    this.#bridge.listens.push({ port });
    const pending = this.#pending.get(port);
    if (pending === undefined) return;
    this.#pending.delete(port);
    for (const connection of pending) this.#deliver(connection);
  }

  /** guest 侧有人连到 listener：按推送交给运行时（等价 capd 的 netproxy::forward）。 */
  deliver(connection) {
    const port = connection.listener?.port;
    if (port === undefined) return;
    if (!this.#listening.has(port)) {
      const pending = this.#pending.get(port) ?? [];
      pending.push(connection);
      this.#pending.set(port, pending);
      return;
    }
    this.#deliver(connection);
  }

  #deliver(connection) {
    const channel = new MessageChannel();
    channel.port1.unref?.();
    channel.port2.unref?.();
    this.#bridge.accepts.push({
      localPort: connection.listener.port,
      peerPort: connection.remotePort,
    });
    this.send(
      {
        type: "accept",
        localPort: connection.listener.port,
        peerPort: connection.remotePort,
        peerAddress: connection.remoteAddress.split(".").map(Number),
        port: channel.port2,
      },
      [channel.port2],
    );
    bindPort(connection.guestServer, channel.port1);
  }
}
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
    /** 数据面记账：出站 connect、入站 accept、登记/注销的监听端口。 */
    connects: [],
    accepts: [],
    listens: [],
    unlistens: [],
    netServers: [],
    netChannels: [],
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
    /** 出站 connect：测试扮演 guest 侧的服务端（`connection.guestServer`）。 */
    createOutbound(host, port) {
      connectionSerial += 1;
      const id = connectionSerial;
      const guestServer = new MockRemote();
      const connection = {
        id,
        listener: null,
        localPort: 40_000 + id,
        remotePort: port,
        remoteAddress: host,
        guestServer,
        guestClient: null,
        closed: false,
      };
      bridge.connections.push(connection);
      bridge.connects.push({ host, port });
      return connection;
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
        const active = bridge.netServers.at(-1);
        if (active === undefined) {
          listener.pending.push(connection);
        } else {
          active.deliver(connection);
        }
      }
      return connection;
    },
  };

  // MockNetServer 通过 bridge 读状态；把内部函数挂到 bridge 上供它调用。
  bridge.listenerByPort = bridgeInternal.listenerByPort;
  bridge.createOutbound = bridgeInternal.createOutbound;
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
      const active = bridge.netServers.at(-1);
      return okResponse({
        listeners: bridge.listeners.size,
        liveConnections: active === undefined ? 0 : active.openStreams,
        streams: bridge.connects.length + bridge.accepts.length,
      });
    }
    throw new Error(`mock capd: requestSync does not support ${request.path}`);
  };

  const handleAsync = (request) => {
    // 数据面下没有长轮询的 accept：所有端点都走同步实现（mock 里没有真实 IO）。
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

  /** 建一条数据面（VM Worker 的 `net-control` 等价物）：返回控制端口，服务端在另一端。 */
  const openNet = () => {
    if (bridge.closed) throw new Error("mock capd: the data plane is closed");
    const server = new MockNetServer(bridge);
    const port = server.open();
    bridge.netServers.push(server);
    return port;
  };

  /** 每条连接一对端口（`CapdTransportOptions.createChannel`）。 */
  const createChannel = () => {
    const channel = new MessageChannel();
    bridge.netChannels.push(channel);
    return { port: channel.port1, other: channel.port2 };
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
  bridge.openNet = openNet;
  bridge.createChannel = createChannel;
  bridge.guestConnect = guestConnect;
  bridge.close = () => {
    bridge.closed = true;
    for (const server of bridge.netServers) server.close();
    bridge.netServers.length = 0;
    for (const channel of bridge.netChannels) {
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
 * 把 `GuestDuplexHandlers` 接到真 `node:stream` 的 `Duplex`。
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
    // 与生产一致：Duplex 自身缓冲 64 KiB。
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
