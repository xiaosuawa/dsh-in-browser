/**
 * VM 侧的 `proc-*` 服务：**一条创建路径**（`proc-spawn`）+ 两种等待适配
 * （异步 `proc-poll` / 同步 `proc-wait` 短切片）。
 *
 * 这里钉住的是接口形状（JSON params，不是伪 URL/查询串）和 `proc-wait` 的切片语义：
 * 一次调用只等一个短窗口、只带回有限输出，命令本身可以继续跑。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { createGuestProcessService } from "../src/guest-process.ts";
import {
  WIRE_HEADER_BYTES,
  decodeWireHeader,
  decodeWireResponse,
  encodeWireRequest,
} from "../src/capability/wire.ts";

const enc = new TextEncoder();

const frameFor = (op, params, body) =>
  encodeWireRequest({ id: 1, op, params, ...(body === undefined ? {} : { body }) });

/**
 * 解一条响应帧：v3 没有状态码，只有 `FLAG_ERROR` 与 JSON 位。
 * 返回 `{error, kind, body}`（body 是 JSON 解码后的值）。
 */
const decodeReply = (responseFrame) => {
  const header = decodeWireHeader(responseFrame.subarray(0, WIRE_HEADER_BYTES));
  const response = decodeWireResponse(header, responseFrame.subarray(WIRE_HEADER_BYTES));
  const text = new TextDecoder().decode(response.body);
  return {
    error: response.error,
    kind: response.kind,
    body: text === "" ? undefined : JSON.parse(text),
  };
};

const toBytes = (chunk) => (typeof chunk === "string" ? enc.encode(chunk) : chunk);

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

/** 假 guest 进程：真 ReadableStream/WritableStream + 可控的 `ended`/`kill`。 */
function makeSub({
  pid = 42,
  stdout = [],
  stderr = [],
  exit = { type: "exit", code: 0 },
  exitDelayMs = 0,
} = {}) {
  const written = [];
  const signals = [];
  let stdinClosed = false;
  let settleExit = () => {};
  const ended = new Promise((resolve) => {
    settleExit = resolve;
  });
  let exitTimer;
  const finish = (value) => {
    if (exitTimer !== undefined) {
      clearTimeout(exitTimer);
      exitTimer = undefined;
    }
    settleExit(value);
  };
  exitTimer = setTimeout(() => finish(exit), exitDelayMs);
  const sub = {
    pid,
    stdout: new ReadableStream({
      start(controller) {
        for (const chunk of stdout) controller.enqueue(toBytes(chunk));
        controller.close();
      },
    }),
    stderr: new ReadableStream({
      start(controller) {
        for (const chunk of stderr) controller.enqueue(toBytes(chunk));
        controller.close();
      },
    }),
    stdin: new WritableStream({
      write(chunk) {
        written.push(new Uint8Array(chunk));
      },
      close() {
        stdinClosed = true;
      },
      abort() {
        stdinClosed = true;
      },
    }),
    ended,
    kill(signal) {
      signals.push(signal);
      finish({ type: "signal", signal: 15 });
    },
  };
  return {
    sub,
    written,
    signals,
    get stdinClosed() {
      return stdinClosed;
    },
  };
}

const vmWith = (spawn) => ({
  spawn: (cmd, args, options) => {
    spawn.calls.push({ cmd, args, options });
    return spawn.impl(cmd, args, options);
  },
});

test("proc-spawn：JSON params 直接进 vm.spawn；body 写 stdin 并按 closeStdin 关闭", async () => {
  const service = createGuestProcessService();
  const killer = makeSub({ pid: 7 });
  const spawn = { calls: [], impl: () => Promise.resolve(killer.sub) };
  const vm = vmWith(spawn);
  const response = await service.handleWire(
    vm,
    frameFor(
      "proc-spawn",
      { cmd: "/bin/cat", args: ["-n"], env: { A: "1" }, cwd: "/tmp", closeStdin: true },
      enc.encode("input"),
    ),
  );
  const { error, body } = decodeReply(response);
  assert.equal(error, false);
  assert.equal(body.pid, 7);
  assert.deepEqual(spawn.calls[0].args, ["-n"]);
  assert.deepEqual(spawn.calls[0].options, { pty: false, cwd: "/tmp", env: { A: "1" } });
  await tick(10);
  assert.equal(new TextDecoder().decode(killer.written[0]), "input");
  assert.equal(killer.stdinClosed, true);
});

