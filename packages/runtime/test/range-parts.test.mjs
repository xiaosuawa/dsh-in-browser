/**
 * 分片资产的 Range 规划（`packages/runtime/src/range-parts.ts`）。
 *
 * 这层是 SW 的"一个 URL ↔ 多个分片"的边界：算错一个字节，内核解压就会报 EIO（不是
 * 崩溃，是难查的读错误），所以边界（起点落在片尾、末尾越过片界、`bytes=-N`、416）都钉死。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createPartReader, partsAreComplete, planByteRange } from "../src/range-parts.ts";

/** 三片：0..9、10..19、20..24（共 25 字节），故意不等长。 */
const parts = [
  { path: "/images/a.part-00.bin", bytes: 10, offset: 0 },
  { path: "/images/a.part-01.bin", bytes: 10, offset: 10 },
  { path: "/images/a.part-02.bin", bytes: 5, offset: 20 },
];

test("没有 Range：整份返回", () => {
  assert.deepEqual(planByteRange(25, parts, null), { kind: "full" });
  assert.deepEqual(planByteRange(25, parts, ""), { kind: "full" });
  // 多区间（multipart）不实现：整份返回一定是对的。
  assert.deepEqual(planByteRange(25, parts, "bytes=0-1,5-6"), { kind: "full" });
});

test("单区间落在片内：一个片段，偏移从 0 起", () => {
  assert.deepEqual(planByteRange(25, parts, "bytes=2-5"), {
    kind: "partial",
    start: 2,
    end: 5,
    slices: [{ path: parts[0].path, start: 2, end: 6, offset: 0, partBytes: 10 }],
  });
});

test("跨片：每个片段各带自己的响应内偏移", () => {
  assert.deepEqual(planByteRange(25, parts, "bytes=8-12"), {
    kind: "partial",
    start: 8,
    end: 12,
    slices: [
      { path: parts[0].path, start: 8, end: 10, offset: 0, partBytes: 10 },
      { path: parts[1].path, start: 0, end: 3, offset: 2, partBytes: 10 },
    ],
  });
});

test("结尾越过文件：夹到最后一个字节，不会多要一片", () => {
  assert.deepEqual(planByteRange(25, parts, "bytes=22-999"), {
    kind: "partial",
    start: 22,
    end: 24,
    slices: [{ path: parts[2].path, start: 2, end: 5, offset: 0, partBytes: 5 }],
  });
});

test("开放结尾 `bytes=N-`：取到文件末尾", () => {
  const plan = planByteRange(25, parts, "bytes=18-");
  assert.equal(plan.kind, "partial");
  assert.deepEqual(plan, {
    kind: "partial",
    start: 18,
    end: 24,
    slices: [
      { path: parts[1].path, start: 8, end: 10, offset: 0, partBytes: 10 },
      { path: parts[2].path, start: 0, end: 5, offset: 2, partBytes: 5 },
    ],
  });
});

test("后缀区间 `bytes=-6`：最后 6 个字节", () => {
  assert.deepEqual(planByteRange(25, parts, "bytes=-6"), {
    kind: "partial",
    start: 19,
    end: 24,
    slices: [
      { path: parts[1].path, start: 9, end: 10, offset: 0, partBytes: 10 },
      { path: parts[2].path, start: 0, end: 5, offset: 1, partBytes: 5 },
    ],
  });
});

test("起点越界：416（不是空 200）", () => {
  assert.deepEqual(planByteRange(25, parts, "bytes=25-"), { kind: "unsatisfiable" });
  assert.deepEqual(planByteRange(25, parts, "bytes=99-200"), { kind: "unsatisfiable" });
});

test("空文件 / 0 字节：任何 Range 都 416", () => {
  assert.deepEqual(planByteRange(0, [], "bytes=0-"), { kind: "unsatisfiable" });
});

test("分片表自洽检查：首片从 0 起、无空洞、总和相等", () => {
  const asset = { path: "/images/a.erofs", bytes: 25, sha256: "x", parts };
  assert.equal(partsAreComplete(asset), true);
  assert.equal(partsAreComplete({ ...asset, bytes: 26 }), false);
  assert.equal(
    partsAreComplete({ ...asset, parts: [{ ...parts[0], offset: 1 }, parts[1], parts[2]] }),
    false,
  );
  assert.equal(partsAreComplete({ ...asset, parts: [parts[0], parts[2]] }), false);
});

