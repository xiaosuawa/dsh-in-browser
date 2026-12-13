/**
 * `assets/codec.wasm` 的 JS 驱动：zstd + brotli 的**增量**编解码（C 参考实现，wasi reactor）。
 *
 * 为什么需要这层：`node:zlib` 的 zstd/brotli 在 Node 里是同步编解码器（`zstdCompressSync`
 * 等），引用实现只能是 C；JS 侧只负责搬运字节、推进 `{status, consumed, produced}`，不复制
 * 任何算法。gzip/deflate 仍然走 `fflate`（已经是增量的，而且不需要 wasm）。
 *
 * 状态语义（与 `codec-wasm/codec.c` 一致）：
 *   0 = 需要更多输入；1 = 当前帧/流结束；2 = 输出空间不足；-1 = 解码/编码错误。
 *
 * 内存：每次 push 都从 wasm 里分配/释放输入输出缓冲（chunk 都很小，malloc 是 O(1) 级）；
 * 输出块一律 `slice()` 复制出来，调用方拿到的不是 wasm 线性内存的视图。
 */
import type { Bytes } from "../bytes.ts";

export interface ZstdEncoderOptions {
  /** zstd 压缩级别（`ZSTD_c_compressionLevel`，默认 3）。 */
  readonly level?: number;
  /** `ZSTD_c_checksumFlag`。 */
  readonly checksum?: boolean;
}

export interface ZstdDecoderOptions {
  /** 允许残缺尾帧：返回已经解出的明文前缀（DSH 恢复被强杀会话的尾帧）。 */
  readonly allowTruncated?: boolean;
}

export interface BrotliEncoderOptions {
  readonly quality?: number;
  readonly lgwin?: number;
  readonly mode?: number;
}

/** 增量编码器：`push` 喂输入、返回本次能产出的字节；`finish` 收尾。 */
export interface ZstdStreamEncoder {
  push(chunk: Bytes): Uint8Array;
  finish(): Uint8Array;
  close(): void;
}

/** 增量解码器：`push` 喂输入、返回本次能解出的明文；`finish` 校验流结束。 */
export interface ZstdStreamDecoder {
  push(chunk: Bytes): Uint8Array;
  finish(): Uint8Array;
  close(): void;
}

export interface BrotliStreamEncoder {
  push(chunk: Bytes): Uint8Array;
  finish(): Uint8Array;
  close(): void;
}

export interface BrotliStreamDecoder {
  push(chunk: Bytes): Uint8Array;
  finish(): Uint8Array;
  close(): void;
}

export interface WasmCodec {
  zstdCompress(data: Bytes, options?: ZstdEncoderOptions): Uint8Array;
  zstdDecompress(data: Bytes, options?: ZstdDecoderOptions): Uint8Array;
  brotliCompress(data: Bytes, options?: BrotliEncoderOptions): Uint8Array;
  brotliDecompress(data: Bytes): Uint8Array;
  zstdEncoder(options?: ZstdEncoderOptions): ZstdStreamEncoder;
  zstdDecoder(): ZstdStreamDecoder;
  brotliEncoder(options?: BrotliEncoderOptions): BrotliStreamEncoder;
  brotliDecoder(): BrotliStreamDecoder;
}

/** 一次 push 的输出空间：zstd 的 `ZSTD_DStreamOutSize()` 量级，足够一次吞下整个块。 */
const OUT_CAP = 128 * 1024;

interface CodecExports {
  readonly memory: { readonly buffer: ArrayBufferLike };
  readonly _initialize?: () => void;
  dsh_alloc(size: number): number;
  dsh_free(ptr: number): void;
  zd_create(): number;
  zd_push(
    handle: number,
    inPtr: number,
    inLen: number,
    outPtr: number,
    outCap: number,
    meta: number,
  ): number;
  zd_free(handle: number): void;
  zc_create(level: number, checksum: number): number;
  zc_push(
    handle: number,
    inPtr: number,
    inLen: number,
    outPtr: number,
    outCap: number,
    end: number,
    meta: number,
  ): number;
  zc_free(handle: number): void;
  bd_create(): number;
  bd_push(
    handle: number,
    inPtr: number,
    inLen: number,
    outPtr: number,
    outCap: number,
    meta: number,
  ): number;
  bd_free(handle: number): void;
  be_create(quality: number, lgwin: number, mode: number): number;
  be_push(
    handle: number,
    inPtr: number,
    inLen: number,
    outPtr: number,
    outCap: number,
    op: number,
    meta: number,
  ): number;
  be_free(handle: number): void;
}

