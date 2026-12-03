/**
 * capd mux 数据面（客户端侧）：一条 MessagePort 上多路复用所有 TCP 流。
 *
 * 协议与 `packages/capd/src/mux.rs` 一一对应：连接首帧是 `KWM1` 魔数，之后是
 * `streamId(u32) | type(u8) | flags(u8) | reserved(u16) | length(u32)` + payload 的帧。
 * 服务端（capd）把同一条 vsock 上的帧按 streamId 分发到各自的 guest socket；本文件负责
 * 客户端这一半：流表、credit 窗口、半关闭、错误映射。
 *
 * 出站用 `open`，入站用 `listen`：监听器本身由 capd 的控制面 `/tcp-listen` 建好（宿主需要
 * `net.Server.listen` 的同步语义），mux 这边只是**收养**它（`LISTEN {adopt}`），之后每条
 * 被接受的连接作为一条服务端发起的流（`ACCEPT`）交过来。
 *
 * **出站优先级**：控制帧（OPEN、CREDIT、OPEN_OK、LISTEN 系列、ACCEPT、ACCEPT_OK…）立即 post；
 * DATA/FIN/CLOSE/流级 ERROR 进连接级发送调度，按流轮转、每 tick 最多 `MUX_DATA_QUANTUM`，
 * 单流"已 post 未确认"（发送窗口）`MUX_SEND_WINDOW`。接收窗口仍是 `MUX_DEFAULT_WINDOW`，
 * 协议字节不变；长流因此最多把短请求的控制帧挡住一个 tick。
 */

import { toBytesOrNull } from "../bytes.ts";
import { transportError } from "./transport.ts";
import type { NetStream, TransportError } from "./transport.ts";

/** 只用到的最小 MessagePort 面（浏览器 MessagePort 是它的超集；单测用假端口）。 */
export interface MessagePortLike {
  postMessage(message: unknown, transfer?: readonly object[]): void;
  onmessage: ((event: { readonly data: unknown }) => void) | null;
  start?(): void;
  close?(): void;
}

/** 交给宿主构造流对象的四个钩子（Node 的 DuplexOptions 同形）。 */
export interface MessageDuplexHandlers {
  read(size?: number): void;
  /** Node 的 `_write(chunk, encoding, callback)` 三参形态（encoding 在字节模式下恒 `"buffer"`）。 */
  write(chunk: Uint8Array, encoding: string, callback: (error?: Error | null) => void): void;
  final(callback: (error?: Error | null) => void): void;
  destroy(error: Error | null, callback: (error: Error | null) => void): void;
}

/** 宿主注入的 Duplex（真实对象是 `node:stream` 的 Duplex）。 */
export interface MessageDuplex extends NetStream {
  push(chunk: Uint8Array | null): boolean;
  unshift(chunk: Uint8Array): void;
  readableEnded?: boolean;
  /** `null` = 还没决定流模式；false = 暂停态；true = flowing。 */
  readonly readableFlowing?: boolean | null;
}

/** 客户端必须先发这个魔数；capd 收到别的就断开。 */
export const MUX_MAGIC: readonly number[] = [0x4b, 0x57, 0x4d, 0x31];
export const MUX_HEADER_BYTES = 12;
export const MUX_MAX_PAYLOAD = 64 * 1024;
/** 接收窗口（`OPEN`/`LISTEN` 的 `window`、`ACCEPT_OK`、`CREDIT`）：协议值，仍是 256 KiB。 */
export const MUX_DEFAULT_WINDOW = 256 * 1024;
/**
 * 每连接每 tick 最多 post 的 DATA 字节数。
 *
 * 出站按 tick 放行 DATA，控制帧就能插到两个 tick 之间：最坏情况下前面只有一个 tick
 * 已经 post 的 DATA（≤ 64 KiB），而不是整条长流积压的队列。
 */
export const MUX_DATA_QUANTUM = 64 * 1024;
/**
 * 单流"已 post、还没收到 CREDIT"的上限（只约束发送方向）。
 *
 * 与接收窗口无关：`MUX_DEFAULT_WINDOW` 仍然是我们告诉 capd 的接收窗口，协议字节不变。
 */
export const MUX_SEND_WINDOW = 64 * 1024;
/**
 * 没有调用方 `accept()` 时，最多替它排几条已接受的连接。
 *
 * 超过就关掉最老的：对端（浏览器）看到连接被重置，比在内存里无限堆积好；HTTP 服务端
 * 正常情况下 accept 循环是常驻的，只有 accept 挂起/事件循环卡住时才会命中。
 */
const MAX_ACCEPT_BACKLOG = 64;

export const MUX_OPEN = 1;
export const MUX_DATA = 2;
export const MUX_CREDIT = 3;
export const MUX_FIN = 4;
export const MUX_CLOSE = 5;
export const MUX_ERROR = 6;
export const MUX_OPEN_OK = 7;
export const MUX_OPEN_ERR = 8;
export const MUX_ACCEPT = 9;
export const MUX_ACCEPT_OK = 10;
export const MUX_LISTEN = 11;
export const MUX_LISTEN_OK = 12;
export const MUX_LISTEN_ERR = 13;
export const MUX_LISTEN_CLOSE = 14;

/**
 * 立即 post 的控制帧：体积小、只带控制信息，排在长流的 DATA 后面会拖慢 OPEN/CREDIT 往返。
 *
 * 不在这里的帧（DATA、FIN、CLOSE、流级 ERROR）进连接级发送调度；连接级 ERROR（`stream=0`）
 * 也立即发，它是整条链路的终止信号。
 */
