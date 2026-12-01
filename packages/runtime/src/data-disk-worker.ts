/**
 * 数据盘维护 worker（dedicated）：导出 / 导入 / 重置。
 *
 * 机器**没在跑**时的兜底：机器在跑时导出走内核 worker 的 `exportDisk`（见 `vm-worker.ts`），
 * 导入前也先 `detachDisk` 把句柄放掉。只有页面上没有可用内核（失败页、刚启动）时才来这里，
 * 由这个 worker 独占打开 OPFS 盘 —— `OpfsDisk` 只能在 dedicated worker 里读写。
 *
 * 只有 OPFS 一个后端（IndexedDB 数据盘已废弃，老盘在启动时由 `migrateDataDisk()` 自动搬过来）。
 *
 * 消息类型与页面侧客户端在 `data-disk-maintenance.ts`。
 */
import {
  dataDiskInfo,
  encodeKwsparse,
  importDataDisk,
  isZeroBlock,
  openDataDisk,
  resetDataDisk,
} from "unkernel/web";
import type { DataDiskReply, DataDiskRequest } from "./data-disk-maintenance.ts";

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<DataDiskRequest>) => void) | null;
  postMessage(message: DataDiskReply, transfer?: Transferable[]): void;
};

const BLOCK = 4096;
const EXPORT_CHUNK = 1 << 20;
/** 只为"打开已存在的 OPFS 盘"准备的模板：盘存在时它不会被用到（只在小盘上浪费 4 MiB）。 */
const PROBE_TEMPLATE = encodeKwsparse({ size: 4 << 20, blockSize: BLOCK, blocks: [] });

/**
 * 导出 OPFS 盘：按 1 MiB 扫过去，全零块丢掉（OPFS 是稀疏的，没写过的 extent 直接读零）。
 *
 * 没有"列出已写块"的接口，所以成本与**盘的容量**成正比；这是"内核没在跑"时的兜底路径，
 * 正常导出走内核 worker 的 `exportDisk`，那里只读已写块。
 */
async function exportOpfs(name: string, version: string): Promise<Uint8Array> {
  const info = await dataDiskInfo({ name, version, backend: "opfs" });
  if (!info.exists) throw new Error("no OPFS data disk to export");
  if (!info.complete)
    throw new Error("the OPFS data disk is not complete (its format was cut off)");
  const size = info.size ?? 0;
  if (size <= 0) throw new Error("the OPFS data disk reports no size");
  const disk = await openDataDisk({
    name,
    version,
    backend: "opfs",
    template: PROBE_TEMPLATE,
    size,
  });
  const blocks: [number, Uint8Array][] = [];
  const buffer = new Uint8Array(EXPORT_CHUNK);
  for (let offset = 0; offset < size; offset += EXPORT_CHUNK) {
    const length = Math.min(EXPORT_CHUNK, size - offset);
    const view = buffer.subarray(0, length);
    await disk.read(offset, [view]);
    for (let at = 0; at + BLOCK <= length; at += BLOCK) {
      const block = view.subarray(at, at + BLOCK);
      if (isZeroBlock(block)) continue;
      blocks.push([(offset + at) / BLOCK, block.slice()]);
    }
  }
  return encodeKwsparse({ size, blockSize: BLOCK, blocks });
}

async function handle(request: DataDiskRequest): Promise<DataDiskReply> {
  const { name, version } = request;
  if (request.op === "export") {
    const image = await exportOpfs(name, version);
    return {
      id: request.id,
      ok: true,
      bytes: image.buffer as ArrayBuffer,
      sizeBytes: image.byteLength,
    };
  }
  if (request.op === "import") {
    const result = await importDataDisk(new Uint8Array(request.bytes), {
      name,
      version,
      size: request.sizeBytes,
      backend: "opfs",
    });
    return { id: request.id, ok: true, blocks: result.blocks, sizeBytes: result.size };
  }
  // reset：只清 OPFS 盘；老的 IndexedDB 盘由 `resetPersistentData()` 按 `kwdisk:*` 前缀删。
  await resetDataDisk({ name, version, backend: "opfs" });
  return { id: request.id, ok: true };
}

scope.onmessage = (event: MessageEvent<DataDiskRequest>): void => {
  const request = event.data;
  void (async () => {
    let reply: DataDiskReply;
    try {
      reply = await handle(request);
    } catch (error) {
      reply = {
        id: request.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        ...(error instanceof Error ? { code: error.name } : {}),
      };
    }
    scope.postMessage(reply, reply.ok && reply.bytes !== undefined ? [reply.bytes] : []);
  })();
};
