/**
 * 子运行时 Worker 的**帧协议**：父子两侧共用的帧类型、编码与解码。
 *
 * 版本号属于协议本身（`RUNTIME_HOST_VERSION`）：改帧形状必须同时改版本，否则两端
 * 不同时升级时只能靠报错猜。这里不出现任何宿主/浏览器依赖，单测可以直接引用。
 */

import { MAX_FD_TAG } from "../fs/fd-table.ts";
import type { LibIndex } from "../loader/bundle.ts";
import type { RuntimeEvalSpec } from "../loader/eval-entry.ts";

/** 帧协议版本：不兼容的改动必须改版本号，两端不同时升级时要能一眼看出来。 */
export const RUNTIME_HOST_VERSION = 1;

/**
 * transfer 列表里的条目：实际是 `ArrayBuffer` / `MessagePort`。
 *
 * 不从 DOM 取 `Transferable`/`MessagePort` 这几个全局类型：`packages/image` 的
 * tsconfig（lib 只有 ES2023）也会经 `src/index.ts` 编译到本文件，那边没有 DOM lib。
 * 所以这里用最小结构类型 / 不透明 `object`，把浏览器类型留在 app 壳里。
 */
export type RuntimeTransferable = object;

/** 只用到 `postMessage`/`close` 的端口形状（浏览器 MessagePort 与 Node 单测假端口都满足）。 */
export interface RuntimeMessagePort {
  postMessage(message: unknown, transfer?: RuntimeTransferable[]): void;
  close?(): void;
  /** 父侧/子侧都要能收消息（http/pty 这类附加通道是双向的）。 */
  onmessage?: ((event: RuntimeMessageEvent) => void) | null;
  start?(): void;
}

/** 消息事件的形状（不同 project 的 lib 集合不一致，不引用 DOM 的 MessageEvent）。 */
export interface RuntimeMessageEvent {
  readonly data: unknown;
}

// 帧类型。

/**
 * 子运行时可选能力：父侧决定、随 boot 帧下发的**纯数据**（boot 帧跨 Worker，函数传不过去）。
 * 子侧按这里的开关把已有的通用积木装起来（async fs / capd child_process / tree aliases / 附加端口）。
 */
export interface RuntimeChildFeatures {
  /** 额外诊断日志（默认关）。 */
  readonly diagnostics?: boolean;
  /** 模块解析用的树别名（DSH profile 的 `node_modules/<scope>` 软链路径等）。 */
  readonly treeAliases?: readonly {
    readonly from: string;
    readonly to: string;
  }[];
}

/** 父 → 子：一次性交付运行时资产与子进程自己的能力 lane。 */
export interface RuntimeBootFrame {
  readonly v: 1;
  readonly k: "boot";
  /** `node-runtime/index.json` 的解析结果（按值克隆，很小）。 */
  readonly index: LibIndex;
  /** Node 库 bundle 的 SAB（按引用共享，不 transfer）。 */
  readonly nodeLib: SharedArrayBuffer;
  /** `/opt/dsh` 树容器的 SAB（按引用共享，不 transfer）。 */
  readonly dshIndex: SharedArrayBuffer;
  /** 父进程分配的 pid（子进程 `process.pid` 用它）。 */
  readonly pid: number;
  /**
   * fd 表的属主 tag（1..254）：运行时用它给 fd 编号的高 8 位打标。
   *
   * 每个子运行时一张表；tag 不同 → 误把别的运行时的 fd 传进来时查不到条目，
   * 得到确定性 `EBADF`，而不是读到另一个文件。缺省 1（单运行时/探针）。
   */
  readonly fdOwnerTag?: number;
  /** 子进程自己的 Broker 客户端端口（transfer）。 */
  readonly capPort?: RuntimeMessagePort;
  /** 预留给 fork 的 IPC 端口；v1 不建。 */
  readonly ipcPort?: RuntimeMessagePort;
  /** 可选能力开关。 */
  readonly features?: RuntimeChildFeatures;
  /**
   * 子进程 capability lane 的 data SAB 字节数。
   *
   * 它是**同一个 host 下所有子进程共用**的配置（在主进程/普通 node 命令之间不区分），
   * 由 RuntimeHostOptions.capabilityDataBytes 统一决定；子侧用它建自己的 SAB lane。
   * 默认 2 MiB：每个子进程一条独立 SAB，8 MiB × N 会白吃内存；同步 lane 的窗口是
   * capability 响应大小上限，不是 Node 能力差异。
   */
  readonly capLaneBytes?: number;
  /** rustls wasm 字节（父侧页面资产；可选）。 */
  readonly tlsWasm?: SharedArrayBuffer;
  /** codec wasm 字节（zstd/brotli 的 C 参考实现；可选）。 */
  readonly codecWasm?: SharedArrayBuffer;
  /** 父侧 host 级外网配置（出网策略 + tailnet 网段 + 浏览器回退开关）。 */
  readonly network?: {
    readonly allGuest?: boolean;
    readonly guestCidrs?: readonly string[];
    readonly pageFetchFallback?: boolean;
  };
  /**
   * 附加双向通道（name → 端口，transfer）：http/pty 这类帧通道。
   * 父侧通过 {@link RuntimeChild.channel} 拿回同一通道的另一端。
   */
  readonly channels?: Readonly<Record<string, RuntimeMessagePort>>;
}

