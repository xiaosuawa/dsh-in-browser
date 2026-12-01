/**
 * 分片发布的大资产 ↔ HTTP Range：把"一个逻辑 URL 上的字节区间"翻译成"哪几个分片、各自的
 * 哪一段"。
 *
 * 为什么需要它：Cloudflare Pages 单文件上限 25 MiB，`alpine.erofs` 被切成若干 `.part-NN.bin`；
 * 但 unkernel 的 `HttpDisk` 只会对**一个 URL** 发 `Range: bytes=a-b`（它要求 206 +
 * `Content-Range: …/total`）。这层映射放在 Service Worker 里：对外一个 URL，内部按分片取，
 * 于是发行版与 `/opt/dsh` 都能真正懒读。
 *
 * 本模块是**纯函数**（不碰 fetch/缓存），SW 与单测共用同一份边界判断。
 */

/** 分片：`path` 是静态 URL（带内容 hash），`offset` 是它在完整资产里的起点。 */
export interface PartsAssetPart {
  readonly path: string;
  readonly bytes: number;
  readonly offset: number;
}

/** 一份分片资产：逻辑路径 + 总字节 + 内容 hash + 分片表。 */
export interface PartsAsset {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly parts: readonly PartsAssetPart[];
}

/** 一次响应里要取的片段：`[start, end)` 是完整资产里的坐标，`offset` 是响应体内的位置。 */
export interface RangeSlice {
  readonly path: string;
  /** 分片内的起点。 */
  readonly start: number;
  /** 分片内的终点（不含）。 */
  readonly end: number;
  /** 这段字节在响应体里的起点。 */
  readonly offset: number;
  /** 整片的字节数：服务器忽略 Range（200）时用来验证"回来的确实是这一片"。 */
  readonly partBytes: number;
}

export type ByteRangePlan =
  /** 没有可解析的 Range：整份返回。 */
  | { readonly kind: "full" }
  /** 部分响应：`start`/`end` 是完整资产里的闭区间（`end` 含）。 */
  | {
      readonly kind: "partial";
      readonly start: number;
      readonly end: number;
      readonly slices: readonly RangeSlice[];
    }
  /** 语法合法但超出文件（`bytes=100-` 且 total=50）：回 416。 */
  | { readonly kind: "unsatisfiable" };

/**
 * 解析 `Range` 头并规划分片。
 *
 * 只支持**单区间**（unkernel 只发单区间）。多区间语法合法但实现成 multipart 没有收益
 * （我们唯一的客户端不会发），按"整份返回"处理，语义安全（200 一定是对的）。
 */
export function planByteRange(
  total: number,
  parts: readonly PartsAssetPart[],
  header: string | null | undefined,
): ByteRangePlan {
  if (header === null || header === undefined) return { kind: "full" };
  const match = /^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/u.exec(header);
  if (match === null) return { kind: "full" };
  const [, rawStart, rawEnd] = match;
  const startText = rawStart ?? "";
  const endText = rawEnd ?? "";
  if (startText === "" && endText === "") return { kind: "full" };
  if (total <= 0) return { kind: "unsatisfiable" };

  let start: number;
  let end: number;
  if (startText === "") {
    // `bytes=-N`：最后 N 个字节。
    const suffix = Number(endText);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: "full" };
    start = Math.max(0, total - suffix);
    end = total - 1;
  } else {
    start = Number(startText);
    if (!Number.isSafeInteger(start) || start < 0) return { kind: "full" };
    if (start >= total) return { kind: "unsatisfiable" };
    if (endText === "") {
      end = total - 1;
    } else {
      const parsed = Number(endText);
      if (!Number.isSafeInteger(parsed) || parsed < start) return { kind: "full" };
      end = Math.min(parsed, total - 1);
    }
  }

  const slices: RangeSlice[] = [];
  for (const part of parts) {
    const partStart = part.offset;
    const partEnd = part.offset + part.bytes;
    if (partEnd <= start || partStart > end) continue;
    const from = Math.max(start, partStart) - partStart;
    const to = Math.min(end + 1, partEnd) - partStart;
    if (to <= from) continue;
    slices.push({
      path: part.path,
      start: from,
      end: to,
      offset: Math.max(start, partStart) - start,
      partBytes: part.bytes,
    });
  }
  if (slices.length === 0) return { kind: "unsatisfiable" };
  return { kind: "partial", start, end, slices };
}

