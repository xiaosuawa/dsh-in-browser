/**
 * 数据盘维护的消息类型与页面侧客户端。
 *
 * 真正的操作在 `data-disk-worker.ts`（dedicated worker）：`OpfsDisk` 只能在那种 worker 里
 * 跑，而且导出/导入/重置都要独占打开盘。页面这边的规矩是**一次操作一个 worker**，用完
 * `terminate()`，句柄随之释放 —— 不长期占着盘，也就不会和内核 worker 抢锁。
 */

/** 页面 → 维护 worker。 */
export type DataDiskRequest =
  | { readonly id: number; readonly op: "export"; readonly name: string; readonly version: string }
  | {
      readonly id: number;
      readonly op: "import";
      readonly name: string;
      readonly version: string;
      readonly sizeBytes: number;
      readonly bytes: ArrayBuffer;
    }
  | { readonly id: number; readonly op: "reset"; readonly name: string; readonly version: string };

/** 维护 worker → 页面。 */
export type DataDiskReply =
  | {
      readonly id: number;
      readonly ok: true;
      /** `export`：kwsparse 字节（transfer 回来）。 */
      readonly bytes?: ArrayBuffer;
      readonly sizeBytes?: number;
      /** `import`：写入的块数。 */
      readonly blocks?: number;
    }
  | { readonly id: number; readonly ok: false; readonly error: string; readonly code?: string };

/** 数据盘维护操作（全部独占盘：调用方必须先停止机器）。 */
export interface DataDiskMaintenance {
  /** 导出成 kwsparse 字节（OPFS 盘优先，否则老的 IndexedDB 盘）。 */
  exportImage(): Promise<Uint8Array>;
  /** 用 kwsparse 字节替换数据盘；`sizeBytes` 是盘的目标大小（不是镜像大小）。 */
  importImage(bytes: Uint8Array, sizeBytes: number): Promise<{ blocks: number; sizeBytes: number }>;
  /** 清掉数据盘（两种后端都清）。 */
  reset(): Promise<void>;
}

export interface DataDiskMaintenanceOptions {
  readonly name: string;
  readonly version: string;
  /**
   * 建一个维护 worker。
   *
   * 必须由页面传工厂：Vite 只把 `new Worker(new URL("./data-disk-worker.ts", import.meta.url))`
   * 这种**字面量**当 worker 入口打包，所以入口文件在 `packages/app/src`，跨包相对路径在
   * dev 下会落到 SPA fallback（返回 text/html，worker 直接加载失败）。
   */
  readonly createWorker: () => Worker;
  /** 单次操作的上限；默认 10 分钟（导出/导入大盘本来就慢）。 */
  readonly timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;

/** 一次操作的请求体（worker 由客户端补 `id`/`name`/`version`）。 */
type RequestBody =
  | { readonly op: "export" }
  | { readonly op: "import"; readonly sizeBytes: number; readonly bytes: ArrayBuffer }
  | { readonly op: "reset" };

export function createDataDiskMaintenance(
  options: DataDiskMaintenanceOptions,
): DataDiskMaintenance {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  async function request(body: RequestBody): Promise<DataDiskReply> {
    const worker = options.createWorker();
    const id = 1;
    try {
      return await new Promise<DataDiskReply>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`data disk ${body.op} timed out after ${String(timeoutMs / 1000)} s`));
        }, timeoutMs);
        const finish = (run: () => void): void => {
          clearTimeout(timer);
          run();
        };
        worker.addEventListener("message", (event: MessageEvent<DataDiskReply>) => {
          const reply = event.data;
          if (reply.id !== id) return;
          finish(() => resolve(reply));
        });
        worker.addEventListener("error", (event: ErrorEvent) => {
          finish(() => reject(new Error(event.message || "data disk worker failed")));
        });
        const message = {
          ...body,
          id,
          name: options.name,
          version: options.version,
        } as DataDiskRequest;
        const transfer = body.op === "import" ? [body.bytes] : [];
        worker.postMessage(message, transfer);
      });
    } finally {
      // 句柄随 worker 一起释放：不留长期占用盘的东西。
      worker.terminate();
    }
  }

  return {
    async exportImage(): Promise<Uint8Array> {
      const reply = await request({ op: "export" });
      throwIfFailed(reply);
      if (!reply.ok || reply.bytes === undefined) {
        throw new Error("the data disk worker returned no image");
      }
      return new Uint8Array(reply.bytes);
    },
    async importImage(
      bytes: Uint8Array,
      sizeBytes: number,
    ): Promise<{ blocks: number; sizeBytes: number }> {
      // 先独立复制：transfer 之后调用方的 buffer 就空了。
      const copy = bytes.slice();
      const reply = await request({ op: "import", sizeBytes, bytes: copy.buffer as ArrayBuffer });
      throwIfFailed(reply);
      if (!reply.ok || reply.blocks === undefined || reply.sizeBytes === undefined) {
        throw new Error("the data disk worker returned no import result");
      }
      return { blocks: reply.blocks, sizeBytes: reply.sizeBytes };
    },
    async reset(): Promise<void> {
      const reply = await request({ op: "reset" });
      throwIfFailed(reply);
    },
  };
}

/** 失败回复转成带 `code` 的 Error（`DiskInUseError` 要能被调用方认出来）。 */
function throwIfFailed(reply: DataDiskReply): void {
  if (reply.ok) return;
  const error = new Error(reply.error);
  if (reply.code !== undefined) error.name = reply.code;
  throw error;
}
