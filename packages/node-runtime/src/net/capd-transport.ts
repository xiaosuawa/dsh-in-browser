/**
 * `NetTransport` 的 guest 桥：控制面是 capd capability 帧（`tcp-*` op + 标量 params），数据面
 * 是 capd 的 **mux 平面**（一条 vsock 承载所有流，见 `mux.ts`）。
 *
 * `requestSync` 仍然必须有：libuv 的 bind/listen 是同步语义，拿不到真实端口或 EADDRINUSE
 * 不能假装成功；mux 的 `listen` 只是**收养**控制面已经 bind 好的 listener，然后负责把
 * accept 到的连接交回来。
 */

import { TransportError, isTransportError, transportError } from "./transport.ts";
import { MuxConnection, waitForMuxReady } from "./mux.ts";
import type {
  MessageDuplex,
  MessageDuplexHandlers,
  MessagePortLike,
  MuxListener,
} from "./mux.ts";
import type { NetConnectOptions, NetErrorCode, NetStream, NetTransport } from "./transport.ts";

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
  readonly muxStreams?: number;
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
   * mux 数据面（capd `--mux-port`）：一次建连、之后所有 TCP 流共用。**必填**：旧的逐连接
   * token 平面已经删除，没有它就没有 guest TCP。
   */
  readonly openMux: () => Promise<MessagePortLike>;
  /** mux 流的 Duplex 构造器（宿主 `node:stream` 的 Duplex）。 */
  readonly createDuplex: (handlers: MessageDuplexHandlers) => MessageDuplex;
  /** mux 建连/OPEN 的超时（默认 5000，capd 上限 30000）。 */
  readonly connectTimeoutMs?: number;
  /** 宿主 DNS；guest 桥没有 DNS，默认只认 IP 字面量/localhost。 */
  readonly resolveHost?: (host: string) => Promise<string[]>;
  readonly log?: (message: string) => void;
}

