/**
 * 没有节点出网通道时的 `node:http`/`node:https` 回退：把 `request()`/`get()` 接到宿主（浏览器）fetch。
 *
 * 正常路径完全不动：`net`/`tls` → `NetworkRouter` → capd 桥 → guest 内核是真 TCP，语义完整。
 * `allGuest`（wisp / tailnet 路径）下所有地址都由 guest 承载，所以这里一次都不会命中；
 * 只有"路由承载不了这个地址（没有对应传输）、目标又不是 guest loopback"时才走这里，因为那时
 * 真连接必然报 `ERR_FEATURE_UNAVAILABLE_ON_PLATFORM`。
 *
 * 限制（如实写在错误里，不静默成功）：
 *   - 只有 HTTP/1.1 语义子集：没有 upgrade/WebSocket、没有 HTTP/2、`Agent`/keep-alive 不生效；
 *   - 请求体会被缓冲到 `end()` 再发；响应头受浏览器 CORS 白名单约束（目标必须允许页面来源）；
 *   - 浏览器不给 3xx：`redirect: "manual"` 只返回 opaque redirect（status 0、无头、无 body），
 *     因此遇到它必须用 `follow` 再发一次（见 `dispatch`），否则调用方拿到的是"空 200"；
 *   - `Host`/`User-Agent` 由浏览器决定，无法透传。
 */

import { getActiveNetworkRouter } from "./router.ts";

export interface HttpFetchFallbackOptions {
  /** 加载内建模块（`loader.load`）。 */
  readonly require: (id: string) => unknown;
  /** 宿主 fetch（浏览器原生，必须在安装 Node fetch 之前捕获）。 */
  readonly fetch: (input: string, init?: Record<string, unknown>) => Promise<unknown>;
  /**
   * 活动句柄计数。
   *
   * 回退路径没有 TCP 句柄（请求是宿主 fetch 发的），不占一个计数的话 runtime-host 会在
   * 响应回来之前就认为脚本跑完了 —— 短命 CLI（`npm view`）会以 0/1 退出，npm 只会打印
   * "Exit handler never called!"。请求从 dispatch 到响应体读空/出错/取消为止都要占住。
   */
  readonly activity?: import("../activity.ts").ActivityTracker;
  /**
   * 是否安装回退。`false` = 明确不要浏览器回退（"彻底无网络"模式）：
   * 外网连接如实失败，而不是偷偷落到宿主 fetch。
   */
  readonly enabled?: boolean;
  readonly log?: (message: string) => void;
}

/** 回退链自己的错误码：既不是目标 HTTP 错误，也不是 transport 错误。 */
const FALLBACK_CODE = "ERR_FETCH_FALLBACK";

interface ModuleShape {
  request?: (...args: unknown[]) => unknown;
  get?: (...args: unknown[]) => unknown;
}

interface HeadersLike {
  forEach(callback: (value: string, name: string) => void): void;
}

interface ResponseLike {
  readonly status: number;
  readonly statusText?: string;
  /** 浏览器 fetch 的 `Response.type`：`"basic" | "cors" | "opaque" | "opaqueredirect"`。 */
  readonly type?: string;
  readonly headers: HeadersLike;
  readonly body: unknown;
}

interface StreamReader {
  read(): Promise<{ done: boolean; value?: unknown }>;
}

interface ReadableLike {
  push(chunk: unknown): unknown;
  destroy(error?: Error): void;
}

interface EventEmitterLike {
  emit(event: string, ...args: unknown[]): boolean;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  once(event: string, listener: (...args: unknown[]) => void): unknown;
}

interface EventEmitterCtor {
  new (): EventEmitterLike;
}

interface ReadableCtor {
  new (options: Record<string, unknown>): ReadableLike;
}

interface NormalizedRequest {
  readonly url: URL;
  readonly protocol: "http:" | "https:";
  readonly options: Record<string, unknown>;
  readonly callback: ((response: unknown) => void) | undefined;
}

import { isPageFetchFallbackEnabled, setPageFetchFallback } from "./fallback-policy.ts";
export { setPageFetchFallback };

