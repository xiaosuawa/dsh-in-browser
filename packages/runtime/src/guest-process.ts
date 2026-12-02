/**
 * guest 进程服务（VM Worker 内）：用 unkernel 的流式进程 API 提供 `child_process` 后端。
 * 内核只在这个 Worker 手里（`WorkerKernel`），所以 `proc-*` op 在这里拦截、不转发 capd
 * （capd 只做 fs）。
 *
 * **只有一条创建路径**：`proc-spawn`（真 guest 进程）。等待方式有两种，都是薄适配：
 *  - 流式：异步 `proc-poll`（`child_process.spawn`）；
 *  - 同步：`proc-wait` 的短切片循环（`spawnSync`/`execSync` 的宿主适配层）。
 *
 * 没有 `proc-run`：它等于"一次 capability 调用等完整个进程"，会把传输期限变成命令期限，
 * 一条跑得久的 npm 就会被宿主自己掐掉。命令期限只属于命令自己（`proc-kill` / 调用方的
 * `timeout`）。
 */
import type { KernelInstance, Subprocess } from "unkernel";
import {
  decodeWireHeader,
  decodeWireRequest,
  encodeWireResponse,
  WIRE_HEADER_BYTES,
} from "./capability/wire.ts";
import { signalNameOf } from "./signals.ts";

/** 单条流最多缓冲的字节数（超过按 Node `maxBuffer` 语义杀掉并报 ENOBUFS，不静默截断）。 */
const MAX_STREAM_BYTES = 8 * 1024 * 1024;
/** 已结束的进程记录保留时长（客户端最后几次 poll/wait 还能拿到尾部）。 */
const RETIRED_TTL_MS = 30_000;
/** 兜底上限：没人取走的尾部最多再留这么久，避免一条被放弃的进程永久占着输出缓冲。 */
const RETIRED_HARD_TTL_MS = 10 * 60_000;
/** `proc-wait` 的缺省切片：等到"有输出/退出/关闭"或这么久就回一次。 */
const DEFAULT_WAIT_TIMEOUT_MS = 5_000;
const MAX_WAIT_TIMEOUT_MS = 20_000;
/** 单次 `proc-wait` 最多带回多少输出（同步 lane 的响应帧必须装得下）。 */
const DEFAULT_WAIT_BYTES = 256 * 1024;
const MAX_WAIT_BYTES = 8 * 1024 * 1024;

interface ProcEntry {
  readonly sub: Subprocess;
  stdout: Uint8Array[];
  stderr: Uint8Array[];
  stdoutBytes: number;
  stderrBytes: number;
  stdoutClosed: boolean;
  stderrClosed: boolean;
  exit: { code: number | null; signal: string | null } | null;
  error: string | null;
  readonly stdin: WritableStreamDefaultWriter<Uint8Array | string>;
  /**
   * 正在等这条进程的 `proc-wait` 调用。
   *
   * 有输出 / 两条流关闭 / 进程出错时唤醒；**退出本身不单独唤醒**（退出后还要等 pump
   * 把尾部数据与 closed 标记落地，否则调用方会热循环）。
   */
  readonly waiters: Set<() => void>;
  retiredAt: number | null;
  pumpDone: Promise<void>;
}

/**
 * guest 进程服务用到的内核面：只有 `spawn`（`KernelInstance` 与 `WorkerKernel` 的这组重载
 * 完全相同）。
 *
 * 不直接用 `KernelInstance` 是因为内核固定跑在内层 Worker（`WorkerKernel`），两个类各自带
 * 私有字段、整类不可互换；这里只声明真正用到的方法，边界更小也更诚实。
 */
export type GuestProcessKernel = Pick<KernelInstance, "spawn">;

export interface GuestProcessService {
  /** capability 二进制帧入口（VM Worker 拦截 `proc-*` op 时调用）。 */
  handleWire(vm: GuestProcessKernel, requestFrame: Uint8Array): Promise<Uint8Array>;
  /** 机器重开：收掉残留进程，但服务本身继续可用。 */
  reset(): void;
  disposeAll(): void;
}

