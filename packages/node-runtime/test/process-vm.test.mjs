/**
 * VM 进程宿主：一条创建路径（`proc-spawn`）+ 两种等待适配。
 *
 * - `runSync`（`spawnSync`/`execSync`）：spawn 后按 `proc-wait` 短切片循环，参数是 JSON；
 * - `run`（异步 fallback）：需要异步 lane（poll），缺了诚实报 ENOTSUP；
 * - `spawn`：只建进程拿真 pid，输入由 `process-shim` 写（不能重复写）。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { createVmProcessHost } from "../src/process-vm.ts";
import { execParams } from "../src/process-capd.ts";

const b64 = (text) => Buffer.from(text).toString("base64");

function makeTransport(script) {
  const calls = [];
  return {
    calls,
    transport: {
      sync(method, params, body, options) {
        calls.push({ method, params, body, options });
        return script(method, params);
      },
      request: async (method, params) => {
        calls.push({ method, params });
        return new Response("{}", { status: 200 });
      },
    },
  };
}

test("runSync：proc-spawn + proc-wait 切片，参数是 JSON（数组/对象，不是查询串）", () => {
  const { transport, calls } = makeTransport((method) => {
    if (method === "proc-spawn") return { value: { pid: 5 }, body: new Uint8Array() };
    if (method === "proc-wait") {
      const first = calls.filter((call) => call.method === "proc-wait").length === 1;
      return {
        value: first
          ? {
              exited: false,
              stdout: b64("he"),
              stderr: "",
              stdoutClosed: false,
              stderrClosed: false,
            }
          : {
              exited: true,
              code: 0,
              signal: null,
              stdout: b64("llo"),
              stderr: "",
              stdoutClosed: true,
              stderrClosed: true,
            },
        body: new Uint8Array(),
      };
    }
    throw new Error(`unexpected op ${method}`);
  });
  const host = createVmProcessHost(transport);
  const result = host.runSync({ cmd: "/bin/echo", args: ["-n", "x"], env: { A: "1" } });
  assert.equal(result.code, 0);
  assert.equal(Buffer.from(result.stdout).toString(), "hello");
  assert.deepEqual(
    calls.map((call) => call.method),
    ["proc-spawn", "proc-wait", "proc-wait"],
  );
  const spawn = calls[0];
  assert.deepEqual(spawn.params.args, ["-n", "x"]);
  assert.deepEqual(spawn.params.env, { A: "1" });
  assert.equal(spawn.params.closeStdin, true, "同步语义必须关闭 stdin（否则等 EOF 会挂）");
  assert.equal(spawn.options.timeoutMs, 30_000);
  assert.ok(calls[1].params.timeoutMs > 0 && calls[1].params.timeoutMs <= 5_000);
});

test("execParams：env 值按 Node 语义转字符串（number 不原样上 wire）", () => {
  // capability 的 `proc-spawn` 只收字符串；Node 的 spawn 会按 `${key}=${value}` 隐式转换。
  const params = execParams({ cmd: "/bin/sh", env: { VIPS_CONCURRENCY: 1, TAG: "t1" } });
  assert.deepEqual(params.env, { VIPS_CONCURRENCY: "1", TAG: "t1" });
});

test("runSync：spawn 失败原样抛出宿主/guest 的真实错误", () => {
  const { transport } = makeTransport(() => {
    throw Object.assign(new Error("ENOENT: spawn"), { code: "ENOENT" });
  });
  const host = createVmProcessHost(transport);
  assert.throws(
    () => host.runSync({ cmd: "/nope" }),
    (error) => error.code === "ENOENT",
  );
});

test("runSync：命令自己的 timeout 会 proc-kill 并报 ETIMEDOUT", () => {
  const { transport, calls } = makeTransport((method) => {
    if (method === "proc-spawn") return { value: { pid: 6 }, body: new Uint8Array() };
    if (method === "proc-wait")
      return {
        value: { exited: false, stdout: "", stderr: "", stdoutClosed: false, stderrClosed: false },
        body: new Uint8Array(),
      };
    return { value: { ok: true }, body: new Uint8Array() };
  });
  const host = createVmProcessHost(transport);
  assert.throws(
    () => host.runSync({ cmd: "/bin/sleep", args: ["60"], timeoutMs: 1 }),
    (error) => error.code === "ETIMEDOUT",
  );
  assert.ok(
    calls.some((call) => call.method === "proc-kill" && call.params.signal === "SIGKILL"),
    "超时必须杀掉 guest 进程",
  );
});

test("runSync：maxBuffer 超出时杀进程并报 ENOBUFS（Node 语义）", () => {
  const { transport, calls } = makeTransport((method) => {
    if (method === "proc-spawn") return { value: { pid: 7 }, body: new Uint8Array() };
    if (method === "proc-wait")
      return {
        value: {
          exited: true,
          code: 0,
          signal: null,
          stdout: b64("xx"),
          stderr: "",
          stdoutClosed: true,
          stderrClosed: true,
        },
        body: new Uint8Array(),
      };
    return { value: { ok: true }, body: new Uint8Array() };
  });
  const host = createVmProcessHost(transport);
  assert.throws(
    () => host.runSync({ cmd: "/bin/cat", maxBuffer: 1 }),
    (error) => error.code === "ENOBUFS",
  );
  assert.ok(calls.some((call) => call.method === "proc-kill" && call.params.signal === "SIGKILL"));
});

test("runSync：onData 逐片回调（inherit 的实时转发），capture:false 的流不受 maxBuffer 约束", () => {
  let waits = 0;
  const { transport } = makeTransport((method) => {
    if (method === "proc-spawn") return { value: { pid: 9 }, body: new Uint8Array() };
    if (method === "proc-wait") {
      waits += 1;
      return {
        value:
          waits === 1
            ? {
                exited: false,
                stdout: b64("he"),
                stderr: "",
                stdoutClosed: false,
                stderrClosed: false,
              }
            : {
                exited: true,
                code: 0,
                signal: null,
                stdout: b64("llo"),
                stderr: "",
                stdoutClosed: true,
                stderrClosed: true,
              },
        body: new Uint8Array(),
      };
    }
    throw new Error(`unexpected op ${method}`);
  });
  const seen = [];
  const result = createVmProcessHost(transport).runSync(
    { cmd: "/bin/echo", maxBuffer: 1 },
    {
      capture: { stdout: false, stderr: false },
      onData: (stream, chunk) => seen.push(`${stream}:${Buffer.from(chunk).toString()}`),
    },
  );
  assert.deepEqual(seen, ["stdout:he", "stdout:llo"]);
  assert.equal(result.code, 0);
  assert.equal(result.stdout.byteLength, 0, "inherit 的流不收集");
  assert.equal(result.stderr.byteLength, 0);
});

test("异步 lane 缺 fetch 时诚实报 ENOTSUP（不回退成假成功）", async () => {
  const { transport } = makeTransport(() => ({ value: {}, body: new Uint8Array() }));
  delete transport.request;
  const host = createVmProcessHost(transport);
  await assert.rejects(
    () => host.run({ cmd: "/bin/true" }),
    (error) => error.code === "ENOTSUP",
  );
});

test("proc-spawn 必须回真实 pid：缺失/非法时明确失败", () => {
  const { transport } = makeTransport(() => ({ value: { pid: 0 }, body: new Uint8Array() }));
  const host = createVmProcessHost(transport);
  assert.throws(
    () => host.spawn({ cmd: "/bin/true" }),
    (error) => error.code === "ESPAWN",
  );
});

test("spawn 只建进程：输入由 shim 写，不能在这里重复写", () => {
  const { transport, calls } = makeTransport(() => ({
    value: { pid: 8 },
    body: new Uint8Array(),
  }));
  const host = createVmProcessHost(transport);
  const stream = host.spawn({ cmd: "/bin/cat", input: new TextEncoder().encode("abc") });
  assert.equal(stream.pid, 8);
  assert.deepEqual(
    calls.map((call) => call.method),
    ["proc-spawn"],
    "spawn 不能自己再发 proc-stdin（shim 已经写了）",
  );
});