/** 假的静态服务器：`body` 是整片内容，`supportsRange` 决定回 206 还是 200。 */
function fakeFetch(body, supportsRange, calls = []) {
  return async (input, init) => {
    calls.push({ url: String(input), range: init?.headers?.Range });
    if (!supportsRange) return new Response(body, { status: 200 });
    const match = /^bytes=(\d+)-(\d+)$/u.exec(init.headers.Range);
    const start = Number(match[1]);
    const end = Number(match[2]);
    return new Response(body.slice(start, end + 1), {
      status: 206,
      headers: { "Content-Range": `bytes ${String(start)}-${String(end)}/${String(body.length)}` },
    });
  };
}

const part = new Uint8Array(16).map((_, index) => index);

test("PartReader：206 只取请求的那一段", async () => {
  const calls = [];
  const reader = createPartReader(fakeFetch(part, true, calls));
  const bytes = await reader.read(
    { path: "/p.bin", start: 4, end: 8, offset: 0, partBytes: 16 },
    4,
  );
  assert.deepEqual([...bytes], [4, 5, 6, 7]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].range, "bytes=4-7");
});

test("PartReader：206 长度不对时明确报错（不静默返回短数据）", async () => {
  const fetchImpl = async () => new Response(new Uint8Array(2), { status: 206 });
  const reader = createPartReader(fetchImpl);
  await assert.rejects(
    () => reader.read({ path: "/p.bin", start: 0, end: 4, offset: 0, partBytes: 16 }, 4),
    /206 with 2 B, expected 4 B/u,
  );
});

test("PartReader：服务器忽略 Range（200 整片）→ 切片并缓存整片", async () => {
  const calls = [];
  const reader = createPartReader(fakeFetch(part, false, calls));
  const first = await reader.read(
    { path: "/p.bin", start: 2, end: 6, offset: 0, partBytes: 16 },
    4,
  );
  assert.deepEqual([...first], [2, 3, 4, 5]);
  const second = await reader.read(
    { path: "/p.bin", start: 10, end: 12, offset: 0, partBytes: 16 },
    2,
  );
  assert.deepEqual([...second], [10, 11]);
  assert.equal(calls.length, 1, "整片已经缓存，第二次不该再发请求");
  assert.equal(reader.stats.hits, 1);
});

test("PartReader：200 但不是整片（fallback 页面）→ 报错", async () => {
  const reader = createPartReader(fakeFetch(new Uint8Array(2), false));
  await assert.rejects(
    () => reader.read({ path: "/p.bin", start: 0, end: 4, offset: 0, partBytes: 16 }, 4),
    /HTTP 200 with 2 B, expected the whole part \(16 B\)/u,
  );
});

test("PartReader：404 原样报出来（带上 HTTP 状态）", async () => {
  const reader = createPartReader(async () => new Response("nope", { status: 404 }));
  await assert.rejects(
    () => reader.read({ path: "/p.bin", start: 0, end: 4, offset: 0, partBytes: 16 }, 4),
    /HTTP 404/u,
  );
});

test("PartReader：缓存里的 200 fallback（SPA 页面）→ 绕过缓存重试一次", async () => {
  const calls = [];
  const fetchImpl = async (input, init) => {
    calls.push({ url: String(input), range: init?.headers?.Range, cache: init?.cache });
    if (init?.cache === "reload") {
      return new Response(part.slice(2, 6), {
        status: 206,
        headers: { "Content-Range": "bytes 2-5/16" },
      });
    }
    return new Response("<html>fallback</html>", { status: 200 });
  };
  const reader = createPartReader(fetchImpl);
  const bytes = await reader.read(
    { path: "/p.bin", start: 2, end: 6, offset: 0, partBytes: 16 },
    4,
  );
  assert.deepEqual([...bytes], [2, 3, 4, 5]);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].cache, "force-cache");
  assert.equal(calls[1].cache, "reload");
});

test("PartReader：fallback 一直在 → 重试一次后仍报（不无限重试）", async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return new Response("<html>fallback</html>", { status: 200 });
  };
  const reader = createPartReader(fetchImpl);
  await assert.rejects(
    () => reader.read({ path: "/p.bin", start: 0, end: 4, offset: 0, partBytes: 16 }, 4),
    /expected the whole part \(16 B\)/u,
  );
  assert.equal(calls, 2);
});