const jsonResponse = (value: unknown, status = 200): Response =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
const errorResponse = (code: string, message: string, status = 500): Response =>
  // 同步 lane 用 `{code,message}` 平铺形状（Broker parseError 直接把它写回 SAB）。
  jsonResponse({ code, message }, status);

const toBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  const chunk = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
  }
  return btoa(binary);
};

/** 参数形状错误：统一映射成 EINVAL，而不是把 NaN/undefined 带进 vm.spawn。 */
class ParamError extends Error {}

const asRecord = (value: unknown, name: string): Record<string, unknown> | undefined => {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new ParamError(`${name} must be an object`);
  return value as Record<string, unknown>;
};
const requireString = (params: Record<string, unknown>, name: string): string => {
  const value = params[name];
  if (typeof value !== "string" || value === "")
    throw new ParamError(`${name} must be a non-empty string`);
  return value;
};
const optionalString = (params: Record<string, unknown>, name: string): string | undefined => {
  const value = params[name];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new ParamError(`${name} must be a string`);
  return value;
};
const optionalBoolean = (params: Record<string, unknown>, name: string): boolean | undefined => {
  const value = params[name];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw new ParamError(`${name} must be a boolean`);
  return value;
};
const optionalStringArray = (
  params: Record<string, unknown>,
  name: string,
): string[] | undefined => {
  const value = params[name];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string"))
    throw new ParamError(`${name} must be an array of strings`);
  return value as string[];
};
const optionalEnv = (
  params: Record<string, unknown>,
  name: string,
): Record<string, string> | undefined => {
  const record = asRecord(params[name], name);
  if (record === undefined) return undefined;
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(record)) {
    if (value === undefined) continue;
    if (typeof value !== "string") throw new ParamError(`${name}.${key} must be a string`);
    env[key] = value;
  }
  return env;
};
const optionalPositiveInt = (
  params: Record<string, unknown>,
  name: string,
  fallback: number,
  max: number,
): number => {
  const value = params[name];
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0)
    throw new ParamError(`${name} must be a positive integer`);
  return Math.min(value, max);
};
const requirePid = (params: Record<string, unknown>): number => {
  const value = params.id;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0)
    throw new ParamError("id must be a positive integer (the guest pid from proc-spawn)");
  return value;
};

const concat = (chunks: readonly Uint8Array[], bytes: number): Uint8Array => {
  const out = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};

/** 从队首最多取 `budget` 字节；剩下的块原样留在数组里。 */
function drainUpTo(
  chunks: Uint8Array[],
  bytes: number,
  budget: number,
): { chunks: Uint8Array[]; bytes: number; data: Uint8Array } {
  const take = Math.min(bytes, Math.max(0, budget));
  if (take === 0) return { chunks, bytes, data: new Uint8Array(0) };
  const out: Uint8Array[] = [];
  let index = 0;
  let left = take;
  while (index < chunks.length && left > 0) {
    const chunk = chunks[index] as Uint8Array;
    if (chunk.byteLength <= left) {
      out.push(chunk);
      left -= chunk.byteLength;
      index += 1;
      continue;
    }
    out.push(chunk.subarray(0, left));
    chunks[index] = chunk.subarray(left);
    left = 0;
  }
  const rest = index === 0 ? chunks : chunks.slice(index);
  return { chunks: rest, bytes: bytes - (take - left), data: concat(out, take - left) };
}

/** 全部取走（异步 poll 用：MessagePort 没有同步 lane 的 2 MiB 上限）。 */
function drainAll(
  chunks: Uint8Array[],
  bytes: number,
): { chunks: Uint8Array[]; bytes: number; data: Uint8Array } {
  if (bytes === 0) return { chunks, bytes: 0, data: new Uint8Array(0) };
  return { chunks: [], bytes: 0, data: concat(chunks, bytes) };
}

const notify = (entry: ProcEntry): void => {
  for (const waiter of [...entry.waiters]) waiter();
};

/** 有"可交付的变化"：输出、错误、两条流都关闭。 */
const hasNews = (entry: ProcEntry): boolean =>
  entry.stdoutBytes > 0 ||
  entry.stderrBytes > 0 ||
  entry.error !== null ||
  (entry.stdoutClosed && entry.stderrClosed);

