/**
 * `node:zlib` 假面：gzip/deflate 用 fflate，zstd/brotli 用 `assets/codec.wasm`（C 参考实现）。
 * 关键契约（与 Node 一致）：所有 public 返回点都是真 Buffer（`Buffer.isBuffer` 为 true、
 * `toString('utf8')` 按编码解），流 `data` 事件的 chunk 也是 Buffer；zstd/brotli 的流是增量的。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import hostZlib from "node:zlib";
import { promisify } from "node:util";
import { createNodeRuntime } from "../src/index.ts";

const vendor = join(import.meta.dirname, "..", "vendor");
const index = JSON.parse(readFileSync(join(vendor, "index.json"), "utf8"));
const bytes = new Uint8Array(readFileSync(join(vendor, "node-lib.bundle")));
const runtime = createNodeRuntime({
  parts: { index, bytes },
  process: { version: index.version, platform: process.platform },
  codecWasm: new Uint8Array(readFileSync(join(import.meta.dirname, "..", "assets", "codec.wasm"))),
});
const RuntimeBuffer = runtime.require("node:buffer").Buffer;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

test("gzip/deflate 同步往返，且返回真 Buffer", () => {
  const zlib = runtime.require("node:zlib");
  const text = "hello hello hello hello 你好";
  const gzipped = zlib.gzipSync(encoder.encode(text));
  const deflated = zlib.deflateSync(encoder.encode(text));
  const raw = zlib.deflateRawSync(encoder.encode(text));
  assert.ok(RuntimeBuffer.isBuffer(gzipped), "gzipSync 应返回 Buffer");
  assert.ok(RuntimeBuffer.isBuffer(deflated), "deflateSync 应返回 Buffer");
  assert.ok(RuntimeBuffer.isBuffer(raw), "deflateRawSync 应返回 Buffer");
  assert.equal(decoder.decode(zlib.gunzipSync(gzipped)), text);
  assert.equal(decoder.decode(zlib.inflateSync(deflated)), text);
  assert.equal(decoder.decode(zlib.inflateRawSync(raw)), text);
  // Buffer 的 toString(encoding) 必须按编码解码（Uint8Array.toString() 是逗号数字）。
  assert.equal(zlib.gunzipSync(gzipped).toString("utf8"), text);
});

test("gzip 回调形式，回调结果也是 Buffer", async () => {
  const zlib = runtime.require("node:zlib");
  const compressed = await new Promise((resolve, reject) => {
    zlib.gzip(encoder.encode("callback"), (error, result) =>
      error ? reject(error) : resolve(result),
    );
  });
  assert.ok(RuntimeBuffer.isBuffer(compressed), "gzip 回调结果应是 Buffer");
  assert.equal(decoder.decode(zlib.gunzipSync(compressed)), "callback");
});

test("createGunzip 兼容 minizlib 的私有 `_handle` / `_processChunk`（npm 解 gzip 响应）", () => {
  const zlib = runtime.require("node:zlib");
  const stream = zlib.createGunzip({});
  // minizlib 直接摸这两样：`stream._handle.close`（临时 no-op）与 `stream._processChunk`。
  assert.equal(typeof stream._processChunk, "function");
  assert.equal(typeof stream._handle, "object");
  assert.equal(typeof stream._handle.close, "function");
  assert.equal(typeof stream.close, "function");
  const gz = zlib.gzipSync(encoder.encode("hello minizlib"));
  // 分两块喂：第一块解不开（返回空，继续攒），第二块齐了才出结果。
  const half = Math.floor(gz.length / 2);
  const first = stream._processChunk(gz.subarray(0, half), 2);
  assert.equal(first.length, 0, "半截数据解不开时应返回空 Buffer");
  const second = stream._processChunk(gz.subarray(half), 2);
  assert.equal(decoder.decode(second), "hello minizlib");
});

test("crc32 已知向量", () => {
  const zlib = runtime.require("node:zlib");
  assert.equal(zlib.crc32(encoder.encode("abc")), 0x352441c2);
  assert.equal(zlib.crc32(new Uint8Array(0)), 0);
});

test("createGzip 流：chunk 是 Buffer，写进去的数据能被 gunzipSync 解回", async () => {
  const zlib = runtime.require("node:zlib");
  const stream = zlib.createGzip();
  const chunks = [];
  stream.on("data", (chunk) => chunks.push(chunk));
  const done = new Promise((resolve) => stream.on("end", resolve));
  stream.write(encoder.encode("stream-"));
  stream.write(encoder.encode("data"));
  stream.end();
  await done;
  assert.ok(chunks.length > 0);
  for (const chunk of chunks) assert.ok(RuntimeBuffer.isBuffer(chunk), "流 data chunk 应是 Buffer");
  const compressed = RuntimeBuffer.concat(chunks);
  assert.ok(RuntimeBuffer.isBuffer(compressed), "Buffer.concat 结果应是 Buffer");
  assert.equal(decoder.decode(zlib.gunzipSync(compressed)), "stream-data");
});

test("brotli：wasm 真压缩往返，且解压真实 br 数据", async () => {
  const zlib = runtime.require("node:zlib");
  const { brotliCompressSync: hostCompress } = await import("node:zlib");
  const text = "hello brotli ".repeat(64);
  const packed = zlib.brotliCompressSync(text);
  assert.ok(RuntimeBuffer.isBuffer(packed), "brotliCompressSync 应返回 Buffer");
  assert.ok(packed.length < text.length, "必须真的压缩");
  assert.equal(decoder.decode(hostZlib.brotliDecompressSync(packed)), text);
  assert.equal(decoder.decode(zlib.brotliDecompressSync(hostCompress(encoder.encode(text)))), text);
  const stream = zlib.createBrotliDecompress();
  const chunks = [];
  stream.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
  const done = new Promise((resolve) => stream.on("end", resolve));
  stream.write(hostCompress(encoder.encode(text)));
  stream.end();
  await done;
  assert.equal(decoder.decode(Buffer.concat(chunks)), text);
});

test("brotli：createBrotliCompress 流式压缩，createBrotliDecompress 增量解压", async () => {
  const zlib = runtime.require("node:zlib");
  // 用随机数据：压缩后体积接近原文，分块喂压缩流时解压端才会逐块产出。
  const { randomBytes } = await import("node:crypto");
  const plain = randomBytes(512 * 1024);
  const packed = await new Promise((resolve, reject) => {
    const stream = zlib.createBrotliCompress();
    const chunks = [];
    stream.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    stream.on("error", reject);
    stream.on("end", () => resolve(Buffer.concat(chunks)));
    for (let offset = 0; offset < plain.length; offset += 16 * 1024) {
      stream.write(plain.subarray(offset, offset + 16 * 1024));
    }
    stream.end();
  });
  assert.deepEqual(Buffer.from(hostZlib.brotliDecompressSync(packed)), plain);
  // 分块喂压缩数据：解压端必须逐块产出，不能攒到 EOF。
  const stream = zlib.createBrotliDecompress();
  const out = [];
  let dataEvents = 0;
  stream.on("data", (chunk) => {
    dataEvents += 1;
    out.push(Buffer.from(chunk));
  });
  const done = new Promise((resolve) => stream.on("end", resolve));
  for (let offset = 0; offset < packed.length; offset += 16 * 1024) {
    stream.write(packed.subarray(offset, offset + 16 * 1024));
  }
  stream.end();
  await done;
  assert.deepEqual(Buffer.concat(out), plain);
  assert.ok(dataEvents > 1, `brotli 解压必须分多块（实际 ${String(dataEvents)} 块）`);
});

/**
 * 用宿主真 zlib 造一条"服务端每写一段就 sync flush"的压缩流，返回每段对应的压缩字节。
 *
 * 这正是 `fetch` 遇到 `content-encoding` 的真实形态：网关每吐一个 SSE 事件就 flush 一次，
 * 解压端必须"边到边解"。压缩端用宿主的真 zlib（不是被测的 shim）。
 * @param {"gzip" | "deflate" | "deflateRaw"} format - 压缩格式。
 * @param {readonly string[]} parts - 逐段写入的明文。
 * @returns {Promise<{ segments: Buffer[] }>} 每段对应的压缩字节。
 */