/**
 * 取片段：先对分片转发 `Range`（生产上静态托管回 206，只传那一段）；服务器忽略 Range
 * （200 + 整片）时**必须正好是整片**，按字节切片并把整片留在内存里给后续片段复用。
 *
 * 为什么校验 200 的总字节数：文件缺失时 `vite dev` / `vite preview` 的 SPA fallback 会回
 * `200` + index.html（约 2 KB）。只看"够不够 slice.end"会漏掉它，或者把错字节喂给内核
 * （表现是 `mount: … I/O error`）。而且这条 fallback 可能被浏览器缓存下来 —— 所以 200 的
 * 字节数不对时**绕过缓存重试一次**，让一条脏缓存能自愈。
 *
 * `fetch` 由调用方注入：SW 传 `globalThis.fetch`，单测传假实现 —— 这段是"镜像字节正确性"
 * 的唯一路径，必须能脱离浏览器测。
 */
export interface PartReader {
  /** `expected` 是这一段的字节数（206 的 body 必须正好这么多）。 */
  readonly read: (slice: RangeSlice, expected: number) => Promise<Uint8Array>;
  /** 诊断：网络请求数 / 整片缓存命中 / 缓存字节。 */
  readonly stats: { requests: number; hits: number; cachedBytes: number };
}

export interface PartReaderOptions {
  /** 整片缓存上限（服务器不支持 Range 时才有内容）。 */
  readonly maxCacheBytes?: number;
}

/** 200 回来的不是整片：多半是服务器（或缓存里）的一份 fallback 页面。 */
class StalePartError extends Error {}

export function createPartReader(
  fetchImpl: typeof fetch,
  options: PartReaderOptions = {},
): PartReader {
  const maxCacheBytes = options.maxCacheBytes ?? 64 * 1024 * 1024;
  const whole = new Map<string, Uint8Array>();
  let cachedBytes = 0;
  const stats = { requests: 0, hits: 0, cachedBytes: 0 };

  const remember = (path: string, bytes: Uint8Array): void => {
    if (cachedBytes + bytes.byteLength > maxCacheBytes) {
      const oldest = whole.keys().next();
      if (oldest.done === true) return;
      cachedBytes -= whole.get(oldest.value)?.byteLength ?? 0;
      whole.delete(oldest.value);
    }
    whole.set(path, bytes);
    cachedBytes += bytes.byteLength;
    stats.cachedBytes = cachedBytes;
  };

  const readPart = async (
    slice: RangeSlice,
    expected: number,
    cache: RequestCache,
  ): Promise<Uint8Array> => {
    stats.requests += 1;
    const response = await fetchImpl(slice.path, {
      headers: { Range: `bytes=${String(slice.start)}-${String(slice.end - 1)}` },
      cache,
    });
    if (response.status === 206) {
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength !== expected) {
        throw new Error(
          `part ${slice.path}: 206 with ${String(bytes.byteLength)} B, expected ${String(expected)} B`,
        );
      }
      return bytes;
    }
    if (response.status !== 200) {
      response.body?.cancel().catch(() => {});
      throw new Error(`part ${slice.path}: HTTP ${String(response.status)}`);
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength !== slice.partBytes) {
      throw new StalePartError(
        `part ${slice.path}: HTTP 200 with ${String(bytes.byteLength)} B, ` +
          `expected the whole part (${String(slice.partBytes)} B) — the server answered with ` +
          "something else (an SPA fallback page for a missing file?)",
      );
    }
    remember(slice.path, bytes);
    return bytes.subarray(slice.start, slice.end);
  };

  return {
    stats,
    async read(slice, expected) {
      const cached = whole.get(slice.path);
      if (cached !== undefined) {
        stats.hits += 1;
        return cached.subarray(slice.start, slice.end);
      }
      try {
        return await readPart(slice, expected, "force-cache");
      } catch (error) {
        // 只有"200 但不是整片"才重试：那通常是缓存里的一条 fallback 页面，`reload` 绕过它。
        // 真 404/416 不重试：重试只会把失败拖慢。
        if (!(error instanceof StalePartError)) throw error;
        return await readPart(slice, expected, "reload");
      }
    },
  };
}

/** 分片表是否自洽（首片从 0 起、无空洞、总和等于 `bytes`）。 */
export function partsAreComplete(asset: PartsAsset): boolean {
  let expected = 0;
  for (const part of asset.parts) {
    if (part.offset !== expected) return false;
    if (part.bytes <= 0) return false;
    expected += part.bytes;
  }
  return expected === asset.bytes;
}
