/**
 * 子 Node 运行时 Worker 的 supervisor（父侧）+ 帧协议 + 子侧引导：这里只定义帧编解码、
 * `createRuntimeHost`（spawn 由调用方注入）与 `startRuntimeChild`（子 Worker 端）。
 * Node 单测可以用假管道在一进程里把父子两端接起来，不需要浏览器。
 */
import type { LibIndex } from "../loader/bundle.ts";
import { concatBytes, copyBytes } from "../bytes.ts";
import { attachFdTable, FdTable, fdTableOf, MAX_FD_TAG } from "../fs/fd-table.ts";
import { mapFsPaths, type FsHost, type FsStats } from "../fs/host.ts";
import { type RuntimeEvalSpec } from "../loader/eval-entry.ts";
import {
  decodeRuntimeFrame,
  encodeRuntimeFrame,
  type RuntimeBootFrame,
  type RuntimeChildFeatures,
  type RuntimeFrame,
  type RuntimeMessageEvent,
  type RuntimeMessagePort,
  type RuntimeStartFrame,
  type RuntimeTransferable,
} from "./frames.ts";

export * from "./frames.ts";

/** 子运行时挂载 `/opt/dsh` 的位置（与父进程、guest 的 9p 一致）。 */
export const DSH_MOUNT = "/opt/dsh";
/**
 * 启动自检要读的文件。
 *
 * 不能用 `/opt/dsh/package.json`：镜像根目录**没有** package.json（只有 node_modules/
 * bin/ dshweb/），这个路径在真实树里必然 ENOENT。`dshweb/boot.sh` 是镜像启动层固定
 * 存在的文件（见 AGENTS §7.8），既能证明树读通了，也不会随 DSH 版本变。
 */
export const TREE_PROBE_PATH = `${DSH_MOUNT}/dshweb/boot.sh`;
/** 子 Worker 的 capability lane 默认 data SAB：2 MiB（每进程一条，8 MiB×N 会吃光内存）。 */
const DEFAULT_CAPABILITY_DATA_BYTES = 2 * 1024 * 1024;
const DEFAULT_BOOT_TIMEOUT_MS = 15_000;
const DEFAULT_START_TIMEOUT_MS = 30_000;
/** `signal` 帧只是礼貌请求：子 Worker 可能正卡在 `Atomics.wait` 里收不到消息。 */
const DEFAULT_KILL_GRACE_MS = 10_000;
/**
 * 子进程 stdout/stderr 的初始信用窗口（字节）。
 *
 * 父进程把每帧转发给 guest，guest 的 `stdout.write` 被收下后回 credit；窗口用完时子
 * 侧把 Writable 的 write 回调挂起，背压沿 Node 流一路传回脚本。64 KiB = 4 × 16 KiB
 * 帧，够吃掉往返延迟又不会在内存里堆输出。
 */
export const OUTPUT_WINDOW_BYTES = 64 * 1024;
/** 单帧输出/输入的最大字节数（与 guest 侧 kwtty 的 16 KiB 上限对齐）。 */
export const MAX_OUTPUT_CHUNK = 16 * 1024;
export const MAX_STDIN_CHUNK = 16 * 1024;

export const encoder = new TextEncoder();

// 父侧 supervisor。

/**
 * Worker 端点的最小形状（浏览器 `Worker` 直接满足；单测用进程内假管道）。
 *
 * node-runtime 里**不出现** `new Worker`：入口由 app 注入，跨包/构建期约束都留在壳里。
 */
export interface RuntimeMessageEndpoint {
  postMessage(message: unknown, transfer?: RuntimeTransferable[]): void;
  addEventListener(type: "message", listener: (event: RuntimeMessageEvent) => void): void;
  terminate?(): void;
}

import type { RuntimeWasmAssets } from "./assets.ts";

/** 子进程启动需要的 SAB 资产（页面只 fetch 一次，这里按引用转给子 Worker）。 */
export interface RuntimeHostAssets extends RuntimeWasmAssets {
  readonly index: LibIndex;
  /** `node-lib.bundle` 的 SAB。 */
  readonly nodeLib: SharedArrayBuffer;
  /** `dsh-index.json` 的 SAB（/opt/dsh 的索引）。 */
  readonly dshIndex: SharedArrayBuffer;
}

/**
 * capability lane 注入。
 *
 * 浏览器里由 DSH Worker 实现：建 `MessageChannel`，把一端经 `attachClient()` 交给
 * Broker，另一端随 boot 帧 transfer 给子 Worker。Node 单测不传（子进程只用只读树 +
 * 注入的宿主 fs）；传了但实现抛错时会如实失败，不静默降级。
 */
export interface RuntimeHostTransport {
  attach?(clientId: string, dataBytes: number): RuntimeMessagePort;
  detach?(clientId: string): void;
}

export interface RuntimeHello {
  readonly pid: number;
  readonly nodeVersion: string;
  readonly ms: number;
  readonly treeProbeBytes: number | null;
}

export interface RuntimeExit {
  readonly code: number | null;
  readonly signal: string | null;
}

