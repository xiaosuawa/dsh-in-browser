/**
 * Node 语义的 `fetch`：默认走树内的 undici（`internal/deps/undici/undici`），
 * 因而经 `node:net`/`node:tls` → `NetworkRouter` → transport（capd 桥 / wisp）出网；
 * 只有路由**承载不了**这个地址、且配置允许浏览器回退时，才按 host 回退到宿主 fetch。
 */

import { getActiveNetworkRouter } from "../net/router.ts";
import type { NetworkRouter } from "../net/router.ts";
import { isPageFetchFallbackEnabled } from "../net/fallback-policy.ts";

/**
 * 节点侧能不能承载这个地址。
 *
 * 按路由的分类判断，而不是看"有没有 wisp"：`allGuest`（wisp / tailnet 路径）下分类恒为
 * `guest`，出网由 guest 内核负责（wisp backend / tailnet 出口节点），此时 `external` 本来就
 * 不存在——拿它当"节点没有出网通道"会让所有 `fetch` 悄悄落到浏览器，绕过 tailnet。
 */
function nodeCarries(router: NetworkRouter, host: string): boolean {
  return router.classify(host) === "guest"
    ? router.guest !== undefined
    : router.external !== undefined;
}

/** 宿主（浏览器）fetch 的最小面。 */
export type HostFetch = (input: unknown, init?: unknown) => Promise<unknown>;

export interface FetchGlobalsOptions {
  /** 加载内建模块（`loader.load`），用于懒加载 undici。 */
  readonly require: (id: string) => unknown;
  /** 安装到哪个全局；默认 `globalThis`。 */
  readonly scope?: typeof globalThis;
  /**
   * 宿主 fetch（必须已绑定到它的全局）。不传就现在从 `scope` 上取。
   *
   * 单独留一个入口是因为回退必须用**浏览器原生** fetch：`scope.fetch` 装完之后就是
   * 本函数返回的包装，再往里回退会绕回自身。
   */
  readonly hostFetch?: HostFetch | null;
  /** 没有 wisp 时是否允许回退到宿主 fetch；默认 true。 */
  readonly fallback?: boolean;
  /**
   * 活动句柄计数：宿主 fetch 的请求/响应体没有 TCP 句柄可挂，必须自己占一个，
   * 否则 runtime-host 会在响应（或响应体）回来之前把短命脚本退出。
   */
  readonly activity?: import("../activity.ts").ActivityTracker;
  /** 诊断日志（首次回退、undici 加载失败时各一条）。 */
  readonly log?: (message: string) => void;
}

/**
 * 取宿主原生 fetch 并**绑定到它的全局**。
 *
 * `fetch` 是全局对象上的方法：脱离 receiver 调用（`const f = fetch; f(url)`）在浏览器的
 * `WorkerGlobalScope` 上直接抛 `TypeError: Illegal invocation`，而捕获引用正是前面的写法。
 * 这个绑定是回退路径能工作的前提。
 */
export function hostFetchOf(scope: typeof globalThis): HostFetch | null {
  const candidate = (scope as { fetch?: unknown }).fetch;
  if (typeof candidate !== "function") return null;
  return (candidate as HostFetch).bind(scope);
}

interface UndiciModule {
  readonly fetch: (input: unknown, init?: unknown) => Promise<Response>;
  readonly Response?: new (body?: unknown, init?: unknown) => Response;
}

/** 浏览器 ReadableStream 的最小心跳面（跨 realm，不能 `instanceof`）。 */
interface ForeignBodyStream {
  getReader(): {
    read(): Promise<{ done: boolean; value?: unknown }>;
    cancel?(reason?: unknown): Promise<unknown>;
  };
}

/** 安装标记：同一个 worker 里的多个运行时实例只包一次。 */
const INSTALLED = "__dshwebNodeFetch";

/** 这些失败表示"transport 根本不可用"，与目标拒绝连接（ECONNREFUSED）不同，可以回退。 */
const TRANSPORT_CODES = new Set(["ERR_FEATURE_UNAVAILABLE_ON_PLATFORM", "ERR_TRANSPORT_CLOSED"]);