function createEntry(sub: Subprocess, log: (message: string) => void): ProcEntry {
  const entry: ProcEntry = {
    sub,
    stdout: [],
    stderr: [],
    stdoutBytes: 0,
    stderrBytes: 0,
    stdoutClosed: false,
    stderrClosed: false,
    exit: null,
    error: null,
    stdin: sub.stdin.getWriter(),
    waiters: new Set(),
    retiredAt: null,
    pumpDone: Promise.resolve(),
  };
  const pump = async (
    stream: ReadableStream<Uint8Array>,
    kind: "stdout" | "stderr",
  ): Promise<void> => {
    const reader = stream.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done === true) break;
        if (value === undefined || value.byteLength === 0) continue;
        const bytes = entry[`${kind}Bytes`] + value.byteLength;
        if (bytes > MAX_STREAM_BYTES) {
          entry.error = `output exceeded ${String(MAX_STREAM_BYTES)} bytes (ENOBUFS)`;
          entry.sub.kill("SIGKILL");
          break;
        }
        entry[kind].push(value.slice());
        entry[`${kind}Bytes`] = bytes;
        notify(entry);
      }
    } catch (error) {
      entry.error ??= error instanceof Error ? error.message : String(error);
      notify(entry);
    } finally {
      entry[kind === "stdout" ? "stdoutClosed" : "stderrClosed"] = true;
      notify(entry);
      try {
        reader.releaseLock();
      } catch {
        // 已释放。
      }
    }
  };
  entry.pumpDone = Promise.all([pump(sub.stdout, "stdout"), pump(sub.stderr, "stderr")]).then(
    () => undefined,
  );
  void sub.ended.then(
    (end) => {
      entry.exit =
        end.type === "exit"
          ? { code: end.code, signal: null }
          : end.type === "signal"
            ? { code: null, signal: signalNameOf(end.signal) }
            : { code: null, signal: null };
      // ended 只在两条流读到 EXIT 后 settle；再 pumpDone 兜底一下，确保尾部数据进缓冲。
      // 退出本身不唤醒 waiters（见 ProcEntry.waiters 的说明）。
      void entry.pumpDone.then(() => {
        entry.retiredAt = Date.now();
        log(`[proc] pid=${String(sub.pid)} exited code=${String(entry.exit?.code ?? "null")}`);
      });
    },
    (error: unknown) => {
      entry.error ??= error instanceof Error ? error.message : String(error);
      entry.retiredAt = Date.now();
      notify(entry);
    },
  );
  return entry;
}