export interface RuntimeStartOptions {
  /** 脚本模式：入口模块路径（相对路径按 cwd 解析）。与 `eval` 二选一。 */
  readonly script?: string;
  /** `-e/-p` 模式：直接执行源码。与 `script` 二选一。 */
  readonly eval?: RuntimeEvalSpec;
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** 覆盖子运行的 `process.pid`（guest 命令传 guest 里的真实 pid）。 */
  readonly pid?: number;
  /** 子运行的 `process.ppid`（guest 里的父进程 pid）；缺省 0。 */
  readonly ppid?: number;
  /** guest 里的进程组 id；`process.kill(-pgid)` 用。 */
  readonly pgid?: number;
  /** guest 里的 uid/gid（`process.getuid/getgid` 报它）；缺省 0。 */
  readonly uid?: number;
  readonly gid?: number;
  /** 三条 stdio 哪条是终端；缺省全是 false。 */
  readonly isTTY?: {
    readonly stdin: boolean;
    readonly stdout: boolean;
    readonly stderr: boolean;
  };
  /** 终端宽高；缺省 0（与 guest 侧 `HostCommandContext` 一致）。 */
  readonly cols?: number;
  readonly rows?: number;
  /** 缺省：脚本模式 `["/usr/bin/node", script]`，eval 模式 `["/usr/bin/node"]`。 */
  readonly argv?: readonly string[];
}

export interface RuntimeRunResult extends RuntimeExit {
  /** 子运行的 `process.pid`（guest 里的真实 pid；start-ok 之后就是它）。 */
  readonly pid: number;
  readonly hello: RuntimeHello;
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
}

export interface RuntimeChild {
  /**
   * 进程身份：**start-ok 之后是 guest 里的真实 pid**（start 帧的 pid）；还没 start 时
   * 返回宿主分配的合成 pid（只用于启动诊断，不能当成进程身份）。
   */
  readonly pid: number;
  /** 宿主侧合成的诊断 pid（spawn 时分配）；真正的进程身份是 {@link pid}。 */
  readonly hostPid: number;
  /** 取一条附加通道（`spawn({channels:["http"]})` 建立的；名字不存在返回 undefined）。 */
  channel(name: string): RuntimeMessagePort | undefined;
  readonly hello: RuntimeHello;
  onStdout(listener: (chunk: Uint8Array) => void): () => void;
  onStderr(listener: (chunk: Uint8Array) => void): () => void;
  /** 脚本读 stdin 时子进程要一帧；调用方据此去 guest 拉数据（拉模式，不预读）。 */
  onStdinWant(listener: (max: number) => void): () => void;
  /** 发送 start 帧并等 start-ok（30 s 超时）。一个子 Worker 只跑一条 cmd。 */
  start(options: RuntimeStartOptions): Promise<void>;
  writeStdin(chunk: Uint8Array): void;
  /** guest stdin 结束。 */
  endStdin(): void;
  /** 归还输出信用（guest 收下一帧后调用；子侧窗口 64 KiB）。 */
  grantCredit(stream: "stdout" | "stderr", bytes: number): void;
  /** 礼貌信号：发 signal 帧，宽限 `killGraceMs`（默认 10 s）后 terminate。 */
  kill(signal?: string): void;
  /** 直接终止子 Worker；`exited` 以 `{code:null, signal:"SIGKILL"}` 结束。 */
  terminate(): void;
  readonly exited: Promise<RuntimeExit>;
}

/** 宿主外网配置（随 boot 帧下发；host 级，所有子进程一致）。 */
export interface RuntimeNetworkConfig {
  /**
   * 公网是否全部由 guest 内核承载（`path` 为 wisp / tailnet）。
   * 此时所有地址都走 capd，不再需要页面侧的 wisp 传输。
   */
  readonly allGuest?: boolean;
  /** 额外归 guest 的 IPv4 网段（tailnet `100.64.0.0/10`、acceptRoutes 子网）。 */
  readonly guestCidrs?: readonly string[];
  /** 是否允许 HTTP(S) 落到宿主（浏览器）fetch；`false` = 彻底没有公网。 */
  readonly pageFetchFallback?: boolean;
}

