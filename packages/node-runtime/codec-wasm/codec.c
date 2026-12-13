/*
 * dshweb codec wasm：zstd + brotli 的流式编解码（C 参考实现，wasi reactor）。
 *
 * 设计约束：
 *   - 所有状态都在 C 侧（handle），JS 只负责喂输入、取输出、按 meta 里的
 *     {status, consumed, produced} 推进；
 *   - status: 0 = 需要更多输入，1 = 当前帧/流结束，2 = 输出空间不足（还有数据），
 *     -1 = 解码/编码错误；
 *   - 输入/输出缓冲都由 JS 通过 `dsh_alloc` 分配，C 侧不持有 JS 的引用。
 */
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include <brotli/decode.h>
#include <brotli/encode.h>
#include <zstd.h>

#define EXPORT(name) __attribute__((export_name(#name)))

static void put_meta(int32_t *meta, int status, size_t consumed, size_t produced) {
  meta[0] = status;
  meta[1] = (int32_t)consumed;
  meta[2] = (int32_t)produced;
}

EXPORT(dsh_alloc) void *dsh_alloc(uint32_t size) { return malloc(size); }
EXPORT(dsh_free) void dsh_free(void *ptr) { free(ptr); }

/* ── zstd 解码 ─────────────────────────────────────────────────────────── */

EXPORT(zd_create) void *zd_create(void) {
  ZSTD_DStream *stream = ZSTD_createDStream();
  if (stream == NULL) return NULL;
  if (ZSTD_isError(ZSTD_initDStream(stream))) {
    ZSTD_freeDStream(stream);
    return NULL;
  }
  return stream;
}

EXPORT(zd_push) int zd_push(void *handle, const uint8_t *in, uint32_t in_len, uint8_t *out,
                            uint32_t out_cap, int32_t *meta) {
  ZSTD_DStream *stream = (ZSTD_DStream *)handle;
  ZSTD_inBuffer input = {in, in_len, 0};
  ZSTD_outBuffer output = {out, out_cap, 0};
  size_t result = 0;
  do {
    result = ZSTD_decompressStream(stream, &output, &input);
    if (ZSTD_isError(result)) {
      put_meta(meta, -1, input.pos, output.pos);
      return -1;
    }
  } while (input.pos < input.size && output.pos < output.size);
  int status = result == 0 ? 1 : (output.pos >= output.size ? 2 : 0);
  put_meta(meta, status, input.pos, output.pos);
  return status;
}

EXPORT(zd_free) void zd_free(void *handle) { ZSTD_freeDStream((ZSTD_DStream *)handle); }

/* ── zstd 编码 ─────────────────────────────────────────────────────────── */

EXPORT(zc_create) void *zc_create(int32_t level, int32_t checksum) {
  ZSTD_CStream *stream = ZSTD_createCStream();
  if (stream == NULL) return NULL;
  if (ZSTD_isError(ZSTD_initCStream(stream, level))) {
    ZSTD_freeCStream(stream);
    return NULL;
  }
  if (checksum != 0 && ZSTD_isError(ZSTD_CCtx_setParameter(stream, ZSTD_c_checksumFlag, 1))) {
    ZSTD_freeCStream(stream);
    return NULL;
  }
  return stream;
}

EXPORT(zc_push) int zc_push(void *handle, const uint8_t *in, uint32_t in_len, uint8_t *out,
                            uint32_t out_cap, int32_t end, int32_t *meta) {
  ZSTD_CStream *stream = (ZSTD_CStream *)handle;
  ZSTD_inBuffer input = {in, in_len, 0};
  ZSTD_outBuffer output = {out, out_cap, 0};
  ZSTD_EndDirective directive = end != 0 ? ZSTD_e_end : ZSTD_e_continue;
  size_t result = 0;
  for (;;) {
    result = ZSTD_compressStream2(stream, &output, &input, directive);
    if (ZSTD_isError(result)) {
      put_meta(meta, -1, input.pos, output.pos);
      return -1;
    }
    if (output.pos >= output.size) break;
    if (end != 0) {
      if (result == 0) break;
    } else if (input.pos >= input.size) {
      break;
    }
  }
  int status;
  if (end != 0) {
    status = result == 0 ? 1 : 2;
  } else {
    status = input.pos < input.size ? 2 : 0;
  }
  put_meta(meta, status, input.pos, output.pos);
  return status;
}

