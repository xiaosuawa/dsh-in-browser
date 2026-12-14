/**
 * `NetTransport` 的 guest 桥：控制面是 capd capability 帧（`tcp-*` op + 标量 params），数据面
 * 是 capd 的 `--net-port`（**一个 socket 一条 vsock 连接**，见 `guest-wire.ts`）。
 *
 * `requestSync` 仍然必须有：libuv 的 bind/listen 是同步语义，拿不到真实端口或 EADDRINUSE
 * 不能假装成功；数据面的 `listen` 只是把端口登记给 VM Worker，accept 到的连接由它推回来。
 */

import { TransportError, isTransportError, transportError } from "./transport.ts";
import type {
  GuestNetControlIn,
  GuestNetControlOut,
  GuestPortIn,
  GuestPortLike,
  GuestPortOut,
} from "./guest-wire.ts";
import type {
  GuestDuplex,
  GuestDuplexHandlers,
  NetConnectOptions,
  NetErrorCode,
  NetStream,
  NetTransport,
} from "./transport.ts";

// 控制面

/** capd 控制面的一个请求（op + query/JSON body；host 适配层负责变成 capability 帧）。 */
export interface CapdControlRequest {
  readonly method: "GET" | "POST";
  /** 例如 `"/tcp-listen"`。 */
  readonly path: string;
  readonly query?: Readonly<Record<string, string | number>>;
  readonly body?: Readonly<Record<string, unknown>>;
}

/** capd 控制面的响应：非 2xx 或带 `x-dsh-cap-error` 头表示失败，body 为 `{code,message}`。 */
export interface CapdControlResponse {
  readonly status: number;
  /** 头名大小写不敏感（实现里统一小写键比较）。 */
  readonly headers?: Readonly<Record<string, string>>;
  /** 已解析的 JSON body（204 时没有）。 */
  readonly body?: unknown;
}

/**
 * 控制面通道。`request` 必须给；`requestSync` 可选 —— 有它才支持 `listen`。
 *
 * 实现方通常是宿主适配器（VM Worker 的 capability 帧、DSH Worker 的 Broker SAB lane）；
 * 单测里是内存 mock（`test/net-capd-mock.mjs`）。
 */
export interface CapdControlPlane {
  request(request: CapdControlRequest): Promise<CapdControlResponse> | CapdControlResponse;
  requestSync?(request: CapdControlRequest): CapdControlResponse;
}

// 数据面

// 结果形状（capd 契约里的 JSON）

/** `/tcp-listen` 的监听句柄（供 `tcp_wrap` 的 Server 模式持有）。 */
export interface CapdListener {
  /** capd 的 listener id（不透明数字）。 */
  readonly id: unknown;
  /** 真实绑定端口（`port:0` 时是 guest 内核分配的端口）。 */
  readonly port: number;
  /** 真实绑定地址（guest loopback，通常是 `127.0.0.1`）。 */
  readonly address: string;
  /** 被 unlisten / capd 侧关闭后为 true；`accept` 返回 null 即调用方停止循环。 */
  readonly closed: boolean;
}

/** capd `/tcp-stats` 的形状（字段可能随 capd 演进，透传给诊断即可）。 */
export interface CapdTcpStats {
  readonly listeners?: number;
  readonly liveConnections?: number;
  readonly stats?: Readonly<Record<string, number>>;
  readonly [key: string]: unknown;
}

/** transport 自己的诊断计数（供单测或调试读取；与 capd 的 `/tcp-stats` 无关）。 */
export interface CapdTransportStats {
  connects: number;
  connectFailures: number;
  accepts: number;
  acceptFailures: number;
  listeners: number;
  liveStreams: number;
}

// 选项