export interface RuntimeHostOptions {
  /** 起一个子 Worker；浏览器实现是 Vite 的 `new Worker(new URL(...))`。 */
  readonly spawnWorker: () => RuntimeMessageEndpoint;
  readonly assets: RuntimeHostAssets;
  readonly transport?: RuntimeHostTransport;
  /** 子进程 capability lane 的 data SAB 大小（默认 1 MiB；同一 host 下所有子进程共用）。 */
  readonly capabilityDataBytes?: number;
  /**
   * 每个子进程都要建立的附加双向通道（名字 → `createChannel(name)` 建出的一对端口）。
   *
   * **host 级**：DSH 主进程与普通 guest `node` 命令拿到同一组通道（同参数同能力）。
   * 以前放在 `spawn()` 上，结果"谁能用 node-pty / worker_threads"取决于调用点有没有写对，
   * 这正是 DSH 与普通命令能力不一致的来源。
   */
  readonly channels?: readonly string[];
  /** 外网配置（宿主 wisp 服务器列表）；host 级，所有子进程一致。 */
  readonly network?: RuntimeNetworkConfig;
  /** 建附加双向通道的工厂；`channels` 非空时必须提供。 */
  readonly createChannel?: RuntimeChannelFactory;
  readonly bootTimeoutMs?: number;
  readonly startTimeoutMs?: number;
  /**
   * `kill()` 的优雅宽限（毫秒）：先发 signal 帧让脚本自己收尾，宽限用完还没退出才
   * terminate 子 Worker。
   *
   * 为什么默认 10 s：真 Node 的 SIGTERM handler 可以做很长的清理（DSH 的 profile
   * 关停自身宽限 5 s，要 dispose 整棵插件树并刷数据盘）；宽限太短等于没有优雅关停。
   * 普通 `node -e` 想快杀可以显式调小。
   */
  readonly killGraceMs?: number;
  readonly onLog?: (message: string) => void;
}

export interface RuntimeHostStats {
  /** hello 成功的子运行时数。 */
  readonly boots: number;
  /** 最近 128 次 `hello.ms`（子侧自测的 boot 耗时，毫秒）。 */
  readonly bootMs: readonly number[];
  /** spawn 失败次数（boot 超时 / boot-fail / Worker 崩溃）。 */
  readonly bootFailures: number;
}

export interface RuntimeHost {
  /**
   * 起一个子 Worker 并等 hello；失败时抛出真实原因（boot 超时/boot-fail/Worker 崩溃）。
   * `options` 可覆盖 capability lane 大小、要启用的能力与附加通道。
   */
  spawn(options?: ChildSpawnOptions): Promise<RuntimeChild>;
  /** 起子进程 → start → 收集输出 → 等退出。便捷 API；流式场景直接用 `spawn()`。 */
  run(options: RuntimeStartOptions): Promise<RuntimeRunResult>;
  /** 终止所有还活着的子 Worker（页面刷新/宿主 dispose 时调用）。 */
  dispose(): void;
  /** 诊断：boot 次数/耗时与失败次数（只读快照）。 */
  readonly stats: RuntimeHostStats;
}

/**
 * 父侧建一条双向附加通道的工厂（浏览器里是 `new MessageChannel()`；单测用内存假端口）。
 *
 * `name` 是请求的通道名（`spawn({channels:["pty"]})` 里的那一个）：宿主按名字决定谁持有
 * 本地端（pty 转发、线程服务…）。不传名字的通道在宿主侧没有消费者。
 */
export type RuntimeChannelFactory = (name: string) => {
  readonly local: RuntimeMessagePort;
  readonly remote: RuntimeMessagePort;
};

/**
 * `spawn()` 的唯一差异项：**过程性覆盖**。
 *
 * 能力（network / 附加通道 / lane 大小）都在 `RuntimeHostOptions` 上，host 级统一；这里只留
 * 进程自己的东西（目前只有 DSH profile 的 `treeAliases`，普通 guest `node` 不写它）。
 */
export interface ChildSpawnOptions {
  /** 子运行时能力开关（随 boot 帧下发）。 */
  readonly features?: RuntimeChildFeatures;
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly settled: () => boolean;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolveValue: (value: T) => void = () => {};
  let rejectValue: (error: unknown) => void = () => {};
  let done = false;
  const promise = new Promise<T>((resolve, reject) => {
    resolveValue = (value) => {
      done = true;
      resolve(value);
    };
    rejectValue = (error) => {
      done = true;
      reject(error);
    };
  });
  // 没人 await 的 deferred 不能变成 unhandled rejection；用 `settled()` 判定后再取。
  promise.catch(() => {});
  return {
    promise,
    settled: () => done,
    resolve: (value) => {
      if (!done) resolveValue(value);
    },
    reject: (error) => {
      if (!done) rejectValue(error);
    },
  };
}

export const errorText = (error: unknown): string =>
  error instanceof Error ? (error.stack ?? error.message) : String(error);

export const isProcessExit = (
  error: unknown,
): error is { code: "ERR_PROCESS_EXIT"; exitCode?: number } =>
  typeof error === "object" &&
  error !== null &&
  (error as { code?: unknown }).code === "ERR_PROCESS_EXIT";

// 进程身份/信号的小工具。

