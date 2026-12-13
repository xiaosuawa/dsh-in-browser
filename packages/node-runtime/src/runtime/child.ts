/**
 * 子侧引导：子 Worker 拿到 boot 帧后在这里装配 Node 运行时（fs 栈、模块加载器、
 * capability lane、stdio 与退出路径）。
 *
 * 与父侧 supervisor（`host.ts`）的唯一契约是帧协议（`frames.ts`）：这里不持有
 * Worker 句柄、不调度 spawn，所有宿主差异都由 app 壳注入。
 */

import type { LibIndex } from "../loader/bundle.ts";
import { copyBytes } from "../bytes.ts";
import type { RuntimeWasmAssets } from "./assets.ts";
import {
  createAsyncCapdFsHost,
  createCapdFsHost,
  type CapabilitySyncTransport,
} from "../fs/capd.ts";
import { DEFAULT_FD_TAG, FdTable } from "../fs/fd-table.ts";
import { type FsHost } from "../fs/host.ts";
import { createTreeLocalRoute } from "../fs/local-route.ts";
import { parseDshIndex, type DshIndex } from "../fs/dsh-index.ts";
import { createIndexFsHost } from "../fs/index-host.ts";
import { createOverlayFsHost, type FsAlias } from "../fs/overlay-host.ts";
import { normalizeAbsolute, createCwdFsHost } from "../fs/paths.ts";
import { runEvalEntry, type RuntimeEvalSpec } from "../loader/eval-entry.ts";
import { createNodeRuntime, type NodeRuntime } from "../index.ts";
import { setPageFetchFallback } from "../net/http-fetch.ts";
import { ModuleLoader, type PathModule } from "../loader/module-loader.ts";
import { type ExecResult, type ExecSpec, type ProcessHost } from "../process/capd.ts";
import { createVmProcessHost } from "../process/vm.ts";
import { processExitError } from "../process/process.ts";
import { createProcFsHost } from "../fs/procfs.ts";
import {
  decodeRuntimeFrame,
  encodeRuntimeFrame,
  type RuntimeBootFrame,
  type RuntimeChildFeatures,
  type RuntimeChildFrame,
  type RuntimeFrame,
  type RuntimeMessageEvent,
  type RuntimeMessagePort,
  type RuntimeStartFrame,
  type RuntimeTransferable,
} from "./frames.ts";
import {
  type RuntimeMessageEndpoint,
  type ChildStdioHost,
  DSH_MOUNT,
  TREE_PROBE_PATH,
  OUTPUT_WINDOW_BYTES,
  MAX_OUTPUT_CHUNK,
  MAX_STDIN_CHUNK,
  errorText,
  isProcessExit,
  normalizeSignalName,
  stdioStats,
  createStdioFsHost,
  createSelfProcHost,
} from "./host.ts";

const encoder = new TextEncoder();

export interface RuntimeChildScope {
  postMessage(message: unknown, transfer?: RuntimeTransferable[]): void;
  addEventListener(type: "message", listener: (event: RuntimeMessageEvent) => void): void;
}

export interface RuntimeChildOptions extends RuntimeWasmAssets<Uint8Array> {
  readonly scope: RuntimeChildScope;
  /**
   * 从 boot 帧的端口建 capability 同步传输。
   *
   * 浏览器里由 app 注入 `attachDshCapabilityClient(port,{dataBytes})`：
   * node-runtime 不能反向依赖 runtime 包，所以这个工厂放在壳里。
   */
  readonly capabilityFromPort?: (
    port: RuntimeMessagePort,
    dataBytes: number | undefined,
    /** fd 属主 realm（= boot 帧的 fdOwnerTag）；客户端把它写进 sync-init。 */
    realm?: number,
  ) => CapabilitySyncTransport;
  /** 单测/宿主直连：直接给同步传输，忽略 boot 帧的 capPort。 */
  readonly capability?: CapabilitySyncTransport;
  /** 预留：子 Worker 再起子 Worker（v1 不支持，仍接在参数上以便后续 fork 复用）。 */
  readonly spawnWorker?: () => RuntimeMessageEndpoint;
  /**
   * 把子进程的 `console` 装到 `globalThis.console` 并接到 stdout/stderr 帧上。
   *
   * 默认开：浏览器子 Worker 里 Worker 原生 console 页面看不到，必须重定向。Node 单测
   * 在宿主进程里跑同一份代码，覆盖 `globalThis.console` 会把测试框架自己的输出也劫持
   * 进 stdout 帧 —— 所以单测传 `false`，改用 `process.stdout.write` 验证。
   */
  readonly installConsole?: boolean;
  readonly onLog?: (message: string) => void;
  /**
   * 子侧装配完运行时后的挂接点（app Worker 入口用它装 pty/worker_threads/虚拟模块）。
   *
   * 为什么是回调：这些模块的装配需要 loader/fs/path，且某些适配器要用 runtime 包的
   * 线协议（node-runtime 不能反向依赖 runtime）。app 的 Worker 入口（同一线程）拿到
   * 这些对象后按 features/channels 自己装，node-runtime 保持通用。
   */
  readonly wire?: (context: RuntimeWireContext) => void;
}

/** {@link RuntimeChildOptions.wire} 的上下文。 */
export interface RuntimeWireContext {
  readonly runtime: NodeRuntime;
  readonly loader: ModuleLoader;
  readonly path: PathModule;
  readonly fs: FsHost;
  /** `/opt/dsh` 只读树（worker_threads 虚拟模块建独立 loader 时要同一份索引）。 */
  readonly dshIndex: { readonly mountPath: string; readonly index: DshIndex };
  readonly features: RuntimeChildFeatures | undefined;
  /** host 级外网配置（出网策略）；缺省只装 guest 网络。 */
  readonly network?: {
    readonly allGuest?: boolean;
    readonly guestCidrs?: readonly string[];
    readonly pageFetchFallback?: boolean;
  };
  /** 附加通道（boot 帧 transfer 进来的；name → 端口）。 */
  readonly channels: Readonly<Record<string, RuntimeMessagePort>>;
}

/**
 * 子进程在 guest 里的动态身份。
 *
 * boot 时只知道宿主 pid（guest 的 pid 要到 start 帧才到），之后由 `runScript` 补齐；
 * `process.ppid` 与 `process.getuid()` 等**实时读**这个对象，所以 start 之后立刻生效。
 */
interface ChildIdentity {
  pid: number;
  ppid: number;
  pgid: number;
  uid: number;
  gid: number;
  euid: number;
  egid: number;
}

interface ChildRuntime {
  readonly runtime: NodeRuntime;
  readonly loader: ModuleLoader;
  readonly path: PathModule;
  readonly fs: FsHost;
  readonly identity: ChildIdentity;
}

