/**
 * 分片的 distro 镜像 → 只读 BlockDevice。
 *
 * Cloudflare Pages 的单文件上限是 25 MiB，而 `alpine.erofs` 是 25.4 MiB，`worker:assets`
 * 会把它切成 16 MiB 的分片。Pages 的静态资源**不支持 Range**（带 `Range` 请求也返回
 * 200 + 整文件），所以这里按"分片"懒加载：第一次读到某片时整片取回并缓存，之后所有
 * 块读取都从内存切片。整个镜像 26.6 MB，刚好两片。
 *
 * `createKernel` 在 VM Worker 里是 inline 模式，BlockDevice 不会跨线程，可以直接传对象。
 */
import type { BlockDevice } from "unkernel/web";

export interface ChunkedAssetPart {
  readonly path: string;
  readonly bytes: number;
  readonly offset: number;
}

export interface ChunkedAsset {
  readonly path: string;
  readonly bytes: number;
  readonly parts?: readonly ChunkedAssetPart[];
}

export function createChunkedDistro(entry: ChunkedAsset, origin: string): BlockDevice {
  const parts = entry.parts ?? [{ path: entry.path, bytes: entry.bytes, offset: 0 }];
  const cache = new Map<number, Uint8Array>();
  const inflight = new Map<number, Promise<Uint8Array>>();

  function partIndexAt(offset: number): number {
    const index = parts.findIndex(
      (part) => offset >= part.offset && offset < part.offset + part.bytes,
    );
    if (index < 0) {
      throw new Error(`distro: offset ${String(offset)} is outside the image`);
    }
    return index;
  }

  function loadPart(index: number): Promise<Uint8Array> {
    const cached = cache.get(index);
    if (cached !== undefined) return Promise.resolve(cached);
    const pending = inflight.get(index);
    if (pending !== undefined) return pending;

    const part = parts[index];
    if (part === undefined) throw new Error(`distro: no chunk ${String(index)}`);
    const promise = (async () => {
      const response = await fetch(new URL(part.path, origin));
      if (!response.ok) {
        throw new Error(
          `distro: failed to load ${part.path} (HTTP ${String(response.status)}); ` +
            "run `pnpm --filter @dshweb/app worker:assets` again.",
        );
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength !== part.bytes) {
        throw new Error(
          `distro: ${part.path} is ${String(bytes.byteLength)} B, expected ` +
            `${String(part.bytes)} B; run "pnpm --filter @dshweb/app worker:assets" again.`,
        );
      }
      cache.set(index, bytes);
      return bytes;
    })();

    inflight.set(index, promise);
    promise.finally(() => inflight.delete(index)).catch(() => {});
    return promise;
  }

  return {
    size: entry.bytes,
    readOnly: true,
    blockSize: 512,
    async read(off: number, views: Uint8Array[]): Promise<void> {
      let position = off;
      for (const view of views) {
        if (position < 0 || position + view.byteLength > entry.bytes) {
          throw new Error(
            `distro: read ${String(position)}+${String(view.byteLength)} is outside the image`,
          );
        }
        let filled = 0;
        while (filled < view.byteLength) {
          const index = partIndexAt(position + filled);
          const part = parts[index];
          if (part === undefined) throw new Error(`distro: no chunk ${String(index)}`);
          const bytes = await loadPart(index);
          const within = position + filled - part.offset;
          const take = Math.min(view.byteLength - filled, bytes.byteLength - within);
          view.set(bytes.subarray(within, within + take), filled);
          filled += take;
        }
        position += view.byteLength;
      }
    },
    write(): never {
      throw new Error("the distro image is read-only");
    },
    flush(): void {},
  };
}
