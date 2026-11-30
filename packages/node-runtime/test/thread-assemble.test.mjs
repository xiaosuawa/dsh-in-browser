/**
 * 线程模式的装配：真 Node 线程里 assembleThreadRuntime + loader.loadEntry。
 *
 * 验证线程身份（process.threadId/isMainThread）、宿主 transport 的 fs、环境变量、
 * cwd 与真实脚本执行。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { Worker } from "node:worker_threads";

const FIXTURE = new URL("./lib/thread-assemble-fixture.mjs", import.meta.url);
const EXIT_FIXTURE = new URL("./lib/thread-assemble-exit-fixture.mjs", import.meta.url);

const runFixture = async (fixture) => {
  const worker = new Worker(fixture);
  const result = await new Promise((resolve, reject) => {
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", (code) => {
      if (code !== 0) reject(new Error(`thread fixture exited with ${code}`));
    });
  });
  await worker.terminate();
  return result;
};

test("线程装配：process 身份 + 宿主 fs + 脚本执行", async () => {
  const result = await runFixture(FIXTURE);
  assert.equal(result.ok, true, result.error);
  const payload = JSON.parse(result.out);
  assert.equal(payload.threadId, 5);
  assert.equal(payload.isMainThread, false);
  assert.equal(payload.pid, 1);
  assert.equal(payload.envTag, "t1");
  assert.ok(payload.cwd.includes("dshweb-thread-assemble-"), payload.cwd);
  assert.ok(payload.ownBytes > 0);
  assert.equal(payload.hasRequire, "function");
});

test("线程里的 process.exit() 只结束线程：抛 ThreadExitSignal 且带真实退出码", async () => {
  const result = await runFixture(EXIT_FIXTURE);
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.name, "ThreadExitSignal");
  assert.equal(result.exitCode, 7);
  // 不能退化成子进程那条哨兵：线程入口把它当崩溃，退出码永远 1。
  assert.equal(result.sentinel, false);
  // 退出动作在抛之前就落地（装配方用它发 thread-exit + 关端点）：catch 掉信号也不会"退而不出"。
  assert.deepEqual(result.onProcessExit, [7]);
});