/** Linux 标准信号名（1–31，与 guest 侧 kwcmd/kwtty 的表一致）。 */
const SIGNAL_NAMES: Readonly<Record<number, string>> = {
  1: "SIGHUP",
  2: "SIGINT",
  3: "SIGQUIT",
  4: "SIGILL",
  5: "SIGTRAP",
  6: "SIGABRT",
  7: "SIGBUS",
  8: "SIGFPE",
  9: "SIGKILL",
  10: "SIGUSR1",
  11: "SIGSEGV",
  12: "SIGUSR2",
  13: "SIGPIPE",
  14: "SIGALRM",
  15: "SIGTERM",
  16: "SIGSTKFLT",
  17: "SIGCHLD",
  18: "SIGCONT",
  19: "SIGSTOP",
  20: "SIGTSTP",
  21: "SIGTTIN",
  22: "SIGTTOU",
  23: "SIGURG",
  24: "SIGXCPU",
  25: "SIGXFSZ",
  26: "SIGVTALRM",
  27: "SIGPROF",
  28: "SIGWINCH",
  29: "SIGIO",
  30: "SIGPWR",
  31: "SIGSYS",
};
const SIGNAL_NAME_SET = new Set(Object.values(SIGNAL_NAMES));

/**
 * 把 `process.kill(pid, signal)` 的 signal 归一成 `SIGTERM` 形式。
 *
 * 返回 `null` = 信号 0（只做存在性探测，不投递）。非法信号按 Node 语义抛 EINVAL
 * （`process.kill` 的错误必须是真实 errno，不能吞成 false）。
 */
export function normalizeSignalName(signal: number | string | undefined): string | null {
  if (signal === undefined) return "SIGTERM"; // Node 的 process.kill 缺省 SIGTERM
  if (typeof signal === "number") {
    if (!Number.isInteger(signal) || signal < 0 || signal > 64) {
      throw Object.assign(new Error(`kill: unsupported signal ${String(signal)}`), {
        code: "EINVAL",
      });
    }
    if (signal === 0) return null;
    const name = SIGNAL_NAMES[signal];
    if (name === undefined) {
      throw Object.assign(new Error(`kill: unsupported signal ${String(signal)}`), {
        code: "EINVAL",
      });
    }
    return name;
  }
  const trimmed = signal.trim();
  if (trimmed === "0") return null;
  const upper = trimmed.toUpperCase();
  const name = upper.startsWith("SIG") ? upper : `SIG${upper}`;
  if (!SIGNAL_NAME_SET.has(name)) {
    throw Object.assign(new Error(`kill: unsupported signal ${JSON.stringify(signal)}`), {
      code: "EINVAL",
    });
  }
  return name;
}

/** 子进程 stdio 的 fd 面（fd 0/1/2 不落到 capd 的真 fd 上，见 `createStdioFsHost`）。 */
export interface ChildStdioHost {
  /** 写 fd 1/2；返回写入字节数。同步 API 不做端到端背压（不能阻塞 Worker 线程）。 */
  write(fd: 1 | 2, chunk: Uint8Array): number;
  /** 读 fd 0；没有已到达的 stdin 数据时返回 0。 */
  read(fd: 0, buffer: Uint8Array, offset: number, length: number): number;
  /** `fs.fstatSync(1)` 等：伪终端/管道的形状（mode 决定 `Stats.isCharacterDevice`）。 */
  fstat(fd: 0 | 1 | 2): FsStats;
}

/** stdio 的伪 stat：TTY 是字符设备，管道是 FIFO（Node 的 `isatty`/颜色判断依赖它）。 */
export function stdioStats(isTTY: boolean): FsStats {
  const now = Date.now();
  return {
    dev: 0,
    mode: (isTTY ? 0o020000 : 0o010000) | 0o666,
    nlink: 1,
    uid: 0,
    gid: 0,
    rdev: isTTY ? 0x0500 : 0,
    blksize: 4096,
    ino: 0,
    size: 0,
    blocks: 0,
    atimeMs: now,
    mtimeMs: now,
    ctimeMs: now,
    birthtimeMs: now,
  };
}

/**
 * fd 0/1/2 的 stdio 宿主。
 *
 * capd 发的是它自己的小整数 fd（1/2/3…），直接暴露会和 stdio 的 0/1/2 撞车
 * （`fs.writeFileSync` 拿到 fd=1 会被当成写 stdout）。虚拟化现在由 `createCapdFsHost`
 * 通过运行时的单张 `FdTable` 完成（号带属主 tag，永远不落在 0/1/2 上），所以这里
 * **只保留 0/1/2 的语义**，其余 fd 原样转给 base。
 */