/** 请求输入里只要带 `url`/`method`/`headers` 就按 Request 形处理（浏览器/undici 的 Request 都满足）。 */
interface RequestLike {
  readonly url: string;
  readonly method: string;
  readonly headers: unknown;
  readonly body: unknown;
  readonly signal?: unknown;
}

interface FetchState {
  fetch?: unknown;
  [INSTALLED]?: unknown;
}

/**
 * 把 Node 语义的 fetch 装到 `scope.fetch`（只在浏览器 Worker 的 `installGlobals` 里调用）。
 *
 * 安装后：地址落在节点的出网通道上（capd 桥 → guest 内核，`allGuest` 时是全部地址）→
 * undici fetch（CORS 无关、可设 `Host`/`User-Agent`）；只有没有通道可用且配置允许回退时，
 * 才用宿主 fetch（受 CORS 约束，但官方 DeepSeek API 这类明确放行浏览器的服务仍可用）。
 * @returns 是否安装（宿主没有 fetch 时返回 false）。
 */
export function installNodeFetchGlobals(options: FetchGlobalsOptions): boolean {
  const scope = options.scope ?? globalThis;
  const state = scope as unknown as FetchState;
  if (state[INSTALLED] === true) return true;
  const hostFetch = options.hostFetch ?? hostFetchOf(scope);
  if (hostFetch === null) return false;
  const log = options.log ?? (() => {});
  const fallbackEnabled = options.fallback !== false;
  installNodeWebStreams({ require: options.require, scope, log });

  /** 已经在宿主 fetch 上成功的 host：下次不再先走一遍注定失败的 wisp 路径。 */
  const browserHosts = new Set<string>();
  let undici: UndiciModule | null | undefined;
  let loadFailureLogged = false;

  const loadUndici = (): UndiciModule | null => {
    if (undici !== undefined) return undici;
    try {
      const module = options.require("internal/deps/undici/undici") as Partial<UndiciModule>;
      undici = typeof module.fetch === "function" ? (module as UndiciModule) : null;
    } catch (error) {
      undici = null;
      if (!loadFailureLogged) {
        loadFailureLogged = true;
        log(`[fetch] node fetch unavailable (${messageOf(error)}); keeping the host fetch`);
      }
    }
    return undici;
  };

  /**
   * 宿主 fetch 的响应也要落在 Node 世界里。
   *
   * 浏览器 `Response.body` 是**浏览器自己的** ReadableStream。流全局已经被换成 Node 实现
   * （undici 需要），两边混用会在 `body.pipeThrough(new TextDecoderStream())` 这类地方直接
   * brand-check 失败 —— DSH 的 SSE 解析正是这个写法，报出来是 "DeepSeek Messages transport
   * failed"。所以回退到宿主 fetch 后，用一个 Node Readable 重新包一层 undici 的 `Response`
   * （body 走异步迭代器交给 undici，状态/头原样搬过来）。
   */
  const hostResponse = async (input: unknown, init?: unknown): Promise<unknown> => {
    // 宿主 fetch 的请求在 runtime-host 眼里没有任何句柄：从发起请求到响应体交付完
    // （读空/出错/销毁）都要占住活动计数。
    const release = options.activity?.ref("host-fetch") ?? null;
    let released = false;
    const settle = (): void => {
      if (released) return;
      released = true;
      release?.();
    };
    let response: unknown;
    try {
      response = await hostFetch(input, init);
    } catch (error) {
      settle();
      throw error;
    }
    const module = loadUndici();
    if (module === null || typeof module.Response !== "function") {
      // 没有 undici 时只能把浏览器 Response 原样交出去：body 的消费无法观测，不冒险吊住进程。
      settle();
      return response;
    }
    const candidate = response as {
      body?: unknown;
      status?: number;
      statusText?: string;
      headers?: Iterable<readonly [string, string]>;
    };
    const headers =
      candidate.headers === undefined ? undefined : [...candidate.headers].map((pair) => [...pair]);
    const describe = {
      status: candidate.status ?? 200,
      statusText: candidate.statusText ?? "",
      ...(headers === undefined ? {} : { headers }),
    };
    const body = candidate.body;
    if (body === null || body === undefined) {
      settle();
      return new module.Response(null, describe);
    }
    if (typeof (body as { getReader?: unknown }).getReader !== "function") {
      settle();
      return response;
    }
    // 响应体收完（EOF/出错）或调用方提前销毁时释放；`settle` 幂等，重复通知无害。
    const readable = toNodeReadable(options.require, body as ForeignBodyStream, settle);
    if (readable === null) {
      settle();
      return response;
    }
    return new module.Response(readable, describe);
  };

  /**
   * 失败一定要留下原因：DSH 把请求路径上的任何异常都裹成
   * `LlmError('DeepSeek Messages transport failed', 'TRANSPORT', { cause })`，而它的 `failure`
   * 只保留 `{message, code}` —— cause 不进会话日志、不进 UI。这条日志是唯一能看到
   * "到底是 CORS、wisp 挂了，还是流 brand-check 失败"的地方，所以按 host 去重后打一条。
   */
  const loggedFailures = new Set<string>();
  const logFailure = (where: string, host: string | null, error: unknown): void => {
    const detail = describeFailure(error);
    const key = `${where}|${host ?? ""}|${detail}`;
    if (loggedFailures.has(key)) return;
    loggedFailures.add(key);
    log(`[fetch] ${where}${host === null ? "" : ` ${host}`} failed: ${detail}`);
  };

  const fetchImpl = async (input: unknown, init?: unknown): Promise<unknown> => {
    const url = targetUrl(input);
    const host = url === null ? null : url.hostname;
    const router = getActiveNetworkRouter();
    const fallbackAllowed = fallbackEnabled && isPageFetchFallbackEnabled();
    const carried = router !== null && host !== null && nodeCarries(router, host);
    // 只有两种情况下直接用宿主 fetch：这个 host 已经确定只能走浏览器；或者节点侧真的承载
    // 不了（没 guest 桥、也没 external 传输）而配置允许回退。非绝对 http(s) 的输入交给
    // undici 自己报原生错误（`/x` → TypeError、`data:` 由 undici 处理），不拿页面当垫背。
    const viaHostFetch = host !== null && (browserHosts.has(host) || (fallbackAllowed && !carried));
    if (viaHostFetch) {
      try {
        return await hostResponse(input, init);
      } catch (error) {
        logFailure("the host fetch", host, error);
        throw error;
      }
    }

    const undiciModule = loadUndici();
    if (undiciModule === null) {
      // undici 装不上时节点侧没有实现；允许回退才用宿主 fetch，否则如实报（不能让
      // tailnet / wisp 路径的流量从这里落到浏览器）。
      if (!fallbackAllowed) {
        throw new Error(
          "fetch: the in-tree undici implementation is unavailable and the browser fetch fallback " +
            "is disabled by the network configuration; this request has no egress path",
        );
      }
      try {
        return await hostResponse(input, init);
      } catch (error) {
        logFailure("the host fetch", host, error);
        throw error;
      }
    }

    const args = toUndiciArgs(input, init);
    try {
      return await undiciModule.fetch(args[0], args[1]);
    } catch (error) {
      // 非 http(s) 输入没有"宿主回退"可言；回退被禁用时错误原样抛出（tailnet 路径必须诚实失败）。
      if (host === null || !fallbackAllowed || !isTransportFailure(error)) {
        logFailure("the node transport", host, error);
        throw error;
      }
      browserHosts.add(host);
      log(
        `[fetch] ${host}: the node transport is unavailable (${describeFailure(error)}); ` +
          "using the host fetch from now on (browser CORS rules apply)",
      );
      try {
        return await hostResponse(input, init);
      } catch (fallbackError) {
        logFailure("the host fetch fallback", host, fallbackError);
        throw fallbackError;
      }
    }
  };

  state.fetch = fetchImpl;
  state[INSTALLED] = true;
  return true;
}

