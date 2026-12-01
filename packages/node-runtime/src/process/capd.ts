/**
 * `child_process` 的宿主契约与两个后端共用的进程参数编码。
 *
 * 真正的实现有两个：
 *  - `process/vm.ts`：命令在 guest 里执行（VM Worker 的 `proc-*` op），生产走这条；
 *  - 探针/上游用例的宿主，它们直接实现下面的 `ProcessHost`。
 */

export interface ExecSpec {
  readonly cmd: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly input?: Uint8Array;
  readonly timeoutMs?: number;
  /**
   * 每条流最多收集多少字节（Node `child_process` 的 `maxBuffer`，默认 1 MiB/流）。
   *
   * 同步适配层按它累计，超出即 `proc-kill(SIGKILL)` + `ENOBUFS`；单次 `proc-wait` 的输出
   * 由 VM 侧 `maxBytes` 限制，所以响应帧不会随输出总量变大。
   */
  readonly maxBuffer?: number;
}

export interface ExecResult {
  /** 退出码；被信号结束时是 `null`（与 Node 的 `spawnSync().status` 一致）。 */
  readonly code: number | null;
  /** 终止信号名（没有信号时 `null`）。 */
  readonly signal?: string | null;
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
}

/** 同步执行的可选钩子（`spawnSync` 的 `stdio` 转发与捕获策略）。 */
export interface RunSyncOptions {
  /**
   * 收到一块输出就回调（`stdio: "inherit"` 的实时转发用）。
   *
   * 回调发生在命令**还在运行**时：VM 侧 `proc-wait` 一有数据就返回，适配层把这一片交给
   * 调用方，再继续等下一片。
   */
  readonly onData?: (stream: "stdout" | "stderr", chunk: Uint8Array) => void;
  /**
   * 哪些流要收集进返回值。
   *
   * `inherit`/`ignore` 在 Node 里不缓冲（也不受 `maxBuffer` 约束），传 `false`；
   * 缺省全收（`execSync`/普通 `pipe`）。
   */
  readonly capture?: { readonly stdout?: boolean; readonly stderr?: boolean };
}

export interface ProcessHost {
  run(spec: ExecSpec): Promise<ExecResult>;
  runSync(spec: ExecSpec, options?: RunSyncOptions): ExecResult;
  /**
   * 流式 spawn（可选）：`child_process.spawn` 用它同步拿真 pid + 实时 stdout/stderr/stdin。
   * 用同步 capability lane（VM 侧 `proc-spawn` 内部 await unkernel 的 spawn 后写回 pid），
   * 这样 `child.pid` 在 spawn 返回时就是真实的 guest pid（kill/进程组才有意义）。
   */
  spawn?(spec: ExecSpec): StreamingProcess;
}

/** 一个正在运行的 guest 进程（宿主侧句柄）。 */
export interface StreamingProcess {
  readonly pid: number;
  /** 写 stdin；`endInput()` 发 EOF。 */
  write(data: Uint8Array): Promise<void>;
  endInput(): Promise<void>;
  /** 发信号（默认 SIGTERM）；真实 guest pid，不是伪造的。 */
  kill(signal?: string): void;
  /** 收到的 stdout/stderr（可能在注册监听前就有数据：实现要缓冲）。 */
  onData(listener: (stream: "stdout" | "stderr", chunk: Uint8Array) => void): void;
  onExit(
    listener: (result: { code: number | null; signal: string | null; error?: string }) => void,
  ): void;
}

/**
 * guest 进程 op 的参数（`proc-spawn`/`proc-wait`/`proc-poll` 共用同一份 wire 形态）。
 *
 * wire 帧的 meta 本来就是 JSON：参数直接按 JSON 传（`args` 是数组、`env` 是对象、
 * 数字是数字），不再压成查询串（没有 NUL 连接、没有 `String(...)` 往返）。
 */
export const execParams = (spec: ExecSpec): Record<string, unknown> => {
  const params: Record<string, unknown> = { cmd: spec.cmd };
  if (spec.args !== undefined && spec.args.length > 0) params.args = [...spec.args];
  if (spec.cwd !== undefined) params.cwd = spec.cwd;
  if (spec.env !== undefined) {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(spec.env)) {
      if (value === undefined) continue;
      // wire 只收字符串（guest 侧按 Node 的 env 语义校验形状）：上游即使漏了隐式转换，
      // 这里也按 Node 的 `${key}=${value}` 语义补上，不把 number 发过去换一个 EINVAL。
      env[key] = typeof value === "string" ? value : String(value);
    }
    if (Object.keys(env).length > 0) params.env = env;
  }
  if (spec.timeoutMs !== undefined && spec.timeoutMs > 0) params.timeoutMs = spec.timeoutMs;
  if (spec.maxBuffer !== undefined && spec.maxBuffer > 0)
    params.maxBuffer = Math.trunc(spec.maxBuffer);
  return params;
};