/** 把若干输出块拼成一段独立的字节。 */
function concatParts(parts: readonly Uint8Array[]): Uint8Array {
  if (parts.length === 0) return new Uint8Array(0);
  if (parts.length === 1) return parts[0]!;
  let total = 0;
  for (const part of parts) total += part.byteLength;
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    merged.set(part, offset);
    offset += part.byteLength;
  }
  return merged;
}

interface WasmScope {
  readonly WebAssembly: {
    readonly Module: new (bytes: Uint8Array) => unknown;
    readonly Instance: new (
      module: unknown,
      imports?: Record<string, Record<string, (...args: never[]) => unknown>>,
    ) => { readonly exports: unknown };
  };
}

interface CryptoScope {
  readonly crypto?: {
    getRandomValues<T extends ArrayBufferView>(array: T): T;
  };
}

/** WASI 最小面：`codec.c` 只用到 `random_get`（malloc 的种子）和 `proc_exit`。 */
function wasiImports(memory: () => { readonly buffer: ArrayBufferLike }): Record<string, unknown> {
  const fill = (ptr: number, len: number): void => {
    const crypto = (globalThis as CryptoScope).crypto;
    if (crypto === undefined || typeof crypto.getRandomValues !== "function") {
      throw new Error("codec.wasm: crypto.getRandomValues is unavailable (random_get)");
    }
    const view = new Uint8Array(memory().buffer, ptr, len);
    // getRandomValues 单次上限 65536 字节。
    for (let offset = 0; offset < len; offset += 65536) {
      crypto.getRandomValues(view.subarray(offset, Math.min(offset + 65536, len)));
    }
  };
  return {
    wasi_snapshot_preview1: {
      random_get: (ptr: number, len: number): number => {
        try {
          fill(ptr, len);
          return 0;
        } catch {
          return 29; // EIO
        }
      },
      proc_exit: (code: number): never => {
        throw new Error(`codec.wasm called proc_exit(${String(code)})`);
      },
    },
  };
}

/**
 * 实例化 codec.wasm（同步：字节已经在内存里，`new WebAssembly.Module` 在 Worker 里可用）。
 *
 * @param bytes - `assets/codec.wasm` 的内容。
 * @returns 增量编解码 API。
 */