/**
 * 把 Web Streams 全局换成 Node 自己的实现（`node:stream/web`）。
 *
 * undici 的 fetch 是 Node 的实现：响应体用全局 `new ReadableStream(...)` 交付。浏览器 Worker 的
 * ReadableStream 与 Node 的不是同一个实现，实测响应体永远不交付（`pull` 只来一次，连接随后被
 * fetch 自己 terminate）——非流式响应因为整包和响应头同批到达，看不出问题；SSE 这种持续流则
 * 一个分片都收不到。DSH 的对话/流式接口全指望它。
 *
 * 换成一整套同源实现也避免"半个进程用浏览器类、半个用 Node 类"的 `instanceof` 分裂；用户代码
 * 在子运行时里看到的就是 Node 的类（与真 Node 一致）。宿主 Node 上两者本来就是同一个类，跳过。
 *
 * 回退到宿主 fetch 时拿到的 `Response.body` 仍是浏览器实现的流，所以 `fetchImpl` 会用它重建一个
 * undici `Response`（见 hostResponse/toNodeReadable）：整个运行时只有一个流世界。
 */
/**
 * 把浏览器 `ReadableStream` 读成一个 Node `Readable`（供 undici 的 `Response` 当 body）。
 *
 * 跨 realm 的浏览器流不能 `instanceof`、也不能交给 `Readable.fromWeb`（brand-check 会拒），
 * 所以只按结构取 `getReader()` **主动**泵进 Node `Readable`：不等调用方 `_read`，否则
 * "body 没人读"时收不到 EOF，活动计数就永远放不掉。`onReceived` 在 EOF/出错/销毁时通知一次。
 */