export function createStdioFsHost(base: FsHost, stdio: ChildStdioHost, table?: FdTable): FsHost {
  const isStdio = (fd: number): fd is 0 | 1 | 2 => fd === 0 || fd === 1 || fd === 2;
  const unsupported = (syscall: string, fd: number): never => {
    throw Object.assign(
      new Error(`${syscall}: EINVAL: stdio fd ${String(fd)} does not support this operation`),
      {
        code: "EINVAL",
        errno: -22,
        syscall,
        path: undefined,
      },
    );
  };
  const host: FsHost = {
    ...base,
    open(path, flags, mode) {
      return base.open(path, flags, mode);
    },
    close(fd) {
      if (isStdio(fd)) return; // stdio 由 runtime 管理：关 stdout 不能连带关掉 capd 的真 fd
      base.close(fd);
    },
    read(fd, buffer, offset, length, position) {
      if (fd === 0) return stdio.read(0, buffer, offset, length);
      return base.read(fd, buffer, offset, length, position);
    },
    write(fd, buffer, offset, length, position) {
      if (fd === 1 || fd === 2) return stdio.write(fd, buffer.subarray(offset, offset + length));
      return base.write(fd, buffer, offset, length, position);
    },
    fstat(fd) {
      return isStdio(fd) ? stdio.fstat(fd) : base.fstat(fd);
    },
    fsync(fd) {
      if (!isStdio(fd)) base.fsync(fd);
    },
    fdatasync(fd) {
      if (!isStdio(fd)) base.fdatasync(fd);
    },
    flock(fd, op) {
      if (isStdio(fd)) {
        throw Object.assign(new Error(`EINVAL: flock on stdio fd ${String(fd)}`), {
          code: "EINVAL",
          errno: -22,
          syscall: "flock",
        });
      }
      const flock = base.flock;
      if (flock === undefined) {
        throw Object.assign(new Error("ENOTSUP: flock is not available on this filesystem"), {
          code: "ENOTSUP",
          errno: -95,
          syscall: "flock",
        });
      }
      flock.call(base, fd, op);
    },
    fchmod(fd, mode) {
      if (isStdio(fd)) unsupported("fchmod", fd);
      else base.fchmod(fd, mode);
    },
    fchown(fd, uid, gid) {
      if (isStdio(fd)) unsupported("fchown", fd);
      else base.fchown(fd, uid, gid);
    },
    ftruncate(fd, length) {
      if (isStdio(fd)) unsupported("ftruncate", fd);
      else base.ftruncate(fd, length);
    },
    futimes(fd, atime, mtime) {
      if (isStdio(fd)) unsupported("futimes", fd);
      else base.futimes(fd, atime, mtime);
    },
  };
  // 组合器：stdio 与 base 共用同一张 fd 表（运行时把它传进来；单测不传时自建一张）。
  let fdTable = table ?? fdTableOf(base) ?? new FdTable();
  attachFdTable(host, {
    get: () => fdTable,
    set: (next) => {
      fdTable = next;
    },
  });
  return host;
}

/**
 * `/proc/self` → `/proc/<guest pid>` 的路径重写。
 *
 * 为什么需要：capd 的根是 `/`，但它在**自己的进程里**解析 `/proc/self` —— 直接透传会让
 * 子脚本读到 capd 的 stat/status（语义错误）。`/proc/<pid>` 是真实路径，capd 能读；
 * 只重写 `/proc/self` 前缀，其它 `/proc` 视图仍由 proc-fs 处理。
 */
export function createSelfProcHost(base: FsHost, pidOf: () => number): FsHost {
  const rewrite = (value: string): string => {
    if (!value.startsWith("/proc/self")) return value;
    if (value === "/proc/self" || value === "/proc/self/") return `/proc/${String(pidOf())}`;
    if (!value.startsWith("/proc/self/")) return value;
    return `/proc/${String(pidOf())}${value.slice("/proc/self".length)}`;
  };
  return {
    // `symlink` 的 target 也改写（与 cwd 宿主相反，见 mapFsPaths 的 mapTarget）。
    ...mapFsPaths(base, rewrite, { mapTarget: true }),
    /** `/proc/self` 本身不是真链接：readlink 必须给 pid 字符串，不能问 capd。 */
    readlink: (path: string) =>
      path === "/proc/self" ? String(pidOf()) : base.readlink(rewrite(path)),
  };
}

/** 父进程分配的 pid：浏览器里没有真实 pid，用一个单调整数（同一宿主内不重复）。 */
let nextPid = 1000;