/** 安装回退；返回是否安装（模块结构不符合预期时返回 false，保持原样）。 */
export function installHttpFetchFallback(options: HttpFetchFallbackOptions): boolean {
  const log = options.log ?? (() => {});
  if (options.enabled === false) {
    log(
      "[http] page-fetch fallback disabled by configuration: external HTTP(S) will fail honestly",
    );
    return false;
  }
  let http: ModuleShape;
  let https: ModuleShape;
  let EventEmitter: EventEmitterCtor;
  let Readable: ReadableCtor;
  try {
    http = options.require("http") as ModuleShape;
    https = options.require("https") as ModuleShape;
    EventEmitter = options.require("events") as EventEmitterCtor;
    Readable = (options.require("stream") as { Readable: ReadableCtor }).Readable;
  } catch (error) {
    log(`[http] fetch fallback not installed (${messageOf(error)})`);
    return false;
  }
  if (
    typeof http.request !== "function" ||
    typeof https.request !== "function" ||
    typeof EventEmitter !== "function" ||
    typeof Readable !== "function"
  ) {
    return false;
  }

  const patch = (module: ModuleShape, protocol: "http:" | "https:"): void => {
    const originalRequest = module.request!;
    const originalGet = module.get;
    const request = function (this: unknown, ...args: unknown[]): unknown {
      const normalized = normalize(args, protocol);
      if (normalized === null || shouldUseNative(normalized)) {
        return originalRequest.apply(this, args);
      }
      if (!isPageFetchFallbackEnabled()) {
        // "彻底无网络"：外网请求走原生实现 → router 如实报
        // ERR_FEATURE_UNAVAILABLE_ON_PLATFORM，不偷偷落到宿主 fetch。
        return originalRequest.apply(this, args);
      }
      return createFetchRequest(normalized, {
        fetch: options.fetch,
        EventEmitter,
        Readable,
        ...(options.activity === undefined ? {} : { activity: options.activity }),
      });
    };
    module.request = request;
    if (typeof originalGet === "function") {
      module.get = function (this: unknown, ...args: unknown[]): unknown {
        const requestObject = request.apply(this, args) as { end?: () => void };
        requestObject.end?.();
        return requestObject;
      };
    }
  };

  patch(http, "http:");
  patch(https, "https:");
  return true;
}

/** 路由承载不了这个地址（没有对应传输）且不是 guest loopback 时用回退；其余走真路径。 */
function shouldUseNative(normalized: NormalizedRequest): boolean {
  if (isLoopback(normalized.url.hostname)) return true;
  const router = getActiveNetworkRouter();
  if (router === null) return false;
  // 和 `fetch` 同一个判据：看分类后的那条通道在不在，而不是看"有没有 external 传输"。
  // `allGuest` 下分类恒为 guest，原生实现就是 capd 桥 → guest 内核（wisp / tailnet 出口）。
  const host = normalized.url.hostname;
  return router.classify(host) === "guest"
    ? router.guest !== undefined
    : router.external !== undefined;
}

function isLoopback(host: string): boolean {
  const lowered = host.toLowerCase();
  return (
    lowered === "localhost" ||
    lowered === "::1" ||
    lowered === "[::1]" ||
    lowered.startsWith("127.")
  );
}

function normalize(args: unknown[], protocol: "http:" | "https:"): NormalizedRequest | null {
  const first = args[0];
  let options: Record<string, unknown> = {};
  let callback: ((response: unknown) => void) | undefined;
  let input: URL | null = null;

  const takeCallback = (value: unknown): void => {
    if (typeof value === "function") callback = value as (response: unknown) => void;
  };

  if (typeof first === "string" || first instanceof URL) {
    try {
      input = typeof first === "string" ? new URL(first) : first;
    } catch {
      return null;
    }
    const second = args[1];
    if (typeof second === "function") takeCallback(second);
    else if (second !== null && typeof second === "object") {
      options = { ...(second as Record<string, unknown>) };
      takeCallback(args[2]);
    }
  } else if (first !== null && typeof first === "object") {
    options = { ...(first as Record<string, unknown>) };
    takeCallback(args[1]);
  } else {
    return null;
  }

  if (input === null) {
    const hostname = String(options.hostname ?? options.host ?? "localhost");
    const [hostOnly, hostPort] = hostname.split(":");
    const port = options.port ?? hostPort ?? (protocol === "https:" ? 443 : 80);
    const path = String(options.path ?? "/");
    try {
      input = new URL(`${protocol}//${hostOnly}:${String(port)}${path}`);
    } catch {
      return null;
    }
  } else if (options.path !== undefined && options.path !== null) {
    // `request(url, { path })` 的 path 覆盖 URL 自带路径。
    try {
      const path = String(options.path);
      input = new URL(
        `${input.protocol}//${input.host}${path.startsWith("/") ? path : `/${path}`}`,
      );
    } catch {
      /* 覆盖失败时保留原 URL；真正的错误会在 fetch 阶段出现 */
    }
  }
  return { url: input, protocol, options, callback };
}

interface FetchRequestDeps {
  readonly fetch: (input: string, init?: Record<string, unknown>) => Promise<unknown>;
  readonly EventEmitter: EventEmitterCtor;
  readonly Readable: ReadableCtor;
  readonly activity?: import("../activity.ts").ActivityTracker;
}

