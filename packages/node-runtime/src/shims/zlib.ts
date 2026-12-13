/**
 * `node:zlib` 的浏览器实现（同步 + 回调 + 流）：gzip/deflate 用 `fflate`（增量类），
 * zstd/brotli 用 `assets/codec.wasm`（C 参考实现；JS 只搬运字节，见 `codec/wasm-codec.ts`）。
 *
 * **为什么 zstd/brotli 必须走 wasm**：`zlib.createGunzip()` 被 undici 用在
 * `content-encoding` 的 `pipeline(body, ...decoders)` 上，解压器一旦"攒到 EOF 再解"，
 * 整条 SSE 就会在最后一次性吐完（TTFT = 整段生成时间）。gzip/deflate 的 fflate 增量类够用；
 * 而 brotli 没有可用的纯 JS 增量解码器、zstd 的纯 Rust 编码器还不成熟，所以这两个走参考
 * 实现的 wasm（同样提供增量接口）。
 *
 * 异步 one-shot 签名必须是 `fn(input[, options], callback)`：callback 一定在最后、options 可
 * 省略（`util.promisify` 依赖它），不能把 options 当回调吞掉。
 */
import {
  gunzipSync as fflateGunzip,
  gzipSync as fflateGzip,
  inflateSync as fflateInflate,
  deflateSync as fflateDeflate,
  zlibSync as fflateZlib,
  unzlibSync as fflateUnzlib,
  Gunzip as FflateGunzip,
  Inflate as FflateInflate,
  Unzlib as FflateUnzlib,
} from "fflate";
import { loadWasmCodec, type WasmCodec } from "../codec/wasm-codec.ts";
import { type Bytes, toBytes as toBytesView, utf8Encode } from "../bytes.ts";

/** 运行时 `node:buffer` 的 `Buffer` 构造器上真正用到的面（避免引入 Node 类型）。 */
interface NodeBuffer {
  isBuffer(value: unknown): boolean;
  from(value: ArrayBufferView): Uint8Array;
}

export interface ZlibShimOptions {
  /** 取 Node 的 `node:stream`（流式 API 需要 Transform）。 */
  readonly require: (id: string) => unknown;
  /**
   * `assets/codec.wasm` 的字节（zstd/brotli 的 C 参考实现）。
   *
   * 不传时 zstd/brotli 的入口会抛可读的 `ERR_FEATURE_UNAVAILABLE_ON_PLATFORM`：宿主要么把
   * 资产接进来，要么明确"这个运行时没有这两个编解码器"，绝不静默降级（比如退回 store 帧）。
   */
  readonly wasm?: Uint8Array;
}

/**
 * 把 zlib 的输入参数转成字节。
 *
 * `invalid` 是"参数类型不对"的错误工厂：Node 的 zlib 抛 `ERR_INVALID_ARG_TYPE`（名字是
 * `buffer`），消息必须逐字一致（上游 `test-zlib-not-string-or-buffer.js` 会断言），所以
 * 交给调用方用 `internal/errors` 生成，而不是在这里写死文案。
 */
const coerceBytes = (value: unknown, invalid?: (value: unknown) => Error): Bytes => {
  if (typeof value === "string") return utf8Encode(value);
  try {
    return toBytesView(value);
  } catch {
    throw (
      invalid?.(value) ??
      Object.assign(new TypeError("zlib: accepts only string / ArrayBuffer / TypedArray"), {
        code: "ERR_INVALID_ARG_TYPE",
      })
    );
  }
};

/** CRC-32（Node 24 的 `zlib.crc32`）。表驱动，够快也够小。 */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1)
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    table[index] = value >>> 0;
  }
  return table;
})();

const crc32 = (bytes: Bytes, previous = 0): number => {
  let crc = (previous ^ 0xffffffff) >>> 0;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
};