export function createRuntimeHost(options: RuntimeHostOptions): RuntimeHost {
  const log = options.onLog ?? (() => {});
  const transport = options.transport ?? {};
  const bootTimeoutMs = options.bootTimeoutMs ?? DEFAULT_BOOT_TIMEOUT_MS;
  const startTimeoutMs = options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
  const killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  const capabilityDataBytes = options.capabilityDataBytes ?? DEFAULT_CAPABILITY_DATA_BYTES;
  /** 活着的子进程：dispose 时统一 terminate（否则页面刷新后线程一直挂着）。 */
  const live = new Set<RuntimeChild>();
  let disposed = false;
  let nextClientId = 1;
  /**
   * 子运行时的 fd 属主 tag。1 留给进程内/父侧运行时（bootstrap、探针），子进程从 2 起；
   * 用完一轮后回绕（同一时刻并存 254 个以上运行时的概率可以忽略）。
   */
  let nextFdTag = 2;
  /** 诊断：boot 耗时与失败次数（合并进 host-worker 前后做回归对比用）。 */
  const stats: { boots: number; bootMs: number[]; bootFailures: number } = {
    boots: 0,
    bootMs: [],
    bootFailures: 0,
  };

  const spawn = (spawnOptions: ChildSpawnOptions = {}): Promise<RuntimeChild> => {
    if (disposed)
      return Promise.reject(new Error("runtime host has been disposed; cannot spawn children"));
    const clientId = `proc-${String(nextClientId++)}`;
    const hostPid = nextPid++;
    const fdOwnerTag = nextFdTag;
    nextFdTag = nextFdTag >= MAX_FD_TAG ? 2 : nextFdTag + 1;
    /** 本 host 下所有子进程统一的 capability lane 大小（没有 per-spawn 覆盖）。 */
    const laneBytes = capabilityDataBytes;
    /** 能力 = host 默认 + spawn 的过程性覆盖（treeAliases）。 */

    /** 附加通道（name → 父侧本地端口）；boot 帧里把 remote 端 transfer 给子 Worker。host 级。 */
    const localChannels = new Map<string, RuntimeMessagePort>();
    const remoteChannels: Record<string, RuntimeMessagePort> = {};
    const hostChannels = options.channels ?? [];
    if (hostChannels.length > 0) {
      const factory = options.createChannel;
      if (factory === undefined) {
        return Promise.reject(
          new Error(
            "RuntimeHostOptions.channels requires the RuntimeHostOptions.createChannel factory",
          ),
        );
      }
      for (const name of hostChannels) {
        const pair = factory(name);
        localChannels.set(name, pair.local);
        remoteChannels[name] = pair.remote;
      }
    }
    /**
     * start-ok 到达后填入 guest 里的真实 pid。
     *
     * 1:1 绑定：子进程的进程身份以 guest 为准（`ps`/`/proc` 里能核对的那个），宿主合成
     * pid 只用于 spawn 前的诊断。`RuntimeChild.pid` 在 start 之后返回它。
     */
    let guestPid: number | undefined;
    let capPort: RuntimeMessagePort | undefined;
    if (transport.attach !== undefined) {
      try {
        capPort = transport.attach(clientId, laneBytes);
      } catch (error) {
        return Promise.reject(
          new Error(`failed to acquire child capability lane: ${errorText(error)}`),
        );
      }
    }
    let endpoint: RuntimeMessageEndpoint;
    /** 注销这次 spawn 申请的 capability 客户端；端点没建起来也要注销，不然 Broker 侧泄漏。 */
    const detachLane = (): void => {
      if (capPort === undefined) return;
      capPort = undefined;
      try {
        transport.detach?.(clientId);
      } catch (error) {
        log(`[runtime-host] failed to detach capability client ${clientId}: ${errorText(error)}`);
      }
    };
    try {
      endpoint = options.spawnWorker();
    } catch (error) {
      detachLane();
      return Promise.reject(new Error(`failed to create child Worker: ${errorText(error)}`));
    }

    const hello = deferred<RuntimeHello>();
    const startAck = deferred<void>();
    const exit = deferred<RuntimeExit>();
    const stdoutListeners = new Set<(chunk: Uint8Array) => void>();
    const stderrListeners = new Set<(chunk: Uint8Array) => void>();
    const stdinWantListeners = new Set<(max: number) => void>();
    /** hello 之前所有输出/错误都要能挂住；hello 之后照常分流。 */
    const pendingStderr: Uint8Array[] = [];
    let helloValue: RuntimeHello | undefined;
    let started = false;
    let exitReported = false;
    let bootTimer: ReturnType<typeof setTimeout> | undefined;
    let startTimer: ReturnType<typeof setTimeout> | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const emitStderr = (chunk: Uint8Array): void => {
      if (stderrListeners.size === 0 && exitReported) return;
      for (const listener of stderrListeners) listener(chunk);
      if (stderrListeners.size === 0) pendingStderr.push(chunk);
    };

    const finishExit = (result: RuntimeExit): void => {
      if (exitReported) return;
      exitReported = true;
      if (bootTimer !== undefined) clearTimeout(bootTimer);
      if (startTimer !== undefined) clearTimeout(startTimer);
      if (killTimer !== undefined) clearTimeout(killTimer);
      startAck.reject(
        new Error(
          `child process exited (code=${String(result.code)} signal=${String(result.signal)}) without start-ok`,
        ),
      );
      exit.resolve(result);
      live.delete(child);
      detachLane();
      // 脚本跑完后 Worker 还活着（worker 不会自己退出）：释放线程。
      // postMessage 有序，exit 帧之后不会再有需要的内容，terminate 不会截断已到达的输出。
      queueMicrotask(() => {
        try {
          endpoint.terminate?.();
        } catch {
          // 已经终止过。
        }
      });
    };

    const send = (frame: RuntimeFrame): void => {
      const encoded = encodeRuntimeFrame(frame);
      endpoint.postMessage(encoded.message, encoded.transfer);
    };

    const onMessage = (event: RuntimeMessageEvent): void => {
      let frame: RuntimeFrame | null;
      try {
        frame = decodeRuntimeFrame(event.data);
      } catch (error) {
        log(`[runtime-host] dropping malformed frame: ${errorText(error)}`);
        return;
      }
      if (frame === null) return;
      switch (frame.k) {
        case "hello": {
          if (hello.settled()) return;
          if (bootTimer !== undefined) clearTimeout(bootTimer);
          helloValue = {
            pid: frame.pid,
            nodeVersion: frame.nodeVersion,
            ms: frame.ms,
            treeProbeBytes: frame.treeProbeBytes,
          };
          hello.resolve(helloValue);
          return;
        }
        case "boot-fail": {
          const error = Object.assign(new Error(`child Worker boot failed: ${frame.message}`), {
            code: frame.code ?? "ERR_RUNTIME_HOST_BOOT",
          });
          hello.reject(error);
          finishExit({ code: 1, signal: null });
          return;
        }
        case "start-ok": {
          if (startTimer !== undefined) clearTimeout(startTimer);
          // start-ok 带的是子运行的 `process.pid`（guest 里的真实 pid）；父侧用它覆盖
          // 宿主合成 pid，进程表里才是 `ps` 能核对的那个。
          if (Number.isInteger(frame.pid) && frame.pid > 0) guestPid = frame.pid;
          startAck.resolve();
          return;
        }
        case "stdin-want": {
          for (const listener of stdinWantListeners) listener(frame.max);
          return;
        }
        case "stdout": {
          const bytes = new Uint8Array(frame.chunk);
          for (const listener of stdoutListeners) listener(bytes);
          return;
        }
        case "stderr": {
          emitStderr(new Uint8Array(frame.chunk));
          return;
        }
        case "exit": {
          finishExit({ code: frame.code, signal: frame.signal });
          return;
        }
        default:
          log(`[runtime-host] parent received unexpected frame: ${frame.k}`);
          return;
      }
    };

    endpoint.addEventListener("message", onMessage);
    // Worker 里未捕获异常/脚本加载失败会派发 error 事件；不挂它父进程只能等超时。
    const errorEndpoint = endpoint as unknown as {
      addEventListener?: (
        type: "error",
        listener: (event: { error?: unknown; message?: string; preventDefault?(): void }) => void,
      ) => void;
    };
    errorEndpoint.addEventListener?.("error", (event) => {
      event.preventDefault?.();
      const message =
        event.error === undefined
          ? (event.message ?? "child Worker crashed")
          : errorText(event.error);
      log(`[runtime-host] child Worker error: ${message}`);
      if (!hello.settled()) {
        hello.reject(
          Object.assign(new Error(`child Worker crashed: ${message}`), {
            code: "ERR_RUNTIME_HOST_CRASH",
          }),
        );
      } else {
        emitStderr(encoder.encode(`runtime-host: child Worker crashed\n${message}\n`));
      }
      finishExit({ code: 1, signal: null });
    });

    const child: RuntimeChild = {
      hostPid,
      get pid(): number {
        return guestPid ?? hostPid;
      },
      channel: (name) => localChannels.get(name),
      get hello(): RuntimeHello {
        if (helloValue === undefined) throw new Error("child process has not sent hello yet");
        return helloValue;
      },
      onStdout: (listener) => {
        stdoutListeners.add(listener);
        return () => stdoutListeners.delete(listener);
      },
      onStderr: (listener) => {
        stderrListeners.add(listener);
        // hello 之前的 stderr（例如树解析告警）先补发，避免丢诊断。
        for (const chunk of pendingStderr.splice(0)) listener(chunk);
        return () => stderrListeners.delete(listener);
      },
      onStdinWant: (listener) => {
        stdinWantListeners.add(listener);
        return () => stdinWantListeners.delete(listener);
      },
      async start(startOptions) {
        if (started)
          throw new Error("child process already started; a child Worker runs exactly one cmd");
        await hello.promise;
        if (exitReported) throw new Error("child process already exited; cannot start");
        if ((startOptions.script === undefined) === (startOptions.eval === undefined)) {
          throw new Error("child process start requires exactly one of script / eval");
        }
        started = true;
        const argv =
          startOptions.argv ??
          (startOptions.script === undefined
            ? ["/usr/bin/node"]
            : ["/usr/bin/node", startOptions.script]);
        const frame: RuntimeStartFrame = {
          v: 1,
          k: "start",
          kind: "cmd",
          argv: [...argv],
          cwd: startOptions.cwd,
          ...(startOptions.script === undefined ? {} : { script: startOptions.script }),
          ...(startOptions.eval === undefined ? {} : { eval: startOptions.eval }),
          ...(startOptions.pid === undefined ? {} : { pid: startOptions.pid }),
          ...(startOptions.ppid === undefined ? {} : { ppid: startOptions.ppid }),
          ...(startOptions.pgid === undefined ? {} : { pgid: startOptions.pgid }),
          ...(startOptions.uid === undefined ? {} : { uid: startOptions.uid }),
          ...(startOptions.gid === undefined ? {} : { gid: startOptions.gid }),
          ...(startOptions.isTTY === undefined ? {} : { isTTY: startOptions.isTTY }),
          ...(startOptions.cols === undefined ? {} : { cols: startOptions.cols }),
          ...(startOptions.rows === undefined ? {} : { rows: startOptions.rows }),
          ...(startOptions.env === undefined ? {} : { env: startOptions.env }),
        };
        startTimer = setTimeout(() => {
          startAck.reject(
            new Error(`child process did not return start-ok within ${String(startTimeoutMs)} ms`),
          );
          try {
            endpoint.terminate?.();
          } finally {
            finishExit({ code: null, signal: "SIGKILL" });
          }
        }, startTimeoutMs);
        send(frame);
        await startAck.promise;
      },
      writeStdin(chunk) {
        const copy = copyBytes(chunk);
        send({ v: 1, k: "stdin", chunk: copy.buffer });
      },
      endStdin() {
        if (exitReported) return;
        send({ v: 1, k: "stdin-eof" });
      },
      grantCredit(stream, bytes) {
        if (exitReported || bytes <= 0) return;
        send({ v: 1, k: "credit", stream, bytes });
      },
      kill(signal = "SIGTERM") {
        if (exitReported) return;
        log(
          `[runtime-host] sending ${signal} to child process (grace ${String(killGraceMs)} ms, then SIGKILL)`,
        );
        try {
          send({ v: 1, k: "signal", signal });
        } catch (error) {
          log(`[runtime-host] failed to send signal: ${errorText(error)}`);
        }
        if (killTimer !== undefined) return;
        killTimer = setTimeout(() => {
          log(
            `[runtime-host] child process did not respond to ${signal} within ${String(killGraceMs)} ms; terminating`,
          );
          try {
            endpoint.terminate?.();
          } finally {
            finishExit({ code: null, signal });
          }
        }, killGraceMs);
      },
      terminate() {
        if (exitReported) return;
        // guest 侧的信号名未知（外部 SIGKILL / Worker 失联）时按 SIGKILL 语义硬杀并记日志，
        // 不把"不知道原因"伪装成一次正常的 SIGTERM。
        log(
          "[runtime-host] force-terminating child Worker (guest-side signal unknown, SIGKILL semantics)",
        );
        try {
          endpoint.terminate?.();
        } finally {
          finishExit({ code: null, signal: "SIGKILL" });
        }
      },
      exited: exit.promise,
    };

    live.add(child);
    bootTimer = setTimeout(() => {
      const message = `child Worker did not return hello within ${String(bootTimeoutMs)} ms`;
      hello.reject(new Error(message));
      try {
        endpoint.terminate?.();
      } finally {
        finishExit({ code: null, signal: "SIGKILL" });
      }
    }, bootTimeoutMs);

    const bootFrame: RuntimeBootFrame = {
      v: 1,
      k: "boot",
      index: options.assets.index,
      nodeLib: options.assets.nodeLib,
      dshIndex: options.assets.dshIndex,
      pid: hostPid,
      fdOwnerTag,
      ...(capPort === undefined ? {} : { capPort }),
      capLaneBytes: laneBytes,
      ...(options.assets.tlsWasm === undefined ? {} : { tlsWasm: options.assets.tlsWasm }),
      ...(options.assets.codecWasm === undefined ? {} : { codecWasm: options.assets.codecWasm }),
      ...(options.network === undefined ? {} : { network: options.network }),
      ...(spawnOptions.features === undefined ? {} : { features: spawnOptions.features }),
      ...(Object.keys(remoteChannels).length === 0 ? {} : { channels: remoteChannels }),
    };
    try {
      send(bootFrame);
    } catch (error) {
      hello.reject(new Error(`failed to send boot frame to child Worker: ${errorText(error)}`));
      finishExit({ code: 1, signal: null });
    }

    // hello 到达之前不把 child 交给调用方：父进程拿到 pid 才有意义。
    // 诊断计数放在这里：所有失败路径（boot 超时 / boot-fail / Worker 崩溃）都会让
    // hello.promise reject，所以一处就能覆盖全部分支。
    return hello.promise.then(
      () => {
        stats.boots += 1;
        stats.bootMs.push(child.hello.ms);
        if (stats.bootMs.length > 128) stats.bootMs.splice(0, 64);
        return child;
      },
      (error: unknown) => {
        stats.bootFailures += 1;
        throw error;
      },
    );
  };

  return {
    spawn,
    get stats(): RuntimeHostStats {
      return stats;
    },
    async run(startOptions) {
      const child = await spawn();
      const stdout: Uint8Array[] = [];
      const stderr: Uint8Array[] = [];
      child.onStdout((chunk) => stdout.push(chunk));
      child.onStderr((chunk) => stderr.push(chunk));
      try {
        await child.start(startOptions);
        const result = await child.exited;
        return {
          pid: child.pid,
          hello: child.hello,
          code: result.code,
          signal: result.signal,
          stdout: concatBytes(stdout),
          stderr: concatBytes(stderr),
        };
      } catch (error) {
        // start 失败/等 start-ok 超时：子 Worker 必须收掉，不然线程泄漏。
        child.terminate();
        throw error;
      }
    },
    dispose() {
      disposed = true;
      for (const child of [...live]) child.terminate();
    },
  };
}

// 子侧：在子 Worker 里跑起来。

/** 子 Worker 全局的最小子集（`self` 直接满足；单测用假管道）。 */