/** `createCapdTransport` 的返回值：NetTransport + guest 监听侧能力。 */
export interface CapdTransport extends NetTransport {
  readonly stats: CapdTransportStats;
  /** 同步 bind/listen（libuv 语义）；mux 随后收养这个 listener 负责收连接。 */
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
      "next: check the capd vsock control channel and the mux data plane in the VM Worker",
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
 * `connect` 的目标地址：capd 的 `Params::host` 直接接受 `localhost` 与 IPv4 字面量，所以不要
 * 把 `localhost` 改写成 `127.0.0.1`（改写会改变调用方观察到的 remoteAddress）。
 * 非 loopback / IPv6 在路由层就不该走到这里，明确报错而不是把怪 host 发给 capd。
 */
function normalizeConnectHost(host: string, port: number): string {
  const lowered = stripBrackets(host.toLowerCase());
  if (lowered === "localhost" || lowered === "localhost.") return host;
  if (isIPv4Literal(lowered)) return lowered;
  if (lowered === "::1" || lowered === "0:0:0:0:0:0:0:1") {
    throw transportError(
      "ENETUNREACH",
      `${ROUTE_HINT}: IPv6 target ${host}:${String(port)} is not supported; the guest bridge binds IPv4 loopback only`,
      { host, port, syscall: "connect" },
    );
  }
  throw transportError(
    "EINVAL",
    `${ROUTE_HINT}: only guest loopback addresses (127.0.0.1/localhost) are accepted, got ${host}:${String(port)};` +
      " non-loopback targets are routed by NetworkRouter to the external transport",
    { host, port, syscall: "connect" },
  );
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
  /** 收养完成后的 mux listener；`listen` 是同步的，所以这里只能是个 promise。 */
  mux: Promise<MuxListener> | null;
}

export function createCapdTransport(options: CapdTransportOptions): CapdTransport {
  if (options === null || typeof options !== "object") {
    throw new TypeError("createCapdTransport(options): an object is required");
  }
  const control = options.control;
  if (control === null || typeof control !== "object" || typeof control.request !== "function") {
    throw new TypeError("createCapdTransport: control must be { request, requestSync? }");
  }
  if (typeof options.openMux !== "function" || typeof options.createDuplex !== "function") {
    throw new TypeError(
      "createCapdTransport: openMux and createDuplex are required (the mux data plane is the only data plane)",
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

  const muxState: {
    connection: MuxConnection | null;
    opening: Promise<MuxConnection> | null;
  } = {
    connection: null,
    opening: null,
  };
  const ensureMux = async (): Promise<MuxConnection> => {
    // capd 会在"最后一个 LISTEN_CLOSE + 没有活动流"时主动断开这条 vsock。收到断开通知后
    // `MuxConnection` 会把 `closed` 置位；这里必须丢掉它并重新建连，否则之后每次
    // connect/listen 都会立刻失败（或者挂到超时）。
    if (muxState.connection !== null) {
      if (!muxState.connection.closed) return muxState.connection;
      muxState.connection = null;
      muxState.opening = null;
    }
    const openMux = options.openMux;
    const createDuplex = options.createDuplex;
    if (muxState.opening === null) {
      muxState.opening = openMux()
        .then(async (port) => {
          // 先等 VM Worker 的握手：capd 没起 `--mux-port` 时这里会拿到一条可读的错误，
          // 而不是一个永远超时的端口。
          await waitForMuxReady(port, connectTimeoutMs);
          const connection = new MuxConnection({ port, createDuplex, log });
          muxState.connection = connection;
          return connection;
        })
        .catch((error: unknown) => {
          muxState.opening = null;
          throw error;
        });
    }
    return muxState.opening;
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
          {
            host,
            syscall: "connect",
          },
        );
      }
      if (connectOptions.signal?.aborted === true) {
        throw transportError("ABORT_ERR", "net.connect was aborted", {
          host,
          port,
          syscall: "connect",
        });
      }
      // 出站一律走 mux：一条 vsock、没有逐连接握手。
      stats.connects += 1;
      try {
        const connection = await ensureMux();
        const stream = await connection.connect(host, port, connectTimeoutMs);
        track(stream);
        return stream;
      } catch (error) {
        stats.connectFailures += 1;
        throw error;
      }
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
      const state: ListenerState = { closed: false, mux: null };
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
      // 收养是异步的（mux 是一条消息通道），但 `listen` 必须同步返回真实端口；
      // 收养失败在 `accept()` 第一次等待时暴露，不会假装监听成功。
      state.mux = ensureMux().then((connection) => connection.listen(listenerId as number));
      log(`[net] capd listen ${address}:${String(boundPort)} (listener ${String(listenerId)})`);
      return listener;
    },

    async accept(
      listener: CapdListener,
      acceptOptions: { signal?: AbortSignal } = {},
    ): Promise<NetStream | null> {
      if (closed || listener.closed) return null;
      if (acceptOptions.signal?.aborted === true) return null;
      const state = listenerStates.get(listener);
      if (state === undefined || state.closed || state.mux === null) return null;
      let muxListener: MuxListener;
      try {
        muxListener = await state.mux;
      } catch (error) {
        // 收养失败：这条 listener 已经废了，按关闭处理（服务器自己的 error 事件另有一份）。
        state.closed = true;
        stats.acceptFailures += 1;
        throw error;
      }
      if (closed || state.closed) return null;
      try {
        const stream = await muxListener.accept({ signal: acceptOptions.signal });
        if (stream === null) return null;
        stats.accepts += 1;
        track(stream);
        return stream;
      } catch (error) {
        if (closed) return null;
        stats.acceptFailures += 1;
        throw error;
      }
    },

    unlisten(listener: CapdListener): void {
      const state = listenerStates.get(listener);
      if (state === undefined || state.closed) return;
      state.closed = true;
      listenerStates.delete(listener);
      stats.listeners = listenerStates.size;
      // 先让 mux 停止派发（capd 把监听器从 poll 集合摘掉），再关控制面的 listener。
      const mux = state.mux;
      if (mux !== null) {
        void mux.then(
          (handle) => {
            handle.close();
          },
          () => {
            /* 收养本来就没成功，没有要关的 */
          },
        );
      }
      const request: CapdControlRequest = {
        method: "POST",
        path: "/tcp-unlisten",
        body: { listener: listener.id },
      };
      if (typeof control.requestSync === "function") {
        try {
          responseOrThrow(control.requestSync(request), request);
        } catch (error) {
          log(
            `[net] capd unlisten failed (listener ${String(listener.id)}): ${describeError(error)}`,
          );
        }
        return;
      }
      void Promise.resolve(control.request(request)).then(
        () => {},
        (error: unknown) => {
          log(
            `[net] capd unlisten failed (listener ${String(listener.id)}): ${describeError(error)}`,
          );
        },
      );
    },

    async tcpStats(): Promise<CapdTcpStats | null> {
      if (closed) return null;
      const request: CapdControlRequest = { method: "GET", path: "/tcp-stats" };
      try {
        const response = await control.request(request);
        if (response.status >= 400) return null;
        return bodyAsObject(response.body) as CapdTcpStats | null;
      } catch {
        return null;
      }
    },

    close(): void {
      if (closed) return;
      closed = true;
      try {
        muxState.connection?.close();
      } catch {
        /* 关闭路径 best-effort */
      }
      for (const stream of [...liveStreams]) destroyQuietly(stream);
      liveStreams.clear();
      stats.liveStreams = 0;
      // listener 真实资源在 capd 侧：先让 mux 停止派发，再同步 unlisten（有同步通道时）。
      for (const state of listenerStates.values()) {
        state.closed = true;
        const mux = state.mux;
        if (mux !== null) {
          void mux.then(
            (handle) => {
              handle.close();
            },
            () => {},
          );
        }
      }
      for (const [listener, state] of [...listenerStates]) {
        state.closed = true;
        if (typeof control.requestSync === "function") {
          try {
            responseOrThrow(
              control.requestSync({
                method: "POST",
                path: "/tcp-unlisten",
                body: { listener: listener.id },
              }),
              { method: "POST", path: "/tcp-unlisten" },
            );
          } catch {
            /* 关闭路径 best-effort */
          }
        }
      }
      listenerStates.clear();
      stats.listeners = 0;
      log("[net] CapdTransport closed");
    },
  };

  return transport;
}
