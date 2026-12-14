/**
 * `tcp_wrap` 的 accept 循环必须能扛住**瞬时**失败。
 *
 * 背景（真机事故）：accept 走 mux 的 ACCEPT 帧。控制面
 * 被 fs / DNS / 预览连接挤满时，一次 accept 会超时或报池满。旧实现把这一次失败当成终止
 * 条件（`#accepting = false`），`http.Server` 从此永久不再接受连接 —— 表现是整页不可用、
 * 只有刷新（重启 DSH）才恢复。这里用假 router 锁住修正后的语义：
 *   - 瞬时错误：退避重试，**不**上报 'error'；
 *   - 永久错误（平台没有入站能力 / 传输已关闭）：停止并上报一次 'error'；
 *   - 退避期间 `close()` 立刻结束等待（短命进程不被定时器吊住）。
 *
 * 不依赖 capd / mock capd：只装一个假 router，验证的是 `tcp_wrap` 自己的循环。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createCapdFsHost } from "../src/fs/capd.ts";
import { createNodeRuntime } from "../src/index.ts";
import { createNetworkRouter, installNetworkRouter } from "../src/net/router.ts";
import { createHostTransport } from "./host-fs.mjs";

const vendor = join(import.meta.dirname, "..", "vendor");
const index = JSON.parse(readFileSync(join(vendor, "index.json"), "utf8"));
const bytes = new Uint8Array(readFileSync(join(vendor, "node-lib.bundle")));

/** net/tls 的 lib 在加载期就要 fs binding 里的 writeBuffer（`internal/net`）。 */
const runtime = createNodeRuntime({
  parts: { index, bytes },
  process: { version: index.version, platform: process.platform },
  fs: createCapdFsHost(createHostTransport()),
});
const net = runtime.require("node:net");

const delay = (ms) => new Promise((done) => setTimeout(done, ms));

const onceEvent = (emitter, name) =>
  new Promise((resolve) => emitter.once(name, (...args) => resolve(args)));

const waitUntil = async (predicate, timeoutMs, message) => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) throw new Error(message);
    await delay(5);
  }
};

/** 一条可被 `tcp_wrap` 接管的假入站流（只需要 Duplex 的事件面）。 */
const acceptedStream = async (remotePort) => {
  const { Duplex } = await import("node:stream");
  const stream = new Duplex({
    read() {},
    write(_chunk, _encoding, callback) {
      callback();
    },
  });
  stream.remoteAddress = "127.0.0.1";
  stream.remotePort = remotePort;
  return stream;
};

/**
 * 装一个只服务于 `listen/accept/unlisten` 的假 guest 传输。
 *
 * `onAccept(state)` 决定每次 accept 的表现：抛错（瞬时/永久）、返回一条流，或者返回
 * `null`（= 长轮询到点、没有新连接）。**假 accept 必须自己控制节奏**：真实的 accept 是
 * 15 s 长轮询，返回 `null` 后立刻被再次调用是"热循环"，会把测试进程撑爆。
 */
const withFakeGuest = (t, onAccept) => {
  const state = { calls: 0, closed: false };
  const guest = {
    listen() {
      return {
        id: 7,
        port: 0,
        address: "127.0.0.1",
        get closed() {
          return state.closed;
        },
      };
    },
    async accept() {
      state.calls += 1;
      return onAccept(state);
    },
    unlisten() {
      state.closed = true;
    },
    async connect() {
      throw new Error("connect is not used in this test");
    },
    async resolve() {
      return ["127.0.0.1"];
    },
    close() {
      state.closed = true;
    },
  };
  const router = createNetworkRouter({ guest });
  const uninstall = installNetworkRouter(router);
  t.after(() => {
    uninstall();
    router.close();
  });
  return { state, router };
};

/** 建 server 并收集 connection/error；返回句柄供用例收尾。 */
const startServer = async (t) => {
  const server = net.createServer();
  const errors = [];
  const connections = [];
  server.on("error", (error) => errors.push(error));
  server.on("connection", (socket) => {
    socket.on("error", () => {}); // destroy 在真 Node 里对应 RST
    connections.push(socket);
  });
  t.after(() => {
    for (const socket of connections) socket.destroy();
    server.close();
  });
  const listening = onceEvent(server, "listening");
  server.listen(0);
  await listening;
  return { server, errors, connections };
};

test("accept 失败：停止接受并上报一次 'error'（没有重试、没有退避定时器）", async (t) => {
  const { state } = withFakeGuest(t, async () => {
    const error = new Error("accept failed on the guest data plane");
    error.code = "ETIMEDOUT";
    throw error;
  });
  const { errors, connections } = await startServer(t);

  await waitUntil(() => errors.length >= 1, 2000, "accept 失败应上报 server 'error'");
  const callsAfterError = state.calls;
  await delay(200);
  assert.equal(state.calls, callsAfterError, "推送式数据面没有瞬时失败，不应该重试");
  assert.equal(connections.length, 0);
  assert.equal(errors.length, 1, "同一个失败只上报一次");
  assert.match(errors[0].message, /accept/u);
});

test("失败之后 close() 立刻完成，accept 不再被调用", async (t) => {
  const { state } = withFakeGuest(t, async () => {
    const error = new Error("accept failed on the guest data plane");
    error.code = "ETIMEDOUT";
    throw error;
  });
  const { server, errors } = await startServer(t);
  await waitUntil(() => errors.length >= 1, 2000, "先让 accept 失败一次");

  const started = Date.now();
  const closed = onceEvent(server, "close");
  server.close();
  await closed;
  assert.ok(Date.now() - started < 1000, "close 不能被定时器拖住");
  const callsAtClose = state.calls;
  await delay(100);
  assert.equal(state.calls, callsAtClose, "关闭之后不应再有 accept 调用");
});