const CONSTANTS = {
  Z_NO_FLUSH: 0,
  Z_SYNC_FLUSH: 2,
  Z_FULL_FLUSH: 3,
  Z_FINISH: 4,
  Z_DEFAULT_COMPRESSION: -1,
  Z_BEST_SPEED: 1,
  Z_BEST_COMPRESSION: 9,
  Z_NO_COMPRESSION: 0,
  Z_DEFAULT_STRATEGY: 0,
  Z_FILTERED: 1,
  Z_HUFFMAN_ONLY: 2,
  Z_RLE: 3,
  Z_FIXED: 4,
  Z_MIN_WINDOWBITS: 8,
  Z_MAX_WINDOWBITS: 15,
  Z_DEFAULT_WINDOWBITS: 15,
  Z_MIN_CHUNK: 64,
  Z_MAX_CHUNK: Infinity,
  Z_MIN_LEVEL: -1,
  Z_MAX_LEVEL: 9,
  Z_OK: 0,
  Z_STREAM_END: 1,
  Z_NEED_DICT: 2,
  Z_ERRNO: -1,
  Z_STREAM_ERROR: -2,
  Z_DATA_ERROR: -3,
  Z_BUF_ERROR: -5,
  BROTLI_OPERATION_PROCESS: 0,
  BROTLI_OPERATION_FLUSH: 1,
  BROTLI_OPERATION_FINISH: 2,
  BROTLI_PARAM_MODE: 0,
  BROTLI_PARAM_QUALITY: 1,
  // zstd：数值必须与 Node 24（libzstd）一致。DSH 把 `constants.ZSTD_c_checksumFlag` 当作
  // `params` 的键传回来（201），我们用同一个值去读，才不会两边对不上。
  ZSTD_e_continue: 0,
  ZSTD_e_flush: 1,
  ZSTD_e_end: 2,
  ZSTD_CLEVEL_DEFAULT: 3,
  ZSTD_c_compressionLevel: 100,
  ZSTD_c_contentSizeFlag: 200,
  ZSTD_c_checksumFlag: 201,
  ZSTD_c_dictIDFlag: 202,
  ZSTD_c_nbWorkers: 400,
};

/** Node `ZstdOptions` 里我们真正会读的字段（DSH 只用 params 与 finishFlush）。 */
interface ZstdOptionsLike {
  readonly params?: Readonly<Record<number, number>>;
  readonly finishFlush?: number;
}

const asZstdOptions = (value: unknown): ZstdOptionsLike | undefined =>
  typeof value === "object" && value !== null ? (value as ZstdOptionsLike) : undefined;