export interface CapdTransportOptions {
  readonly control: CapdControlPlane;
  /**
   * 数据面控制端口（capd `--net-port`）：一个运行时一条，承载 `connect`/`listen`/`unlisten`
   * 与入站通知。**必填**：没有它就没有 guest TCP。
   */
  readonly openNet: () => GuestPortLike;
  /** 为一条新连接建一对端口（宿主注入：`MessageChannel` 是宿主环境的东西）。 */
  readonly createChannel: () => { readonly port: GuestPortLike; readonly other: GuestPortLike };
  /** 连接的 Duplex 构造器（宿主 `node:stream` 的 Duplex）。 */
  readonly createDuplex: (handlers: GuestDuplexHandlers) => GuestDuplex;
  /** 建连超时（默认 5000，capd 侧 TCP connect 上限 10000）。 */
  readonly connectTimeoutMs?: number;
  /** 宿主 DNS；guest 桥没有 DNS，默认只认 IP 字面量/localhost。 */
  readonly resolveHost?: (host: string) => Promise<string[]>;
  readonly log?: (message: string) => void;
}

/** `createCapdTransport` 的返回值：NetTransport + guest 监听侧能力。 */
export interface CapdTransport extends NetTransport {
  readonly stats: CapdTransportStats;
  /** 同步 bind/listen（libuv 语义）；随后把端口登记给数据面，由它推回入站连接。 */
  listen(options: { host?: string; port: number; backlog?: number }): CapdListener;
  /**
   * 接受一条 guest 连进来的连接。
   * - 返回 `NetStream`：已接上的数据流；
   * - 返回 `null`：listener 已关闭（看 `listener.closed`）。
   */
  accept(listener: CapdListener, options?: { signal?: AbortSignal }): Promise<NetStream | null>;
  unlisten(listener: CapdListener): void;
  tcpStats(): Promise<CapdTcpStats | null>;
}

// 错误映射

/**
 * capd 错误码 → `NetErrorCode`。
 *
 * capd 的错误码本来就是 Node 风格的 errno 名；未知码按 HTTP 状态归类：
 * 5xx = capd 桥本身不可用（ENODEV），其它 = 参数问题（EINVAL）。保留原文 message，
 * 不吞掉 capd 给出的原因。
 */
const PASS_THROUGH_CODES: ReadonlySet<string> = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EADDRINUSE",
  "EADDRNOTAVAIL",
  "ENOBUFS",
  "EMFILE",
  "ENFILE",
  "ENODEV",
  "ENOENT",
  "ENOTCONN",
  "ENOTSUP",
  "EINVAL",
  "EACCES",
  "EPIPE",
  "EBUSY",
]);

const ROUTE_HINT = "capd tcp bridge";

function mapCapdCode(code: unknown, status: number): NetErrorCode {
  if (typeof code === "string" && PASS_THROUGH_CODES.has(code)) return code;
  return status >= 500 ? "ENODEV" : "EINVAL";
}

function bodyAsObject(body: unknown): Record<string, unknown> | null {
  if (body === null || body === undefined) return null;
  if (typeof body === "object") return body as Record<string, unknown>;
  if (typeof body === "string") {
    try {
      const parsed: unknown = JSON.parse(body);
      if (parsed !== null && typeof parsed === "object") return parsed as Record<string, unknown>;
    } catch {
      /* 非 JSON body：交给调用方当 message 用 */
    }
    return { message: body };
  }
  return null;
}

function headerValue(headers: CapdControlResponse["headers"], name: string): string | undefined {
  if (headers === undefined) return undefined;
  const target = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === target) return headers[key];
  }
  return undefined;
}

/** 把 capd 的错误响应变成 `TransportError`（code 已按 Node errno 名归一）。 */
function capdResponseError(
  request: CapdControlRequest,
  response: CapdControlResponse,
  details: { host?: string; port?: number; syscall?: string },
): TransportError | null {
  const isError =
    response.status >= 400 ||
    headerValue(response.headers, "x-dsh-cap-error") !== undefined ||
    headerValue(response.headers, "x-dsh-cap-error-code") !== undefined;
  if (!isError) return null;
  const body = bodyAsObject(response.body);
  const rawCode =
    (typeof body?.code === "string" ? body.code : undefined) ??
    headerValue(response.headers, "x-dsh-cap-error-code");
  const code = mapCapdCode(rawCode, response.status);
  const rawMessage =
    (typeof body?.message === "string" ? body.message : undefined) ??
    (typeof body?.error === "string" ? body.error : undefined) ??
    `HTTP ${String(response.status)}`;
  const prefix = rawCode !== undefined && rawCode !== code ? `capd ${rawCode}: ` : "";
  return transportError(
    code,
    `${ROUTE_HINT}: ${request.path} failed: ${prefix}${rawMessage}`,
    details,
  );
}

