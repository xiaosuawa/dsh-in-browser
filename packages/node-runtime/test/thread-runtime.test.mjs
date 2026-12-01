/**
 * 线程入口的生命周期：init → parentPort 往返 → 线程退出码 / 错误传播。
 *
 * 用真 Node Worker 跑 `thread-runtime-fixture.mjs`（里面有我们的 `createThreadRuntime`），
 * host 侧就是 `ThreadHost` —— 两端都是真代码，只替换了环境适配器。
 */
import assert from "node:assert/strict";
import test, { after } from "node:test";
import { Worker } from "node:worker_threads";

import { ThreadHost } from "../src/threads/host.ts";
import { installThreadExitGuard } from "../src/threads/runtime.ts";
import { ThreadExitSignal } from "../src/threads/environment.ts";

const FIXTURE = new URL("./lib/thread-runtime-fixture.mjs", import.meta.url);
const EMSCRIPTEN_FIXTURE = new URL("./lib/thread-emscripten-fixture.mjs", import.meta.url);
const workers = [];
after(() => {
  for (const worker of workers) void worker.terminate();
});

const spawnNodeThread = (fixture = FIXTURE) => {
  const worker = new Worker(fixture);
  workers.push(worker);
  const onMessage = new Set();
  const onExit = new Set();
  const onError = new Set();
  worker.on("message", (message) => {
    for (const listener of onMessage) listener(message);
  });
  worker.on("exit", (code) => {
    for (const listener of onExit) listener(code);
  });
  worker.on("error", (error) => {
    for (const listener of onError) listener(error);
  });
  return {
    postMessage: (message, transfer = []) => worker.postMessage(message, transfer),
    onMessage: (listener) => onMessage.add(listener),
    onExit: (listener) => onExit.add(listener),
    onError: (listener) => onError.add(listener),
    terminate: () => void worker.terminate(),
  };
};

const createHost = (fixture = FIXTURE) => {
  const logs = [];
  const host = new ThreadHost({
    spawn: () => spawnNodeThread(fixture),
    environment: () => ({
      cwd: "/data/work",
      env: { DSH_HOME: "/data/dshhome" },
      execArgv: [],
      pid: 42,
      hostId: "test-host",
    }),
    onLog: (message) => logs.push(message),
  });
  return { host, logs };
};

const waitFor = async (predicate, label) => {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`not reached: ${label}`);
};

test("init → parentPort 往返（线程身份/环境/workerData 全对）", async () => {
  const { host } = createHost();
  const thread = host.spawn({
    filename: "/data/worker.js",
    workerData: { marker: "m1" },
    boot: { tag: "boot-1" },
  });
  await thread.ready;
  const received = [];
  thread.onMessage((data) => received.push(data));
  thread.postMessage({ hello: 1 });
  await waitFor(() => received.length === 1, "echo");
  assert.deepEqual(received[0], {
    echo: { hello: 1 },
    threadId: thread.threadId,
    marker: "m1",
    bootTag: "boot-1",
    initPorts: 0,
    filename: "/data/worker.js",
    cwd: "/data/work",
    pid: 42,
    hostId: "test-host",
    envHome: "/data/dshhome",
  });
  thread.postMessage("close");
  const exit = await thread.exited;
  assert.deepEqual(exit, { threadId: thread.threadId, code: 0, terminated: false });
  assert.equal(host.stats.live, 0);
  host.dispose();
});

test("ThreadExitSignal → 线程退出码原样上报", async () => {
  const { host } = createHost();
  const thread = host.spawn({ filename: "/data/worker.js" });
  await thread.ready;
  thread.postMessage("exit");
  const exit = await thread.exited;
  assert.equal(exit.code, 3);
  host.dispose();
});

test("普通异常 → thread-error 诊断帧 + 退出码 1", async () => {
  const { host, logs } = createHost();
  const thread = host.spawn({ filename: "/data/worker.js" });
  await thread.ready;
  thread.postMessage("boom");
  const exit = await thread.exited;
  assert.equal(exit.code, 1);
  assert.ok(
    logs.some((line) => line.includes("thread boom")),
    logs.join("\n"),
  );
  host.dispose();
});

test("线程 stdout/stderr 走帧：宿主能收到（不写主线程控制台）", async () => {
  const { host } = createHost();
  const events = [];
  host.onStdio((event) => events.push(event));
  const thread = host.spawn({ filename: "/data/worker.js" });
  await thread.ready;
  thread.postMessage("stdout");
  await waitFor(() => events.length === 2, "stdio frames");
  assert.deepEqual(
    events.map((event) => [event.threadId, event.stream, event.text]),
    [
      [thread.threadId, "stdout", "out-hello"],
      [thread.threadId, "stderr", "err-hello"],
    ],
  );
  thread.terminate();
  await thread.exited;
  host.dispose();
});