function createLoggedProcessHost(
  transport: CapabilitySyncTransport,
  log: (message: string) => void,
): ProcessHost {
  const inner = createVmProcessHost(transport);
  const decoder = new TextDecoder();
  const summary = (spec: ExecSpec): string =>
    `cmd=${JSON.stringify(spec.cmd)} args=${JSON.stringify([...(spec.args ?? [])])} cwd=${spec.cwd ?? "-"} ` +
    `envKeys=${String(Object.keys(spec.env ?? {}).length)} stdin=${String(spec.input?.byteLength ?? 0)}B timeout=${String(spec.timeoutMs ?? 0)}`;
  const describe = (result: ExecResult): string =>
    `code=${String(result.code)} stdout=${String(result.stdout.byteLength)}B stderr=${String(result.stderr.byteLength)}B ` +
    `stdoutHead=${JSON.stringify(decoder.decode(result.stdout.subarray(0, 120)))} stderrHead=${JSON.stringify(decoder.decode(result.stderr.subarray(0, 120)))}`;
  return {
    runSync(spec: ExecSpec): ExecResult {
      const started = performance.now();
      try {
        const result = inner.runSync(spec);
        log(
          `[process-host] runSync ${summary(spec)} -> ${describe(result)} (${(performance.now() - started).toFixed(1)}ms)`,
        );
        return result;
      } catch (error) {
        log(`[process-host] runSync ${summary(spec)} threw ${errorText(error)}`);
        throw error;
      }
    },
    async run(spec: ExecSpec): Promise<ExecResult> {
      const started = performance.now();
      try {
        const result = await inner.run(spec);
        log(
          `[process-host] run ${summary(spec)} -> ${describe(result)} (${(performance.now() - started).toFixed(1)}ms)`,
        );
        return result;
      } catch (error) {
        log(`[process-host] run ${summary(spec)} threw ${errorText(error)}`);
        throw error;
      }
    },
  };
}

/**
 * 带诊断日志的 FsHost：记录 open/read/close 与 fd→path，定位"某个文件被读成空/
 * 内容泄漏"的问题。只在 features.diagnostics 的 DSH 子进程里套一层。
 */
function createLoggedFsHost(base: FsHost, log: (message: string) => void): FsHost {
  const paths = new Map<number, string>();
  return {
    ...base,
    open(path, flags, mode) {
      const fd = base.open(path, flags, mode);
      paths.set(fd, path);
      log(`[fs] open ${path} flags=${String(flags)} -> fd=${String(fd)}`);
      return fd;
    },
    read(fd, buffer, offset, length, position) {
      const count = base.read(fd, buffer, offset, length, position);
      if (count === 0 || paths.has(fd)) {
        log(`[fs] read fd=${String(fd)} (${paths.get(fd) ?? "?"}) ${String(count)}B`);
      }
      return count;
    },
    write(fd, buffer, offset, length, position) {
      const count = base.write(fd, buffer, offset, length, position);
      if (paths.has(fd))
        log(`[fs] write fd=${String(fd)} (${paths.get(fd) ?? "?"}) ${String(count)}B`);
      return count;
    },
    close(fd) {
      const path = paths.get(fd);
      paths.delete(fd);
      base.close(fd);
      if (path !== undefined) log(`[fs] close fd=${String(fd)} (${path})`);
    },
  };
}

interface ChildRuntimeOptions extends RuntimeWasmAssets<Uint8Array> {
  readonly transport: CapabilitySyncTransport;
  readonly assets: { readonly index: LibIndex; readonly bytes: Uint8Array };
  readonly dshIndex: DshIndex;
  readonly cwd: string;
  readonly env: Record<string, string | undefined>;
  readonly argv: string[];
  readonly pid: number;
  /** fd 表的属主 tag（见 {@link RuntimeBootFrame.fdOwnerTag}）；缺省 1。 */
  readonly fdOwnerTag?: number;
  readonly stdout: { write(chunk: string | Uint8Array): unknown };
  readonly stderr: { write(chunk: string | Uint8Array): unknown };
  /** fd 0/1/2 的 stdio 宿主（`fs.writeSync(1)` 走 stdout 帧，不写 capd 的真 fd）。 */
  readonly stdio?: ChildStdioHost;
  /** `process.kill(process.pid, signal)`：由父/宿主决定优雅退出（见 startRuntimeChild 的 handleSignal）。 */
  readonly onSelfSignal?: (signal: string) => void;
  /** 能力开关（tree aliases / diagnostics）。 */
  readonly features?: RuntimeChildFeatures;
  /**
   * `process.exit(code)` 的退出动作：在抛哨兵之前调用，负责让退出真正发生
   * （emit `exit` 监听者 + 通过 `exit` 帧把码交回宿主）。见 `startRuntimeChild` 的调用点。
   */
  readonly onProcessExit?: (code: number) => void;
  /**
   * 诊断日志：子侧 runtime-host 的 process host 每次 exec 的输入/输出摘要。
   * 由 startRuntimeChild 接到子进程 stderr 帧上（只在 features.diagnostics 时传）。
   */
  readonly onLog?: (message: string) => void;
}

/**
 * 组一个「子进程形态」的 Node 运行时：fs 相对路径按 `process.cwd()` 解析、`child_process`
 * 是空宿主（嵌套 fork 如实 ENOTSUP）、不装 http 假面。另外接三条真进程语义：
 * `process.kill` → capd `/kill`；`/proc` 虚拟视图且 `/proc/self` 重映射到 guest pid；
 * fd 0/1/2 的 stdio 宿主（`fs.writeSync(1)` 写 stdout 帧，不写 capd 的真 fd）。
 */