export function loadWasmCodec(bytes: Uint8Array): WasmCodec {
  const wasm = (globalThis as unknown as WasmScope).WebAssembly;
  let memoryRef: { readonly buffer: ArrayBufferLike } | null = null;
  const instance = new wasm.Instance(
    new wasm.Module(bytes),
    wasiImports(() => {
      if (memoryRef === null) throw new Error("codec.wasm: memory is not ready");
      return memoryRef;
    }) as unknown as Record<string, Record<string, (...args: never[]) => unknown>>,
  );
  const exp = instance.exports as CodecExports;
  memoryRef = exp.memory;
  exp._initialize?.();

  const memory = (): Uint8Array => new Uint8Array(exp.memory.buffer);
  const alloc = (size: number): number => {
    const ptr = exp.dsh_alloc(size);
    if (ptr === 0) throw new Error("codec.wasm: out of memory");
    return ptr;
  };
  const metaPtr = alloc(16);
  const readMeta = (): { status: number; consumed: number; produced: number } => {
    const view = new Int32Array(exp.memory.buffer, metaPtr, 3);
    return { status: view[0] ?? -1, consumed: view[1] ?? 0, produced: view[2] ?? 0 };
  };

  /**
   * 一次 push 的完整驱动：把剩余输入拷进 wasm、调用、把产出的块复制出来。
   *
   * @param call - 以 wasm 指针为参数的调用（`inPtr/inLen/outPtr/outCap`）。
   * @param chunk - 本次要喂的输入。
   * @returns 本次产出的块、消费的字节数与最终状态。
   */
  const drive = (
    call: (inPtr: number, inLen: number, outPtr: number, outCap: number) => number,
    chunk: Bytes,
  ): { parts: Uint8Array[]; consumed: number; status: number } => {
    let consumed = 0;
    const parts: Uint8Array[] = [];
    for (;;) {
      const remaining = chunk.byteLength - consumed;
      const inPtr = alloc(Math.max(1, remaining));
      if (remaining > 0) memory().set(chunk.subarray(consumed), inPtr);
      const outPtr = alloc(OUT_CAP);
      let status: number;
      try {
        status = call(inPtr, remaining, outPtr, OUT_CAP);
      } finally {
        exp.dsh_free(inPtr);
      }
      const meta = readMeta();
      if (meta.produced > 0) {
        parts.push(memory().slice(outPtr, outPtr + meta.produced));
      }
      exp.dsh_free(outPtr);
      consumed += meta.consumed;
      if (status === 2) continue;
      return { parts, consumed, status };
    }
  };

  const decodeAll = (
    create: () => number,
    free: (handle: number) => void,
    call: (
      handle: number,
      inPtr: number,
      inLen: number,
      outPtr: number,
      outCap: number,
      meta: number,
    ) => number,
    data: Bytes,
    allowTruncated: boolean,
  ): Uint8Array => {
    const handle = create();
    if (handle === 0) throw new Error("codec.wasm: cannot create a decoder");
    const parts: Uint8Array[] = [];
    try {
      let offset = 0;
      for (;;) {
        const result = drive(
          (inPtr, inLen, outPtr, outCap) => call(handle, inPtr, inLen, outPtr, outCap, metaPtr),
          data.subarray(offset),
        );
        parts.push(...result.parts);
        offset += result.consumed;
        if (result.status === 1) {
          if (offset >= data.byteLength) return concatParts(parts);
          continue; // 拼接帧：继续解下一帧
        }
        if (result.status === 0 && offset >= data.byteLength) {
          if (allowTruncated) return concatParts(parts);
          throw Object.assign(new Error("codec.wasm: the compressed stream is incomplete"), {
            code: "Z_BUF_ERROR",
          });
        }
        if (result.status === -1) {
          if (allowTruncated) return concatParts(parts);
          throw Object.assign(new Error("codec.wasm: decompression failed"), {
            code: "Z_DATA_ERROR",
          });
        }
        if (result.consumed === 0 && result.parts.length === 0) {
          throw Object.assign(new Error("codec.wasm: decoder made no progress"), {
            code: "Z_DATA_ERROR",
          });
        }
      }
    } finally {
      free(handle);
    }
  };

  const zstdEncoder = (options: ZstdEncoderOptions = {}): ZstdStreamEncoder => {
    const handle = exp.zc_create(options.level ?? 3, options.checksum === true ? 1 : 0);
    if (handle === 0) throw new Error("codec.wasm: cannot create a zstd encoder");
    let closed = false;
    const push = (chunk: Bytes, end: number): Uint8Array => {
      const parts: Uint8Array[] = [];
      let offset = 0;
      for (;;) {
        const result = drive(
          (inPtr, inLen, outPtr, outCap) =>
            exp.zc_push(handle, inPtr, inLen, outPtr, outCap, end, metaPtr),
          chunk.subarray(offset),
        );
        parts.push(...result.parts);
        offset += result.consumed;
        if (result.status === 2) continue;
        if (result.status === -1) {
          throw Object.assign(new Error("codec.wasm: zstd compression failed"), {
            code: "Z_STREAM_ERROR",
          });
        }
        if (end === 0 || result.status === 1) return concatParts(parts);
        if (result.consumed === 0 && result.parts.length === 0) {
          throw Object.assign(new Error("codec.wasm: zstd encoder made no progress"), {
            code: "Z_STREAM_ERROR",
          });
        }
        // end=1 但状态 0（理论上不会发生）：继续用空输入收尾。
        chunk = new Uint8Array(0);
        offset = 0;
      }
    };
    return {
      push: (chunk) => push(chunk, 0),
      finish: () => push(new Uint8Array(0), 1),
      close: () => {
        if (closed) return;
        closed = true;
        exp.zc_free(handle);
      },
    };
  };

  const zstdDecoder = (): ZstdStreamDecoder => {
    const handle = exp.zd_create();
    if (handle === 0) throw new Error("codec.wasm: cannot create a zstd decoder");
    let closed = false;
    return {
      push: (chunk) => {
        const parts: Uint8Array[] = [];
        let offset = 0;
        for (;;) {
          const result = drive(
            (inPtr, inLen, outPtr, outCap) =>
              exp.zd_push(handle, inPtr, inLen, outPtr, outCap, metaPtr),
            chunk.subarray(offset),
          );
          parts.push(...result.parts);
          offset += result.consumed;
          if (result.status === 2) continue;
          if (result.status === -1) {
            throw Object.assign(new Error("codec.wasm: zstd decompression failed"), {
              code: "Z_DATA_ERROR",
            });
          }
          return concatParts(parts);
        }
      },
      finish: () => new Uint8Array(0),
      close: () => {
        if (closed) return;
        closed = true;
        exp.zd_free(handle);
      },
    };
  };

  const brotliEncoder = (options: BrotliEncoderOptions = {}): BrotliStreamEncoder => {
    const handle = exp.be_create(options.quality ?? 5, options.lgwin ?? 0, options.mode ?? 0);
    if (handle === 0) throw new Error("codec.wasm: cannot create a brotli encoder");
    let closed = false;
    const push = (chunk: Bytes, op: number): Uint8Array => {
      const parts: Uint8Array[] = [];
      let offset = 0;
      for (;;) {
        const result = drive(
          (inPtr, inLen, outPtr, outCap) =>
            exp.be_push(handle, inPtr, inLen, outPtr, outCap, op, metaPtr),
          chunk.subarray(offset),
        );
        parts.push(...result.parts);
        offset += result.consumed;
        if (result.status === 2) continue;
        if (result.status === -1) {
          throw Object.assign(new Error("codec.wasm: brotli compression failed"), {
            code: "Z_STREAM_ERROR",
          });
        }
        if (op === 0 || result.status === 1) return concatParts(parts);
        if (result.consumed === 0 && result.parts.length === 0) {
          throw Object.assign(new Error("codec.wasm: brotli encoder made no progress"), {
            code: "Z_STREAM_ERROR",
          });
        }
        chunk = new Uint8Array(0);
        offset = 0;
      }
    };
    return {
      push: (chunk) => push(chunk, 0),
      finish: () => push(new Uint8Array(0), 2),
      close: () => {
        if (closed) return;
        closed = true;
        exp.be_free(handle);
      },
    };
  };

  const brotliDecoder = (): BrotliStreamDecoder => {
    const handle = exp.bd_create();
    if (handle === 0) throw new Error("codec.wasm: cannot create a brotli decoder");
    let closed = false;
    let finished = false;
    return {
      push: (chunk) => {
        if (finished) return new Uint8Array(0);
        const parts: Uint8Array[] = [];
        let offset = 0;
        for (;;) {
          const result = drive(
            (inPtr, inLen, outPtr, outCap) =>
              exp.bd_push(handle, inPtr, inLen, outPtr, outCap, metaPtr),
            chunk.subarray(offset),
          );
          parts.push(...result.parts);
          offset += result.consumed;
          if (result.status === 2) continue;
          if (result.status === -1) {
            throw Object.assign(new Error("codec.wasm: brotli decompression failed"), {
              code: "Z_DATA_ERROR",
            });
          }
          if (result.status === 1) finished = true;
          return concatParts(parts);
        }
      },
      finish: () => new Uint8Array(0),
      close: () => {
        if (closed) return;
        closed = true;
        exp.bd_free(handle);
      },
    };
  };

  return {
    zstdCompress: (data, options) => {
      const encoder = zstdEncoder(options);
      try {
        const head = encoder.push(data);
        const tail = encoder.finish();
        return concatParts([head, tail]);
      } finally {
        encoder.close();
      }
    },
    zstdDecompress: (data, options) =>
      decodeAll(
        () => exp.zd_create(),
        (handle) => exp.zd_free(handle),
        (handle, inPtr, inLen, outPtr, outCap, meta) =>
          exp.zd_push(handle, inPtr, inLen, outPtr, outCap, meta),
        data,
        options?.allowTruncated === true,
      ),
    brotliCompress: (data, options) => {
      const encoder = brotliEncoder(options);
      try {
        const head = encoder.push(data);
        const tail = encoder.finish();
        return concatParts([head, tail]);
      } finally {
        encoder.close();
      }
    },
    brotliDecompress: (data) =>
      decodeAll(
        () => exp.bd_create(),
        (handle) => exp.bd_free(handle),
        (handle, inPtr, inLen, outPtr, outCap, meta) =>
          exp.bd_push(handle, inPtr, inLen, outPtr, outCap, meta),
        data,
        false,
      ),
    zstdEncoder,
    zstdDecoder,
    brotliEncoder,
    brotliDecoder,
  };
}