/** 创建 guest 进程服务。 */
export function createGuestProcessService(
  log: (message: string) => void = () => {},
): GuestProcessService {
  const entries = new Map<number, ProcEntry>();
  let disposed = false;

  const sweep = (): void => {
    const cutoff = Date.now() - RETIRED_TTL_MS;
    const hardCutoff = Date.now() - RETIRED_HARD_TTL_MS;
    for (const [pid, entry] of entries) {
      if (entry.retiredAt === null) continue;
      if (entry.retiredAt < hardCutoff) {
        entries.delete(pid);
        continue;
      }
      if (entry.retiredAt >= cutoff) continue;
      // 已经结束、但还有没被取走的输出 / 正在等它的调用：不能按 TTL 删（否则客户端
      // 会拿到 ESRCH、丢掉尾部）。真正的兜底是客户端本身；这里只回收没人要的条目。
      if (entry.waiters.size > 0 || entry.stdoutBytes > 0 || entry.stderrBytes > 0) continue;
      entries.delete(pid);
    }
  };

  const getEntry = (params: Record<string, unknown>): ProcEntry | undefined => {
    const pid = requirePid(params);
    return entries.get(pid);
  };

  /** 后台喂 stdin（不阻塞 `proc-spawn` 的返回；VM 事件循环在客户端等待时是空闲的）。 */
  const feed = (entry: ProcEntry, data: Uint8Array, close: boolean): void => {
    void (async () => {
      try {
        if (data.byteLength > 0) await entry.stdin.write(data);
      } catch {
        // 子进程可能已经退出/不读 stdin：那是进程语义，不是 spawn 失败。
      } finally {
        if (close) {
          try {
            await entry.stdin.close();
          } catch {
            // 已经关闭/管道断了。
          }
        }
      }
    })();
  };

  const spawn = async (
    vm: GuestProcessKernel,
    params: Record<string, unknown>,
    body: Uint8Array | undefined,
  ): Promise<Response> => {
    const cmd = requireString(params, "cmd");
    const args = optionalStringArray(params, "args") ?? [];
    const cwd = optionalString(params, "cwd");
    const env = optionalEnv(params, "env");
    const closeStdin = optionalBoolean(params, "closeStdin") ?? false;
    try {
      const sub = await vm.spawn(cmd, args, {
        pty: false,
        ...(cwd === undefined ? {} : { cwd }),
        ...(env === undefined || Object.keys(env).length === 0 ? {} : { env }),
      });
      const entry = createEntry(sub, log);
      entries.set(sub.pid, entry);
      const input = body === undefined ? new Uint8Array(0) : body.slice();
      if (input.byteLength > 0 || closeStdin) feed(entry, input, closeStdin);
      return jsonResponse({ pid: sub.pid });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return errorResponse("ESPAWN", message, 500);
    }
  };

  const poll = (params: Record<string, unknown>): Response => {
    sweep();
    const entry = getEntry(params);
    if (entry === undefined) return errorResponse("ESRCH", "proc-poll: no such process", 404);
    const out = drainAll(entry.stdout, entry.stdoutBytes);
    entry.stdout = out.chunks;
    entry.stdoutBytes = out.bytes;
    const err = drainAll(entry.stderr, entry.stderrBytes);
    entry.stderr = err.chunks;
    entry.stderrBytes = err.bytes;
    return jsonResponse({
      pid: entry.sub.pid,
      stdout: toBase64(out.data),
      stderr: toBase64(err.data),
      stdoutClosed: entry.stdoutClosed,
      stderrClosed: entry.stderrClosed,
      exited: entry.exit !== null,
      code: entry.exit?.code ?? null,
      signal: entry.exit?.signal ?? null,
      error: entry.error,
    });
  };

  /**
   * 等一条进程的"下一步"：最多 `timeoutMs`，一旦有输出/两条流关闭/出错就立刻返回。
   *
   * 这是同步适配层唯一的阻塞点：每次只阻塞一个短切片，**不覆盖命令的完整生命周期**；
   * 命令可以跑任意久，调用方按切片循环，期间照样能收到 `proc-kill` 造成的退出。
   */
  const wait = (params: Record<string, unknown>): Promise<Response> => {
    sweep();
    const entry = getEntry(params);
    if (entry === undefined)
      return Promise.resolve(errorResponse("ESRCH", "proc-wait: no such process", 404));
    const timeoutMs = optionalPositiveInt(
      params,
      "timeoutMs",
      DEFAULT_WAIT_TIMEOUT_MS,
      MAX_WAIT_TIMEOUT_MS,
    );
    const maxBytes = optionalPositiveInt(params, "maxBytes", DEFAULT_WAIT_BYTES, MAX_WAIT_BYTES);
    return new Promise<Response>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        entry.waiters.delete(finish);
        resolve(waitResponse(entry, maxBytes));
      };
      if (hasNews(entry)) {
        finish();
        return;
      }
      entry.waiters.add(finish);
      timer = setTimeout(finish, timeoutMs);
    });
  };

  /** `proc-wait` 的响应：带上本次可交付的输出（受 maxBytes 限制）与最后的退出状态。 */
  const waitResponse = (entry: ProcEntry, maxBytes: number): Response => {
    let budget = maxBytes;
    const out = drainUpTo(entry.stdout, entry.stdoutBytes, budget);
    entry.stdout = out.chunks;
    entry.stdoutBytes = out.bytes;
    budget -= out.data.byteLength;
    const err = drainUpTo(entry.stderr, entry.stderrBytes, budget);
    entry.stderr = err.chunks;
    entry.stderrBytes = err.bytes;
    return jsonResponse({
      pid: entry.sub.pid,
      stdout: toBase64(out.data),
      stderr: toBase64(err.data),
      stdoutClosed: entry.stdoutClosed,
      stderrClosed: entry.stderrClosed,
      exited: entry.exit !== null,
      code: entry.exit?.code ?? null,
      signal: entry.exit?.signal ?? null,
      error: entry.error,
      pending: entry.stdoutBytes > 0 || entry.stderrBytes > 0,
    });
  };

  const writeStdin = async (
    params: Record<string, unknown>,
    body: Uint8Array | undefined,
  ): Promise<Response> => {
    const entry = getEntry(params);
    if (entry === undefined) return errorResponse("ESRCH", "proc-stdin: no such process", 404);
    try {
      await entry.stdin.write(body ?? new Uint8Array(0));
      return jsonResponse({ ok: true });
    } catch (error) {
      return errorResponse("EPIPE", error instanceof Error ? error.message : String(error), 500);
    }
  };

  const closeStdin = async (params: Record<string, unknown>): Promise<Response> => {
    const entry = getEntry(params);
    if (entry === undefined) return errorResponse("ESRCH", "proc-stdin-eof: no such process", 404);
    try {
      await entry.stdin.close();
      return jsonResponse({ ok: true });
    } catch (error) {
      return errorResponse("EPIPE", error instanceof Error ? error.message : String(error), 500);
    }
  };

  const kill = (params: Record<string, unknown>): Response => {
    const entry = getEntry(params);
    if (entry === undefined) return errorResponse("ESRCH", "proc-kill: no such process", 404);
    const signal = optionalString(params, "signal") ?? "SIGTERM";
    try {
      entry.sub.kill(signal);
      return jsonResponse({ ok: true });
    } catch (error) {
      return errorResponse("ESRCH", error instanceof Error ? error.message : String(error), 500);
    }
  };

  const dispatch = async (
    vm: GuestProcessKernel,
    op: string,
    params: Record<string, unknown>,
    body: Uint8Array | undefined,
  ): Promise<Response> => {
    switch (op) {
      case "proc-spawn":
        return spawn(vm, params, body);
      case "proc-poll":
        return poll(params);
      case "proc-wait":
        return wait(params);
      case "proc-stdin":
        return writeStdin(params, body);
      case "proc-stdin-eof":
        return closeStdin(params);
      case "proc-kill":
        return kill(params);
      default:
        return errorResponse("ENOENT", `unknown proc op: ${op}`, 404);
    }
  };

  return {
    async handleWire(vm, requestFrame) {
      const header = decodeWireHeader(requestFrame);
      const request = decodeWireRequest(header, requestFrame.subarray(WIRE_HEADER_BYTES));
      let response: Response;
      if (disposed) {
        response = errorResponse("ESHUTDOWN", "VM is shutting down", 503);
      } else {
        try {
          response = await dispatch(vm, request.op, request.params, request.body);
        } catch (error) {
          if (error instanceof ParamError) {
            response = errorResponse("EINVAL", error.message, 400);
          } else {
            response = errorResponse(
              "EPROC",
              error instanceof Error ? error.message : String(error),
              500,
            );
          }
        }
      }
      const body = new Uint8Array(await response.arrayBuffer());
      return encodeWireResponse({
        id: request.id,
        status: response.status,
        error: response.status >= 400,
        kind: (response.headers.get("content-type") ?? "").includes("json")
          ? "json"
          : body.byteLength > 0
            ? "binary"
            : "empty",
        body,
      });
    },
    reset() {
      for (const entry of entries.values()) {
        try {
          entry.sub.kill("SIGKILL");
        } catch {
          // 已经结束。
        }
        notify(entry);
      }
      entries.clear();
    },
    disposeAll() {
      disposed = true;
      for (const entry of entries.values()) {
        try {
          entry.sub.kill("SIGKILL");
        } catch {
          // 已经结束。
        }
        notify(entry);
      }
      entries.clear();
    },
  };
}