function createChildRuntime(options: ChildRuntimeOptions): ChildRuntime {
  const diagnostic = options.onLog ?? (() => {});
  // 运行时唯一一张 fd 表：capd 的真 fd 在这里换号，stdio/proc/树/预取共用它。
  const fdTable = new FdTable(options.fdOwnerTag ?? DEFAULT_FD_TAG);
  const capdFs = createCapdFsHost(options.transport, fdTable);
  const treeFs = createIndexFsHost(options.dshIndex, DSH_MOUNT, capdFs, fdTable);
  // DSH profile 的 `node_modules/<scope>` 是软链，overlay 是纯词法前缀路由；
  // 不做别名，模块解析会绕回 capd。别名是纯数据，从 boot 帧来。
  const aliases: FsAlias[] = (options.features?.treeAliases ?? []).map((alias) => ({
    from: alias.from,
    to: alias.to,
  }));
  const overlay = createOverlayFsHost(
    DSH_MOUNT,
    treeFs,
    capdFs,
    aliases.length === 0 ? undefined : aliases,
    fdTable,
  );
  let runtime: NodeRuntime | null = null;
  /** guest 身份（boot 时只有宿主 pid；start 帧到了由 runScript 补齐）。 */
  const identity: ChildIdentity = {
    pid: options.pid,
    ppid: 0,
    pgid: 0,
    uid: 0,
    gid: 0,
    euid: 0,
    egid: 0,
  };
  /**
   * `process.kill(pid, signal)` 的宿主实现。
   *
   * 规则（Node 语义 + guest 真信号）：
   *   - 自指（pid === 自己的 guest pid）：走 `onSelfSignal` 优雅退出（有监听者先 emit，
   *     没有监听者按默认动作 exit by signal）；signal 0 只做存在性探测返回 true。
   *   - 其它 pid（含负数 = 进程组）：**原样**转到 capd `/kill`，由 guest 内核投递真信号。
   *     失败时 capd 的真实 errno（ESRCH/EPERM/EINVAL）原样抛出，不吞成 false。
   */
  const kill = (pid: number, signal?: number | string): boolean => {
    if (pid === identity.pid && identity.pid > 0) {
      const name = normalizeSignalName(signal);
      if (name === null) return true; // signal 0：自己一定存在
      const onSelfSignal = options.onSelfSignal;
      if (onSelfSignal === undefined) {
        throw Object.assign(
          new Error("kill: child runtime has no self-signal channel (runtime-host not wired)"),
          {
            code: "ENOSYS",
          },
        );
      }
      onSelfSignal(name);
      return true;
    }
    const params: Record<string, unknown> = { pid };
    // capd 的 /kill 同时接受名字（SIGINT）与数字（2）；数字 0 原样透传（存在性探测）。
    if (signal !== undefined) params.signal = typeof signal === "number" ? String(signal) : signal;
    options.transport.sync("kill", params);
    return true;
  };
  // cwd 取运行时的 `process.cwd()`：脚本可以 `process.chdir()`，相对路径要立刻跟着变。
  const cwdFs: FsHost = createCwdFsHost(overlay, () => runtime?.process.cwd() ?? options.cwd);
  // `/proc` 虚拟视图在最外层（与 DSH 主进程同款），随后把 `/proc/self` 重映射到 guest pid。
  const procFs = createProcFsHost(cwdFs, options.transport, {}, fdTable);
  const selfFs = createSelfProcHost(procFs, () => identity.pid);
  const baseFs: FsHost =
    options.stdio === undefined ? selfFs : createStdioFsHost(selfFs, options.stdio, fdTable);
  // 诊断：DSH 子进程的 fs 事件（open/read/close）接到 stderr 帧；普通 node 命令不套。
  const fs: FsHost =
    options.features?.diagnostics === true ? createLoggedFsHost(baseFs, diagnostic) : baseFs;
  // 真异步 fs lane（DSH 启动期的 fs 探测很多，同步 microtask 路径会拖慢 boot）。
  // 本地路由与父侧 bootstrap 共用 `createTreeLocalRoute`：别名与挂载链祖先同样就地读树，
  // 否则 `fs.promises` 走 profile 的 `node_modules/<scope>` 明细会绕回 capd。
  const treeRoute = createTreeLocalRoute({
    mountPath: DSH_MOUNT,
    host: treeFs,
    ...(aliases.length === 0 ? {} : { aliases }),
  });
  const asyncFs =
    typeof options.transport.request === "function"
      ? createAsyncCapdFsHost(options.transport, {
          local: treeRoute.route,
          localLink: treeRoute.link,
          fdTable,
          treeHost: treeFs,
          procHost: procFs,
          cwd: () => runtime?.process.cwd() ?? options.cwd,
          selfPid: () => identity.pid,
          ...(options.stdio === undefined ? {} : { stdioHost: baseFs }),
        })
      : undefined;

  runtime = createNodeRuntime({
    parts: { index: options.assets.index, bytes: options.assets.bytes },
    ...(options.tlsWasm === undefined ? {} : { tlsWasm: options.tlsWasm }),
    ...(options.codecWasm === undefined ? {} : { codecWasm: options.codecWasm }),
    process: {
      version: options.assets.index.version,
      platform: "linux",
      pid: options.pid,
      ppid: identity.ppid,
      // 身份是动态的（start 帧才到），用 getter 让 getuid/getgid 立刻反映 guest 值。
      identity: () => identity,
      kill,
      cwd: () => options.cwd,
      env: options.env,
      argv: [...options.argv],
      stdout: options.stdout,
      stderr: options.stderr,
      // `process.exit()`：先让宿主把退出决定落地（emit exit + exit 帧），再抛哨兵让当前栈
      // 停下。脚本 catch 掉哨兵也不会变成"退而不出"（那正是真 Node 里不可 catch 的语义）。
      ...(options.onProcessExit === undefined
        ? {}
        : {
            exit: (code: number): never => {
              options.onProcessExit?.(code);
              throw processExitError("exit", code);
            },
          }),
    },
    installGlobals: true,
    fs,
    ...(asyncFs === undefined ? {} : { asyncFs }),
    // capd 的 child_process：子运行时都能用（父侧 bootstrap 不走这里）。
    childProcess: {
      host:
        options.features?.diagnostics === true
          ? createLoggedProcessHost(options.transport, diagnostic)
          : createVmProcessHost(options.transport),
    },
  });

  const path = runtime.require("node:path") as PathModule;
  const loader = new ModuleLoader({
    fs,
    path,
    als: runtime.als,
    builtinRequire: runtime.require,
    process: runtime.process,
    // 子运行时读的是**同一份树容器**：里面已经是构建期预降级过的 function body，
    // 不把索引交给加载器的话，它会把预降级内容当原始源码再包一层 CJS（语义就错了）。
    dshIndex: { mountPath: DSH_MOUNT, index: options.dshIndex },
  });
  runtime.setModuleLoader(loader);
  return {
    runtime,
    loader,
    path,
    fs,
    identity,
  };
}

/** 子 Worker 里脚本输出用的最小 Writable 形状（bundle 里的 Node 流实例满足）。 */
interface ChildOutputWritable {
  write(chunk: string | Uint8Array): boolean;
  isTTY?: boolean;
  columns?: number;
  rows?: number;
  /** tty.WriteStream 的那批光标 API：npm 的进度条（Display/Progress）直接调用。 */
  cursorTo?: (x: number, y?: number | (() => void), callback?: () => void) => boolean;
  moveCursor?: (dx: number, dy: number, callback?: () => void) => boolean;
  clearLine?: (dir: number, callback?: () => void) => boolean;
  clearScreenDown?: (callback?: () => void) => boolean;
  getWindowSize?: () => [number, number];
}