test("proc-wait：等到退出/关闭后带回输出与 code，不再有一次调用等完整生命周期", async () => {
  const service = createGuestProcessService();
  const killer = makeSub({
    pid: 8,
    stdout: ["hello"],
    stderr: ["oops"],
    exit: { type: "exit", code: 3 },
  });
  const vm = vmWith({ calls: [], impl: () => Promise.resolve(killer.sub) });
  await service.handleWire(vm, frameFor("proc-spawn", { cmd: "/bin/sh" }));
  await tick(20);
  const { error, body } = decodeReply(
    await service.handleWire(vm, frameFor("proc-wait", { id: 8, timeoutMs: 50 })),
  );
  assert.equal(error, false);
  assert.equal(body.exited, true);
  assert.equal(body.code, 3);
  assert.equal(body.stdoutClosed, true);
  assert.equal(body.stderrClosed, true);
  assert.equal(Buffer.from(body.stdout, "base64").toString(), "hello");
  assert.equal(Buffer.from(body.stderr, "base64").toString(), "oops");
});

test("proc-wait：单次只吐 maxBytes，剩下的留给下一次（同步 lane 的帧有上限）", async () => {
  const service = createGuestProcessService();
  const killer = makeSub({ pid: 9, stdout: ["0123456789"] });
  const vm = vmWith({ calls: [], impl: () => Promise.resolve(killer.sub) });
  await service.handleWire(vm, frameFor("proc-spawn", { cmd: "/bin/echo" }));
  await tick(10);
  let text = "";
  let calls = 0;
  for (;;) {
    const { body } = decodeReply(
      await service.handleWire(vm, frameFor("proc-wait", { id: 9, timeoutMs: 50, maxBytes: 4 })),
    );
    text += Buffer.from(body.stdout, "base64").toString();
    if (calls === 0) {
      assert.equal(Buffer.from(body.stdout, "base64").toString().length, 4);
      assert.equal(body.pending, true);
    }
    calls += 1;
    assert.ok(calls < 10, "wait 循环没有收敛");
    if (body.exited && body.stdoutClosed && body.stderrClosed && body.pending !== true) break;
  }
  assert.equal(text, "0123456789");
});

test("proc-poll：异步适配仍然一次取干并带 closed/exited", async () => {
  const service = createGuestProcessService();
  const killer = makeSub({ pid: 10, stdout: ["async"] });
  const vm = vmWith({ calls: [], impl: () => Promise.resolve(killer.sub) });
  await service.handleWire(vm, frameFor("proc-spawn", { cmd: "/bin/echo" }));
  await tick(10);
  const { body } = decodeReply(await service.handleWire(vm, frameFor("proc-poll", { id: 10 })));
  assert.equal(Buffer.from(body.stdout, "base64").toString(), "async");
  assert.equal(body.exited, true);
  assert.equal(body.stdoutClosed, true);
});

test("proc-kill：信号真的送到 guest 进程", async () => {
  const service = createGuestProcessService();
  const killer = makeSub({ pid: 11, exitDelayMs: 60_000 });
  const vm = vmWith({ calls: [], impl: () => Promise.resolve(killer.sub) });
  await service.handleWire(vm, frameFor("proc-spawn", { cmd: "/bin/sleep", args: ["60"] }));
  const { error } = decodeReply(
    await service.handleWire(vm, frameFor("proc-kill", { id: 11, signal: "SIGKILL" })),
  );
  assert.equal(error, false);
  assert.deepEqual(killer.signals, ["SIGKILL"]);
});

test("被信号杀死的进程：wait 带回 Node 语义的信号名（不是数字字符串）", async () => {
  const service = createGuestProcessService();
  const killer = makeSub({ pid: 12, exit: { type: "signal", signal: 15 } });
  const vm = vmWith({ calls: [], impl: () => Promise.resolve(killer.sub) });
  await service.handleWire(vm, frameFor("proc-spawn", { cmd: "/bin/sleep", args: ["60"] }));
  await tick(10);
  const { body } = decodeReply(
    await service.handleWire(vm, frameFor("proc-wait", { id: 12, timeoutMs: 50 })),
  );
  assert.equal(body.exited, true);
  assert.equal(body.code, null);
  // `"15"` 会让 execa 的 `signalsByName["15"].description` 抛 TypeError。
  assert.equal(body.signal, "SIGTERM");
});

test("参数是 JSON：坏形状回 EINVAL，非 proc op 回 ENOENT（不静默降级）", async () => {
  const service = createGuestProcessService();
  const badArgs = decodeReply(
    await service.handleWire(
      { spawn: () => Promise.resolve(makeSub().sub) },
      frameFor("proc-spawn", { cmd: "/bin/x", args: "not-an-array" }),
    ),
  );
  assert.equal(badArgs.error, true);
  assert.equal(badArgs.body.code, "EINVAL");

  // 码位表里的 op 但没有 proc- 前缀：VM Worker 只在 `proc-*` 上走这条路，其余必须拒绝。
  const unknown = decodeReply(
    await service.handleWire(
      { spawn: () => Promise.reject(new Error("unused")) },
      frameFor("stat", {}),
    ),
  );
  assert.equal(unknown.error, true);
  assert.equal(unknown.body.code, "ENOENT");
  assert.match(unknown.body.message, /unknown proc op: stat/u);
});