async function flushedSegments(format, parts) {
  const host = await import("node:zlib");
  const compressor =
    format === "gzip"
      ? host.createGzip({ flush: host.constants.Z_SYNC_FLUSH })
      : format === "deflate"
        ? host.createDeflate({ flush: host.constants.Z_SYNC_FLUSH })
        : host.createDeflateRaw({ flush: host.constants.Z_SYNC_FLUSH });
  const emitted = [];
  compressor.on("data", (chunk) => emitted.push(chunk));
  const segments = [];
  for (const text of parts) {
    const before = emitted.length;
    await new Promise((resolve) => {
      compressor.write(text, () => compressor.flush(host.constants.Z_SYNC_FLUSH, resolve));
    });
    segments.push(Buffer.concat(emitted.slice(before)));
  }
  await new Promise((resolve) => compressor.end(resolve));
  return { segments };
}

/**
 * 断言"每喂一段就吐一段"：`end()` 之前数据必须已经到下游。
 * @param {object} stream - 运行时的解压 Transform。
 * @param {readonly Buffer[]} segments - 逐段压缩字节。
 * @param {readonly string[]} expected - 逐段明文。
 */
async function assertStreamsPerSegment(stream, segments, expected) {
  const decoded = [];
  stream.on("data", (chunk) => decoded.push(String(chunk)));
  const ended = new Promise((resolve) => stream.on("end", resolve));
  for (const [index, segment] of segments.entries()) {
    const before = decoded.length;
    stream.write(segment);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(
      decoded.slice(before),
      [expected[index]],
      `第 ${index + 1} 段必须在 end 之前就解出来（攒到 EOF 再解 = 一条 SSE 变成最后一次性吐完）`,
    );
  }
  stream.end();
  await ended;
  assert.deepEqual(decoded, expected);
}