EXPORT(zc_free) void zc_free(void *handle) { ZSTD_freeCStream((ZSTD_CStream *)handle); }

/* ── brotli 解码 ───────────────────────────────────────────────────────── */

EXPORT(bd_create) void *bd_create(void) {
  return BrotliDecoderCreateInstance(NULL, NULL, NULL);
}

EXPORT(bd_push) int bd_push(void *handle, const uint8_t *in, uint32_t in_len, uint8_t *out,
                            uint32_t out_cap, int32_t *meta) {
  BrotliDecoderState *state = (BrotliDecoderState *)handle;
  size_t available_in = in_len;
  const uint8_t *next_in = in;
  size_t available_out = out_cap;
  uint8_t *next_out = out;
  BrotliDecoderResult result =
      BrotliDecoderDecompressStream(state, &available_in, &next_in, &available_out, &next_out, NULL);
  size_t consumed = in_len - available_in;
  size_t produced = out_cap - available_out;
  int status;
  if (result == BROTLI_DECODER_RESULT_SUCCESS) {
    status = 1;
  } else if (result == BROTLI_DECODER_RESULT_NEEDS_MORE_INPUT) {
    status = 0;
  } else if (result == BROTLI_DECODER_RESULT_NEEDS_MORE_OUTPUT) {
    status = 2;
  } else {
    status = -1;
  }
  put_meta(meta, status, consumed, produced);
  return status;
}

EXPORT(bd_free) void bd_free(void *handle) {
  BrotliDecoderDestroyInstance((BrotliDecoderState *)handle);
}

/* ── brotli 编码 ───────────────────────────────────────────────────────── */

EXPORT(be_create) void *be_create(int32_t quality, int32_t lgwin, int32_t mode) {
  BrotliEncoderState *state = BrotliEncoderCreateInstance(NULL, NULL, NULL);
  if (state == NULL) return NULL;
  if (quality >= 0) BrotliEncoderSetParameter(state, BROTLI_PARAM_QUALITY, (uint32_t)quality);
  if (lgwin > 0) BrotliEncoderSetParameter(state, BROTLI_PARAM_LGWIN, (uint32_t)lgwin);
  if (mode > 0) BrotliEncoderSetParameter(state, BROTLI_PARAM_MODE, (uint32_t)mode);
  return state;
}

EXPORT(be_push) int be_push(void *handle, const uint8_t *in, uint32_t in_len, uint8_t *out,
                            uint32_t out_cap, int32_t op, int32_t *meta) {
  BrotliEncoderState *state = (BrotliEncoderState *)handle;
  size_t available_in = in_len;
  const uint8_t *next_in = in;
  size_t available_out = out_cap;
  uint8_t *next_out = out;
  BrotliEncoderOperation operation = op == 0   ? BROTLI_OPERATION_PROCESS
                                     : op == 1 ? BROTLI_OPERATION_FLUSH
                                               : BROTLI_OPERATION_FINISH;
  BROTLI_BOOL ok = BrotliEncoderCompressStream(state, operation, &available_in, &next_in,
                                               &available_out, &next_out, NULL);
  size_t consumed = in_len - available_in;
  size_t produced = out_cap - available_out;
  int status;
  if (!ok) {
    status = -1;
  } else if (BrotliEncoderIsFinished(state)) {
    status = 1;
  } else if (available_out == 0) {
    status = 2;
  } else {
    status = 0;
  }
  put_meta(meta, status, consumed, produced);
  return status;
}

EXPORT(be_free) void be_free(void *handle) {
  BrotliEncoderDestroyInstance((BrotliEncoderState *)handle);
}
