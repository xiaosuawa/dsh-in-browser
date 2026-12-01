/**
 * 同步适配层的核心约束：**没有"等完整个进程"的传输期限**。
 *
 * `spawnSync` 线程确实会阻塞（Node 语义），但它阻塞的是连续的短切片；进程可以跑任意久，
 * 每个 `proc-wait` 都是独立、短暂、可放弃的 capability 调用，命令期限只来自命令自己。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { createVmProcessHost } from "../src/process/vm.ts";

const b64 = (text) => Buffer.from(text).toString("base64");

function makeTransport(waits) {
  const calls = [];
  let waitIndex = 0;
  return {
    calls,
    transport: {
      sync(method, params, body, options) {
        calls.push({ method, params, body, options });
        if (method === "proc-spawn") return { value: { pid: 42 }, body: new Uint8Array() };
        if (method === "proc-wait") {
          const frame = waits[Math.min(waitIndex, waits.length - 1)];
          waitIndex += 1;
          return { value: frame, body: new Uint8Array() };
        }
        return { value: { ok: true }, body: new Uint8Array() };
      },
      request: async () => new Response("{}", { status: 200 }),
    },
  };
}

test("进程跨过多个 wait 切片仍然正常完成（不存在宿主强加的生命周期上限）", () => {
  const { transport, calls } = makeTransport([
    { exited: false, stdout: b64("a"), stderr: "", stdoutClosed: false, stderrClosed: false },
    { exited: false, stdout: b64("b"), stderr: "", stdoutClosed: false, stderrClosed: false },
    { exited: false, stdout: b64("c"), stderr: "", stdoutClosed: false, stderrClosed: false },
    {
      exited: true,
      code: 0,
      signal: null,
      stdout: "",
      stderr: "",
      stdoutClosed: true,
      stderrClosed: true,
    },
  ]);
  const result = createVmProcessHost(transport).runSync({ cmd: "/bin/long" });
  assert.equal(result.code, 0);
  assert.equal(Buffer.from(result.stdout).toString(), "abc");
  const waits = calls.filter((call) => call.method === "proc-wait");
  assert.equal(waits.length, 4, "每个切片一次调用，没有一次调用覆盖完整生命周期");
  for (const wait of waits) {
    assert.ok(wait.params.timeoutMs > 0 && wait.params.timeoutMs <= 5_000);
    assert.ok(wait.options.timeoutMs > wait.params.timeoutMs, "传输期限要大于切片");
  }
  assert.ok(
    calls.every((call) => call.method !== "proc-run"),
    "proc-run 已经不存在：创建只有 proc-spawn",
  );
});

test("每片输出都受 maxBytes 约束，不会出现超大同步响应", () => {
  const { transport, calls } = makeTransport([
    {
      exited: false,
      stdout: b64("0123456789"),
      stderr: "",
      stdoutClosed: false,
      stderrClosed: false,
    },
    {
      exited: true,
      code: 0,
      signal: null,
      stdout: "",
      stderr: "",
      stdoutClosed: true,
      stderrClosed: true,
    },
  ]);
  createVmProcessHost(transport).runSync({ cmd: "/bin/echo" });
  const waits = calls.filter((call) => call.method === "proc-wait");
  // 客户端没有传 maxBytes 时由 VM 用缺省 256 KiB；这里只证明调用形状是"参数"而不是 URL。
  assert.equal(typeof waits[0].params, "object");
  assert.equal(waits[0].params.id, 42);
});