/** 一个最小的 `ClientRequest` 替身：缓冲写入，`end()` 时用 fetch 发出去并合成 IncomingMessage。 */
function createFetchRequest(normalized: NormalizedRequest, deps: FetchRequestDeps): unknown {
  const { url, options, callback } = normalized;
  const method = String(options.method ?? "GET").toUpperCase();
  const headerValues = new Map<string, string | string[]>();
  // `request({ headers })` 的初始头（`setHeader` 走另一条路）。
  const initialHeaders = options.headers;
  if (
    initialHeaders !== null &&
    typeof initialHeaders === "object" &&
    !Array.isArray(initialHeaders)
  ) {
    for (const [name, value] of Object.entries(initialHeaders as Record<string, unknown>)) {
      if (typeof value === "string" || Array.isArray(value)) {
        headerValues.set(name.toLowerCase(), value as string | string[]);
      }
    }
  }
  const chunks: Uint8Array[] = [];
  const emitter = new deps.EventEmitter();
  let ended = false;
  let destroyed = false;
  let timeoutMs = 0;
  let timeoutCallback: (() => void) | undefined;
  let controller: AbortController | null = null;
  /** 在途请求占的活动句柄；响应体交付完、失败或取消后释放（幂等）。 */
  let releaseActivity: (() => void) | null = null;
  const holdActivity = (): void => {
    releaseActivity ??= deps.activity?.ref("http-fetch") ?? null;
  };
  const settleActivity = (): void => {
    releaseActivity?.();
    releaseActivity = null;
  };

  const request = {
    method,
    path: `${url.pathname}${url.search}`,
    host: url.hostname,
    protocol: normalized.protocol,
    aborted: false,
    ended: false,
    reusedSocket: false,
    on(event: string, listener: (...args: unknown[]) => void): unknown {
      return emitter.on(event, listener);
    },
    once(event: string, listener: (...args: unknown[]) => void): unknown {
      return emitter.once(event, listener);
    },
    removeListener(event: string, listener: (...args: unknown[]) => void): unknown {
      return (emitter as EventEmitterLike & { removeListener: typeof emitter.on }).removeListener(
        event,
        listener,
      );
    },
    emit(event: string, ...args: unknown[]): boolean {
      return emitter.emit(event, ...args);
    },
    setHeader(name: string, value: string | string[]): void {
      headerValues.set(name.toLowerCase(), value);
    },
    getHeader(name: string): string | string[] | undefined {
      return headerValues.get(name.toLowerCase());
    },
    getHeaders(): Record<string, string | string[]> {
      return Object.fromEntries(headerValues);
    },
    hasHeader(name: string): boolean {
      return headerValues.has(name.toLowerCase());
    },
    removeHeader(name: string): void {
      headerValues.delete(name.toLowerCase());
    },
    flushHeaders(): void {
      // 请求体缓冲到 end() 才发；这里没有可"提前发出"的东西。
    },
    setTimeout(ms: number, fn?: () => void): unknown {
      timeoutMs = ms;
      timeoutCallback = fn;
      return request;
    },
    write(chunk: unknown, encoding?: unknown, done?: unknown): boolean {
      pushChunk(chunks, chunk);
      const cb = typeof encoding === "function" ? encoding : done;
      if (typeof cb === "function") (cb as () => void)();
      return true;
    },
    end(chunk?: unknown, encoding?: unknown, done?: unknown): unknown {
      if (chunk !== undefined && typeof chunk !== "function") pushChunk(chunks, chunk);
      const cb =
        typeof chunk === "function"
          ? chunk
          : typeof encoding === "function"
            ? encoding
            : typeof done === "function"
              ? done
              : undefined;
      if (!ended) {
        ended = true;
        request.ended = true;
        void dispatch();
      }
      if (typeof cb === "function") (cb as () => void)();
      return request;
    },
    abort(): void {
      if (destroyed) return;
      destroyed = true;
      request.aborted = true;
      // 取消的请求不再有响应体可等：活动计数立刻释放，别把进程吊住。
      settleActivity();
      controller?.abort();
      emitter.emit("abort");
      emitter.emit("close");
    },
    destroy(error?: Error): void {
      request.abort();
      if (error !== undefined) emitter.emit("error", error);
    },
  };

  if (callback !== undefined) emitter.once("response", callback);

  async function dispatch(): Promise<void> {
    if (destroyed) return;
    // 请求真的发出去之后才占计数：`http.request()` 建了不发（没有 end）不撑事件循环，
    // 与真 Node 一致。
    holdActivity();
    controller = typeof AbortController === "function" ? new AbortController() : null;
    let timer: unknown;
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        controller?.abort();
        timeoutCallback?.();
        emitter.emit(
          "error",
          Object.assign(new Error(`http.request: timed out after ${String(timeoutMs)} ms`), {
            code: "ETIMEDOUT",
          }),
        );
      }, timeoutMs);
      const handle = timer as { unref?: () => void };
      handle.unref?.();
    }
    try {
      const headers: Record<string, string> = {};
      for (const [name, value] of headerValues) {
        headers[name] = Array.isArray(value) ? value.join(", ") : value;
      }
      const body =
        chunks.length > 0 && method !== "GET" && method !== "HEAD" ? concat(chunks) : undefined;
      const init: Record<string, unknown> = {
        method,
        headers,
        ...(body === undefined ? {} : { body }),
        // 浏览器的 `manual` 对 3xx 只给 opaque redirect（status 0、无头、无 body），只有
        // Node/undici 才还原 3xx；真正的跟随在下面那次重发里做。
        redirect: "manual",
        ...(controller === null ? {} : { signal: controller.signal }),
      };
      let response = (await deps.fetch(url.toString(), init)) as ResponseLike;
      if (response.type === "opaqueredirect") {
        // 3xx 的状态与 `Location` 被浏览器藏起来了，没法自己拼下一跳，只能让浏览器跟随。
        // 跨源跳转的 CORS 由浏览器在整条链上逐跳检查，与普通 fetch 一致。
        response = (await deps.fetch(url.toString(), {
          ...init,
          redirect: "follow",
        })) as ResponseLike;
      }
      if (response.type === "opaque" || response.status === 0) {
        // no-cors / 无 CORS 头的响应：body 永远读不到。合成一个"空 200"会让调用方把它
        // 当真实响应体（pnpm 的 tarball 完整性校验就是这么失败的），宁可如实报错。
        throw new TypeError(
          "the page fetch returned an opaque response: the target does not allow this origin " +
            "(CORS), or the request could not be read",
        );
      }
      if (destroyed) {
        settleActivity();
        return;
      }
      // 释放交给响应体：客户端可能还在读（或还没开始读）body，读完/销毁时再 settle。
      emitter.emit("response", toIncomingMessage(response, deps.Readable, settleActivity));
    } catch (error) {
      settleActivity();
      if (destroyed) return;
      emitter.emit("error", fallbackError(error, url));
    } finally {
      if (timer !== undefined) clearTimeout(timer as number);
    }
  }

  return request;
}