/** 子 → 父：运行时起来了。 */
export interface RuntimeHelloFrame {
  readonly v: 1;
  readonly k: "hello";
  readonly pid: number;
  readonly nodeVersion: string;
  readonly ms: number;
  /**
   * 启动自检：从只读树读 {@link TREE_PROBE_PATH}（`/opt/dsh/dshweb/boot.sh`）的字节数。
   *
   * 没有树或读失败时为 `null` —— 子运行时的 fs 链要么真能用，要么如实说不能用；
   * 不能让父进程以为"hello 到了 = 文件系统好了"。
   */
  readonly treeProbeBytes: number | null;
}

/** 子 → 父：boot 失败（资产不对、树解析失败、capability 传输缺失…）。 */
export interface RuntimeBootFailFrame {
  readonly v: 1;
  readonly k: "boot-fail";
  readonly message: string;
  readonly code?: string;
}

/**
 * `-e/-p` 的源码执行体：实现与 Worker `eval: true` 入口共用，见 `loader/eval-entry.ts`。
 * 这里只 re-export 类型，避免两处各定义一份。
 */
export type { RuntimeEvalSpec } from "../loader/eval-entry.ts";

export interface RuntimeStartFrame {
  readonly v: 1;
  readonly k: "start";
  /** v1 只有 command；fork/thread 是同一帧的后续 kind。 */
  readonly kind: "cmd";
  /** 子进程的 `process.argv`。 */
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** 脚本模式：要执行的入口模块（相对路径按 cwd 解析）。与 `eval` 二选一。 */
  readonly script?: string;
  /** `-e/-p` 模式：直接执行源码。与 `script` 二选一。 */
  readonly eval?: RuntimeEvalSpec;
  /** 覆盖子运行的 `process.pid`（guest 命令传 guest 里的真实 pid）。 */
  readonly pid?: number;
  /**
   * 子运行的 `process.ppid`（guest 里的父进程 pid，从 guest 的 `/proc/<pid>/stat` 读）。
   * 缺省 0（没有父进程的语义，不伪造）。
   */
  readonly ppid?: number;
  /** guest 里的进程组 id（`/proc/<pid>/stat` 第 5 字段；`process.kill(-pgid)` 用）。 */
  readonly pgid?: number;
  /** guest 里的 uid/gid（`process.getuid/getgid` 报它；缺省 0）。 */
  readonly uid?: number;
  readonly gid?: number;
  /** 三条 stdio 哪条是终端（决定 `process.*.isTTY` 与颜色行为）。 */
  readonly isTTY?: {
    readonly stdin: boolean;
    readonly stdout: boolean;
    readonly stderr: boolean;
  };
  /** 终端宽高；没有终端时为 0。 */
  readonly cols?: number;
  readonly rows?: number;
}

export interface RuntimeStartOkFrame {
  readonly v: 1;
  readonly k: "start-ok";
  readonly pid: number;
}

export interface RuntimeStdoutFrame {
  readonly v: 1;
  readonly k: "stdout";
  readonly chunk: ArrayBuffer;
}

export interface RuntimeStderrFrame {
  readonly v: 1;
  readonly k: "stderr";
  readonly chunk: ArrayBuffer;
}