test("init 帧可带转移端口（capability transport 的形态），线程侧能用它通信", async () => {
  const { MessageChannel } = await import("node:worker_threads");
  const native = new MessageChannel();
  const { host } = createHost();
  const thread = host.spawn({
    filename: "/data/worker.js",
    boot: { tag: "with-port" },
    ports: [native.port2],
  });
  await thread.ready;
  const replies = [];
  native.port1.on("message", (value) => replies.push(value));
  native.port1.start();
  // 线程 main 在 ready 之前已把 init 端口挂好监听；这里发一条，应收到经该端口的回包。
  native.port1.postMessage("ping-init");
  await waitFor(() => replies.length === 1, "init port reply");
  assert.deepEqual(replies, [{ viaInitPort: "ping-init" }]);
  thread.terminate();
  await thread.exited;
  native.port1.close();
  host.dispose();
});

test("Emscripten pthread 形状：监听挂上之前发的引导消息不丢（先挂转发器、后设 onmessage）", async () => {
  // sharp-wasm32 的 glue 就是这个顺序：parentPort.on(...) 之后才给 self.onmessage 赋值。
  // 若端口在 on() 里同步补发，cmd:1 / cmd:2 会投给还没赋值的 handler，pthread 永远起不来。
  const { host } = createHost(EMSCRIPTEN_FIXTURE);
  const thread = host.spawn({
    filename: "/opt/dsh/node_modules/@img/sharp-wasm32/lib/sharp-wasm32-0.35.5.node.js",
  });
  await thread.ready;
  const received = [];
  thread.onMessage((data) => received.push(data));
  // 入口还在“加载”（fixture 里等 50 ms），这两条先到、先进队列。
  thread.postMessage({ cmd: 1 });
  thread.postMessage({ cmd: 2 });
  await waitFor(() => received.length === 2, "pthread bootstrap messages");
  assert.deepEqual(received, [{ got: { cmd: 1 } }, { got: { cmd: 2 } }]);
  thread.postMessage("close");
  const exit = await thread.exited;
  assert.equal(exit.code, 0);
  host.dispose();
});

test("installThreadExitGuard：未处理拒绝里的退出信号 → 线程按真实 code 退出（不是 Uncaught）", () => {
  // 线程里的 process.exit() 是同步抛出的信号；async 监听/定时器里抛出时只剩一个
  // 没人处理的拒绝，浏览器就是在这里打出 "Uncaught (in promise) Error: process.exit(0)"。
  const listeners = new Map();
  const scope = {
    addEventListener(type, listener) {
      const list = listeners.get(type) ?? [];
      list.push(listener);
      listeners.set(type, list);
    },
  };
  const exits = [];
  const failures = [];
  const guard = {
    start() {},
    dispose() {},
    exit(code) {
      exits.push(code);
    },
    fail(error) {
      failures.push(error);
    },
  };
  installThreadExitGuard(scope, guard);
  const dispatch = (type, event) => {
    for (const listener of listeners.get(type) ?? []) listener(event);
  };
  let prevented = 0;
  const event = (extra) => ({ ...extra, preventDefault: () => (prevented += 1) });
  dispatch("unhandledrejection", event({ reason: new ThreadExitSignal(0) }));
  assert.deepEqual(exits, [0]);
  assert.equal(prevented, 1, "被消费的退出信号必须 preventDefault");
  assert.equal(failures.length, 0, "退出信号不是线程错误");
  // 兜底：子进程哨兵形状（旧线程/嵌套运行时留下的 ERR_PROCESS_EXIT）也按退出码消费。
  dispatch(
    "unhandledrejection",
    event({
      reason: Object.assign(new Error("process.exit(4)"), {
        code: "ERR_PROCESS_EXIT",
        exitCode: 4,
      }),
    }),
  );
  assert.deepEqual(exits, [0, 4]);
  // 普通异常不归 guard 管：不 preventDefault、不退出，保持默认上报。
  dispatch("unhandledrejection", event({ reason: new Error("boom") }));
  assert.deepEqual(exits, [0, 4]);
  assert.equal(prevented, 2);
  // 同步 error 事件里的哨兵同样按退出码处理。
  dispatch("error", event({ error: new ThreadExitSignal(9) }));
  assert.deepEqual(exits, [0, 4, 9]);
  assert.equal(prevented, 3);
});
