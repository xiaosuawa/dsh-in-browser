/**
 * 线程 Worker 的启动器：把 init 帧的 `boot` 载荷变成"能在线程里跑 Node 脚本"的运行时。
 *
 * 浏览器入口（`node-thread-worker.ts`）只做三件事：拿 `self`/端口 → 建 transport →
 * 调这里。因此这段逻辑与"在哪个环境里跑"无关，Node 单测可以直接在真线程里验证。
 *
 * boot 约定（结构化克隆安全）：
 * - `assets.index`：lib bundle 索引（JSON）
 * - `assets.nodeLib`：lib bundle 字节（SharedArrayBuffer / ArrayBuffer / TypedArray）
 * - `tree`（可选）：`{ mountPath, volume }`，`volume` 是 `encodeTreeBlob()` 的字节
 */
import { assembleThreadRuntime, type AssembledRuntime } from "../runtime/assemble.ts";
import type { RuntimeWasmAssets } from "../runtime/assets.ts";
import type { LibIndex } from "../loader/bundle.ts";
import { runEvalEntry } from "../loader/eval-entry.ts";
import type { CapabilitySyncTransport } from "../fs/capd.ts";
import { parseDshIndex, type DshIndex } from "../fs/dsh-index.ts";
import type { ThreadEnvironment } from "./message-codec.ts";
import type { WorkerThreadsRuntime } from "./worker-threads.ts";

/** 可跨线程传输的字节载荷：SAB 共享、ArrayBuffer/TypedArray 靠结构化克隆复制。 */
export type ThreadBytes = SharedArrayBuffer | ArrayBuffer | ArrayBufferView;

export interface ThreadBootAssets extends RuntimeWasmAssets<ThreadBytes> {
  readonly index: LibIndex;
  readonly nodeLib: ThreadBytes;
}

export interface ThreadBootDshIndex {
  readonly mountPath: string;
  readonly volume: ThreadBytes;
}

export interface ThreadBootPayload {
  readonly assets: ThreadBootAssets;
  readonly dshIndex?: ThreadBootDshIndex;
}

const invalid = (detail: string): never => {
  throw Object.assign(new Error(`invalid thread boot payload: ${detail}`), { code: "EINVAL" });
};

const bytesOf = (value: unknown, field: string): Uint8Array => {
  if (value instanceof SharedArrayBuffer) return new Uint8Array(value);
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return invalid(`${field} must be a SharedArrayBuffer, ArrayBuffer or TypedArray`);
};

export interface ParsedThreadBootPayload {
  readonly assets: { readonly index: LibIndex; readonly bytes: Uint8Array };
  readonly dshIndex?: { readonly mountPath: string; readonly index: DshIndex };
  readonly tlsWasm?: Uint8Array;
  readonly codecWasm?: Uint8Array;
}

/**
 * 校验并规范化 boot 载荷。
 *
 * 资产是"我们的组件"产出的，缺字段是程序 bug：直接 `EINVAL`，不做"猜一个空资产"的降级。
 */
export function parseThreadBootPayload(value: unknown): ParsedThreadBootPayload {
  if (typeof value !== "object" || value === null) return invalid("payload must be an object");
  const record = value as Record<string, unknown>;
  const assets = record.assets;
  if (typeof assets !== "object" || assets === null) return invalid("assets is missing");
  const assetRecord = assets as Record<string, unknown>;
  const index = assetRecord.index;
  if (typeof index !== "object" || index === null) return invalid("assets.index is missing");
  const indexRecord = index as Record<string, unknown>;
  if (
    typeof indexRecord.version !== "string" ||
    typeof indexRecord.modules !== "object" ||
    indexRecord.modules === null
  ) {
    return invalid("assets.index must be the lib bundle index ({version, modules, ...})");
  }
  const bytes = bytesOf(assetRecord.nodeLib, "assets.nodeLib");
  const tlsWasm =
    assetRecord.tlsWasm === undefined ? undefined : bytesOf(assetRecord.tlsWasm, "assets.tlsWasm");
  const codecWasm =
    assetRecord.codecWasm === undefined
      ? undefined
      : bytesOf(assetRecord.codecWasm, "assets.codecWasm");
  const rawIndex = record.dshIndex;
  let dshIndex: ParsedThreadBootPayload["dshIndex"];
  if (rawIndex !== undefined) {
    if (typeof rawIndex !== "object" || rawIndex === null)
      return invalid("dshIndex must be an object");
    const indexRecord2 = rawIndex as Record<string, unknown>;
    if (typeof indexRecord2.mountPath !== "string" || !indexRecord2.mountPath.startsWith("/")) {
      return invalid("dshIndex.mountPath must be an absolute guest path");
    }
    dshIndex = {
      mountPath: indexRecord2.mountPath,
      index: parseDshIndex(bytesOf(indexRecord2.volume, "dshIndex.volume")),
    };
  }
  return {
    assets: { index: index as unknown as LibIndex, bytes },
    ...(tlsWasm === undefined ? {} : { tlsWasm }),
    ...(codecWasm === undefined ? {} : { codecWasm }),
    ...(dshIndex === undefined ? {} : { dshIndex }),
  };
}

