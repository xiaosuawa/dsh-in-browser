/**
 * `process.env` 的 Node 语义：它是**字符串表**。
 *
 * 真实 Node 里赋值会隐式 `String()`（`process.env.X = 1` 读出来是 `"1"`），只有 `delete`
 * 才是删除。我们过去用朴素对象，`@img/sharp-wasm32` 的 Emscripten 胶水把
 * `VIPS_CONCURRENCY` 以 number 写进来后，后续每一次 spawn 都会在 capability 侧得到
 * `env.VIPS_CONCURRENCY must be a string`（EINVAL）。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { createProcess } from "../src/process/process.ts";

const baseHost = { version: "24.22.3" };

test("赋值隐式转字符串：number / boolean / undefined 都不会原样存下来", () => {
  const process = createProcess(baseHost);
  process.env.VIPS_CONCURRENCY = 1;
  assert.equal(process.env.VIPS_CONCURRENCY, "1");
  assert.equal(typeof process.env.VIPS_CONCURRENCY, "string");
  process.env.FLAG = true;
  assert.equal(process.env.FLAG, "true");
  // Node 语义：赋 undefined 存的是字符串 "undefined"，不是删除。
  process.env.EMPTY = undefined;
  assert.equal(process.env.EMPTY, "undefined");
});

test("delete 才是删除（与 Node 的 process.env 一致）", () => {
  const process = createProcess(baseHost);
  process.env.TEMP_KEY = "value";
  assert.equal(process.env.TEMP_KEY, "value");
  delete process.env.TEMP_KEY;
  assert.equal(process.env.TEMP_KEY, undefined);
  assert.equal("TEMP_KEY" in process.env, false);
  assert.equal(Object.keys(process.env).includes("TEMP_KEY"), false);
});

test("宿主给的 env 同样规范化（number 不会漏进 spawn 的 env）", () => {
  const process = createProcess({ ...baseHost, env: { PORT: 3000, TAG: "t1" } });
  assert.equal(process.env.PORT, "3000");
  assert.equal(process.env.TAG, "t1");
  // 缺省值仍然存在（TERM/TMPDIR 的 Node 侧默认）。
  assert.equal(process.env.TERM, "dumb");
  assert.equal(process.env.TMPDIR, "/tmp");
});

test("展开 / 枚举拿到的是字符串值（库按 Node 语义直接拼环境块）", () => {
  const process = createProcess({ ...baseHost, env: { WORKERS: 4 } });
  process.env.EXTRA = 2;
  const entries = Object.entries(process.env);
  assert.ok(
    entries.every(([, value]) => typeof value === "string"),
    "process.env 的值必须全是字符串",
  );
  const copy = { ...process.env };
  assert.equal(copy.WORKERS, "4");
  assert.equal(copy.EXTRA, "2");
});