export interface RuntimeStdinFrame {
  readonly v: 1;
  readonly k: "stdin";
  readonly chunk: ArrayBuffer;
}

export interface RuntimeStdinEofFrame {
  readonly v: 1;
  readonly k: "stdin-eof";
}

/**
 * 子 → 父：脚本在读 stdin，要一帧。
 *
 * 拉模式（而不是父进程推）：guest 的 stdin 是 pull 流，读一次才向 guest 要一次；
 * 子进程不读 stdin 时父进程就不该碰它（否则会把终端 typeahead / 管道里剩下的数据吞掉）。
 */
export interface RuntimeStdinWantFrame {
  readonly v: 1;
  readonly k: "stdin-want";
  readonly max: number;
}

/**
 * 父 → 子：stdout/stderr 的输出信用归还（窗口 64 KiB）。
 *
 * `stream` 必须分开：stdout/stderr 是两个 Writable，共用一个计数器会让慢的那条把
 * 另一条也卡住。窗口用完时子侧把 Writable 的 write 回调挂起，真正把背压传回脚本。
 */
export interface RuntimeCreditFrame {
  readonly v: 1;
  readonly k: "credit";
  readonly stream: "stdout" | "stderr";
  readonly bytes: number;
}

export interface RuntimeSignalFrame {
  readonly v: 1;
  readonly k: "signal";
  readonly signal: string;
}

export interface RuntimeTerminateFrame {
  readonly v: 1;
  readonly k: "terminate";
  readonly reason?: string;
}

export interface RuntimeExitFrame {
  readonly v: 1;
  readonly k: "exit";
  readonly code: number | null;
  /** 被信号终止时 `code` 为 null；v1 只有 terminate 映射成 SIGKILL。 */
  readonly signal: string | null;
}

export type RuntimeParentFrame =
  | RuntimeBootFrame
  | RuntimeStartFrame
  | RuntimeStdinFrame
  | RuntimeStdinEofFrame
  | RuntimeCreditFrame
  | RuntimeSignalFrame
  | RuntimeTerminateFrame;

export type RuntimeChildFrame =
  | RuntimeHelloFrame
  | RuntimeBootFailFrame
  | RuntimeStartOkFrame
  | RuntimeStdoutFrame
  | RuntimeStderrFrame
  | RuntimeStdinWantFrame
  | RuntimeExitFrame;

export type RuntimeFrame = RuntimeParentFrame | RuntimeChildFrame;

// 帧编解码。

/** 帧 → postMessage 参数。二进制 chunk 一律 transfer（避免 16 KB 一帧的拷贝）。 */
export interface EncodedRuntimeFrame {
  readonly message: RuntimeFrame;
  readonly transfer: RuntimeTransferable[];
}

export function encodeRuntimeFrame(frame: RuntimeFrame): EncodedRuntimeFrame {
  const transfer: RuntimeTransferable[] = [];
  switch (frame.k) {
    case "boot": {
      if (frame.capPort !== undefined) transfer.push(frame.capPort);
      if (frame.ipcPort !== undefined) transfer.push(frame.ipcPort);
      for (const port of Object.values(frame.channels ?? {})) transfer.push(port);
      return { message: frame, transfer };
    }
    case "stdin":
    case "stdout":
    case "stderr":
      transfer.push(frame.chunk);
      return { message: frame, transfer };
    default:
      return { message: frame, transfer };
  }
}

/** 帧本身不合法（不是"陌生消息"，是"我们的消息长坏了"）。 */
export class RuntimeFrameError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RuntimeFrameError";
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const chunkOf = (value: unknown, k: string): ArrayBuffer => {
  if (value instanceof ArrayBuffer) return value;
  // 假管道（单测）可能直接给 Uint8Array；结构克隆的正常路径一定是 ArrayBuffer。
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice().buffer;
  }
  throw new RuntimeFrameError(`runtime-host frame ${k}: chunk is not an ArrayBuffer`);
};

/**
 * 解一帧。
 *
 * 返回 `null` 表示"这条消息不属于 runtime-host 协议"（Worker 上可能还有别的消息），
 * 调用方忽略即可；返回错误表示 v=1 但字段坏了 —— 静默吞掉会让进程表永远等下去。
 */
