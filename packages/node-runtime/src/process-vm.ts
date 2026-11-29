/**
 * `child_process` 的 VM 后端。
 *
 * **只有一条创建路径**：`proc-spawn`（VM Worker 的 `guest-process.ts` 建真 guest 进程）。
 * 两种等待适配共享它：
 *  - 流式：`proc-poll` 每 10 ms 取一次输出（`child_process.spawn`）；
 *  - 同步：`proc-wait` 的短切片循环（`spawnSync`/`execSync`）。
 *
 * 没有 `proc-run`：同步调用不能"一次等完整个进程"，否则传输期限就变成了命令期限。命令可以
 * 跑任意久；`spawnSync` 自己按 Node 语义阻塞线程，但它阻塞的是"逐个短切片"，期间照样能收到
 * 外部 `proc-kill` 造成的退出。命令自己的 `timeout` 由本适配层执行（到点 `proc-kill`）。
 */
import type { CapabilitySyncTransport } from "./fs-capd.ts";
import type {
  ExecResult,
  ExecSpec,
  ProcessHost,
  RunSyncOptions,
  StreamingProcess,
} from "./process-capd.ts";
import { execParams } from "./process-capd.ts";
import { bytesFromBase64 } from "./bytes.ts";

/** 流式 `spawn` 的 poll 间隔。 */
const POLL_INTERVAL_MS = 10;
/** `proc-wait` 的单次切片：到点就回一次，让调用方检查取消/超时，不覆盖生命周期。 */
const WAIT_SLICE_MS = 5_000;
/** 单次 `proc-wait` 的传输期限（切片 + VM 调度余量；Broker 侧统一 30 s）。 */
const WAIT_CALL_TIMEOUT_MS = 20_000;
/** `proc-spawn` 的传输期限（只覆盖"建进程并拿到 pid"）。 */
const SPAWN_CALL_TIMEOUT_MS = 30_000;
/** 单个 `proc-stdin` 分片的传输期限（写不进去说明子进程已经不读了）。 */
const STDIN_CALL_TIMEOUT_MS = 30_000;
/** 进程退出后等输出排干的期限（pump 的 closed 标记正常是毫秒级）。 */
const DRAIN_GRACE_MS = 10_000;
/** `child_process` 的默认 `maxBuffer`（Node 语义：每条流 1 MiB）。 */
const DEFAULT_MAX_BUFFER = 1024 * 1024;

const decodeBase64 = (value: string): Uint8Array => bytesFromBase64(value, false);

interface RawWaitResult {
  readonly pid?: number;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly stdoutClosed?: boolean;
  readonly stderrClosed?: boolean;
  readonly exited?: boolean;
  readonly code?: number | null;
  readonly signal?: string | null;
  readonly error?: string | null;
  /** 还有没被取走的输出（下一片继续）。 */
  readonly pending?: boolean;
}

interface RawPollResult {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exited?: boolean;
  readonly code?: number | null;
  readonly signal?: string | null;
  readonly error?: string | null;
}

const asRecord = (value: unknown, what: string): Record<string, unknown> => {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw Object.assign(new Error(`${what} response is not a JSON object`), { code: "EIO" });
  return value as Record<string, unknown>;
};

const pidOf = (value: unknown): number => {
  const pid = asRecord(value, "proc-spawn").pid;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
    throw Object.assign(new Error("proc-spawn did not return a real guest pid"), {
      code: "ESPAWN",
    });
  }
  return pid;
};