test("createGunzip 增量解压：每喂一段就吐一段，不等 EOF", async () => {
  const zlib = runtime.require("node:zlib");
  const parts = ["event-1 ", "event-2 ", "event-3 "];
  const { segments } = await flushedSegments("gzip", parts);
  assert.ok(segments.length === parts.length && segments.every((segment) => segment.length > 0));
  await assertStreamsPerSegment(
    zlib.createGunzip({
      flush: zlib.constants.Z_SYNC_FLUSH,
      finishFlush: zlib.constants.Z_SYNC_FLUSH,
    }),
    segments,
    parts,
  );
});

test("createInflate / createInflateRaw 增量解压（zlib 包装与裸 DEFLATE 各一条）", async () => {
  const zlib = runtime.require("node:zlib");
  const parts = ["tick-1 ", "tick-2 "];
  const zlibStream = await flushedSegments("deflate", parts);
  await assertStreamsPerSegment(zlib.createInflate(), zlibStream.segments, parts);
  const rawStream = await flushedSegments("deflateRaw", parts);
  await assertStreamsPerSegment(zlib.createInflateRaw(), rawStream.segments, parts);
});

test("createUnzip 按魔数选 gzip / zlib", async () => {
  const zlib = runtime.require("node:zlib");
  const host = await import("node:zlib");
  const text = "unzip detects the wrapper";
  for (const compressed of [
    host.gzipSync(text),
    host.deflateSync(text),
    zlib.gzipSync(text),
    zlib.deflateSync(text),
  ]) {
    const stream = zlib.createUnzip();
    const chunks = [];
    stream.on("data", (chunk) => chunks.push(String(chunk)));
    const ended = new Promise((resolve) => stream.on("end", resolve));
    // 分两块喂：头两个字节判魔数，剩下的照常流式解。
    stream.write(compressed.subarray(0, 1));
    stream.write(compressed.subarray(1));
    stream.end();
    await ended;
    assert.equal(chunks.join(""), text);
  }
});

test("deflate/inflate 是 zlib 包装，deflateRaw/inflateRaw 是裸 DEFLATE（与真 Node 互通）", async () => {
  const zlib = runtime.require("node:zlib");
  const host = await import("node:zlib");
  const text = encoder.encode("wrapper check ".repeat(16));
  // 运行时产的字节交给真 Node 解：命名一旦错位（zlib 当裸流）这里直接炸。
  assert.equal(decoder.decode(host.inflateSync(zlib.deflateSync(text))), decoder.decode(text));
  assert.equal(
    decoder.decode(host.inflateRawSync(zlib.deflateRawSync(text))),
    decoder.decode(text),
  );
  // 真 Node 产的字节交给运行时解。
  assert.equal(decoder.decode(zlib.inflateSync(host.deflateSync(text))), decoder.decode(text));
  assert.equal(
    decoder.decode(zlib.inflateRawSync(host.deflateRawSync(text))),
    decoder.decode(text),
  );
});