const CONTROL_FRAME_KINDS: ReadonlySet<number> = new Set([
  MUX_OPEN,
  MUX_CREDIT,
  MUX_OPEN_OK,
  MUX_OPEN_ERR,
  MUX_ACCEPT,
  MUX_ACCEPT_OK,
  MUX_LISTEN,
  MUX_LISTEN_OK,
  MUX_LISTEN_ERR,
  MUX_LISTEN_CLOSE,
]);

/** 这一帧是否必须立即 post（见 [`CONTROL_FRAME_KINDS`]）。 */
function isControlFrame(stream: number, kind: number): boolean {
  if (kind === MUX_ERROR) return stream === 0;
  return CONTROL_FRAME_KINDS.has(kind);
}

export interface MuxFrame {
  readonly stream: number;
  readonly kind: number;
  readonly flags: number;
  readonly payload: Uint8Array;
}

/** 组一帧；payload 超过 64 KiB 时必须由调用方切片。 */
export function encodeMuxFrame(
  stream: number,
  kind: number,
  flags: number,
  payload: Uint8Array,
): Uint8Array {
  const out = new Uint8Array(MUX_HEADER_BYTES + payload.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, stream, true);
  out[4] = kind;
  out[5] = flags;
  view.setUint32(8, payload.byteLength, true);
  out.set(payload, MUX_HEADER_BYTES);
  return out;
}

/** 增量帧解码器：喂字节、取帧。 */
export class MuxDecoder {
  #buffer = new Uint8Array(0);
  #start = 0;

  push(bytes: Uint8Array): void {
    if (bytes.byteLength === 0) return;
    if (this.#start === this.#buffer.byteLength) {
      this.#buffer = new Uint8Array(0);
      this.#start = 0;
    }
    const rest = this.#buffer.byteLength - this.#start;
    const merged = new Uint8Array(rest + bytes.byteLength);
    merged.set(this.#buffer.subarray(this.#start), 0);
    merged.set(bytes, rest);
    this.#buffer = merged;
    this.#start = 0;
  }

  next(): MuxFrame | null {
    const available = this.#buffer.byteLength - this.#start;
    if (available < MUX_HEADER_BYTES) return null;
    const view = new DataView(
      this.#buffer.buffer,
      this.#buffer.byteOffset + this.#start,
      this.#buffer.byteLength - this.#start,
    );
    const stream = view.getUint32(0, true);
    const kind = this.#buffer[this.#start + 4]!;
    const flags = this.#buffer[this.#start + 5]!;
    const length = view.getUint32(8, true);
    if (length > MUX_MAX_PAYLOAD) {
      throw transportError("EPROTO", `mux frame payload ${String(length)} B exceeds the limit`, {
        syscall: "read",
      });
    }
    if (available < MUX_HEADER_BYTES + length) return null;
    const start = this.#start + MUX_HEADER_BYTES;
    const payload = this.#buffer.subarray(start, start + length);
    this.#start = start + length;
    // 拷贝一份：buffer 在下一帧 push 时会被替换，调用方可能异步持有 payload。
    return { stream, kind, flags, payload: new Uint8Array(payload) };
  }
}

/**
 * 等 VM Worker 的 mux 握手：端口上第一条消息是 `{type:"mux-ready"}` 或
 * `{type:"mux-error", code, message}`（capd 没起 `--mux-port` 时就是后者）。
 *
 * 之后端口才切到二进制帧，所以必须先消费掉这条消息再建 `MuxConnection`。
 */
export function waitForMuxReady(port: MessagePortLike, timeoutMs = 5_000): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      globalThis.clearTimeout(timer);
      port.onmessage = null;
      if (error === undefined) resolve();
      else reject(error);
    };
    const timer = globalThis.setTimeout(
      () => {
        finish(
          transportError("ETIMEDOUT", "the mux data plane did not acknowledge within the timeout", {
            syscall: "connect",
          }),
        );
      },
      Math.max(1, timeoutMs),
    );
    port.onmessage = (event: { data: unknown }): void => {
      const message = event.data as { type?: unknown; code?: unknown; message?: unknown } | null;
      if (message === null || typeof message !== "object") return;
      if (message.type === "mux-ready") {
        finish();
        return;
      }
      if (message.type === "mux-error") {
        finish(
          transportError(
            typeof message.code === "string" && message.code !== "" ? message.code : "ENODEV",
            typeof message.message === "string" && message.message !== ""
              ? message.message
              : "the mux data plane is unavailable",
            { syscall: "connect" },
          ),
        );
      }
    };
    port.start?.();
  });
}

export interface MuxConnectionOptions {
  /** Broker 转交的端口（`openMux()` 的返回值）。 */
  readonly port: MessagePortLike;
  /** 宿主 `node:stream` 的 Duplex 构造器（node 运行时用这个）。 */
  readonly createDuplex?: (handlers: MessageDuplexHandlers) => MessageDuplex;
  /**
   * 不认识 `node:stream` 的宿主（VM Worker 的预览连接器）用这个：只要给出一个
   * 具备 `push`/`destroy`/`readableFlowing` 的对象即可，`readable`/`writable` 由它自己暴露。
   * 与 `createDuplex` 二选一。
   */
  readonly createStream?: (handlers: MessageDuplexHandlers) => MuxStream;
  readonly window?: number;
  readonly log?: (message: string) => void;
}

/** mux 对一个流的最小要求（见 `createStream`）。 */
export interface MuxStream {
  push(chunk: Uint8Array | null): boolean;
  destroy(error?: Error): void;
  readonly readableFlowing?: boolean | null;
}