function toNodeReadable(
  require: (id: string) => unknown,
  body: ForeignBodyStream,
  onReceived?: () => void,
): unknown | null {
  let Readable: (new (options: Record<string, unknown>) => unknown) | undefined;
  try {
    Readable = (require("node:stream") as { Readable?: typeof Readable }).Readable;
  } catch {
    return null;
  }
  if (typeof Readable !== "function") return null;
  const reader = body.getReader();
  /** 响应体交付完（EOF/出错）或调用方销毁，只通知一次。 */
  let notified = false;
  const notify = (): void => {
    if (notified) return;
    notified = true;
    onReceived?.();
  };
  const readable = new Readable({
    // 主动泵：数据到齐与否不能取决于调用方什么时候读。真 Node 里响应体收完 socket
    // 就关了；这里也要能在"body 一直没人读"时释放活动计数（否则进程退不出去）。
    read(): void {},
    destroy(_error: Error | null, callback: (error?: Error | null) => void): void {
      void reader.cancel?.().catch(() => {});
      notify();
      callback(null);
    },
  }) as unknown as {
    push(chunk: unknown): unknown;
    destroy(error?: Error): void;
  };
  void (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        readable.push(value);
      }
      readable.push(null);
    } catch (error) {
      readable.destroy(error instanceof Error ? error : new Error(String(error)));
    } finally {
      notify();
    }
  })();
  return readable;
}

function installNodeWebStreams(options: {
  readonly require: (id: string) => unknown;
  readonly scope: typeof globalThis;
  readonly log: (message: string) => void;
}): void {
  /**
   * 一起换掉的全局：`node:stream/web` 的流 + 两个**独立暴露**的适配流。
   *
   * `TextDecoderStream`/`TextEncoderStream`/`CompressionStream` 不是 `node:stream/web` 的导出，
   * 浏览器给我们的是它自己的实现。留着它们会和换过的 `ReadableStream` 混用：
   * `nodeStream.pipeThrough(new TextDecoderStream())` 直接 brand-check 失败——DSH 的 SSE 解析
   * 正是 `body.pipeThrough(new TextDecoderStream)`，报出来就是 "DeepSeek Messages transport failed"。
   */
  const sources: readonly (readonly [string, readonly string[]])[] = [
    [
      "node:stream/web",
      [
        "ReadableStream",
        "WritableStream",
        "TransformStream",
        "ByteLengthQueuingStrategy",
        "CountQueuingStrategy",
      ],
    ],
    ["internal/webstreams/encoding", ["TextDecoderStream", "TextEncoderStream"]],
    ["internal/webstreams/compression", ["CompressionStream", "DecompressionStream"]],
  ];
  const scope = options.scope as unknown as Record<string, unknown>;
  /** 装不上的模块；要么模块解析失败，要么被冻结/不可配置的全局挡住。汇总成一条日志。 */
  const unavailable: string[] = [];
  for (const [id, names] of sources) {
    let module: Record<string, unknown>;
    try {
      module = options.require(id) as Record<string, unknown>;
    } catch (error) {
      unavailable.push(`${id} (${messageOf(error)})`);
      continue;
    }
    for (const name of names) {
      const value = module[name];
      if (typeof value !== "function" || scope[name] === value) continue;
      try {
        Object.defineProperty(options.scope, name, {
          value,
          writable: true,
          configurable: true,
          enumerable: true,
        });
      } catch (error) {
        unavailable.push(`${name} from ${id} (${messageOf(error)})`);
      }
    }
  }
  if (unavailable.length > 0) {
    // 这不是"轻微退化"：undici 的响应体是 Node 流，宿主实现的 `TextDecoderStream` 对它
    // `pipeThrough` 会 brand-check 失败，DSH 那边只剩一句 "DeepSeek Messages transport failed"
    // （原因被 LlmError 吞掉）。所以安装期就要把缺哪块说清楚。
    options.log(
      `[fetch] could not install the Node stream globals: ${unavailable.join(", ")}; ` +
        "streaming responses (SSE) will fail their brand check",
    );
  }
}

