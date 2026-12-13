/**
 * `assets/codec.wasm`（zstd + brotli 的 C 参考实现，wasi reactor）的契约测试：
 *
 *   - 四个方向的往返：wasm 编 → wasm 解、wasm 编 → 宿主 `node:zlib` 解、宿主编 → wasm 解；
 *   - **增量**：分块喂输入时必须分块吐输出（这是它存在的理由——`content-encoding: br` 的
 *     SSE 不能在解压层攒到 EOF）；
 *   - 空输入、zstd checksum、多帧拼接。
 *
 * 这层是纯 wasm ABI，不依赖 `node-runtime` 的装配；接进 `zlib.ts` 之后另有用例覆盖。
 */
import assert from "node:assert/strict";
import { randomFillSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import zlib from "node:zlib";

const wasmPath = join(import.meta.dirname, "..", "assets", "codec.wasm");
const module = new WebAssembly.Module(readFileSync(wasmPath));
const instance = new WebAssembly.Instance(module, {
  wasi_snapshot_preview1: {
    random_get(ptr, len) {
      randomFillSync(new Uint8Array(instance.exports.memory.buffer, ptr, len));
      return 0;
    },
    proc_exit(code) {
      throw new Error(`codec.wasm called proc_exit(${String(code)})`);
    },
  },
});
const exp = instance.exports;
exp._initialize();

const META = exp.dsh_alloc(16);
const meta = () => new Int32Array(exp.memory.buffer, META, 4);
const bytesAt = (ptr, len) => new Uint8Array(exp.memory.buffer, ptr, len);

/** 把一段输入拷进 wasm 内存再调用 `fn(inPtr, len)`。 */
function withInput(input, fn) {
  const ptr = exp.dsh_alloc(Math.max(1, input.length));
  bytesAt(ptr, input.length).set(input);
  try {
    return fn(ptr);
  } finally {
    exp.dsh_free(ptr);
  }
}

function take(outPtr, produced, parts) {
  if (produced > 0) parts.push(bytesAt(outPtr, produced).slice());
}

/** zstd 解码（分块喂，`chunkSize` 控制每次 push 的输入大小）。 */
function zstdDecode(data, chunkSize = 4096, outCap = 65536) {
  const handle = exp.zd_create();
  assert.notEqual(handle, 0, "zd_create 失败");
  const outPtr = exp.dsh_alloc(outCap);
  const parts = [];
  try {
    let offset = 0;
    for (;;) {
      const chunk = data.subarray(offset, Math.min(offset + chunkSize, data.length));
      let consumed = 0;
      for (;;) {
        withInput(chunk.subarray(consumed), (inPtr) =>
          exp.zd_push(handle, inPtr, chunk.length - consumed, outPtr, outCap, META),
        );
        const [code, used, produced] = meta();
        take(outPtr, produced, parts);
        consumed += used;
        if (code === 1 || code === 0) break;
        if (code === 2) continue;
        throw new Error(`zd_push 返回 ${String(code)}`);
      }
      offset += consumed;
      if (offset >= data.length) break;
    }
  } finally {
    exp.dsh_free(outPtr);
    exp.zd_free(handle);
  }
  return Buffer.concat(parts);
}

/** zstd 编码（`end=1` 时走 `ZSTD_e_end`；`checksum` 对应 `ZSTD_c_checksumFlag`）。 */
function zstdEncode(data, level = 3, checksum = 1, chunkSize = 4096, outCap = 65536) {
  const handle = exp.zc_create(level, checksum);
  assert.notEqual(handle, 0, "zc_create 失败");
  const outPtr = exp.dsh_alloc(outCap);
  const parts = [];
  const push = (chunk, end) => {
    let consumed = 0;
    for (;;) {
      withInput(chunk.subarray(consumed), (inPtr) =>
        exp.zc_push(handle, inPtr, chunk.length - consumed, outPtr, outCap, end, META),
      );
      const [code, used, produced] = meta();
      take(outPtr, produced, parts);
      consumed += used;
      if (code === 1 || code === 0) return;
      if (code === 2) continue;
      throw new Error(`zc_push 返回 ${String(code)}`);
    }
  };
  try {
    for (let offset = 0; offset < data.length; offset += chunkSize) {
      push(data.subarray(offset, offset + chunkSize), 0);
    }
    push(new Uint8Array(0), 1);
  } finally {
    exp.dsh_free(outPtr);
    exp.zc_free(handle);
  }
  return Buffer.concat(parts);
}

/** brotli 解码。 */
function brotliDecode(data, chunkSize = 4096, outCap = 65536) {
  const handle = exp.bd_create();
  assert.notEqual(handle, 0, "bd_create 失败");
  const outPtr = exp.dsh_alloc(outCap);
  const parts = [];
  try {
    let offset = 0;
    while (offset < data.length) {
      const chunk = data.subarray(offset, Math.min(offset + chunkSize, data.length));
      let consumed = 0;
      for (;;) {
        withInput(chunk.subarray(consumed), (inPtr) =>
          exp.bd_push(handle, inPtr, chunk.length - consumed, outPtr, outCap, META),
        );
        const [code, used, produced] = meta();
        take(outPtr, produced, parts);
        consumed += used;
        if (code === 1) return Buffer.concat(parts);
        if (code === 2) continue;
        if (code === 0) break;
        throw new Error(`bd_push 返回 ${String(code)}`);
      }
      offset += consumed;
    }
  } finally {
    exp.dsh_free(outPtr);
    exp.bd_free(handle);
  }
  return Buffer.concat(parts);
}

/** brotli 编码（`op` 2 = FINISH）。 */
function brotliEncode(data, quality = 5, chunkSize = 4096, outCap = 65536) {
  const handle = exp.be_create(quality, 0, 0);
  assert.notEqual(handle, 0, "be_create 失败");
  const outPtr = exp.dsh_alloc(outCap);
  const parts = [];
  const push = (chunk, op) => {
    let consumed = 0;
    for (;;) {
      withInput(chunk.subarray(consumed), (inPtr) =>
        exp.be_push(handle, inPtr, chunk.length - consumed, outPtr, outCap, op, META),
      );
      const [code, used, produced] = meta();
      take(outPtr, produced, parts);
      consumed += used;
      if (code === 1 || code === 0) return;
      if (code === 2) continue;
      throw new Error(`be_push 返回 ${String(code)}`);
    }
  };
  try {
    for (let offset = 0; offset < data.length; offset += chunkSize) {
      push(data.subarray(offset, offset + chunkSize), 0);
    }
    push(new Uint8Array(0), 2);
  } finally {
    exp.dsh_free(outPtr);
    exp.be_free(handle);
  }
  return Buffer.concat(parts);
}

const plain = Buffer.from("hello zstd/brotli from wasm, 中文也要能过。 ".repeat(2000));

test("zstd：wasm 编 → wasm 解（带 checksum）", () => {
  const packed = zstdEncode(plain);
  assert.ok(packed.length < plain.length, "必须真的压缩");
  assert.deepEqual(zstdDecode(packed), plain);
});

test("zstd：wasm 编 → 宿主 libzstd 解；宿主编 → wasm 解", () => {
  assert.deepEqual(zlib.zstdDecompressSync(zstdEncode(plain)), plain);
  assert.deepEqual(zstdDecode(zlib.zstdCompressSync(plain)), plain);
});

test("brotli：wasm 编 → wasm 解", () => {
  const packed = brotliEncode(plain);
  assert.ok(packed.length < plain.length, "必须真的压缩");
  assert.deepEqual(brotliDecode(packed), plain);
});

test("brotli：wasm 编 → 宿主 libbrotli 解；宿主编 → wasm 解", () => {
  assert.deepEqual(zlib.brotliDecompressSync(brotliEncode(plain)), plain);
  assert.deepEqual(brotliDecode(zlib.brotliCompressSync(plain)), plain);
});

test("空输入：zstd/brotli 都能往返", () => {
  const empty = Buffer.alloc(0);
  assert.deepEqual(zstdDecode(zstdEncode(empty)), empty);
  assert.deepEqual(brotliDecode(brotliEncode(empty)), empty);
});

test("zstd 拼接帧：两帧连续解码输出两段", () => {
  const first = zstdEncode(Buffer.from("first "));
  const second = zstdEncode(Buffer.from("second"));
  assert.deepEqual(zstdDecode(Buffer.concat([first, second])), Buffer.from("first second"));
});

test("增量：分块喂输入时输出必须分多次到达（不能攒到 EOF）", () => {
  // 1 MiB 的可压缩文本，压缩后仍会跨多个输出块。
  const big = Buffer.from("event: delta\n\n".repeat(64 * 1024));
  const packed = zstdEncode(big, 3, 1, 65536);
  const handle = exp.zd_create();
  const outPtr = exp.dsh_alloc(65536);
  let chunks = 0;
  let total = 0;
  try {
    for (let offset = 0; offset < packed.length; offset += 256) {
      const chunk = packed.subarray(offset, Math.min(offset + 256, packed.length));
      let consumed = 0;
      for (;;) {
        withInput(chunk.subarray(consumed), (inPtr) =>
          exp.zd_push(handle, inPtr, chunk.length - consumed, outPtr, 65536, META),
        );
        const [code, used, produced] = meta();
        if (produced > 0) {
          chunks += 1;
          total += produced;
        }
        consumed += used;
        if (code === 1 || code === 0 || consumed >= chunk.length) break;
        if (code === 2) continue;
        throw new Error(`zd_push 返回 ${String(code)}`);
      }
    }
  } finally {
    exp.dsh_free(outPtr);
    exp.zd_free(handle);
  }
  assert.ok(chunks > 1, `输出必须分多块（实际 ${String(chunks)} 块）`);
  assert.equal(total, big.length);
});