export function decodeRuntimeFrame(data: unknown): RuntimeFrame | null {
  if (!isRecord(data) || data.v !== RUNTIME_HOST_VERSION) return null;
  const k = data.k;
  switch (k) {
    case "boot": {
      if (!isRecord(data.index) || typeof data.index.version !== "string") {
        throw new RuntimeFrameError("runtime-host frame boot: missing index");
      }
      if (
        !(data.nodeLib instanceof SharedArrayBuffer) ||
        !(data.dshIndex instanceof SharedArrayBuffer)
      ) {
        throw new RuntimeFrameError(
          "runtime-host frame boot: nodeLib/dshIndex must be SharedArrayBuffer",
        );
      }
      if (typeof data.pid !== "number")
        throw new RuntimeFrameError("runtime-host frame boot: missing pid");
      const fdOwnerTag = data.fdOwnerTag;
      if (
        fdOwnerTag !== undefined &&
        (typeof fdOwnerTag !== "number" ||
          !Number.isInteger(fdOwnerTag) ||
          fdOwnerTag < 1 ||
          fdOwnerTag > MAX_FD_TAG)
      ) {
        throw new RuntimeFrameError(
          `runtime-host frame boot: fdOwnerTag must be an integer in 1..${String(MAX_FD_TAG)}`,
        );
      }
      const capLaneBytes = data.capLaneBytes;
      if (
        capLaneBytes !== undefined &&
        (typeof capLaneBytes !== "number" || !Number.isInteger(capLaneBytes) || capLaneBytes <= 0)
      ) {
        throw new RuntimeFrameError(
          "runtime-host frame boot: capLaneBytes must be a positive integer",
        );
      }
      // 可选能力/通道：形状坏了要报错，不能静默降级成"没有能力"。
      if (data.features !== undefined) {
        if (!isRecord(data.features))
          throw new RuntimeFrameError("runtime-host frame boot: features must be an object");
        for (const key of ["diagnostics"] as const) {
          const value = data.features[key];
          if (value !== undefined && typeof value !== "boolean") {
            throw new RuntimeFrameError(
              `runtime-host frame boot: features.${key} must be a boolean`,
            );
          }
        }
        const aliases = data.features.treeAliases;
        if (
          aliases !== undefined &&
          (!Array.isArray(aliases) ||
            !aliases.every(
              (alias): alias is { from: string; to: string } =>
                isRecord(alias) && typeof alias.from === "string" && typeof alias.to === "string",
            ))
        ) {
          throw new RuntimeFrameError(
            "runtime-host frame boot: features.treeAliases must be an array of {from,to}",
          );
        }
      }
      if (data.channels !== undefined) {
        if (!isRecord(data.channels))
          throw new RuntimeFrameError("runtime-host frame boot: channels must be an object");
        for (const [name, port] of Object.entries(data.channels)) {
          if (!isRecord(port) || typeof port.postMessage !== "function") {
            throw new RuntimeFrameError(`runtime-host frame boot: channels.${name} is not a port`);
          }
        }
      }
      return data as unknown as RuntimeBootFrame;
    }
    case "hello": {
      if (
        typeof data.pid !== "number" ||
        typeof data.nodeVersion !== "string" ||
        typeof data.ms !== "number"
      ) {
        throw new RuntimeFrameError("runtime-host frame hello: incomplete fields");
      }
      const probe = data.treeProbeBytes;
      if (probe !== null && typeof probe !== "number") {
        throw new RuntimeFrameError("runtime-host frame hello: treeProbeBytes must be number|null");
      }
      return data as unknown as RuntimeHelloFrame;
    }
    case "boot-fail": {
      if (typeof data.message !== "string")
        throw new RuntimeFrameError("runtime-host frame boot-fail: missing message");
      return data as unknown as RuntimeBootFailFrame;
    }
    case "start": {
      if (data.kind !== "cmd")
        throw new RuntimeFrameError(
          `runtime-host frame start: unsupported kind: ${String(data.kind)}`,
        );
      if (!Array.isArray(data.argv) || typeof data.cwd !== "string") {
        throw new RuntimeFrameError("runtime-host frame start: incomplete fields");
      }
      if (!data.argv.every((arg): arg is string => typeof arg === "string")) {
        throw new RuntimeFrameError("runtime-host frame start: argv must be a string array");
      }
      const hasScript = typeof data.script === "string";
      const evalSpec = data.eval;
      const hasEval = evalSpec !== undefined;
      if (hasScript === hasEval) {
        throw new RuntimeFrameError(
          "runtime-host frame start: exactly one of script / eval is required",
        );
      }
      if (hasEval) {
        if (!isRecord(evalSpec) || typeof evalSpec.source !== "string") {
          throw new RuntimeFrameError("runtime-host frame start: eval.source must be a string");
        }
        if (evalSpec.print !== undefined && typeof evalSpec.print !== "boolean") {
          throw new RuntimeFrameError("runtime-host frame start: eval.print must be a boolean");
        }
        const inputType = evalSpec.inputType;
        if (inputType !== undefined && inputType !== "commonjs" && inputType !== "module") {
          throw new RuntimeFrameError(
            `runtime-host frame start: invalid eval.inputType: ${String(inputType)}`,
          );
        }
      }
      if (data.pid !== undefined && typeof data.pid !== "number") {
        throw new RuntimeFrameError("runtime-host frame start: pid must be a number");
      }
      for (const field of ["ppid", "pgid", "uid", "gid"] as const) {
        if (data[field] !== undefined && typeof data[field] !== "number") {
          throw new RuntimeFrameError(`runtime-host frame start: ${field} must be a number`);
        }
      }
      if (data.isTTY !== undefined) {
        if (!isRecord(data.isTTY)) {
          throw new RuntimeFrameError("runtime-host frame start: isTTY must be an object");
        }
        for (const key of ["stdin", "stdout", "stderr"] as const) {
          if (typeof data.isTTY[key] !== "boolean") {
            throw new RuntimeFrameError(`runtime-host frame start: isTTY.${key} must be a boolean`);
          }
        }
      }
      if (data.cols !== undefined && typeof data.cols !== "number") {
        throw new RuntimeFrameError("runtime-host frame start: cols must be a number");
      }
      if (data.rows !== undefined && typeof data.rows !== "number") {
        throw new RuntimeFrameError("runtime-host frame start: rows must be a number");
      }
      if (data.env !== undefined && !isRecord(data.env)) {
        throw new RuntimeFrameError("runtime-host frame start: env must be an object");
      }
      return data as unknown as RuntimeStartFrame;
    }
    case "start-ok": {
      if (typeof data.pid !== "number")
        throw new RuntimeFrameError("runtime-host frame start-ok: missing pid");
      return data as unknown as RuntimeStartOkFrame;
    }
    case "stdout":
    case "stderr":
    case "stdin": {
      if (data.chunk instanceof ArrayBuffer) return data as unknown as RuntimeFrame;
      return { v: 1, k, chunk: chunkOf(data.chunk, k) } as RuntimeFrame;
    }
    case "stdin-eof":
      return data as unknown as RuntimeStdinEofFrame;
    case "stdin-want": {
      if (typeof data.max !== "number")
        throw new RuntimeFrameError("runtime-host frame stdin-want: missing max");
      return data as unknown as RuntimeStdinWantFrame;
    }
    case "credit": {
      const stream = data.stream;
      if (stream !== "stdout" && stream !== "stderr") {
        throw new RuntimeFrameError(`runtime-host frame credit: invalid stream: ${String(stream)}`);
      }
      if (typeof data.bytes !== "number")
        throw new RuntimeFrameError("runtime-host frame credit: missing bytes");
      return data as unknown as RuntimeCreditFrame;
    }
    case "signal": {
      if (typeof data.signal !== "string")
        throw new RuntimeFrameError("runtime-host frame signal: missing signal");
      return data as unknown as RuntimeSignalFrame;
    }
    case "terminate":
      return data as unknown as RuntimeTerminateFrame;
    case "exit": {
      const code = data.code;
      if (code !== null && typeof code !== "number")
        throw new RuntimeFrameError("runtime-host frame exit: code must be number|null");
      const signal = data.signal;
      if (signal !== null && typeof signal !== "string")
        throw new RuntimeFrameError("runtime-host frame exit: signal must be string|null");
      return data as unknown as RuntimeExitFrame;
    }
    default:
      return null;
  }
}