/** 子 Worker 里 stdin 用的最小 Readable 形状。 */
interface ChildStdinReadable {
  push(chunk: Uint8Array | null): unknown;
  readonly readableFlowing?: boolean | null;
  listenerCount?(event: string): number;
}

/** `node:stream` 的结构化最小面：子运行时用的是 bundle 里 Node 自己的实现。 */
interface ChildStreamModule {
  Readable: new (options: {
    read(size: number): void;
    highWaterMark?: number;
  }) => ChildStdinReadable;
  Writable: new (options: {
    write(chunk: Uint8Array, encoding: string, callback: (error?: Error | null) => void): void;
    final(callback: (error?: Error | null) => void): void;
  }) => ChildOutputWritable;
}

/** 一条输出通道的信用窗口。 */
interface ChildOutputChannel {
  readonly k: "stdout" | "stderr";
  window: number;
  /** 窗口用完时挂起的 Writable write 回调；Writable 同一时刻只有一个在飞。 */
  pending: (() => void) | null;
}

/** util.inspect/format 的结构化最小面（bundle 里 Node 的 util 可能缺其中某个）。 */
interface ChildUtilModule {
  format?(...args: unknown[]): string;
  inspect?(value: unknown, options?: unknown): string;
}

/**
 * 子 Worker 入口逻辑。
 *
 * 这个函数返回后子 Worker 就进入事件循环等帧；脚本执行也是异步的（先回 start-ok
 * 再跑），所以父进程能拿到的时序与真实进程一致：start-ok → stdout → exit。
 */