/** 把 `StreamingProcess` 包成"有缓冲的 poll 句柄"（异步适配）。 */
class PolledProcess implements StreamingProcess {
  readonly pid: number;
  private readonly transport: CapabilitySyncTransport;
  private readonly dataListeners: ((stream: "stdout" | "stderr", chunk: Uint8Array) => void)[] = [];
  private readonly exitListeners: ((result: {
    code: number | null;
    signal: string | null;
    error?: string;
  }) => void)[] = [];
  private readonly pending: { stream: "stdout" | "stderr"; chunk: Uint8Array }[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private exited = false;
  private exitResult: { code: number | null; signal: string | null; error?: string } | undefined;
  private polling = false;
  private disposed = false;

  constructor(transport: CapabilitySyncTransport, pid: number) {
    this.transport = transport;
    this.pid = pid;
    this.schedule();
  }

  private schedule(): void {
    if (this.exited || this.disposed) return;
    this.timer = setTimeout(() => void this.poll(), POLL_INTERVAL_MS);
    // 进程存活期间它自己保活；poll 定时器不要额外算一个 ref 句柄（避免 kill 后泄漏）。
    (this.timer as unknown as { unref?: () => void }).unref?.();
  }

  private emit(stream: "stdout" | "stderr", chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;
    if (this.dataListeners.length === 0) {
      this.pending.push({ stream, chunk });
      return;
    }
    for (const listener of this.dataListeners) listener(stream, chunk);
  }

  private finish(result: { code: number | null; signal: string | null; error?: string }): void {
    if (this.exited || this.disposed) return;
    this.exited = true;
    this.exitResult = result;
    for (const listener of this.exitListeners) listener(result);
  }

  private async poll(): Promise<void> {
    if (this.exited || this.disposed || this.polling) return;
    this.polling = true;
    try {
      const request = this.transport.request;
      if (typeof request !== "function")
        throw new Error("proc-poll requires the capability async channel");
      const response = await request("proc-poll", { id: this.pid });
      if (!response.ok) {
        this.finish({
          code: null,
          signal: null,
          error: `proc-poll status ${String(response.status)}`,
        });
        return;
      }
      const raw = (await response.json()) as RawPollResult;
      this.emit("stdout", decodeBase64(raw.stdout ?? ""));
      this.emit("stderr", decodeBase64(raw.stderr ?? ""));
      if (raw.error !== undefined && raw.error !== null) {
        this.finish({ code: null, signal: null, error: raw.error });
        return;
      }
      if (raw.exited === true) {
        this.finish({
          code:
            typeof raw.code === "number" ? raw.code : raw.code === null ? null : Number(raw.code),
          signal: raw.signal ?? null,
        });
        return;
      }
      this.schedule();
    } catch (error) {
      this.finish({
        code: null,
        signal: null,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      this.polling = false;
    }
  }

  onData(listener: (stream: "stdout" | "stderr", chunk: Uint8Array) => void): void {
    this.dataListeners.push(listener);
    for (const item of this.pending.splice(0)) listener(item.stream, item.chunk);
  }

  onExit(
    listener: (result: { code: number | null; signal: string | null; error?: string }) => void,
  ): void {
    this.exitListeners.push(listener);
    if (this.exitResult !== undefined) listener(this.exitResult);
  }

  async write(data: Uint8Array): Promise<void> {
    const request = this.transport.request;
    if (typeof request !== "function")
      throw new Error("proc-stdin requires the capability async channel");
    const response = await request("proc-stdin", { id: this.pid }, data);
    if (!response.ok) throw new Error(`proc-stdin status ${String(response.status)}`);
  }

  async endInput(): Promise<void> {
    const request = this.transport.request;
    if (typeof request !== "function") return;
    await request("proc-stdin-eof", { id: this.pid });
  }

  kill(signal = "SIGTERM"): void {
    if (this.exited) return;
    try {
      this.transport.sync("proc-kill", { id: this.pid, signal });
    } catch {
      // 进程可能刚好退出；poll 会给出真实结果。
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    this.exitListeners.length = 0;
    this.dataListeners.length = 0;
  }
}

const concat = (chunks: readonly Uint8Array[], bytes: number): Uint8Array => {
  const out = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};

/** 用子运行时的 capability 传输（同步 lane + 可选异步 fetch）创建 VM 进程宿主。 */
export function createVmProcessHost(transport: CapabilitySyncTransport): ProcessHost {
  const sync = (
    op: string,
    params: Record<string, unknown>,
    body?: Uint8Array,
    timeoutMs?: number,
  ): unknown => {
    const { value } = transport.sync(
      op,
      params,
      body ?? new Uint8Array(0),
      timeoutMs === undefined ? undefined : { timeoutMs },
    );
    return value;
  };

  /** `proc-spawn`：两种适配共用的唯一创建入口。 */
  const spawnProcess = (spec: ExecSpec): PolledProcess => {
    const pid = pidOf(sync("proc-spawn", execParams(spec), undefined, SPAWN_CALL_TIMEOUT_MS));
    return new PolledProcess(transport, pid);
  };

  return {
    runSync(spec, options: RunSyncOptions = {}) {
      const maxBuffer = spec.maxBuffer ?? DEFAULT_MAX_BUFFER;
      const captureStdout = options.capture?.stdout !== false;
      const captureStderr = options.capture?.stderr !== false;
      const input = spec.input ?? new Uint8Array(0);
      // 输入比一帧大时走 `proc-stdin` 分片；否则随 `proc-spawn` 的 body 一次带过去。
      const laneBytes = transport.syncBodyLimit ?? 2 * 1024 * 1024;
      const chunkBytes = Math.min(512 * 1024, Math.max(64 * 1024, laneBytes - 64 * 1024));
      const streaming = input.byteLength > chunkBytes;
      // 同步语义：stdin 只有 input 一次写完后关闭（否则读 stdin 的命令会永远等 EOF）。
      const pid = pidOf(
        sync(
          "proc-spawn",
          { ...execParams(spec), closeStdin: !streaming },
          streaming ? undefined : input,
          SPAWN_CALL_TIMEOUT_MS,
        ),
      );
      // 命令的 `timeout` 从进程建好开始计时（输入写入也算在命令运行期内）。
      const startedAt = performance.now();
      if (streaming) {
        try {
          for (let offset = 0; offset < input.byteLength; offset += chunkBytes) {
            sync(
              "proc-stdin",
              { id: pid },
              input.subarray(offset, offset + chunkBytes),
              STDIN_CALL_TIMEOUT_MS,
            );
          }
          sync("proc-stdin-eof", { id: pid }, undefined, STDIN_CALL_TIMEOUT_MS);
        } catch (error) {
          try {
            sync("proc-kill", { id: pid, signal: "SIGKILL" });
          } catch {
            // 已经退出。
          }
          throw error;
        }
      }
      const stdout: Uint8Array[] = [];
      const stderr: Uint8Array[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let exit: { code: number | null; signal: string | null } | null = null;
      let drainDeadline = 0;

      const append = (chunk: Uint8Array, stream: "stdout" | "stderr"): void => {
        if (chunk.byteLength === 0) return;
        // `inherit` 的流先实时交给调用方（命令还在跑），再由下面决定要不要收集。
        options.onData?.(stream, chunk);
        const capture = stream === "stdout" ? captureStdout : captureStderr;
        if (!capture) return;
        if (stream === "stdout") {
          stdoutBytes += chunk.byteLength;
          stdout.push(chunk);
        } else {
          stderrBytes += chunk.byteLength;
          stderr.push(chunk);
        }
        if (stdoutBytes > maxBuffer || stderrBytes > maxBuffer) {
          try {
            sync("proc-kill", { id: pid, signal: "SIGKILL" });
          } catch {
            // 进程可能刚好退出。
          }
          throw Object.assign(
            new Error(`${spec.cmd}: output exceeded maxBuffer (${String(maxBuffer)} bytes)`),
            { code: "ENOBUFS" },
          );
        }
      };

      for (;;) {
        // 命令自己的 timeout：到点只杀这一条命令，不依赖任何"等完整个进程"的传输期限。
        let remaining: number | undefined;
        if (spec.timeoutMs !== undefined && spec.timeoutMs > 0) {
          remaining = spec.timeoutMs - (performance.now() - startedAt);
          if (remaining <= 0) {
            try {
              sync("proc-kill", { id: pid, signal: "SIGKILL" });
            } catch {
              // 已经退出。
            }
            throw Object.assign(
              new Error(`${spec.cmd}: timed out after ${String(spec.timeoutMs)} ms`),
              { code: "ETIMEDOUT" },
            );
          }
        }
        const slice =
          remaining === undefined
            ? WAIT_SLICE_MS
            : Math.max(1, Math.min(WAIT_SLICE_MS, Math.ceil(remaining)));
        const raw = asRecord(
          sync("proc-wait", { id: pid, timeoutMs: slice }, undefined, WAIT_CALL_TIMEOUT_MS),
          "proc-wait",
        ) as RawWaitResult;
        append(decodeBase64(raw.stdout ?? ""), "stdout");
        append(decodeBase64(raw.stderr ?? ""), "stderr");
        if (raw.error !== undefined && raw.error !== null) {
          throw Object.assign(new Error(raw.error), {
            code: raw.error.includes("ENOBUFS") ? "ENOBUFS" : "EIO",
          });
        }
        if (raw.exited === true && exit === null) {
          exit = {
            code: typeof raw.code === "number" ? raw.code : null,
            signal: raw.signal ?? null,
          };
          drainDeadline = Date.now() + DRAIN_GRACE_MS;
        }
        if (
          exit !== null &&
          raw.stdoutClosed === true &&
          raw.stderrClosed === true &&
          raw.pending !== true
        )
          break;
        if (exit !== null && Date.now() > drainDeadline) {
          throw Object.assign(
            new Error("proc-wait: output streams did not close after the process exited"),
            { code: "EIO" },
          );
        }
      }
      return {
        code: exit?.code ?? null,
        signal: exit?.signal ?? null,
        stdout: captureStdout ? concat(stdout, stdoutBytes) : new Uint8Array(0),
        stderr: captureStderr ? concat(stderr, stderrBytes) : new Uint8Array(0),
      };
    },

    async run(spec) {
      if (typeof transport.request !== "function") {
        throw Object.assign(
          new Error(
            "async exec requires the capability async channel; the current backend only has a sync lane",
          ),
          { code: "ENOTSUP" },
        );
      }
      const stream = spawnProcess(spec);
      const stdout: Uint8Array[] = [];
      const stderr: Uint8Array[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let timedOut = false;
      let overflow = false;
      const maxBuffer = spec.maxBuffer ?? DEFAULT_MAX_BUFFER;
      const timer =
        spec.timeoutMs !== undefined && spec.timeoutMs > 0
          ? setTimeout(() => {
              timedOut = true;
              stream.kill("SIGTERM");
            }, spec.timeoutMs)
          : undefined;
      stream.onData((kind, chunk) => {
        if (kind === "stdout") {
          stdoutBytes += chunk.byteLength;
          stdout.push(chunk);
        } else {
          stderrBytes += chunk.byteLength;
          stderr.push(chunk);
        }
        if (stdoutBytes > maxBuffer || stderrBytes > maxBuffer) {
          overflow = true;
          stream.kill("SIGKILL");
        }
      });
      if (spec.input !== undefined && spec.input.byteLength > 0) {
        void stream
          .write(spec.input)
          .then(() => stream.endInput())
          .catch(() => {});
      } else {
        // `run` 是"一次性 exec"：没有 input 也要 EOF，否则读 stdin 的命令会永远等下去。
        void stream.endInput().catch(() => {});
      }
      const exit = await new Promise<{
        code: number | null;
        signal: string | null;
        error?: string;
      }>((resolve) => stream.onExit(resolve));
      if (timer !== undefined) clearTimeout(timer);
      if (exit.error !== undefined) throw Object.assign(new Error(exit.error), { code: "EIO" });
      if (timedOut) {
        throw Object.assign(
          new Error(`${spec.cmd}: timed out after ${String(spec.timeoutMs)} ms`),
          { code: "ETIMEDOUT" },
        );
      }
      if (overflow || stdoutBytes > maxBuffer || stderrBytes > maxBuffer) {
        throw Object.assign(
          new Error(`${spec.cmd}: output exceeded maxBuffer (${String(maxBuffer)} bytes)`),
          { code: "ENOBUFS" },
        );
      }
      return {
        code: exit.code,
        signal: exit.signal,
        stdout: concat(stdout, stdoutBytes),
        stderr: concat(stderr, stderrBytes),
      };
    },

    spawn(spec) {
      // 输入由调用方（`process-shim`）通过 `proc-stdin` 写入；这里只建进程、拿真 pid。
      return spawnProcess(spec);
    },
  };
}