/** 控制面请求本身抛错（宿主断开/JSON 坏）→ 可读的 TransportError。 */
function controlRequestFailure(request: CapdControlRequest, error: unknown): TransportError {
  if (isTransportError(error)) return error;
  const message = error instanceof Error ? error.message : String(error);
  const code: unknown = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && PASS_THROUGH_CODES.has(code)) {
    return transportError(
      code,
      `${ROUTE_HINT}: control request failed (${request.path}): ${message}`,
      {
        syscall: "connect",
      },
    );
  }
  return transportError(
    "ENODEV",
    `${ROUTE_HINT}: control plane unavailable (${request.path} request failed): ${message}; ` +
      "next: check the capd vsock control channel and the guest data plane in the VM Worker",
    { syscall: "connect" },
  );
}

// 地址归一

function stripBrackets(host: string): string {
  if (host.startsWith("[") && host.endsWith("]")) return host.slice(1, -1);
  return host;
}

function isIPv4Literal(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  for (const part of parts) {
    if (!/^\d{1,3}$/u.test(part)) return false;
    if (Number(part) > 255) return false;
  }
  return true;
}

/**
 * 监听地址校验：capd 自己会 bind `0.0.0.0`/`localhost`/IPv4 字面量（`Params::host`），
 * 所以**不改写**地址，只拒绝非 loopback 与 IPv6（capd 桥只做 IPv4）。
 * 返回 `undefined` 表示交给 capd 的默认值（127.0.0.1）。
 */
function normalizeListenHost(host: string | undefined, port: number): string | undefined {
  const lowered = host === undefined ? "" : stripBrackets(host.toLowerCase());
  if (
    lowered === "" ||
    lowered === "0.0.0.0" ||
    lowered === "localhost" ||
    lowered === "localhost."
  ) {
    return host === undefined || host === "" ? undefined : host;
  }
  if (isIPv4Literal(lowered)) {
    if (lowered.startsWith("127.")) return lowered;
    throw transportError(
      "EADDRNOTAVAIL",
      `${ROUTE_HINT}: cannot listen on ${lowered}:${String(port)}; only guest loopback is allowed` +
        " (non-loopback listeners would need guest-side port mapping)",
      { host: lowered, port, syscall: "listen" },
    );
  }
  if (lowered === "::" || lowered === "::1" || lowered === "0:0:0:0:0:0:0:1") {
    throw transportError(
      "ENOTSUP",
      `${ROUTE_HINT}: IPv6 listen (${lowered}) is not supported; the guest bridge binds IPv4 loopback only,` +
        " and net.Server falls back to 0.0.0.0 when IPv6 fails",
      { host: lowered, port, syscall: "listen" },
    );
  }
  throw transportError(
    "EADDRNOTAVAIL",
    `${ROUTE_HINT}: cannot listen on non-loopback address ${lowered}:${String(port)}`,
    { host: lowered, port, syscall: "listen" },
  );
}

// createCapdTransport