interface PendingOpen {
  readonly resolve: (value: NetStream) => void;
  readonly reject: (error: Error) => void;
  readonly timer: unknown;
  readonly host: string;
  readonly port: number;
}

/** 一个被 mux 收养的 listener；`accept()` 取下一条连接。 */
export interface MuxListener {
  /** capd 侧的 listener id（就是 `/tcp-listen` 返回的那个）。 */
  readonly id: number;
  /** 真实绑定的端口（port=0 时由 guest 内核分配）。 */
  readonly port: number;
  /** 下一条连接；listener 已关闭时返回 null。 */
  accept(options?: { signal?: AbortSignal }): Promise<NetStream | null>;
  close(): void;
}

interface PendingListen {
  readonly resolve: (value: MuxListener) => void;
  readonly reject: (error: Error) => void;
  readonly timer: unknown;
}

interface ListenerWaiter {
  readonly resolve: (value: NetStream | null) => void;
  readonly signal?: AbortSignal;
  onAbort?: () => void;
}

interface ListenerState {
  readonly id: number;
  readonly port: number;
  /** 已到、还没被 `accept()` 取走的连接。 */
  readonly queue: NetStream[];
  readonly waiters: ListenerWaiter[];
  closed: boolean;
}

interface PendingData {
  readonly type: "data";
  readonly data: Uint8Array;
  offset: number;
  readonly callback: ((error?: Error | null) => void) | null;
}

/** 排在数据后面的终止帧（FIN/CLOSE/流级 ERROR）：不占发送窗口，但不能越过同流 DATA。 */
interface PendingFrame {
  readonly type: "frame";
  readonly frame: Uint8Array;
}

type SendItem = PendingData | PendingFrame;

interface StreamState {
  readonly id: number;
  duplex: MuxStream | null;
  /**
   * 本流"已 post 未收到 CREDIT"的上限：`MUX_SEND_WINDOW`，对端在 OPEN_OK/ACCEPT 里声明的
   * 接收窗口更小时取更小的那个。只约束发送方向，接收窗口另算（`MUX_DEFAULT_WINDOW`）。
   */
  sendWindow: number;
  /** 已写进 port、还没收到 CREDIT 的字节。 */
  upstreamInFlight: number;
  downstreamInFlight: number;
  downstreamUncredited: number;
  /**
   * 等着 post 的写请求与终止帧（同流严格 FIFO）。窗口/配额由连接级 tick 决定：
   * 超过窗口的数据留在队列里，收到 CREDIT 再续发——客户端不能抢跑，否则 capd 侧会按
   * "超窗"把流关掉（EPROTO）。
   */
  queue: SendItem[];
  /** 是否已在连接级轮转队列 `#sendRing` 里（不变式：true ⇔ 在队列里且只出现一次）。 */
  queued: boolean;
  open: boolean;
  closed: boolean;
}

export class MuxConnection {
  readonly #port: MessagePortLike;
  readonly #createStream: (handlers: MessageDuplexHandlers) => MuxStream;
  readonly #window: number;
  readonly #log: (message: string) => void;
  readonly #decoder = new MuxDecoder();
  readonly #pending = new Map<number, PendingOpen>();
  readonly #streams = new Map<number, StreamState>();
  readonly #listeners = new Map<number, ListenerState>();
  readonly #pendingListen = new Map<number, PendingListen>();
  /**
   * 连接级发送调度：只有队首的流能发，每个流每轮最多一帧，全连接每 tick 最多
   * `MUX_DATA_QUANTUM` 字节。控制帧不进这个队列（`#post` 直接 post）。
   */
  readonly #sendRing: StreamState[] = [];
  /** 已经排了一个微任务 tick（避免重复排）。 */
  #tickQueued = false;
  /** 正在跑 tick：期间写回调再入的写由同一个 tick 继续消化。 */
  #ticking = false;
  #nextId = 1;
  #nextListenerId = 1;
  #closed = false;