export interface ThreadBootstrapOptions {
  readonly boot: ThreadBootPayload;
  /** 线程的 fs 传输（浏览器里由 init 帧转移的端口建；单测里是宿主 transport）。 */
  readonly transport: CapabilitySyncTransport;
  readonly environment: ThreadEnvironment;
  /** 线程入口脚本（init 帧的 filename）。 */
  readonly entry: string;
  /**
   * `eval: true`：`entry` 是源码而不是入口路径（Node 的 `new Worker(code, {eval:true})`）。
   * 按主模块语义执行（默认 CJS；`execArgv` 带 `--input-type=module` 时走 ESM）。
   */
  readonly eval?: boolean;
  /** 线程号（init 帧的 threadId）。 */
  readonly threadId: number;
  readonly writeStdout: (chunk: string | Uint8Array) => void;
  readonly writeStderr: (chunk: string | Uint8Array) => void;
  /** 线程版 `node:worker_threads` 的宿主能力（parentPort/端口/子线程 spawner）。 */
  readonly workerThreads?: WorkerThreadsRuntime;
  /**
   * 线程 `process.exit()` 的退出动作：在抛出 `ThreadExitSignal` 之前调用（装配方用来
   * 真正结束线程：发 `thread-exit` + 关端点）。catch 掉哨兵也不会"退而不出"。
   */
  readonly onProcessExit?: (code: number) => void;
}

export interface ThreadBootstrap {
  readonly runtime: AssembledRuntime["runtime"];
  readonly loader: AssembledRuntime["loader"];
  /** 跑线程入口脚本（`loader.loadEntry`）；返回后线程按事件循环语义继续活着。 */
  runEntry(): Promise<void>;
}

/**
 * 建线程里的 Node 运行时（fs 栈 + 模块加载器 + 线程 process 身份 + 全局安装）。
 *
 * 注意：这里**不**装 `parentPort`/`workerData` —— 那属于 `node:worker_threads` 的假面，
 * 由 shim 在同一个线程上下文里装，避免两处各写一份。
 */
export function bootstrapThreadRuntime(options: ThreadBootstrapOptions): ThreadBootstrap {
  if (!Number.isInteger(options.threadId) || options.threadId <= 0) {
    throw Object.assign(new Error(`invalid thread id: ${String(options.threadId)}`), {
      code: "EINVAL",
    });
  }
  if (typeof options.entry !== "string" || options.entry === "") {
    throw Object.assign(new Error("thread entry filename is empty"), { code: "EINVAL" });
  }
  const boot = parseThreadBootPayload(options.boot);
  const assembled = assembleThreadRuntime({
    transport: options.transport,
    assets: { index: boot.assets.index, bytes: boot.assets.bytes },
    cwd: options.environment.cwd,
    env: options.environment.env,
    stdout: { write: options.writeStdout },
    stderr: { write: options.writeStderr },
    ...(boot.dshIndex === undefined ? {} : { dshIndex: boot.dshIndex }),
    ...(boot.tlsWasm === undefined ? {} : { tlsWasm: boot.tlsWasm }),
    ...(boot.codecWasm === undefined ? {} : { codecWasm: boot.codecWasm }),
    proc: false,
    installGlobals: true,
    threadId: options.threadId,
    ...(options.onProcessExit === undefined ? {} : { onProcessExit: options.onProcessExit }),
    ...(options.workerThreads === undefined ? {} : { workerThreads: options.workerThreads }),
  });
  return {
    runtime: assembled.runtime,
    loader: assembled.loader,
    runEntry: async () => {
      if (options.eval === true) {
        // Node 语义：eval 入口的源码就是该线程的主模块（`__filename` 是 `[worker eval]`）。
        // `--input-type=module` 时按 ESM 跑（与 `node --input-type=module -e` 同一支路）。
        runEvalEntry(
          {
            process: assembled.runtime.process,
            loader: assembled.loader,
            requireBuiltin: (id) => assembled.runtime.require(id),
          },
          {
            source: options.entry,
            inputType: evalInputType(options.environment.execArgv),
            filename: "[worker eval]",
          },
        );
        return;
      }
      await assembled.loader.loadEntry(options.entry);
    },
  };
}

/** 从 execArgv 里读 `--input-type`（`--input-type=module` 与 `--input-type module` 两种写法）。 */
function evalInputType(execArgv: readonly string[]): "commonjs" | "module" {
  for (let index = 0; index < execArgv.length; index += 1) {
    const arg = execArgv[index];
    const value =
      arg === "--input-type"
        ? execArgv[index + 1]
        : arg.startsWith("--input-type=")
          ? arg.slice(13)
          : undefined;
    if (value === "module") return "module";
  }
  return "commonjs";
}