export function createZlibShim(options: ZlibShimOptions): Record<string, unknown> {
  const { Transform } = options.require("node:stream") as {
    Transform: new (options?: Record<string, unknown>) => {
      push(chunk: unknown): boolean;
      on(event: string, listener: (...args: unknown[]) => void): unknown;
    };
  };

  // Node 的 zlib API 返回/回调的都是 **Buffer**（`Buffer.isBuffer` 为 true、`toString(enc)`
  // 按编码解）而不是 Uint8Array：fflate 给的是 Uint8Array，必须在这里统一转。
  // 提前 require 因为 one-shot、回调、流三条路径都要用；拿不到 Buffer 时退化为 Uint8Array
  // （引导早期可能还没有 node:buffer）。
  let BufferImpl: NodeBuffer | undefined;
  try {
    BufferImpl = (options.require("node:buffer") as { Buffer?: NodeBuffer }).Buffer;
  } catch {
    BufferImpl = undefined;
  }
  const toNodeBytes = (bytes: Bytes): Bytes => {
    if (BufferImpl === undefined) return bytes;
    // Buffer.from(Uint8Array) 会复制；fflate 每次返回新数组，复制成本可接受，换来真 Buffer。
    return BufferImpl.isBuffer(bytes) ? bytes : (BufferImpl.from(bytes) as Bytes);
  };

  /** zlib 流选项里我们真正会读的字段（`flush` 是"每次写完就吐"，`finishFlush` 决定收尾语义）。 */
  interface ZlibStreamOptions {
    readonly flush?: number;
    readonly finishFlush?: number;
  }

  /**
   * 参数类型错误的 Node 形状：`ERR_INVALID_ARG_TYPE`，名字固定是 `buffer`。
   *
   * 用 Node 自己的错误构造器生成（`internal/errors` 的 `invalidArgTypeHelper` 会补
   * "Received undefined / an instance of Array / type boolean (true)"这类尾巴），上游
   * `test-zlib-not-string-or-buffer.js` 是逐字断言消息的 —— 手写文案过不了。
   */
  const invalidArgument = (value: unknown): Error => {
    try {
      const errors = options.require("internal/errors") as {
        codes?: {
          ERR_INVALID_ARG_TYPE?: new (name: string, expected: string[], actual: unknown) => Error;
        };
      };
      const InvalidArgumentType = errors.codes?.ERR_INVALID_ARG_TYPE;
      if (typeof InvalidArgumentType === "function") {
        return new InvalidArgumentType(
          "buffer",
          ["string", "Buffer", "TypedArray", "DataView", "ArrayBuffer"],
          value,
        );
      }
    } catch {
      // 引导早期（internal/errors 还没加载）退回同文案的 TypeError，不影响正常路径。
    }
    return Object.assign(
      new TypeError(
        'The "buffer" argument must be of type string or an instance of Buffer, TypedArray, ' +
          `DataView, or ArrayBuffer. Received ${String(value)}`,
      ),
      { code: "ERR_INVALID_ARG_TYPE" },
    );
  };

  /** 本 shim 内的统一入口：参数不合法时抛 Node 的 `ERR_INVALID_ARG_TYPE`。 */
  const toBytes = (value: unknown): Bytes => coerceBytes(value, invalidArgument);

  /**
   * minizlib 兼容（npm 的 tar / minipass-fetch 用它解 HTTP `content-encoding: gzip`）。
   *
   * minizlib 直接插 node:zlib 的内部：取 `stream._handle` 并临时 no-op 它的 `close`，
   * 然后调 `stream._processChunk(chunk, flushFlag)`，自己把每次返回的 Buffer 拼起来。
   * 我们的 zlib 是纯 JS、没有原生 handle —— 给一个空 handle + 同步 `_processChunk`：
   * 攒到能解开就把结果返回（并清空），还解不开就返回空 Buffer 继续攒。
   * 没有这两样，npm 一解 gzip 响应就抛 "Cannot read properties of undefined (reading 'close')"。
   *
   * `_processChunk` 与 Transform 的读侧**各用各的状态**（`pending` + one-shot 解码器 vs
   * 增量解码器）：minizlib 只走 `_processChunk`、普通流只走 `_transform`，不会同时用；
   * 混用只会重复出数据，不共享状态才不会互相破坏。
   */
  const attachMinizlibCompat = (stream: unknown, oneShot: (bytes: Bytes) => Bytes): void => {
    const compat = stream as {
      _handle?: { close?: () => void };
      _processChunk?: (chunk: unknown, flushFlag?: number) => unknown;
      close?: () => void;
      reset?: () => void;
    };
    compat._handle = { close: () => {} };
    compat.reset = () => {};
    if (typeof compat.close !== "function") compat.close = () => {};
    const pending: Bytes[] = [];
    compat._processChunk = (chunk: unknown): Bytes => {
      const bytes = toBytes(chunk ?? new Uint8Array(0));
      if (bytes.length > 0) pending.push(bytes);
      const joined = pending.reduce((total, item) => total + item.length, 0);
      if (joined === 0) return toNodeBytes(new Uint8Array(0));
      const merged = new Uint8Array(joined);
      let offset = 0;
      for (const item of pending) {
        merged.set(item, offset);
        offset += item.length;
      }
      try {
        const out = toNodeBytes(oneShot(merged));
        pending.length = 0;
        return out;
      } catch {
        // 还没攒齐（HTTP 分块到达）：返回空，等下一块再试。
        return toNodeBytes(new Uint8Array(0));
      }
    };
  };

  /** 用"攒齐再压"实现 Node 的 Transform 流：DSH 的持久化文件都很小，先保证语义。 */
  const createTransform = (
    compress: (bytes: Bytes) => Bytes,
    options?: ZlibStreamOptions,
  ): unknown => {
    const chunks: Bytes[] = [];
    const stream = new Transform({
      transform(chunk: unknown, _encoding: unknown, callback: () => void) {
        chunks.push(toBytes(chunk));
        callback();
      },
      flush(callback: () => void) {
        const joined = chunks.reduce((total, chunk) => total + chunk.length, 0);
        const merged = new Uint8Array(joined);
        let offset = 0;
        for (const chunk of chunks) {
          merged.set(chunk, offset);
          offset += chunk.length;
        }
        // 流输出也必须是 Buffer：下游常见 `chunk.toString('hex')`、`Buffer.concat(chunks)`。
        (this as unknown as { push(chunk: unknown): unknown }).push(toNodeBytes(compress(merged)));
        callback();
      },
    });
    if (options?.flush !== undefined) void options.flush;
    attachMinizlibCompat(stream, compress);
    return stream;
  };

  /** fflate 的流式解码器（`Gunzip`/`Unzlib`/`Inflate` 同形）。 */
  interface FlateDecoder {
    push(chunk: Uint8Array, final?: boolean): void;
  }

  /** 造一个增量解码器：`ondata` 每解出一段就回调一次（`final` 表示这一段之后流已结束）。 */
  type FlateDecoderFactory = (ondata: (data: Uint8Array, final: boolean) => void) => FlateDecoder;

  /**
   * 收尾时允许流不完整吗？
   *
   * Node 的 `finishFlush: Z_SYNC_FLUSH/Z_FULL_FLUSH` 表示"对端没给完整尾部也接受"（undici
   * 给解压流传的正是 `Z_SYNC_FLUSH`：SSE 被中断时也要把已到的字节交出去）。fflate 的增量
   * 解码器本身不校验 gzip 尾部，这里再兜一层，让语义与 Node 对齐。
   */
  const toleratesTruncatedEnd = (options?: ZlibStreamOptions): boolean =>
    options?.finishFlush === CONSTANTS.Z_SYNC_FLUSH ||
    options?.finishFlush === CONSTANTS.Z_FULL_FLUSH;

  /**
   * 流式解压 Transform：喂一块解一块。
   *
   * 这是 `fetch` 解 `content-encoding` 的必经之路（见文件头），不能攒到 EOF：
   * 一条 SSE 的每个事件都必须立刻变成下游的 chunk。
   *
   * `finalizable` 决定收尾时要不要给解码器补一次 `push(空, final=true)`：
   * fflate 的 `Unzlib` 在输入已经吃完后再收尾，会因为"结尾不足 4 字节（Adler-32）"抛
   * `invalid zlib data`（它要求尾部还在缓冲里），所以 zlib 包装的那几条流不补 final；
   * `Gunzip`/裸 `Inflate` 补 final 是安全的（顺带做 gzip 的 CRC/长度校验）。
   */
  const createDecompressStream = (
    createDecoder: FlateDecoderFactory,
    oneShot: (bytes: Bytes) => Bytes,
    options?: ZlibStreamOptions,
    finalizable = true,
  ): unknown => {
    /** 解码器在第一次写入时创建（`ondata` 要往流里 push，那时 `stream` 已经赋值）。 */
    let decoder: FlateDecoder | null = null;
    let stream: { push(chunk: unknown): boolean } | null = null;
    /** 解码器自己已经走到流末尾（`ondata` 的 `final`）：不必再补一次 final。 */
    let ended = false;
    const decoderFor = (): FlateDecoder => {
      if (decoder !== null) return decoder;
      decoder = createDecoder((data, final) => {
        if (final) ended = true;
        if (data.length === 0) return;
        // 流输出也必须是 Buffer：下游常见 `chunk.toString('hex')`、`Buffer.concat(chunks)`。
        stream?.push(toNodeBytes(data));
      });
      return decoder;
    };
    const created = new Transform({
      transform(chunk: unknown, _encoding: unknown, callback: (error?: Error) => void) {
        try {
          decoderFor().push(toBytes(chunk), false);
          callback();
        } catch (error) {
          callback(error instanceof Error ? error : new Error(String(error)));
        }
      },
      flush(callback: (error?: Error) => void) {
        // 空流（204/HEAD、或 body 一个字节都没有）没有解码器可收尾。
        if (decoder === null || ended || !finalizable) {
          callback();
          return;
        }
        try {
          (decoder as FlateDecoder).push(new Uint8Array(0), true);
          callback();
        } catch (error) {
          if (toleratesTruncatedEnd(options)) {
            callback();
            return;
          }
          callback(error instanceof Error ? error : new Error(String(error)));
        }
      },
    });
    stream = created as unknown as { push(chunk: unknown): boolean };
    attachMinizlibCompat(created, oneShot);
    return created;
  };

  /**
   * `createUnzip`：先看魔数再选解码器（gzip 1f 8b / 其余按 zlib 包装），与 Node 一致。
   * 头两个字节到齐前先攒着，不能把半截头喂给解码器。
   */
  const createUnzipDecoder: FlateDecoderFactory = (ondata) => {
    let inner: FlateDecoder | null = null;
    let header = new Uint8Array(0);
    return {
      push(chunk, final = false) {
        if (inner !== null) {
          inner.push(chunk, final);
          return;
        }
        if (chunk.length > 0) {
          const merged = new Uint8Array(header.length + chunk.length);
          merged.set(header, 0);
          merged.set(chunk, header.length);
          header = merged;
        }
        if (header.length < 2 && !final) return;
        const gzip = header.length >= 2 && header[0] === 0x1f && header[1] === 0x8b;
        const decoder: FlateDecoder = gzip ? new FflateGunzip(ondata) : new FflateUnzlib(ondata);
        const pending = header;
        header = new Uint8Array(0);
        inner = decoder;
        decoder.push(pending, final);
      },
    };
  };

  const syncOnly = (name: string, run: (bytes: Bytes) => Bytes) => {
    const sync = (value: unknown) => toNodeBytes(run(toBytes(value)));
    const async = (value: unknown, callbackOrOptions?: unknown, maybeCallback?: unknown): void => {
      const callback = typeof callbackOrOptions === "function" ? callbackOrOptions : maybeCallback;
      if (typeof callback !== "function") throw new TypeError(`zlib.${name}: callback is required`);
      try {
        (callback as (error: null, result: Bytes) => void)(null, sync(value));
      } catch (error) {
        (callback as (error: unknown) => void)(error);
      }
    };
    return { sync, async };
  };

  const gzip = syncOnly("gzip", (bytes) => fflateGzip(bytes));
  const gunzip = syncOnly("gunzip", (bytes) => fflateGunzip(bytes));
  // Node 的 wrapper 语义：`deflate`/`inflate` 是 zlib 包装，`deflateRaw`/`inflateRaw` 是裸
  // DEFLATE。fflate 的 `deflateSync`/`inflateSync` 是裸的，`zlibSync`/`unzlibSync` 带包装。
  const deflate = syncOnly("deflate", (bytes) => fflateZlib(bytes));
  const inflate = syncOnly("inflate", (bytes) => fflateUnzlib(bytes));
  const deflateRaw = syncOnly("deflateRaw", (bytes) => fflateDeflate(bytes));
  const inflateRaw = syncOnly("inflateRaw", (bytes) => fflateInflate(bytes));
  /**
   * codec.wasm 的惰性实例化：只有真正用到 zstd/brotli 时才编译这个 1.2 MB 的模块。
   *
   * 没有 wasm 时抛"平台不具备"的可读错误，**不**静默退化成"能跑但不压缩"的 store 帧：
   * 那会让调用方以为压缩生效了。
   */
  let codec: WasmCodec | null = null;
  const codecFor = (name: string): WasmCodec => {
    if (codec !== null) return codec;
    if (options.wasm === undefined) {
      throw Object.assign(
        new Error(
          `zlib.${name}: the codec wasm (zstd/brotli) is not loaded; the host must pass ` +
            "`codecWasm` (assets/codec.wasm) into the runtime",
        ),
        { code: "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM" },
      );
    }
    codec = loadWasmCodec(options.wasm);
    return codec;
  };

  const brotliCompress = syncOnly("brotliCompress", (bytes) =>
    codecFor("brotliCompress").brotliCompress(bytes),
  );
  const brotliDecompress = syncOnly("brotliDecompress", (bytes) =>
    codecFor("brotliDecompress").brotliDecompress(bytes),
  );

  const zstdChecksumRequested = (value: unknown): boolean =>
    asZstdOptions(value)?.params?.[CONSTANTS.ZSTD_c_checksumFlag] === 1;

  /** 压缩级别：Node 的 zstd 参数键是 `ZSTD_c_compressionLevel`（100），也认顶层 `level`。 */
  const zstdLevel = (value: unknown): number => {
    const param = asZstdOptions(value)?.params?.[CONSTANTS.ZSTD_c_compressionLevel];
    if (typeof param === "number" && Number.isFinite(param)) return param;
    const level = (value as { level?: unknown } | null | undefined)?.level;
    return typeof level === "number" && Number.isFinite(level) ? level : 3;
  };

  /** `finishFlush: ZSTD_e_flush` 时允许残缺帧，返回已解出的明文前缀（DSH 恢复被强杀会话的尾帧）。 */
  const zstdIncompleteAllowed = (value: unknown): boolean =>
    asZstdOptions(value)?.finishFlush === CONSTANTS.ZSTD_e_flush;

  const zstdCompressSync = (value: unknown, options?: unknown): unknown =>
    toNodeBytes(
      codecFor("zstdCompressSync").zstdCompress(toBytes(value), {
        level: zstdLevel(options),
        checksum: zstdChecksumRequested(options),
      }),
    );

  const zstdDecompressSync = (value: unknown, options?: unknown): unknown =>
    toNodeBytes(
      codecFor("zstdDecompressSync").zstdDecompress(toBytes(value), {
        allowTruncated: zstdIncompleteAllowed(options),
      }),
    );

  /**
   * Node 的异步 one-shot 签名是 `fn(input[, options], callback)`；`util.promisify(fn)` 会在参数
   * 末尾补 callback（DSH 正是 `promisify(zstdCompress)` → `zstdCompressAsync(input, opts)`），
   * 所以第二/第三个参数要同时认 options 与 callback。回调同步触发，与上面的 gzip 路径一致；
   * await/promisify 不要求宏任务边界。
   */
  const zstdOneShotAsync = (
    name: string,
    run: (value: unknown, options: unknown) => unknown,
  ): ((value: unknown, optionsOrCallback?: unknown, maybeCallback?: unknown) => void) => {
    return (value, optionsOrCallback, maybeCallback) => {
      const callback = typeof optionsOrCallback === "function" ? optionsOrCallback : maybeCallback;
      const options = typeof optionsOrCallback === "function" ? undefined : optionsOrCallback;
      if (typeof callback !== "function") {
        throw Object.assign(
          new TypeError(
            `zlib.${name}: the last argument must be a callback (util.promisify appends it)`,
          ),
          {
            code: "ERR_INVALID_ARG_TYPE",
          },
        );
      }
      try {
        (callback as (error: null, result: unknown) => void)(null, run(value, options));
      } catch (error) {
        (callback as (error: unknown) => void)(error);
      }
    };
  };

  /**
   * 增量编解码 Transform 的通用骨架：`_transform` 把输入喂给 wasm、把本次产出 push 出去；
   * `_flush` 收尾；`destroy` 释放 wasm 侧句柄。
   *
   * `close()` 是额外的：DSH 的 `NodePrivateZstdFrameDecoder.create()` 会探测 `_handle`，
   * 失败后调 `stream.close()` 退回 one-shot 解码器——少了它那一行会抛
   * "stream.close is not a function"，读会话日志直接失败。
   */
  const createCodecTransform = (
    makeDecoder: () => {
      push(chunk: Bytes): Uint8Array;
      finish(): Uint8Array;
      close(): void;
    },
  ): unknown => {
    type CodecStream = { push(chunk: unknown): boolean; destroy(error?: Error): void };
    let stream: CodecStream | null = null;
    let decoder: ReturnType<typeof makeDecoder> | null = null;
    const ensure = (): ReturnType<typeof makeDecoder> => {
      decoder ??= makeDecoder();
      return decoder;
    };
    const created = new Transform({
      transform(chunk: unknown, _encoding: unknown, callback: (error?: Error) => void) {
        try {
          const out = ensure().push(toBytes(chunk));
          if (out.byteLength > 0) stream?.push(toNodeBytes(out));
          callback();
        } catch (error) {
          callback(error instanceof Error ? error : new Error(String(error)));
        }
      },
      flush(callback: (error?: Error) => void) {
        if (decoder === null) {
          callback();
          return;
        }
        try {
          const out = (decoder as ReturnType<typeof makeDecoder>).finish();
          if (out.byteLength > 0) stream?.push(toNodeBytes(out));
          callback();
        } catch (error) {
          callback(error instanceof Error ? error : new Error(String(error)));
        }
      },
      destroy(error: Error | null, callback: (error?: Error | null) => void) {
        try {
          decoder?.close();
        } catch {
          // 释放失败不影响销毁。
        }
        callback(error);
      },
    });
    stream = created as unknown as CodecStream;
    const compat = created as unknown as { close?: () => void };
    if (typeof compat.close !== "function") {
      compat.close = () => {
        stream?.destroy();
      };
    }
    return created;
  };

  /** 流式 zstd 压缩：喂一块产出一块，`finish` 时走 `ZSTD_e_end`。 */
  const createZstdCompressStream = (options?: unknown): unknown =>
    createCodecTransform(() =>
      codecFor("createZstdCompress").zstdEncoder({
        level: zstdLevel(options),
        checksum: zstdChecksumRequested(options),
      }),
    );

  /** 流式 zstd 解压：支持拼接帧（DSH 的会话容器就是一串帧）。 */
  const createZstdDecompressStream = (options?: unknown): unknown => {
    void options;
    return createCodecTransform(() => codecFor("createZstdDecompress").zstdDecoder());
  };

  /** 流式 brotli 压缩。 */
  const createBrotliCompressStream = (options?: unknown): unknown => {
    const quality = (options as { params?: Record<number, number> } | null | undefined)?.params?.[
      CONSTANTS.BROTLI_PARAM_QUALITY
    ];
    return createCodecTransform(() =>
      codecFor("createBrotliCompress").brotliEncoder({
        ...(typeof quality === "number" ? { quality } : {}),
      }),
    );
  };

  /** 流式 brotli 解压：`content-encoding: br` 的 SSE 走这里，必须增量。 */
  const createBrotliDecompressStream = (): unknown =>
    createCodecTransform(() => codecFor("createBrotliDecompress").brotliDecoder());

  /**
   * Node 的 zlib 模块把 `Gzip`/`Gunzip`/… 作为**类**导出：`new` 与 `instanceof` 都有人用
   * （`on-finished` 用 `stream instanceof Zlib.Gzip` 判断，rhs 不是函数会抛 TypeError）。
   * 实现：函数构造器返回真实 Transform 流，并把原型链接到新建的类原型上（它继承
   * Transform.prototype）——`new zlib.Gzip()` 拿到可用流，`instanceof` 也成立。
   */
  const streamClass = (name: string, make: (options?: ZlibStreamOptions) => unknown): unknown => {
    const template = make() as object;
    const Klass = function (this: unknown, options?: ZlibStreamOptions): unknown {
      const stream = make(options);
      try {
        Object.setPrototypeOf(stream as object, Klass.prototype);
      } catch {
        // 原型链改不了也不影响"能用"；instanceof 会退化为 false。
      }
      return stream;
    } as unknown as { new (options?: ZlibStreamOptions): unknown; prototype: object };
    Klass.prototype = Object.create(Object.getPrototypeOf(template));
    Object.defineProperty(Klass, "name", { value: name, configurable: true });
    return Klass;
  };

  /** `createGunzip`：增量解 gzip（fetch 的 `content-encoding: gzip` 走这里，必须流式）。 */
  const gunzipStream = (options?: ZlibStreamOptions): unknown =>
    createDecompressStream(
      (ondata) => new FflateGunzip(ondata),
      (bytes) => fflateGunzip(bytes),
      options,
    );
  /** `createInflate`：zlib 包装（RFC 1950）的增量解压。 */
  const inflateStream = (options?: ZlibStreamOptions): unknown =>
    createDecompressStream(
      (ondata) => new FflateUnzlib(ondata),
      (bytes) => fflateUnzlib(bytes),
      options,
      // Unzlib 收尾时要求最后 4 字节（Adler-32）还在缓冲里，输入已经吃完就抛
      // `invalid zlib data`；不补 final（尾部校验让位于"能流式解出来"）。
      false,
    );
  /** `createInflateRaw`：裸 DEFLATE 的增量解压。 */
  const inflateRawStream = (options?: ZlibStreamOptions): unknown =>
    createDecompressStream(
      (ondata) => new FflateInflate(ondata),
      (bytes) => fflateInflate(bytes),
      options,
    );
  /** 自己的 `unzip`：按魔数选 gzip / zlib（Node 的 `createUnzip` 语义）。 */
  const unzipBytes = (bytes: Bytes): Bytes =>
    bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b
      ? fflateGunzip(bytes)
      : fflateUnzlib(bytes);
  const unzipStream = (options?: ZlibStreamOptions): unknown =>
    // 魔数要到第一次写入才能判：zlib 分支不能补 final（见 inflateStream），gzip 分支的
    // CRC 校验也一并让掉——"先能流式解出来"优先。
    createDecompressStream(createUnzipDecoder, unzipBytes, options, false);

  /**
   * zlib 的流类：`new zlib.Gunzip()` 与 `instanceof zlib.Gunzip` 都是 Node 的公开契约
   * （`on-finished` 用 `stream instanceof Zlib.Gzip` 判断；上游 `test-zlib-create-raw.js`
   * 断言 `createInflateRaw() instanceof zlib.InflateRaw`）。
   *
   * 所以 `createX()` 必须**构造对应的类**，不能各自直接造一个裸 Transform —— 裸 Transform
   * 的原型上没有这个类，`instanceof` 就是 false。
   */
  type ZlibStreamClass = new (options?: ZlibStreamOptions) => unknown;
  const Gzip = streamClass("Gzip", (options) =>
    createTransform((bytes) => fflateGzip(bytes), options),
  ) as ZlibStreamClass;
  const Gunzip = streamClass("Gunzip", gunzipStream) as ZlibStreamClass;
  const Deflate = streamClass("Deflate", (options) =>
    createTransform((bytes) => fflateZlib(bytes), options),
  ) as ZlibStreamClass;
  const DeflateRaw = streamClass("DeflateRaw", (options) =>
    createTransform((bytes) => fflateDeflate(bytes), options),
  ) as ZlibStreamClass;
  const Inflate = streamClass("Inflate", inflateStream) as ZlibStreamClass;
  const InflateRaw = streamClass("InflateRaw", inflateRawStream) as ZlibStreamClass;
  const Unzip = streamClass("Unzip", unzipStream) as ZlibStreamClass;
  const BrotliCompress = streamClass("BrotliCompress", (options) =>
    createBrotliCompressStream(options),
  ) as ZlibStreamClass;
  // brotli 的编解码都由 `codec.wasm` 提供（参考实现），解码是增量的：`content-encoding: br`
  // 的 SSE 不会在解压层攒到 EOF。
  const BrotliDecompress = streamClass("BrotliDecompress", () =>
    createBrotliDecompressStream(),
  ) as ZlibStreamClass;
  const ZstdCompress = streamClass("ZstdCompress", (options) =>
    createZstdCompressStream(options),
  ) as ZlibStreamClass;
  const ZstdDecompress = streamClass("ZstdDecompress", () =>
    createZstdDecompressStream(),
  ) as ZlibStreamClass;

  return {
    constants: CONSTANTS,
    gzipSync: gzip.sync,
    gunzipSync: gunzip.sync,
    deflateSync: deflate.sync,
    inflateSync: inflate.sync,
    deflateRawSync: deflateRaw.sync,
    inflateRawSync: inflateRaw.sync,
    gzip: gzip.async,
    gunzip: gunzip.async,
    deflate: deflate.async,
    inflate: inflate.async,
    deflateRaw: deflateRaw.async,
    inflateRaw: inflateRaw.async,
    // 工厂返回对应类的实例（`instanceof` 契约），解压方向是**增量**的（见
    // `createDecompressStream` 与文件头）。
    createGzip: (options?: ZlibStreamOptions) => new Gzip(options),
    createGunzip: (options?: ZlibStreamOptions) => new Gunzip(options),
    createDeflate: (options?: ZlibStreamOptions) => new Deflate(options),
    createInflate: (options?: ZlibStreamOptions) => new Inflate(options),
    createDeflateRaw: (options?: ZlibStreamOptions) => new DeflateRaw(options),
    createInflateRaw: (options?: ZlibStreamOptions) => new InflateRaw(options),
    createUnzip: (options?: ZlibStreamOptions) => new Unzip(options),
    Gzip,
    Gunzip,
    Deflate,
    DeflateRaw,
    Inflate,
    InflateRaw,
    Unzip,
    BrotliCompress,
    BrotliDecompress,
    ZstdCompress,
    ZstdDecompress,
    crc32: (value: unknown, previous?: number) => crc32(toBytes(value), previous ?? 0),
    brotliCompressSync: brotliCompress.sync,
    brotliDecompressSync: brotliDecompress.sync,
    brotliCompress: brotliCompress.async,
    brotliDecompress: brotliDecompress.async,
    createBrotliCompress: (options?: ZlibStreamOptions) => new BrotliCompress(options),
    createBrotliDecompress: (options?: ZlibStreamOptions) => new BrotliDecompress(options),
    zstdCompressSync,
    zstdDecompressSync,
    zstdCompress: zstdOneShotAsync("zstdCompress", (value, options) =>
      zstdCompressSync(value, options),
    ),
    zstdDecompress: zstdOneShotAsync("zstdDecompress", (value, options) =>
      zstdDecompressSync(value, options),
    ),
    createZstdCompress: (options?: ZlibStreamOptions) => new ZstdCompress(options),
    createZstdDecompress: (options?: ZlibStreamOptions) => new ZstdDecompress(options),
  };
}