  constructor(options: MuxConnectionOptions) {
    if (options === null || typeof options !== "object") {
      throw new TypeError("createMuxConnection(options): an object is required");
    }
    const createStream = options.createStream ?? options.createDuplex;
    if (typeof createStream !== "function") {
      throw new TypeError("createMuxConnection: createDuplex or createStream must be a function");
    }
    this.#port = options.port;
    this.#createStream = createStream as (handlers: MessageDuplexHandlers) => MuxStream;
    this.#window = options.window ?? MUX_DEFAULT_WINDOW;
    this.#log = options.log ?? ((): void => {});
    this.#port.postMessage(new Uint8Array(MUX_MAGIC));
    this.#port.onmessage = (event: { data: unknown }): void => {
      this.#onMessage(event.data);
    };
    this.#port.start?.();
  }

  get closed(): boolean {
    return this.#closed;
  }

  connect(host: string, port: number, timeoutMs = 5_000): Promise<NetStream> {
    if (this.#closed) {
      return Promise.reject(
        transportError("ERR_TRANSPORT_CLOSED", "the mux connection is closed", {
          host,
          port,
          syscall: "connect",
        }),
      );
    }
    const id = this.#nextId;
    this.#nextId = this.#nextId >= 0x7fff_ffff ? 1 : this.#nextId + 1;
    const state: StreamState = {
      id,
      duplex: null,
      sendWindow: MUX_SEND_WINDOW,
      upstreamInFlight: 0,
      downstreamInFlight: 0,
      downstreamUncredited: 0,
      queue: [],
      queued: false,
      open: false,
      closed: false,
    };
    this.#streams.set(id, state);
    return new Promise<NetStream>((resolve, reject) => {
      const timer = globalThis.setTimeout(
        () => {
          this.#pending.delete(id);
          reject(
            transportError("ETIMEDOUT", `mux OPEN to ${host}:${String(port)} timed out`, {
              host,
              port,
              syscall: "connect",
            }),
          );
        },
        Math.max(1, timeoutMs),
      );
      this.#pending.set(id, { resolve, reject, timer, host, port });
      const body = new TextEncoder().encode(
        JSON.stringify({ host, port, timeoutMs, window: this.#window }),
      );
      this.#post(encodeMuxFrame(id, MUX_OPEN, 0, body));
    });
  }

  /**
   * 收养一个已经由 `/tcp-listen` 在 guest 内 bind 好的 listener。
   *
   * 为什么不让 mux 自己 bind：`net.Server.listen` 是同步语义（要立刻拿到真实端口或
   * EADDRINUSE），只有控制面的 SAB 同步通道满足；mux 这条异步连接只负责收连接。
   */
  listen(adopt: number, options: { timeoutMs?: number } = {}): Promise<MuxListener> {
    if (this.#closed) {
      return Promise.reject(
        transportError("ERR_TRANSPORT_CLOSED", "the mux connection is closed", {
          syscall: "listen",
        }),
      );
    }
    const id = this.#nextListenerId;
    this.#nextListenerId = this.#nextListenerId >= 0x7fff_ffff ? 1 : this.#nextListenerId + 1;
    return new Promise<MuxListener>((resolve, reject) => {
      const timer = globalThis.setTimeout(
        () => {
          this.#pendingListen.delete(id);
          reject(
            transportError("ETIMEDOUT", `mux LISTEN for capd listener ${String(adopt)} timed out`, {
              syscall: "listen",
            }),
          );
        },
        Math.max(1, options.timeoutMs ?? 5_000),
      );
      this.#pendingListen.set(id, { resolve, reject, timer });
      const body = new TextEncoder().encode(JSON.stringify({ adopt, window: this.#window }));
      this.#post(encodeMuxFrame(id, MUX_LISTEN, 0, body));
    });
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#tickQueued = false;
    for (const pending of this.#pending.values()) {
      globalThis.clearTimeout(pending.timer as number);
      pending.reject(
        transportError("ERR_TRANSPORT_CLOSED", "the mux connection was closed", {
          host: pending.host,
          port: pending.port,
          syscall: "connect",
        }),
      );
    }
    this.#pending.clear();
    for (const pending of this.#pendingListen.values()) {
      globalThis.clearTimeout(pending.timer as number);
      pending.reject(
        transportError("ERR_TRANSPORT_CLOSED", "the mux connection was closed", {
          syscall: "listen",
        }),
      );
    }
    this.#pendingListen.clear();
    for (const listener of [...this.#listeners.values()]) this.#closeListener(listener);
    this.#listeners.clear();
    // 调度队列里还没 post 的写必须失败掉：调用方的 callback 不能永远挂着。
    const error = transportError("ERR_TRANSPORT_CLOSED", "the mux connection was closed", {
      syscall: "write",
    });
    for (const state of this.#streams.values()) {
      state.closed = true;
      this.#failQueuedWrites(state, error);
      state.duplex?.destroy();
    }
    this.#streams.clear();
    this.#sendRing.length = 0;
    this.#port.onmessage = null;
    this.#port.close?.();
  }

  /**
   * 出站唯一入口：控制帧立即 post，其余进连接级发送调度。
   *
   * 这样长流的 DATA 最多把 CREDIT/OPEN_OK 之类的控制帧挡住一个 tick（≤ `MUX_DATA_QUANTUM`），
   * 而不是整条积压队列；帧的字节与顺序语义不变（只是 DATA 之间的调度粒度变了）。
   */
  #post(frame: Uint8Array): void {
    const header = new DataView(frame.buffer as ArrayBuffer, frame.byteOffset, MUX_HEADER_BYTES);
    const stream = header.getUint32(0, true);
    const kind = frame[4]!;
    if (isControlFrame(stream, kind)) {
      this.#postNow(frame);
      return;
    }
    const state = this.#streams.get(stream);
    if (state === undefined) {
      // 没有可排序的流（迟到的 OPEN_OK、未知 listener 的 ACCEPT）：直接发。
      this.#postNow(frame);
      return;
    }
    state.queue.push({ type: "frame", frame });
    this.#enqueueStream(state);
    this.#requestTick();
  }

  /** 真正把一帧交给端口；transfer 独立 buffer（调用方可能复用同一块内存）。 */
  #postNow(frame: Uint8Array): void {
    const buffer = frame.buffer as ArrayBuffer;
    this.#port.postMessage(frame, [buffer]);
  }

  /** 这个流现在有没有能 post 的条目（有发送窗口，或者队首是终止帧）。 */
  #sendable(state: StreamState): boolean {
    const head = state.queue[0];
    if (head === undefined) return false;
    if (head.type === "frame") return true;
    return state.sendWindow - state.upstreamInFlight > 0;
  }

  /** 把流放回连接级轮转队列（幂等）。 */
  #enqueueStream(state: StreamState): void {
    if (state.queued || this.#closed) return;
    if (!this.#sendable(state)) return;
    state.queued = true;
    this.#sendRing.push(state);
  }

  /** 从轮转队列摘掉一个流（幂等）。 */
  #dequeueStream(state: StreamState): void {
    if (!state.queued) return;
    state.queued = false;
    const index = this.#sendRing.indexOf(state);
    if (index >= 0) this.#sendRing.splice(index, 1);
  }

  /**
   * 推进一个发送 tick（微任务：当前任务结束后立刻跑；没有数据时一个定时器都不挂）。
   *
   * 只有微任务里才真正 post DATA，所以控制帧总是插在两个 tick 之间。
   */
  #requestTick(): void {
    if (this.#closed || this.#ticking || this.#tickQueued) return;
    if (this.#sendRing.length === 0) return;
    this.#tickQueued = true;
    queueMicrotask(() => {
      if (!this.#tickQueued) return;
      this.#tickQueued = false;
      if (this.#closed) return;
      this.#runTick();
      // 这个 tick 没发完（还有能发的数据）就继续下一 tick。
      this.#requestTick();
    });
  }

  /**
   * 一个发送 tick：按流轮转、每流每轮最多一帧，全连接最多 `MUX_DATA_QUANTUM` 字节。
   *
   * 写回调只在字节真正 post 之后触发，Node 的 writable 背压语义因此保持不变。
   */
  #runTick(): void {
    this.#ticking = true;
    try {
      let budget = MUX_DATA_QUANTUM;
      // 把 tick 预算均分给当前排队的流：单流不能吃掉整个 tick（轮转 + 每流一帧）。
      const active = Math.max(1, this.#sendRing.length);
      const perFrame = Math.max(1, Math.ceil(MUX_DATA_QUANTUM / active));
      let guard = 0;
      while (budget > 0 && this.#sendRing.length > 0 && !this.#closed) {
        if ((guard += 1) > 1 << 16) break;
        const state = this.#sendRing.shift()!;
        state.queued = false;
        const head = state.queue[0];
        if (head === undefined) continue;
        if (head.type === "frame") {
          // 终止帧不占窗口/预算，但不能越过同流还没 post 的 DATA。
          state.queue.shift();
          this.#postNow(head.frame);
          this.#enqueueStream(state);
          continue;
        }
        if (state.closed) {
          state.queue.shift();
          head.callback?.(
            transportError("EPIPE", "the mux stream is closed", { syscall: "write" }),
          );
          this.#enqueueStream(state);
          continue;
        }
        const available = state.sendWindow - state.upstreamInFlight;
        if (available <= 0) {
          // 发送窗口打满：离开轮转队列，收到 CREDIT 时 `#onCredit` 再放回来。
          continue;
        }
        const remaining = head.data.byteLength - head.offset;
        if (remaining <= 0) {
          state.queue.shift();
          head.callback?.(null);
          this.#enqueueStream(state);
          continue;
        }
        const send = Math.min(available, remaining, perFrame, budget);
        this.#postNow(
          encodeMuxFrame(
            state.id,
            MUX_DATA,
            0,
            head.data.subarray(head.offset, head.offset + send),
          ),
        );
        head.offset += send;
        state.upstreamInFlight += send;
        budget -= send;
        if (head.offset >= head.data.byteLength) {
          state.queue.shift();
          head.callback?.(null);
        }
        this.#enqueueStream(state);
      }
    } finally {
      this.#ticking = false;
    }
  }

  /** `destroy` 前把排队未发的 FIN 补发：CLOSE 是 RST 语义，不能把优雅半关闭吞成重置。 */
  #postPendingFin(state: StreamState): void {
    for (const item of state.queue) {
      // 前面还有 DATA 就不许抢跑：FIN 只能跟在同流所有字节之后。
      if (item.type === "data") return;
      if (item.frame[4] === MUX_FIN) {
        state.queue.splice(state.queue.indexOf(item), 1);
        this.#postNow(item.frame);
        return;
      }
    }
  }

  #onMessage(data: unknown): void {
    // 非二进制消息：宿主（VM Worker）的带内通知。capd 会在"最后一个 LISTEN_CLOSE +
    // 没有活动流"时主动断开 mux vsock，VM 用 `{type:"mux-error"}` 把这件事传过来；
    // 不处理的话 pending 的 connect/listen 只能等各自的 5 s 超时。
    const notice =
      data !== null && typeof data === "object" && (data as { type?: unknown }).type === "mux-error"
        ? (data as { code?: unknown; message?: unknown })
        : null;
    if (notice !== null) {
      this.#failAll(
        transportError(
          typeof notice.code === "string" && notice.code !== "" ? notice.code : "ECONNRESET",
          typeof notice.message === "string" && notice.message !== ""
            ? notice.message
            : "the mux data plane closed",
          { syscall: "connect" },
        ),
      );
      return;
    }
    const bytes = toBytesOrNull(data);
    if (bytes === null || bytes.byteLength === 0) return;
    try {
      this.#decoder.push(bytes);
    } catch (error) {
      this.#failAll(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    for (;;) {
      let frame: MuxFrame | null;
      try {
        frame = this.#decoder.next();
      } catch (error) {
        this.#failAll(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      if (frame === null) return;
      this.#dispatch(frame);
    }
  }

  #dispatch(frame: MuxFrame): void {
    switch (frame.kind) {
      case MUX_OPEN_OK:
        this.#onOpenOk(frame);
        return;
      case MUX_OPEN_ERR:
        this.#onOpenErr(frame);
        return;
      case MUX_LISTEN_OK:
        this.#onListenOk(frame);
        return;
      case MUX_LISTEN_ERR:
        this.#onListenErr(frame);
        return;
      case MUX_ACCEPT:
        this.#onAccept(frame);
        return;
      case MUX_DATA:
        this.#onData(frame);
        return;
      case MUX_CREDIT:
        this.#onCredit(frame);
        return;
      case MUX_FIN:
        this.#onFin(frame);
        return;
      case MUX_CLOSE:
        this.#onRemoteClose(frame);
        return;
      case MUX_ERROR:
        if (frame.stream === 0) {
          // 连接级错误（VM Worker 打不开 capd 的 mux 端口）：整条链路都失败。
          const detail = decodeErrorPayload(frame.payload);
          this.#failAll(transportError(detail.code, detail.message, { syscall: "connect" }));
          return;
        }
        this.#onRemoteError(frame);
        return;
      default:
        this.#log(`[net] mux: ignoring unknown frame type ${String(frame.kind)}`);
    }
  }

  #onOpenOk(frame: MuxFrame): void {
    const pending = this.#pending.get(frame.stream);
    const state = this.#streams.get(frame.stream);
    if (pending === undefined || state === undefined) {
      // 超时后迟到的 OPEN_OK：把流关掉，别让它悬着（没有流状态，无法排序，直接发）。
      this.#streams.delete(frame.stream);
      this.#post(encodeMuxFrame(frame.stream, MUX_CLOSE, 0, new Uint8Array(0)));
      return;
    }
    this.#pending.delete(frame.stream);
    globalThis.clearTimeout(pending.timer as number);
    state.open = true;
    const duplex = this.#createStreamDuplex(state);
    state.duplex = duplex;
    try {
      const info = JSON.parse(new TextDecoder().decode(frame.payload)) as {
        peer?: unknown;
        local?: unknown;
        window?: unknown;
      };
      // capd 在 OPEN_OK 里声明它的接收窗口：我们最多能抢跑这么多（仍不超过 MUX_SEND_WINDOW）。
      if (typeof info.window === "number" && info.window > 0) {
        state.sendWindow = Math.min(MUX_SEND_WINDOW, info.window);
      }
      const target = duplex as unknown as Record<string, unknown>;
      if (typeof info.peer === "string") {
        const [address, portText] = splitHostPort(info.peer);
        if (address !== null) target.remoteAddress = address;
        if (portText !== null) target.remotePort = portText;
      }
      if (typeof info.local === "string") {
        const [address, portText] = splitHostPort(info.local);
        if (address !== null) target.localAddress = address;
        if (portText !== null) target.localPort = portText;
      }
    } catch {
      /* 身份信息只是尽力补全 */
    }
    pending.resolve(duplex as unknown as NetStream);
  }

  #onOpenErr(frame: MuxFrame): void {
    const pending = this.#pending.get(frame.stream);
    if (pending === undefined) {
      // 超时之后迟到的 OPEN_ERR：`connect` 的超时分支只清 `#pending`，流状态还留着。
      // 不在这里清掉就是每条超时的 OPEN 泄漏一个 `StreamState`（`#streams` 只由
      // OPEN_OK/OPEN_ERR/远端关闭/`#failAll` 删除）。
      this.#streams.delete(frame.stream);
      return;
    }
    this.#pending.delete(frame.stream);
    globalThis.clearTimeout(pending.timer as number);
    this.#streams.delete(frame.stream);
    const detail = decodeErrorPayload(frame.payload);
    pending.reject(
      transportError(detail.code, detail.message, {
        host: pending.host,
        port: pending.port,
        syscall: "connect",
      }),
    );
  }

  /** `LISTEN_OK`：记下这个 listener，把可用的句柄交给调用方。 */
  #onListenOk(frame: MuxFrame): void {
    const pending = this.#pendingListen.get(frame.stream);
    if (pending === undefined) return;
    this.#pendingListen.delete(frame.stream);
    globalThis.clearTimeout(pending.timer as number);
    let listenerId = 0;
    let port = 0;
    try {
      const info = JSON.parse(new TextDecoder().decode(frame.payload)) as {
        listener?: unknown;
        port?: unknown;
      };
      if (typeof info.listener === "number") listenerId = info.listener;
      if (typeof info.port === "number") port = info.port;
    } catch {
      /* 字段缺失按 0 处理，下面判定 */
    }
    if (listenerId <= 0) {
      pending.reject(
        transportError("EIO", "mux LISTEN_OK carries no listener id", { syscall: "listen" }),
      );
      return;
    }
    const state: ListenerState = {
      id: listenerId,
      port,
      queue: [],
      waiters: [],
      closed: false,
    };
    this.#listeners.set(listenerId, state);
    pending.resolve({
      id: state.id,
      port: state.port,
      accept: (options) => this.#accept(state, options?.signal),
      close: () => {
        this.#closeListener(state);
      },
    });
  }

  #onListenErr(frame: MuxFrame): void {
    const pending = this.#pendingListen.get(frame.stream);
    if (pending === undefined) return;
    this.#pendingListen.delete(frame.stream);
    globalThis.clearTimeout(pending.timer as number);
    const detail = decodeErrorPayload(frame.payload);
    pending.reject(transportError(detail.code, detail.message, { syscall: "listen" }));
  }

  /**
   * `ACCEPT`：capd 替我们 accept 了一条 guest 连接，作为服务端发起的流交过来。
   *
   * 先回 `ACCEPT_OK`（带上我们的接收窗口）capd 才会开始读 guest socket；然后再把流交给
   * 正在 `accept()` 的调用方（没有就排队，超过上限关掉最老的）。
   */
  #onAccept(frame: MuxFrame): void {
    let listenerId = 0;
    let peer = "";
    let local = "";
    let window = this.#window;
    try {
      const info = JSON.parse(new TextDecoder().decode(frame.payload)) as Record<string, unknown>;
      if (typeof info.listener === "number") listenerId = info.listener;
      if (typeof info.peer === "string") peer = info.peer;
      if (typeof info.local === "string") local = info.local;
      if (typeof info.window === "number" && info.window > 0) window = info.window;
    } catch {
      /* 解析失败按未知 listener 处理：直接关掉这条流 */
    }
    const listener = this.#listeners.get(listenerId);
    if (listener === undefined || listener.closed) {
      this.#post(encodeMuxFrame(frame.stream, MUX_CLOSE, 0, new Uint8Array(0)));
      return;
    }
    const state: StreamState = {
      id: frame.stream,
      duplex: null,
      // 对端声明的接收窗口决定我们最多能抢跑多少；再大也不超过 MUX_SEND_WINDOW。
      sendWindow: Math.min(MUX_SEND_WINDOW, window),
      upstreamInFlight: 0,
      downstreamInFlight: 0,
      downstreamUncredited: 0,
      queue: [],
      queued: false,
      open: true,
      closed: false,
    };
    this.#streams.set(frame.stream, state);
    const duplex = this.#createStreamDuplex(state);
    state.duplex = duplex;
    const target = duplex as unknown as Record<string, unknown>;
    const [peerHost, peerPort] = splitHostPort(peer);
    if (peerHost !== null) target.remoteAddress = peerHost;
    if (peerPort !== null) target.remotePort = peerPort;
    const [localHost, localPort] = splitHostPort(local);
    if (localHost !== null) target.localAddress = localHost;
    if (localPort !== null) target.localPort = localPort;
    const credit = new Uint8Array(4);
    new DataView(credit.buffer).setUint32(0, this.#window, true);
    this.#post(encodeMuxFrame(frame.stream, MUX_ACCEPT_OK, 0, credit));

    const stream = duplex as unknown as NetStream;
    const waiter = listener.waiters.shift();
    if (waiter === undefined) {
      listener.queue.push(stream);
      while (listener.queue.length > MAX_ACCEPT_BACKLOG) listener.queue.shift()?.destroy();
      return;
    }
    if (waiter.onAbort !== undefined) waiter.signal?.removeEventListener("abort", waiter.onAbort);
    waiter.resolve(stream);
  }

  #accept(listener: ListenerState, signal?: AbortSignal): Promise<NetStream | null> {
    if (listener.closed) return Promise.resolve(null);
    if (signal?.aborted === true) return Promise.resolve(null);
    const queued = listener.queue.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    return new Promise<NetStream | null>((resolve) => {
      const waiter: ListenerWaiter = {
        resolve,
        ...(signal === undefined ? {} : { signal }),
      };
      if (signal !== undefined) {
        const onAbort = (): void => {
          const index = listener.waiters.indexOf(waiter);
          if (index >= 0) listener.waiters.splice(index, 1);
          resolve(null);
        };
        waiter.onAbort = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }
      listener.waiters.push(waiter);
    });
  }

  #closeListener(listener: ListenerState): void {
    if (listener.closed) return;
    listener.closed = true;
    this.#listeners.delete(listener.id);
    if (!this.#closed) {
      const body = new TextEncoder().encode(JSON.stringify({ listener: listener.id }));
      this.#post(encodeMuxFrame(listener.id, MUX_LISTEN_CLOSE, 0, body));
    }
    for (const waiter of listener.waiters.splice(0)) {
      if (waiter.onAbort !== undefined) waiter.signal?.removeEventListener("abort", waiter.onAbort);
      waiter.resolve(null);
    }
    for (const queued of listener.queue.splice(0)) queued.destroy();
  }

  #onData(frame: MuxFrame): void {
    const state = this.#streams.get(frame.stream);
    const duplex = state?.duplex;
    if (state === undefined || duplex === null || duplex === undefined) return;
    if (frame.payload.byteLength === 0) return;
    state.downstreamInFlight += frame.payload.byteLength;
    state.downstreamUncredited += frame.payload.byteLength;
    const accepted = duplex.push(frame.payload);
    if (accepted && duplex.readableFlowing !== false) this.#flushCredit(state);
  }

  #onCredit(frame: MuxFrame): void {
    const state = this.#streams.get(frame.stream);
    if (state === undefined) return;
    const bytes =
      frame.payload.byteLength >= 4
        ? new DataView(frame.payload.buffer, frame.payload.byteOffset).getUint32(0, true)
        : 0;
    state.upstreamInFlight = Math.max(0, state.upstreamInFlight - bytes);
    this.#pumpWrites(state);
  }

  /**
   * 调度入口：把流放回连接级轮转队列，真正 post 由 `#runTick` 决定。
   *
   * 控制帧不在这个队列里，所以最多排在一个 tick（≤ `MUX_DATA_QUANTUM`）已经 post 的 DATA
   * 后面；写回调仍在字节真正 post 之后触发，Node 的 writable 背压语义不变。
   */
  #pumpWrites(state: StreamState): void {
    if (this.#closed || state.closed) return;
    this.#enqueueStream(state);
    this.#requestTick();
  }

  /** 流关闭时把还没发出去的写失败掉：不能让调用方永远等 callback。 */
  #failQueuedWrites(state: StreamState, error: Error): void {
    const queued = state.queue.splice(0);
    for (const entry of queued) {
      if (entry.type === "data") entry.callback?.(error);
    }
    this.#dequeueStream(state);
  }

  #onFin(frame: MuxFrame): void {
    const state = this.#streams.get(frame.stream);
    if (state === undefined) return;
    state.duplex?.push(null);
  }

  #onRemoteClose(frame: MuxFrame): void {
    const state = this.#streams.get(frame.stream);
    if (state === undefined) return;
    this.#streams.delete(frame.stream);
    state.closed = true;
    this.#failQueuedWrites(
      state,
      transportError("ECONNRESET", "the mux stream was closed", { syscall: "write" }),
    );
    state.duplex?.destroy();
  }

  #onRemoteError(frame: MuxFrame): void {
    const state = this.#streams.get(frame.stream);
    if (state === undefined) return;
    this.#streams.delete(frame.stream);
    state.closed = true;
    const detail = decodeErrorPayload(frame.payload);
    const error = transportError(detail.code, detail.message, { syscall: "read" });
    this.#failQueuedWrites(state, error);
    state.duplex?.destroy(error);
  }

  #createStreamDuplex(state: StreamState): MuxStream {
    const duplex = this.#createStream({
      read: (): void => {
        this.#flushCredit(state);
      },
      write: (
        chunk: Uint8Array,
        _encoding: string,
        callback: (error?: Error | null) => void,
      ): void => {
        if (state.closed) {
          callback(transportError("EPIPE", "the mux stream is closed", { syscall: "write" }));
          return;
        }
        const bytes = toBytesOrNull(chunk);
        if (bytes === null) {
          callback(transportError("EINVAL", "mux write payload is not bytes"));
          return;
        }
        // 复制成独立 buffer：Node 的 Buffer 常是内存池视图，transfer `buffer` 会带上池里的字节。
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        state.queue.push({ type: "data", data: copy, offset: 0, callback });
        this.#pumpWrites(state);
      },
      final: (callback: (error?: Error | null) => void): void => {
        if (!state.closed) {
          // FIN 也走调度队列：它不能越过同流还没 post 的 DATA。
          this.#post(encodeMuxFrame(state.id, MUX_FIN, 1, new Uint8Array(0)));
        }
        callback(null);
      },
      destroy: (error: Error | null, callback: (error: Error | null) => void): void => {
        if (!state.closed) {
          state.closed = true;
          // 排队未发的 FIN 先补发，再失败剩余写并排 CLOSE（CLOSE 是 RST，不能吞半关闭）。
          this.#postPendingFin(state);
          this.#failQueuedWrites(
            state,
            transportError("EPIPE", "the mux stream was destroyed", { syscall: "write" }),
          );
          // 先入队再删状态：`#post` 靠 `#streams` 判断这条流还能不能排序。
          this.#post(encodeMuxFrame(state.id, MUX_CLOSE, 0, new Uint8Array(0)));
          this.#streams.delete(state.id);
        }
        // 把 `destroy(error)` 的错误交回给 Node：`MuxConnection` 在远端 RST 时用它把
        // ECONNRESET 变成流上的 'error'（`tcp_wrap` 只从 data/end/error 推进状态；
        // 吞掉错误会让 socket 永远挂着）。
        callback(error);
      },
    });
    // 远端错误可能落在一条还没有消费方的流上（accept 队列里的连接、调用方刚 destroy 的流）：
    // 没有 'error' 监听者时 Node 会把事件变成 uncaughtException。这里挂一个空监听兜底；
    // 真正的消费方（`tcp_wrap` / 预览连接池）自己还会挂监听，照常收到同一个事件。
    const emitter = duplex as unknown as {
      on?: (event: string, listener: (error: Error) => void) => unknown;
    };
    if (typeof emitter.on === "function") emitter.on("error", () => {});
    return duplex;
  }

  #flushCredit(state: StreamState): void {
    if (state.downstreamUncredited <= 0) return;
    const bytes = state.downstreamUncredited;
    state.downstreamUncredited = 0;
    state.downstreamInFlight = Math.max(0, state.downstreamInFlight - bytes);
    const payload = new Uint8Array(4);
    new DataView(payload.buffer).setUint32(0, bytes, true);
    this.#post(encodeMuxFrame(state.id, MUX_CREDIT, 0, payload));
  }

  #failAll(error: Error): void {
    this.#log(`[net] mux: protocol failure: ${error.message}`);
    for (const pending of this.#pending.values()) {
      globalThis.clearTimeout(pending.timer as number);
      pending.reject(error);
    }
    this.#pending.clear();
    for (const pending of this.#pendingListen.values()) {
      globalThis.clearTimeout(pending.timer as number);
      pending.reject(error);
    }
    this.#pendingListen.clear();
    for (const listener of [...this.#listeners.values()]) this.#closeListener(listener);
    this.#listeners.clear();
    for (const state of this.#streams.values()) {
      state.closed = true;
      this.#failQueuedWrites(state, error);
      state.duplex?.destroy(error);
    }
    this.#streams.clear();
    this.#sendRing.length = 0;
    this.#tickQueued = false;
    this.#closed = true;
    this.#port.onmessage = null;
    this.#port.close?.();
  }
}

function decodeErrorPayload(payload: Uint8Array): {
  code: TransportError["code"];
  message: string;
} {
  try {
    const value = JSON.parse(new TextDecoder().decode(payload)) as {
      code?: unknown;
      message?: unknown;
    };
    return {
      code: typeof value.code === "string" && value.code !== "" ? value.code : "EIO",
      message:
        typeof value.message === "string" && value.message !== ""
          ? value.message
          : "mux stream error",
    };
  } catch {
    return { code: "EIO", message: "mux stream error" };
  }
}

function splitHostPort(value: string): [string | null, number | null] {
  const index = value.lastIndexOf(":");
  if (index <= 0) return [null, null];
  const port = Number(value.slice(index + 1));
  return [value.slice(0, index), Number.isInteger(port) && port >= 0 ? port : null];
}