test("zstd：真压缩往返 + checksum，且与宿主 libzstd 互通", () => {
  const zlib = runtime.require("node:zlib");
  const text = "hello zstd ".repeat(4096);
  const options = { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } };
  const packed = zlib.zstdCompressSync(text, options);
  assert.ok(RuntimeBuffer.isBuffer(packed), "zstdCompressSync 应返回 Buffer");
  assert.ok(packed.length < text.length, "必须真的压缩");
  assert.equal(decoder.decode(hostZlib.zstdDecompressSync(packed)), text);
  assert.equal(
    decoder.decode(zlib.zstdDecompressSync(hostZlib.zstdCompressSync(encoder.encode(text)))),
    text,
  );
  // 不带 checksum 也必须是合法帧。
  const plainFrame = zlib.zstdCompressSync(text);
  assert.equal(decoder.decode(hostZlib.zstdDecompressSync(plainFrame)), text);
});

test("zstd：promisify(zstdCompress) / zstdDecompressAsync 形态", async () => {
  const zlib = runtime.require("node:zlib");
  const text = "async zstd ".repeat(64);
  const compress = promisify(zlib.zstdCompress);
  const decompress = promisify(zlib.zstdDecompress);
  const packed = await compress(encoder.encode(text));
  assert.equal(decoder.decode(await decompress(packed)), text);
});

test("zstd：createZstdCompress 流式压缩，createZstdDecompress 增量解压（含拼接帧）", async () => {
  const zlib = runtime.require("node:zlib");
  const text = "event: delta\n\n".repeat(4096);
  const packed = await new Promise((resolve, reject) => {
    const stream = zlib.createZstdCompress();
    const chunks = [];
    stream.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    stream.on("error", reject);
    stream.on("end", () => resolve(Buffer.concat(chunks)));
    stream.end(encoder.encode(text));
  });
  assert.equal(decoder.decode(hostZlib.zstdDecompressSync(packed)), text);

  const stream = zlib.createZstdDecompress();
  // DSH 的 `NodePrivateZstdFrameDecoder.create()` 会探测 `_handle` 再回退，必须能 `close()`。
  assert.equal(typeof stream._handle, "undefined");
  stream.close();

  const first = zlib.zstdCompressSync("first ");
  const second = zlib.zstdCompressSync("second");
  const frames = Buffer.concat([Buffer.from(first), Buffer.from(second)]);
  const decoderStream = zlib.createZstdDecompress();
  const out = [];
  let dataEvents = 0;
  decoderStream.on("data", (chunk) => {
    dataEvents += 1;
    out.push(Buffer.from(chunk));
  });
  const done = new Promise((resolve) => decoderStream.on("end", resolve));
  for (let offset = 0; offset < frames.length; offset += 8) {
    decoderStream.write(frames.subarray(offset, offset + 8));
  }
  decoderStream.end();
  await done;
  assert.equal(decoder.decode(Buffer.concat(out)), "first second");
  assert.ok(dataEvents > 1, `zstd 解压必须分多块（实际 ${String(dataEvents)} 块）`);
});

test("zstd：残缺尾帧默认报错，finishFlush=ZSTD_e_flush 返回明文前缀", () => {
  const zlib = runtime.require("node:zlib");
  const text = "recover me ".repeat(256);
  const packed = zlib.zstdCompressSync(text);
  const truncated = packed.subarray(0, packed.length - 4);
  assert.throws(() => zlib.zstdDecompressSync(truncated));
  const prefix = zlib.zstdDecompressSync(truncated, {
    finishFlush: zlib.constants.ZSTD_e_flush,
  });
  const decoded = decoder.decode(prefix);
  assert.ok(text.startsWith(decoded), "必须返回已解出的明文前缀");
});
