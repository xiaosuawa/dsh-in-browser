/**
 * 传输层期限的决策点：
 *
 * 1. capability 单次往返统一是 30 s 的兜底（没有任何 op 允许一次调用等完整命令生命周期；
 *    同步子进程由 `proc-wait` 切片循环适配）；
 * 2. `/api/**` 的 POST RPC（插件安装）在 DSH 侧允许跑 10 min 以上；预览请求的 180 s
 *    期限不能套在它身上，否则 DSH 只会看到宿主的 504，然后 `waitForInstall` 落空。
 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  API_RPC_HEAD_TIMEOUT_MS,
  PREVIEW_HEAD_TIMEOUT_MS,
  previewHeadTimeoutMs,
} from "../src/protocol.ts";
import { DEFAULT_CAPABILITY_TIMEOUT_MS } from "../src/capability/broker.ts";

test("capability 单次往返是 30 s 兜底（不是命令期限）", () => {
  assert.equal(DEFAULT_CAPABILITY_TIMEOUT_MS, 30_000);
});

test("/api 的 POST RPC 用长期限，普通预览请求仍是 180 s", () => {
  assert.equal(PREVIEW_HEAD_TIMEOUT_MS, 180_000);
  assert.ok(API_RPC_HEAD_TIMEOUT_MS > 10 * 60_000, "DSH 的安装空闲计时器是 10 min");
  assert.equal(
    previewHeadTimeoutMs("POST", "/api/pluginManager/installBundle"),
    API_RPC_HEAD_TIMEOUT_MS,
  );
  // 小写 method 也不能绕过（SW/relay 的 method 来自 Request，规范上是大写，但不赌）。
  assert.equal(previewHeadTimeoutMs("post", "/api/x"), API_RPC_HEAD_TIMEOUT_MS);
  // GET /api 是 SSE：响应头立刻就到，短期限足够；普通预览也更该快速报错。
  assert.equal(previewHeadTimeoutMs("GET", "/api/events"), PREVIEW_HEAD_TIMEOUT_MS);
  assert.equal(previewHeadTimeoutMs("GET", "/"), PREVIEW_HEAD_TIMEOUT_MS);
  assert.equal(previewHeadTimeoutMs("POST", "/plugins/install"), PREVIEW_HEAD_TIMEOUT_MS);
});