export function startRuntimeChild(options: RuntimeChildOptions): void {
  const log = options.onLog ?? (() => {});
  const scope = options.scope;
  let childRuntime: ChildRuntime | null = null;
  /** boot 帧带来的 host 级外网配置（wire 阶段装配 external transport）。 */
  let childNetwork:
    | {
        readonly allGuest?: boolean;
        readonly guestCidrs?: readonly string[];
        readonly pageFetchFallback?: boolean;
      }
    | undefined;
  let phase: "boot" | "ready" | "started" | "exited" = "boot";
  let exitSent = false;
  /**
   * `process.exit()` 的退出决定是否已经落地（emit `exit` + 发 exit 帧）。
   *
   * 哨兵只负责让脚本的当前栈停下；库把它 `catch` 掉时也要保证进程真的退出（真 Node 的
   * `process.exit()` 本来不可 catch）。见 {@link ChildRuntimeOptions.onProcessExit}。
   */
  let exitRequested = false;
  const startedAt = performance.now();

  // 脚本 stdio 的流式状态。
  // boot 期的诊断用下面的裸 writer（父进程可能还没挂 listener，父侧会缓冲）；脚本运行
  // 期换成真正的 Writable/Readable：`console.log`、`process.stdout.write`、
  // `process.stdin.pipe(process.stdout)` 都要求它们是 Node 流。
  const stdoutChannel: ChildOutputChannel = {
    k: "stdout",
    window: OUTPUT_WINDOW_BYTES,
    pending: null,
  };
  const stderrChannel: ChildOutputChannel = {
    k: "stderr",
    window: OUTPUT_WINDOW_BYTES,
    pending: null,
  };
  let stdinStream: ChildStdinReadable | null = null;
  /** 父进程已经发来 stdin-eof。 */
  let stdinEofReceived = false;
  /** 已经发过 stdin-want、还没收到对应帧。拉模式：一次只要一帧。 */
  let stdinWantOutstanding = false;
  /** 脚本真的读过 stdin（只有这种情况下退出前才等 EOF）。 */
  let stdinRequested = false;
  let resolveStdinEof: (() => void) | null = null;
  const stdinEof = new Promise<void>((resolve) => {
    resolveStdinEof = resolve;
  });
  /** 脚本 stdio 是否终端（start 帧才知道；fd 的 stat 形状与 isTTY 保持一致）。 */
  let stdinIsTTY = false;
  let stdoutIsTTY = false;
  let stderrIsTTY = false;
  /**
   * fd 0 的同步读缓冲：`fs.readSync(0, ...)` 只能消费已经到达的 stdin 帧。
   *
   * 为什么不能阻塞等下一帧：child 是单线程 Worker，等帧要跑事件循环，而 readSync 是同步
   * API —— `Atomics.wait` 会连消息投递一起挡住（死锁）。所以同步读只读缓冲；流式/异步
   * 读走拉模式 stdin-want。两条路共享同一批到达的字节（同时用两者会各拿一次，属已知限制）。
   */
  const stdinBuffer: Uint8Array[] = [];

  const send = (frame: RuntimeChildFrame): void => {
    const encoded = encodeRuntimeFrame(frame);
    scope.postMessage(encoded.message, encoded.transfer);
  };

  const stdoutWriter = {
    write(chunk: string | Uint8Array): boolean {
      const bytes = typeof chunk === "string" ? encoder.encode(chunk) : chunk;
      // 拷一份独立 ArrayBuffer：chunk 的底层可能是 SAB（不能 transfer）。
      const copy = copyBytes(bytes);
      send({ v: 1, k: "stdout", chunk: copy.buffer });
      return true;
    },
  };
  const stderrWriter = {
    write(chunk: string | Uint8Array): boolean {
      const bytes = typeof chunk === "string" ? encoder.encode(chunk) : chunk;
      const copy = copyBytes(bytes);
      send({ v: 1, k: "stderr", chunk: copy.buffer });
      return true;
    },
  };

  /**
   * 一帧输出：按 16 KiB 切帧、扣信用窗口；窗口用完时把 Writable 的回调挂起。
   *
   * `done` 恰好调用一次：窗口还够 → 立刻回调；否则等 credit 帧归还后回调。这就是
   * "guest 收下才 resolve" 一路传回脚本的真背压（而不是在 Worker 里无限排队）。
   */
  const writeOutput = (
    channel: ChildOutputChannel,
    chunk: string | Uint8Array,
    done: () => void,
  ): void => {
    const bytes = typeof chunk === "string" ? encoder.encode(chunk) : chunk;
    if (bytes.byteLength === 0) {
      done();
      return;
    }
    for (let offset = 0; offset < bytes.byteLength; offset += MAX_OUTPUT_CHUNK) {
      // 拷一份独立 ArrayBuffer：chunk 的底层可能是 SAB（不能 transfer）。
      const frameBytes = copyBytes(bytes.subarray(offset, offset + MAX_OUTPUT_CHUNK));
      channel.window -= frameBytes.byteLength;
      send({ v: 1, k: channel.k, chunk: frameBytes.buffer });
    }
    if (channel.window > 0) done();
    else channel.pending = done;
  };

  /**
   * fd 0/1/2 的 stdio 宿主：`fs.writeSync(1/2)` 写 stdout/stderr 帧，`fs.readSync(0)` 读
   * stdin 缓冲，`fs.fstatSync(1)` 给 TTY/FIFO 形状。
   */
  const stdioHost: ChildStdioHost = {
    write(fd, chunk) {
      // 直接发帧，不碰 process.stdout 的 credit 窗口：fs.writeSync 是同步 API，等 credit
      // 就要阻塞 Worker 线程 → 死锁。代价是 fd 写没有端到端背压。
      const k: "stdout" | "stderr" = fd === 2 ? "stderr" : "stdout";
      for (let offset = 0; offset < chunk.byteLength; offset += MAX_OUTPUT_CHUNK) {
        const copy = copyBytes(chunk.subarray(offset, offset + MAX_OUTPUT_CHUNK));
        send({ v: 1, k, chunk: copy.buffer });
      }
      return chunk.byteLength;
    },
    read(_fd, buffer, offset, length) {
      let written = 0;
      while (written < length && stdinBuffer.length > 0) {
        const head = stdinBuffer[0] as Uint8Array;
        const take = Math.min(head.byteLength, length - written);
        buffer.set(head.subarray(0, take), offset + written);
        written += take;
        if (take === head.byteLength) stdinBuffer.shift();
        else stdinBuffer[0] = head.subarray(take);
      }
      return written;
    },
    fstat(fd) {
      const isTTY = fd === 1 ? stdoutIsTTY : fd === 2 ? stderrIsTTY : stdinIsTTY;
      return stdioStats(isTTY);
    },
  };

  /** stdout/stderr 的真 Writable：`console.log` / `process.stdout.write` / pipe 都要求它是流。 */
  const makeOutputWritable = (
    runtime: ChildRuntime,
    channel: ChildOutputChannel,
    isTTY: boolean,
    columns: number,
    rows: number,
  ): ChildOutputWritable => {
    const streamModule = runtime.runtime.require("node:stream") as ChildStreamModule;
    const writable = new streamModule.Writable({
      write(chunk, _encoding, callback) {
        writeOutput(channel, chunk, () => callback());
      },
      final(callback) {
        callback();
      },
    });
    writable.isTTY = isTTY;
    writable.columns = columns;
    writable.rows = rows;
    if (isTTY) {
      // 真 Node 的 TTY stdout/stderr 带 `cursorTo`/`clearLine` 这批方法（tty.WriteStream），
      // npm 的进度条（Display 里的 Progress）在 `isTTY` 时**直接调用**它们。
      // 我们不给的话：`npm view` 一渲染进度就 "this[#k].cursorTo is not a function"，
      // 整个 CLI 崩在输出层（用户看到的是 "Exit handler never called!" + 没有结果）。
      // 写标准 ANSI 序列就是真终端该有的行为（guest 那边是 pty，序列会被终端解释）。
      const ansi = (text: string, callback?: () => void): void => {
        writable.write(text);
        callback?.();
      };
      writable.cursorTo = (x: number, y?: number | (() => void), callback?: () => void) => {
        const row = typeof y === "number" ? y : undefined;
        ansi(
          row === undefined
            ? `\x1b[${String(x + 1)}G`
            : `\x1b[${String(row + 1)};${String(x + 1)}H`,
          typeof y === "function" ? y : callback,
        );
        return true;
      };
      writable.moveCursor = (dx: number, dy: number, callback?: () => void) => {
        const vertical = dy < 0 ? `\x1b[${String(-dy)}A` : dy > 0 ? `\x1b[${String(dy)}B` : "";
        const horizontal = dx < 0 ? `\x1b[${String(-dx)}D` : dx > 0 ? `\x1b[${String(dx)}C` : "";
        ansi(`${vertical}${horizontal}`, callback);
        return true;
      };
      writable.clearLine = (dir: number, callback?: () => void) => {
        ansi(`\x1b[${dir === 1 ? "0" : dir === -1 ? "1" : "2"}K`, callback);
        return true;
      };
      writable.clearScreenDown = (callback?: () => void) => {
        ansi("\x1b[0J", callback);
        return true;
      };
      writable.getWindowSize = (): [number, number] => [columns, rows];
    }
    return writable;
  };

  /** 已经往 stdin 流里推过 EOF（Readable 只允许 push(null) 一次）。 */
  let stdinEofPushed = false;

  /**
   * 真 stdin：拉模式 Readable。
   *
   * 只有脚本读它（`_read` 被调用）时才向父进程要一帧 —— guest 的 stdin 本身就是 pull 流，
   * 不读就不该碰（否则会偷走终端 typeahead / 管道里剩下的数据）。
   */
  const makeStdinReadable = (runtime: ChildRuntime): ChildStdinReadable => {
    const streamModule = runtime.runtime.require("node:stream") as ChildStreamModule;
    const stream = new streamModule.Readable({
      highWaterMark: MAX_STDIN_CHUNK,
      read() {
        stdinRequested = true;
        if (stdinEofReceived) {
          stdinWantOutstanding = false;
          if (!stdinEofPushed) {
            stdinEofPushed = true;
            stdinStream?.push(null);
          }
          return;
        }
        if (stdinWantOutstanding) return;
        stdinWantOutstanding = true;
        send({ v: 1, k: "stdin-want", max: MAX_STDIN_CHUNK });
      },
    });
    return stream;
  };

  /**
   * 子进程的全局 console：脚本里的 `console.log` 必须进 stdout 帧。
   *
   * 为什么不能留给 Worker 原生 console：它在页面/Playwright 里看不到，`__dshweb.exec("node …")`
   * 的结果会是空的。这里用 `node:util` 的 format/inspect，保持 Node 的格式化语义；
   * util 不可用时退化成最小拼接，不静默丢输出。
   */
  const installChildConsole = (runtime: ChildRuntime): void => {
    const processShim = runtime.runtime.process;
    let util: ChildUtilModule = {};
    try {
      util = runtime.runtime.require("node:util") as ChildUtilModule;
    } catch (error) {
      log(
        `[runtime-host] failed to load node:util in child; console falls back to minimal formatting: ${errorText(error)}`,
      );
    }
    const fallback = (value: unknown): string => {
      if (typeof value === "string") return value;
      try {
        return JSON.stringify(value) ?? String(value);
      } catch {
        return String(value);
      }
    };
    const format = (...args: unknown[]): string => {
      if (typeof util.format === "function") {
        try {
          return util.format(...args);
        } catch {
          // 落到最小格式。
        }
      }
      return args.map((arg) => (typeof arg === "string" ? arg : fallback(arg))).join(" ");
    };
    const inspect = (value: unknown, options?: unknown): string => {
      if (typeof util.inspect === "function") {
        try {
          return util.inspect(value, options);
        } catch {
          // 落到 JSON。
        }
      }
      return fallback(value);
    };
    const write = (target: () => unknown, text: string): void => {
      try {
        (target() as { write(chunk: string): unknown }).write(text);
      } catch {
        // 输出流已结束/销毁：console 不能因此把脚本弄崩（与 Node 一致，写到坏 stdout 会报错；
        // 这里退一步只丢弃，进程退出码仍由脚本决定）。
      }
    };
    const out = (): unknown => processShim.stdout;
    const err = (): unknown => processShim.stderr;
    const line = (target: () => unknown, text: string): void => write(target, `${text}\n`);
    const consoleObject: Record<string, unknown> = {
      log: (...args: unknown[]) => line(out, format(...args)),
      info: (...args: unknown[]) => line(out, format(...args)),
      debug: (...args: unknown[]) => line(out, format(...args)),
      dir: (value: unknown, options?: unknown) => line(out, inspect(value, options)),
      trace: (...args: unknown[]) => line(err, `Trace: ${format(...args)}`),
      warn: (...args: unknown[]) => line(err, format(...args)),
      error: (...args: unknown[]) => line(err, format(...args)),
      assert: (condition: unknown, ...args: unknown[]) => {
        if (condition) return;
        line(err, `Assertion failed${args.length === 0 ? "" : `: ${format(...args)}`}`);
      },
      table: (value: unknown) => line(out, inspect(value)),
      time: () => {},
      timeEnd: () => {},
      timeLog: () => {},
      group: () => {},
      groupCollapsed: () => {},
      groupEnd: () => {},
      count: () => {},
      countReset: () => {},
      timeStamp: () => {},
    };
    (globalThis as { console?: unknown }).console = consoleObject;
  };

  /** `-e/-p/--input-type` 执行体：与 Worker `eval: true` 入口共用 `runEvalEntry`。 */
  const runEvalSource = (runtime: ChildRuntime, spec: RuntimeEvalSpec): void => {
    runEvalEntry(
      {
        process: runtime.runtime.process,
        loader: runtime.loader,
        requireBuiltin: (id) => runtime.runtime.require(id),
      },
      spec,
    );
  };

  const formatUncaught = (error: unknown, fallback?: string): string => {
    if (error instanceof Error) {
      const stack = error.stack ?? `${error.name}: ${error.message}`;
      return `Uncaught ${stack}\n`;
    }
    if (typeof error === "string" && error !== "") return `Uncaught ${error}\n`;
    return `Uncaught ${fallback ?? "unknown error"}\n`;
  };

  const sendExit = (code: number | null, signal: string | null): void => {
    if (exitSent || phase === "exited") return;
    // Node 语义：真正退出前**同步**跑 `process.on('exit')` 的监听者（参数是退出码）。
    // npm 的 ExitHandler 就是在这里打印真正的失败原因（`#handleProcessExit`）——
    // 不跑的话 `npm` 失败时只有 exit 1，输出整段消失（排查一次要花很久）。
    // 被信号杀死时不发（Node 里默认信号终止不会触发 'exit'）。
    const runtime = childRuntime;
    if (code !== null && runtime !== null) {
      try {
        runtime.runtime.process.emit("exit", code);
      } catch (error) {
        // 监听者抛错不能阻断退出：Node 会打印后继续退出，我们写到 stderr 帧即可。
        stderrWriter.write(
          `Uncaught ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
        );
      }
    }
    phase = "exited";
    exitSent = true;
    send({ v: 1, k: "exit", code, signal });
  };

  /**
   * 一个信号真的到了脚本（父进程的 signal 帧，或 `process.kill(process.pid, …)`）。
   *
   * Node 语义：有监听者时默认动作被抑制，由监听者决定（DSH 的 SIGTERM handler 会走
   * dispose 再 `process.exit`）；没有监听者时按默认动作退出 —— 我们把这个信号名一路
   * 传回 guest（kwcmd 复位 disposition 后 `raise(sig)`，shell 看到 128+n）。
   */
  function handleSignal(signal: string): void {
    if (exitSent) return;
    const runtime = childRuntime;
    if (runtime === null) {
      // boot/start 之前收到信号：没有脚本可通知，按默认动作结束。
      sendExit(null, signal);
      return;
    }
    const processShim = runtime.runtime.process;
    if (typeof processShim.listenerCount === "function" && processShim.listenerCount(signal) > 0) {
      try {
        processShim.emit(signal);
      } catch (error) {
        // 监听者同步调用了 process.exit()：按 Node 语义立即以该 code 退出。
        if (isProcessExit(error)) {
          sendExit(typeof error.exitCode === "number" ? error.exitCode : 0, null);
          return;
        }
        stderrWriter.write(formatUncaught(error));
        sendExit(1, null);
      }
      return;
    }
    sendExit(null, signal);
  }

  // 脚本里的异步异常（setTimeout 回调等）走 Worker 的 error 事件：映射成 exit 1，
  // 有 ERR_PROCESS_EXIT 时用它的 exitCode（process.exit 在异步回调里也一样）。
  const errorScope = scope as unknown as {
    addEventListener?: (
      type: string,
      listener: (event: {
        error?: unknown;
        reason?: unknown;
        message?: string;
        preventDefault?(): void;
      }) => void,
    ) => void;
  };
  errorScope.addEventListener?.("error", (event) => {
    event.preventDefault?.();
    if (isProcessExit(event.error)) {
      const exitCode = typeof event.error.exitCode === "number" ? event.error.exitCode : 0;
      sendExit(exitCode, null);
      return;
    }
    if (phase !== "boot") stderrWriter.write(formatUncaught(event.error, event.message));
    sendExit(1, null);
  });
  // 脚本的异步收尾里 `process.exit()` 抛出的 ERR_PROCESS_EXIT 会走 unhandledRejection
  // （DSH 的 SIGTERM handler 就是在 dispose 的 promise 里 forceExit）。真 Worker 派发的是
  // unhandledrejection 而不是 error；不接住就只能等父进程宽限后硬杀（等于没有优雅关停）。
  errorScope.addEventListener?.("unhandledrejection", (event) => {
    const reason = event.reason;
    if (reason === undefined) return; // 假 scope（单测）可能把别的消息派到这里
    if (isProcessExit(reason)) {
      // 真 Node 里 `process.exit()` 不产生异常；这里只是哨兵，已经被消费成真实退出码，
      // 必须 preventDefault —— 否则浏览器会把没人 await 的 rejection 打成
      // "Uncaught (in promise) Error: process.exit(0)"（pnpm 的 pass-through 收尾就是
      // `passThruToNpm()` 里 await 之后 `process.exit(status)`，看日志的人会以为是错误）。
      event.preventDefault?.();
      const exitCode = typeof reason.exitCode === "number" ? reason.exitCode : 0;
      sendExit(exitCode, null);
      return;
    }
    if (phase !== "boot") stderrWriter.write(formatUncaught(reason));
    sendExit(1, null);
  });

  const handleBoot = (frame: RuntimeBootFrame): void => {
    if (phase !== "boot") {
      log("[runtime-host] already booted; ignoring duplicate boot frame");
      return;
    }
    childNetwork = frame.network;
    // 浏览器回退的总开关在 boot 帧才到（globals 已按缺省装好）：这里把它对齐。
    setPageFetchFallback(frame.network?.pageFetchFallback !== false);
    try {
      // 只读树**先**解析：这一步是同步的（15–30 ms），必须在 capability lane 起来之前做完。
      // transport 一建立就会发 `sync-init`，Broker 的同步循环随即开跑；把树解析放在后面，
      // 子运行时"lane 已就绪但事件循环卡在解析上"的窗口会顶住所有同步调用。
      const treeStarted = performance.now();
      const index = parseDshIndex(new Uint8Array(frame.dshIndex));
      let transport = options.capability;
      if (
        transport === undefined &&
        frame.capPort !== undefined &&
        options.capabilityFromPort !== undefined
      ) {
        transport = options.capabilityFromPort(frame.capPort, frame.capLaneBytes, frame.fdOwnerTag);
      }
      if (transport === undefined) {
        phase = "exited";
        send({
          v: 1,
          k: "boot-fail",
          message:
            "child runtime has no capability transport: the boot frame has no capPort and no capabilityFromPort was injected.",
          code: "ERR_RUNTIME_HOST_NO_CAPABILITY",
        });
        return;
      }
      // 能力开关（diagnostics / treeAliases）与附加通道（pty 等）。
      const features = frame.features;
      const channels = frame.channels ?? {};
      const runtime = createChildRuntime({
        transport,
        ...(frame.tlsWasm === undefined ? {} : { tlsWasm: new Uint8Array(frame.tlsWasm) }),
        ...(frame.codecWasm === undefined ? {} : { codecWasm: new Uint8Array(frame.codecWasm) }),
        assets: { index: frame.index, bytes: new Uint8Array(frame.nodeLib) },
        dshIndex: index,
        cwd: "/",
        env: {},
        argv: ["/usr/bin/node"],
        pid: frame.pid,
        ...(frame.fdOwnerTag === undefined ? {} : { fdOwnerTag: frame.fdOwnerTag }),
        stdout: stdoutWriter,
        stderr: stderrWriter,
        stdio: stdioHost,
        onSelfSignal: handleSignal,
        // `process.exit()`：退出决定先落地（emit `exit` + exit 帧），再抛哨兵让栈停下。
        // 这样脚本里 `try { process.exit(n) } catch {}` 也不会让进程"退而不出"。
        onProcessExit: (code) => {
          if (exitRequested) return;
          exitRequested = true;
          sendExit(code, null);
        },
        // 诊断：把 process host 的每次 exec 摘要接到 stderr 帧（仅 diagnostics 开启时）。
        onLog: (message) => {
          if (features?.diagnostics === true) stderrWriter.write(`${message}\n`);
        },
        ...(features === undefined ? {} : { features }),
      });
      childRuntime = runtime;
      // app Worker 入口的最后一步装配（pty backend / worker_threads / 网络 / 虚拟模块等）。
      // 装不起来就让这次 boot 直接失败：扩展缺失时"继续跑半个运行时"只会在后面变成
      // 更远、更难解释的报错（父侧看到 boot-fail 并把原因带回页面）。
      try {
        options.wire?.({
          runtime: runtime.runtime,
          loader: runtime.loader,
          path: runtime.path,
          fs: runtime.fs,
          dshIndex: { mountPath: DSH_MOUNT, index },
          features,
          ...(childNetwork === undefined ? {} : { network: childNetwork }),
          channels,
        });
      } catch (error) {
        throw new Error(`runtime extension setup failed: ${errorText(error)}`);
      }
      // 启动自检：只读树必须真的能读；读不到（没有树/文件缺失）时如实给 null。
      let treeProbeBytes: number | null = null;
      try {
        const fs = runtime.runtime.require("node:fs") as {
          readFileSync(path: string): Uint8Array;
        };
        treeProbeBytes = fs.readFileSync(`${TREE_PROBE_PATH}`).byteLength;
      } catch (error) {
        log(`[runtime-host] startup probe failed to read ${TREE_PROBE_PATH}: ${errorText(error)}`);
      }
      const elapsed = performance.now() - startedAt;
      phase = "ready";
      send({
        v: 1,
        k: "hello",
        pid: frame.pid,
        nodeVersion: frame.index.version,
        ms: Math.round(elapsed),
        treeProbeBytes,
      });
      log(
        `[runtime-host] child runtime ready: ${String(index.files)} index entries, parsed in ${(performance.now() - treeStarted).toFixed(0)} ms`,
      );
    } catch (error) {
      phase = "exited";
      send({
        v: 1,
        k: "boot-fail",
        message: `child runtime initialization failed: ${error instanceof Error ? (error.message ?? String(error)) : String(error)}`,
      });
    }
  };

  /** 让脚本排下的微任务/immediate 跑一轮（不把自身算进 NodeRuntime.activity）。 */
  const drainEventLoop = (): Promise<void> =>
    new Promise((resolve) => {
      const timer = setTimeout(resolve, 0);
      (timer as unknown as { unref?: () => void }).unref?.();
    });

  const runScript = async (frame: RuntimeStartFrame): Promise<void> => {
    const runtime = childRuntime;
    if (runtime === null) {
      stderrWriter.write("runtime-host: child runtime has not booted; cannot run script\n");
      sendExit(1, null);
      return;
    }
    const processShim = runtime.runtime.process;
    if (!frame.cwd.startsWith("/")) {
      stderrWriter.write(`runtime-host: cwd must be an absolute path: ${frame.cwd}\n`);
      sendExit(1, null);
      return;
    }
    // 把 start 帧翻译成进程状态：pid / ppid / uid / gid / argv / env / cwd。
    // env 只来自 start 帧（guest 的 env）：子进程的 process.env 是它自己的，不混宿主全局。
    // 进程身份（1:1 绑定）：pid/ppid/uid/gid 全部来自 guest 的 start 帧，宿主合成 pid 只在
    // boot 阶段存在；identity 是动态对象，getuid()/getpid() 立刻反映这里的值。
    if (frame.pid !== undefined) {
      processShim.pid = frame.pid;
      runtime.identity.pid = frame.pid;
    }
    processShim.ppid = frame.ppid ?? 0;
    runtime.identity.ppid = processShim.ppid;
    runtime.identity.pgid = frame.pgid ?? 0;
    runtime.identity.uid = frame.uid ?? 0;
    runtime.identity.euid = runtime.identity.uid;
    runtime.identity.gid = frame.gid ?? 0;
    runtime.identity.egid = runtime.identity.gid;
    processShim.argv.splice(0, processShim.argv.length, ...frame.argv);
    for (const key of Object.keys(processShim.env)) delete processShim.env[key];
    for (const [key, value] of Object.entries(frame.env ?? {})) {
      if (value !== undefined) processShim.env[key] = value;
    }
    processShim.chdir(frame.cwd);

    // 真 stdio：脚本里的 console.log / process.stdout.write / process.stdin.pipe 都靠它们。
    // 必须在脚本开始前装好（脚本第一行就可能写输出/读输入）。
    stdinIsTTY = frame.isTTY?.stdin === true;
    stdoutIsTTY = frame.isTTY?.stdout === true;
    stderrIsTTY = frame.isTTY?.stderr === true;
    stdinStream = makeStdinReadable(runtime);
    processShim.stdin = stdinStream;
    processShim.stdout = makeOutputWritable(
      runtime,
      stdoutChannel,
      stdoutIsTTY,
      frame.cols ?? 0,
      frame.rows ?? 0,
    );
    processShim.stderr = makeOutputWritable(
      runtime,
      stderrChannel,
      stderrIsTTY,
      frame.cols ?? 0,
      frame.rows ?? 0,
    );
    if (options.installConsole !== false) installChildConsole(runtime);

    // start-ok 的 pid 是 guest 里的真实 pid；宿主 pid 父侧本地就有。
    send({ v: 1, k: "start-ok", pid: processShim.pid });
    try {
      if (frame.eval !== undefined) {
        runEvalSource(runtime, frame.eval);
      } else {
        const script = frame.script ?? "";
        const scriptPath = script.startsWith("/")
          ? normalizeAbsolute(script)
          : normalizeAbsolute(`${frame.cwd}/${script}`);
        // 入口按 Node 24 语义走 loadEntry：TLA 入口会被异步求值并返回 Promise，
        // import.meta.main 也由它标记（否则 `node bin.js web` 这类 CLI 入口无法启动）。
        await runtime.loader.loadEntry(scriptPath);
      }
      await drainEventLoop();
      // 只有脚本真的读过 stdin 才等 EOF：`process.stdin.pipe(process.stdout)` 必须等
      // guest 的输入走完再退出；不读 stdin 的脚本（绝大多数）立刻进入空闲检查。
      if (stdinRequested && !stdinEofReceived) {
        await stdinEof;
        await drainEventLoop();
      }

      // 活动句柄归零后，再连续确认 2 个事件循环拍仍为空闲才退出，避免
      // "句柄刚释放，紧接着微任务/setImmediate 里又排了新句柄" 的竞态。
      let idleTicks = 0;
      while (idleTicks < 2 && !exitSent) {
        if (runtime.runtime.activity.isActive()) {
          idleTicks = 0;
          await runtime.runtime.activity.whenIdle();
        } else {
          idleTicks += 1;
          if (idleTicks < 2) await drainEventLoop();
        }
      }

      if (exitSent) return;
      const code = typeof processShim.exitCode === "number" ? processShim.exitCode : 0;
      sendExit(code, null);
    } catch (error) {
      if (isProcessExit(error)) {
        const exitCode = typeof error.exitCode === "number" ? error.exitCode : 0;
        sendExit(exitCode, null);
        return;
      }
      stderrWriter.write(formatUncaught(error));
      sendExit(1, null);
    }
  };

  scope.addEventListener("message", (event) => {
    let decoded: RuntimeFrame | null;
    try {
      decoded = decodeRuntimeFrame(event.data);
    } catch (error) {
      log(`[runtime-host] child received malformed frame: ${errorText(error)}`);
      return;
    }
    if (decoded === null) return;
    switch (decoded.k) {
      case "boot":
        handleBoot(decoded);
        return;
      case "start":
        if (phase !== "ready") {
          stderrWriter.write(`runtime-host: cannot start in state "${phase}"\n`);
          sendExit(1, null);
          return;
        }
        phase = "started";
        void runScript(decoded).catch((error: unknown) => {
          stderrWriter.write(formatUncaught(error));
          sendExit(1, null);
        });
        return;
      case "signal":
        // 真 Node 语义：有监听者 → emit 让它决定（DSH 的 SIGTERM handler 走 dispose 再
        // process.exit）；没有监听者 → 默认动作 exit by signal（父侧把信号名传给 guest）。
        handleSignal(decoded.signal);
        return;
      case "terminate":
        // 父进程随后会 terminate 这个 Worker；这里不需要（也来不及）做清理。
        return;
      case "stdin": {
        if (stdinStream === null) return;
        stdinWantOutstanding = false;
        const bytes = new Uint8Array(decoded.chunk);
        const streamConsuming =
          stdinStream.readableFlowing === true ||
          (stdinStream.listenerCount?.("data") ?? 0) > 0 ||
          (stdinStream.listenerCount?.("readable") ?? 0) > 0;
        if (!streamConsuming) {
          stdinBuffer.push(bytes.slice());
        }
        stdinStream.push(bytes);
        return;
      }
      case "stdin-eof": {
        stdinWantOutstanding = false;
        stdinEofReceived = true;
        if (!stdinEofPushed) {
          stdinEofPushed = true;
          stdinStream?.push(null);
        }
        resolveStdinEof?.();
        return;
      }
      case "credit": {
        // guest 收下了输出：归还窗口，把挂起的 Writable 回调放行（真背压）。
        const channel = decoded.stream === "stdout" ? stdoutChannel : stderrChannel;
        channel.window = Math.min(channel.window + decoded.bytes, OUTPUT_WINDOW_BYTES);
        if (channel.pending !== null && channel.window > 0) {
          const callback = channel.pending;
          channel.pending = null;
          callback();
        }
        return;
      }
      default:
        return;
    }
  });
}