/** 从 fetch 输入里取 URL：只接受绝对 http(s) URL，其余返回 null（仍交给 undici 报原生错误）。 */
function targetUrl(input: unknown): URL | null {
  if (typeof input === "string") return parseUrl(input);
  if (input instanceof URL) return input;
  if (isRequestLike(input)) return parseUrl(input.url);
  return null;
}

function parseUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

/**
 * 把 Request 形输入降级成 `(url, init)`。
 *
 * 浏览器的 `Request` 与 undici 的 `Request` 是两个 realm 的类：直接把浏览器的 Request 传给
 * undici 会按"URL 字符串"解析而失败。这里只搬真实会被用到的字段，body 用 `duplex: "half"`。
 */
function toUndiciArgs(input: unknown, init?: unknown): [unknown, unknown] {
  if (!isRequestLike(input)) return [input, init];
  const request = input;
  const extra = (init ?? {}) as Record<string, unknown>;
  const merged: Record<string, unknown> = {
    method: extra.method ?? request.method,
    headers: extra.headers ?? request.headers,
    ...(request.signal === undefined ? {} : { signal: request.signal }),
    ...extra,
  };
  if (extra.body === undefined && request.body !== null && request.body !== undefined) {
    merged.body = request.body;
    merged.duplex = "half";
  }
  return [request.url, merged];
}

function isRequestLike(value: unknown): value is RequestLike {
  if (value === null || typeof value !== "object") return false;
  const candidate = value as Partial<RequestLike>;
  return typeof candidate.url === "string" && typeof candidate.method === "string";
}

/** 走完整条 `cause` 链，判断是不是"transport 不可用"（而不是目标拒绝）。 */
function isTransportFailure(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; current !== null && current !== undefined && depth < 6; depth += 1) {
    const candidate = current as { code?: unknown; message?: unknown; cause?: unknown };
    const code = typeof candidate.code === "string" ? candidate.code : "";
    const message = typeof candidate.message === "string" ? candidate.message : "";
    if (TRANSPORT_CODES.has(code)) return true;
    // wisp 的"代理不可用"有几种写法：全部服务器连不上、握手超时、退避窗口内直接失败。
    // 目标自己拒绝（`wisp: connection refused`，发生在流上的 CLOSE 0x44）不能回退。
    if (message.includes("all wisp servers are unavailable")) return true;
    if (message.includes("wisp server unavailable")) return true;
    if (message.includes("wisp handshake timed out")) return true;
    if (message.includes("wisp connection closed")) return true;
    current = candidate.cause;
  }
  return false;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 错误链的简洁描述：undici 只给一句 `fetch failed`，真正的原因（"all wisp servers are
 * unavailable"、"wisp handshake timed out"…）挂在 `cause` 上，日志里必须带上它。
 */
function describeFailure(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; current !== null && current !== undefined && depth < 6; depth += 1) {
    const candidate = current as { message?: unknown; cause?: unknown };
    const message = typeof candidate.message === "string" ? candidate.message : "";
    if (message !== "" && !parts.includes(message)) parts.push(message);
    current = candidate.cause;
  }
  return parts.length === 0 ? String(error) : parts.join(": ");
}