function requireBody(
  response: CapdControlResponse,
  request: CapdControlRequest,
): Record<string, unknown> {
  const body = bodyAsObject(response.body);
  if (body === null) {
    throw transportError(
      "ENODEV",
      `${ROUTE_HINT}: control response has no JSON body (${request.path}, HTTP ${String(response.status)})`,
      { syscall: request.path.includes("listen") ? "listen" : "connect" },
    );
  }
  return body;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function responseOrThrow(response: CapdControlResponse, request: CapdControlRequest): void {
  const failure = capdResponseError(request, response, {});
  if (failure !== null) throw failure;
}

interface ListenerState {
  closed: boolean;
}

export function createCapdTransport(options: CapdTransportOptions): CapdTransport {
  if (options === null || typeof options !== "object") {
    throw new TypeError("createCapdTransport(options): an object is required");
  }
  const control = options.control;
  if (control === null || typeof control !== "object" || typeof control.request !== "function") {
    throw new TypeError("createCapdTransport: control must be { request, requestSync? }");
  }
  if (typeof options.openNet !== "function" || typeof options.createDuplex !== "function") {
    throw new TypeError(
      "createCapdTransport: openNet, createChannel and createDuplex are required (the vsock data plane is the only data plane)",
    );
  }
  const log = options.log ?? ((): void => {});
  const connectTimeoutMs = options.connectTimeoutMs ?? 5_000;
  // 域名交给 guest 的 getaddrinfo（capd `/dns-resolve`）：unkernel 的解析器返回
  // 198.18/15 的占位地址，connect 时由 guest 内核换成真实目标。字面量/localhost 直接回。
  const resolveHost =
    options.resolveHost ??
    (async (host: string): Promise<string[]> => {
      const lowered = stripBrackets(host.toLowerCase());
      if (lowered === "localhost" || lowered === "localhost.") return ["127.0.0.1"];
      if (isIPv4Literal(lowered)) return [lowered];
      if (lowered === "::1" || lowered === "0:0:0:0:0:0:0:1") return ["::1"];
      const request: CapdControlRequest = {
        method: "POST",
        path: "/dns-resolve",
        body: { host },
      };
      let response: CapdControlResponse;
      try {
        response = await control.request(request);
      } catch (error) {
        throw controlRequestFailure(request, error);
      }
      const failure = capdResponseError(request, response, { host, syscall: "lookup" });
      if (failure !== null) throw failure;
      const body = requireBody(response, request);
      const addresses = Array.isArray(body.addresses)
        ? body.addresses.filter((value): value is string => typeof value === "string")
        : [];
      if (addresses.length === 0) {
        throw transportError(
          "ENOTFOUND",
          `${ROUTE_HINT}: /dns-resolve returned no address for ${host}`,
          { host, syscall: "lookup" },
        );
      }
      return addresses;
    });

  const stats: CapdTransportStats = {
    connects: 0,
    connectFailures: 0,
    accepts: 0,
    acceptFailures: 0,
    listeners: 0,
    liveStreams: 0,
  };
  const liveStreams = new Set<NetStream>();
  const listenerStates = new Map<CapdListener, ListenerState>();
  let closed = false;

  const closedError = (syscall: string): TransportError =>
    transportError("ERR_TRANSPORT_CLOSED", "CapdTransport is closed (unusable after close())", {
      syscall,
    });

  const track = (stream: NetStream): void => {
    liveStreams.add(stream);
    stats.liveStreams = liveStreams.size;
    stream.on("close", () => {
      liveStreams.delete(stream);
      stats.liveStreams = liveStreams.size;
    });
  };

  const destroyQuietly = (stream: NetStream | null | undefined): void => {
    try {
      stream?.destroy();
    } catch {
      /* 清理路径上的异常不能让关闭流程半途而废 */
    }
  };

  // 数据面：**一个 socket 一条 vsock 连接**（VM Worker 侧见 `packages/runtime/src/guest-net.ts`）。
  //
  // 控制端口一个运行时一条，只承载 `connect`/`listen`/`unlisten` 与入站通知；每条连接另有
  // 自己的 MessagePort（随 `connect` 消息 transfer），所以一条卡住的大流量不会拖住别的连接，
  // 也没有需要保活/重连的共享资源。
  const net = options.openNet();
  let nextRequestId = 1;

  interface PendingConnect {
    readonly resolve: () => void;
    readonly reject: (error: TransportError) => void;
    readonly timer: ReturnType<typeof setTimeout>;
    readonly port: GuestPortLike;
  }
  const pendingConnects = new Map<number, PendingConnect>();
  /** 已 listen 的端口 → 已到达、等 `accept()` 取走的入站连接。 */
  const inboundQueue = new Map<number, NetStream[]>();
  /** 已 listen 的端口 → 正在等 `accept()` 的调用方。 */
  const inboundWaiters = new Map<number, Array<(stream: NetStream | null) => void>>();

  /** 一条连接的 MessagePort ↔ 真 Duplex（`node:stream` 的构造器由宿主注入）。 */
  const streamFromPort = (port: GuestPortLike): NetStream => {
    let pendingWrite: ((error?: Error | null) => void) | null = null;
    const stream = options.createDuplex({
      read(): void {
        port.postMessage({ k: "pull" } satisfies GuestPortIn);
      },
      write(chunk, _encoding, callback): void {
        pendingWrite = callback;
        const copy = new Uint8Array(chunk);
        port.postMessage({ k: "write", bytes: copy.buffer } satisfies GuestPortIn, [copy.buffer]);
      },
      final(callback): void {
        port.postMessage({ k: "end" } satisfies GuestPortIn);
        callback();
      },
      destroy(error, callback): void {
        try {
          port.postMessage({ k: "close" } satisfies GuestPortIn);
        } catch {
          // 端口已经关了。
        }
        try {
          port.close?.();
        } catch {
          // 已经关了。
        }
        callback(error ?? null);
      },
    });
    port.onmessage = (event): void => {
      const message = event.data as GuestPortOut;
      switch (message.k) {
        case "data":
          stream.push(new Uint8Array(message.bytes));
          return;
        case "done":
          stream.push(null);
          return;
        case "written": {
          const callback = pendingWrite;
          pendingWrite = null;
          callback?.();
          return;
        }
        case "error":
          stream.destroy(new Error(`${ROUTE_HINT}: ${message.message}`));
          return;
      }
    };
    // 这条 Duplex 在交给 TCPHandle（`tcp-wrap` 的 `#attachStream`）之前没有任何 `error`
    // 监听器。数据面是推送式的：入站连接还排在 `inboundQueue` 里没被 accept、或出站连接刚
    // 解析完还没 attach 时，对端 RST 就会走到上面那个 `destroy(error)`——没有监听器的
    // `error` 事件会变成 uncaughtException，把整个 Node runtime（浏览器里就是 DSH 进程）
    // 打掉。这里挂一个只负责消费的监听器兜住这个窗口；attach 之后 TCPHandle 自己的监听器
    // 照常收到同一个错误，`net.Socket` 的语义不变（无 error 的 `destroy()` 不发 `error`，
    // 已销毁的流再 `destroy()` 也不会重复发，所以这个兜底不会多出事件）。
    stream.on("error", () => {});
    return stream;
  };

  /** 把一条入站连接交给等着的 `accept()`，没人等就排队。 */
  const deliverInbound = (port: number, stream: NetStream): void => {
    const waiters = inboundWaiters.get(port);
    const waiter = waiters?.shift();
    if (waiter !== undefined) {
      waiter(stream);
      return;
    }
    const queue = inboundQueue.get(port) ?? [];
    queue.push(stream);
    inboundQueue.set(port, queue);
  };

  net.onmessage = (event): void => {
    const message = event.data as GuestNetControlOut;
    switch (message.type) {
      case "connected": {
        const pending = pendingConnects.get(message.id);
        if (pending === undefined) return;
        pendingConnects.delete(message.id);
        clearTimeout(pending.timer);
        pending.resolve();
        return;
      }
      case "connect-error": {
        const pending = pendingConnects.get(message.id);
        if (pending === undefined) return;
        pendingConnects.delete(message.id);
        clearTimeout(pending.timer);
        try {
          pending.port.close?.();
        } catch {
          // 已经关了。
        }
        pending.reject(
          transportError(
            message.code === "" ? "EIO" : message.code,
            `${ROUTE_HINT}: ${message.message}`,
          ),
        );
        return;
      }
      case "accept": {
        const stream = streamFromPort(message.port);
        stats.accepts += 1;
        track(stream);
        deliverInbound(message.localPort, stream);
        return;
      }
      case "error":
        log(`${ROUTE_HINT}: ${message.message}`);
        return;
    }
  };

  const transport: CapdTransport = {
    stats,

    async connect(
      host: string,
      port: number,
      connectOptions: NetConnectOptions = {},
    ): Promise<NetStream> {
      if (closed) throw closedError("connect");
      if (typeof host !== "string" || host.length === 0) {
        throw transportError("EINVAL", "net.connect: host must be a non-empty string", {
          port,
          syscall: "connect",
        });
      }
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        throw transportError(
          "EINVAL",
          `net.connect: port must be an integer in 0-65535, got ${String(port)}`,
          { host, syscall: "connect" },
        );
      }
      if (connectOptions.signal?.aborted === true) {
        throw transportError("ABORT_ERR", "net.connect was aborted", {
          host,
          port,
          syscall: "connect",
        });
      }
      stats.connects += 1;
      const id = nextRequestId++;
      const channel = options.createChannel();
      const outcome = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingConnects.delete(id);
          try {
            channel.port.close?.();
          } catch {
            // 已经关了。
          }
          reject(
            transportError(
              "ETIMEDOUT",
              `${ROUTE_HINT}: net.connect(${host}:${String(port)}) did not answer within ${String(connectTimeoutMs)} ms`,
              { host, port, syscall: "connect" },
            ),
          );
        }, connectTimeoutMs);
        pendingConnects.set(id, { resolve, reject, timer, port: channel.port });
      });
      net.postMessage(
        { type: "connect", id, host, port, channel: channel.other } satisfies GuestNetControlIn,
        [channel.other],
      );
      try {
        await outcome;
      } catch (error) {
        stats.connectFailures += 1;
        throw error;
      }
      const stream = streamFromPort(channel.port);
      track(stream);
      return stream;
    },

    async resolve(host: string): Promise<string[]> {
      if (closed) throw closedError("lookup");
      if (typeof host !== "string" || host.length === 0) {
        throw transportError("EINVAL", "dns lookup: host must be a non-empty string", {
          syscall: "lookup",
        });
      }
      return resolveHost(host);
    },

    async tcpStats(): Promise<CapdTcpStats | null> {
      if (closed) return null;
      const request: CapdControlRequest = { method: "GET", path: "/tcp-stats" };
      try {
        const response = await control.request(request);
        const failure = capdResponseError(request, response, {});
        if (failure !== null) {
          log(`${failure.message} (tcp-stats)`);
          return null;
        }
        return requireBody(response, request) as CapdTcpStats;
      } catch (error) {
        log(`${describeError(error)} (tcp-stats)`);
        return null;
      }
    },

    listen(listenOptions: { host?: string; port: number; backlog?: number }): CapdListener {
      if (closed) throw closedError("listen");
      const port = listenOptions.port ?? 0;
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        throw transportError(
          "EINVAL",
          `net.Server.listen: port must be an integer in 0-65535, got ${String(port)}`,
          { syscall: "listen" },
        );
      }
      const requestSync = control.requestSync;
      if (typeof requestSync !== "function") {
        throw transportError(
          "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM",
          "net.Server.listen requires the capd control plane sync channel (requestSync):" +
            " libuv bind/listen is synchronous and must return the real port or EADDRINUSE;" +
            " the host must forward /tcp-listen over the SAB sync lane",
          { syscall: "listen" },
        );
      }
      const host = normalizeListenHost(listenOptions.host, port);
      const request: CapdControlRequest = {
        method: "POST",
        path: "/tcp-listen",
        body: {
          ...(host === undefined ? {} : { host }),
          port,
          backlog: listenOptions.backlog ?? 128,
        },
      };
      let response: CapdControlResponse;
      try {
        response = requestSync(request);
      } catch (error) {
        throw controlRequestFailure(request, error);
      }
      const failure = capdResponseError(request, response, { host, port, syscall: "listen" });
      if (failure !== null) throw failure;
      const body = requireBody(response, request);
      const boundPort = body.port;
      const listenerId = body.listener;
      if (typeof boundPort !== "number" || listenerId === undefined) {
        throw transportError("ENODEV", `${ROUTE_HINT}: /tcp-listen response has no listener/port`, {
          host,
          port,
          syscall: "listen",
        });
      }
      const address = typeof body.address === "string" ? body.address : "127.0.0.1";
      const state: ListenerState = { closed: false };
      const listener: CapdListener = {
        id: listenerId,
        port: boundPort,
        address,
        get closed(): boolean {
          return state.closed;
        },
      };
      listenerStates.set(listener, state);
      stats.listeners = listenerStates.size;
      // 登记入站路由：capd 一旦 accept 就会连宿主，VM Worker 按 localPort 找回这里。
      net.postMessage({ type: "listen", port: boundPort } satisfies GuestNetControlIn);
      log(`[net] capd listen ${address}:${String(boundPort)} (listener ${String(listenerId)})`);
      return listener;
    },

    async accept(
      listener: CapdListener,
      acceptOptions: { signal?: AbortSignal } = {},
    ): Promise<NetStream | null> {
      if (closed || listener.closed) return null;
      if (acceptOptions.signal?.aborted === true) return null;
      const port = listener.port;
      const queued = inboundQueue.get(port);
      if (queued !== undefined) {
        // 排队期间被对端 RST 的入站连接已经销毁：不能当成活连接交给 server（socket 会
        // 永远等不到数据，也不会收到 EOF）。guest 内核在 accept 之前就被重置的连接本来
        // 就不会被 accept 到，丢掉它就是真实语义。
        for (;;) {
          const stream = queued.shift();
          if (stream === undefined) break;
          if (!stream.destroyed) return stream;
        }
      }
      return new Promise<NetStream | null>((resolve) => {
        const waiters = inboundWaiters.get(port) ?? [];
        const settle = (stream: NetStream | null): void => {
          const index = waiters.indexOf(waiter);
          if (index >= 0) waiters.splice(index, 1);
          if (waiters.length === 0) inboundWaiters.delete(port);
          acceptOptions.signal?.removeEventListener("abort", onAbort);
          resolve(stream);
        };
        const onAbort = (): void => {
          settle(null);
        };
        const waiter = (stream: NetStream | null): void => {
          settle(stream);
        };
        waiters.push(waiter);
        inboundWaiters.set(port, waiters);
        acceptOptions.signal?.addEventListener("abort", onAbort, { once: true });
      });
    },

    unlisten(listener: CapdListener): void {
      const state = listenerStates.get(listener);
      if (state === undefined || state.closed) return;
      state.closed = true;
      listenerStates.delete(listener);
      stats.listeners = listenerStates.size;
      net.postMessage({ type: "unlisten", port: listener.port } satisfies GuestNetControlIn);
      // 排队的入站连接没人要了：关掉，让 guest 侧看到连接结束，而不是挂在那里。
      for (const stream of inboundQueue.get(listener.port) ?? []) destroyQuietly(stream);
      inboundQueue.delete(listener.port);
      for (const waiter of inboundWaiters.get(listener.port) ?? []) waiter(null);
      inboundWaiters.delete(listener.port);
      const requestSync = control.requestSync;
      if (typeof requestSync !== "function") return;
      const request: CapdControlRequest = {
        method: "POST",
        path: "/tcp-unlisten",
        body: { listener: listener.id },
      };
      try {
        const response = requestSync(request);
        const failure = capdResponseError(request, response, {
          port: listener.port,
          syscall: "close",
        });
        if (failure !== null) log(`${failure.message} (ignored while closing)`);
      } catch (error) {
        log(`${describeError(error)} (ignored while closing)`);
      }
    },

    close(): void {
      if (closed) return;
      closed = true;
      for (const pending of pendingConnects.values()) {
        clearTimeout(pending.timer);
        try {
          pending.port.close?.();
        } catch {
          // 已经关了。
        }
        pending.reject(
          transportError("ERR_TRANSPORT_CLOSED", `${ROUTE_HINT}: the transport was closed`),
        );
      }
      pendingConnects.clear();
      for (const stream of liveStreams) destroyQuietly(stream);
      liveStreams.clear();
      for (const stream of inboundQueue.values())
        for (const queued of stream) destroyQuietly(queued);
      inboundQueue.clear();
      for (const waiters of inboundWaiters.values()) for (const waiter of waiters) waiter(null);
      inboundWaiters.clear();
      try {
        net.postMessage({ type: "unlisten", port: -1 } satisfies GuestNetControlIn);
      } catch {
        // 端口已经关了。
      }
      try {
        net.close?.();
      } catch {
        // 已经关了。
      }
    },
  };

  return transport;
}