/** 把 fetch 的 Response 合成一个 `IncomingMessage` 形状的 Readable（status/headers/流式 body）。 */
function toIncomingMessage(
  response: ResponseLike,
  Readable: ReadableCtor,
  onSettled: () => void,
): ReadableLike {
  const message = new Readable({ read(): void {} });
  // 调用方中途销毁（`response.destroy()` / 提前 `close`）也要释放活动计数。
  (message as unknown as EventEmitterLike).once("close", onSettled);
  const record = message as unknown as Record<string, unknown>;
  record.statusCode = response.status;
  record.statusMessage = response.statusText ?? "";
  record.httpVersion = "1.1";
  record.httpVersionMajor = 1;
  record.httpVersionMinor = 1;
  record.complete = false;
  const headers: Record<string, string | string[]> = {};
  const rawHeaders: string[] = [];
  try {
    response.headers.forEach((value, name) => {
      rawHeaders.push(name, value);
      if (name === "set-cookie") headers[name] = [value];
      else headers[name] = value;
    });
  } catch {
    /* 非标准 Headers：保持空表，至少 status/body 可用 */
  }
  record.headers = headers;
  record.rawHeaders = rawHeaders;
  record.trailers = {};
  record.rawTrailers = [];

  const body = response.body as { getReader(): StreamReader } | null;
  if (body === null || body === undefined) {
    record.complete = true;
    message.push(null);
    onSettled();
    return message;
  }
  const reader = body.getReader();
  void (async () => {
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done === true) break;
        if (next.value !== undefined) message.push(next.value);
      }
      record.complete = true;
      message.push(null);
      onSettled();
    } catch (error) {
      message.destroy(error instanceof Error ? error : new Error(String(error)));
      onSettled();
    }
  })();
  return message;
}

function pushChunk(chunks: Uint8Array[], value: unknown): void {
  if (value === null || value === undefined) return;
  if (value instanceof Uint8Array) chunks.push(value);
  else if (typeof value === "string") chunks.push(new TextEncoder().encode(value));
  else if (ArrayBuffer.isView(value)) {
    chunks.push(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
  }
}

function concat(chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** 浏览器 fetch 的失败在 Node 侧没有对应 errno：给一个可区分、带下一步提示的错误。 */
function fallbackError(error: unknown, url: URL): Error {
  const detail = messageOf(error);
  return Object.assign(
    new Error(
      `http.request to ${url.host} failed in the page-fetch fallback: ${detail}. ` +
        "This path uses the browser fetch (no wisp); the target must allow this page's origin " +
        "(CORS), and upgrade/WebSocket/HTTP2 are not supported. Configure a wisp server for full TCP.",
    ),
    { code: FALLBACK_CODE, host: url.hostname, port: Number(url.port || 0), syscall: "connect" },
  );
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
