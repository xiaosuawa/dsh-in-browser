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

test("瞬时 accept 失败：退避重试后照常接受连接，且不上报 'error'", async (t) => {
  const { state } = withFakeGuest(t, async (current) => {
    if (current.calls <= 2) {
      const error = new Error("connection pool exhausted on guest port 1017");
      error.code = "ETIMEDOUT";
      throw error;
    }
    if (current.calls === 3) return acceptedStream(10001);
    // 之后模拟长轮询的"没有新连接"：必须等一小会儿，否则就是热循环。
    await delay(25);
    return null;
  });
  const { errors, connections } = await startServer(t);

  await waitUntil(() => connections.length === 1, 3000, "两次瞬时失败后 server 仍应接受连接");
  assert.ok(state.calls >= 3, `accept 应被重试（calls=${String(state.calls)}）`);
  assert.equal(errors.length, 0, "瞬时失败已经由循环接管，不应上报 server 'error'");
});

test("永久 accept 失败：停止重试并上报一次 'error'", async (t) => {
  const { state } = withFakeGuest(t, async () => {
    const error = new Error("the host injected no guest TCP bridge");
    error.code = "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM";
    throw error;
  });
  const { errors, connections } = await startServer(t);

  await waitUntil(() => errors.length >= 1, 2000, "永久失败应上报 server 'error'");
  const callsAfterError = state.calls;
  await delay(200);
  assert.equal(state.calls, callsAfterError, "永久失败后不应继续重试");
  assert.equal(connections.length, 0);
  assert.equal(errors.length, 1, "同一个永久失败只上报一次");
  assert.match(errors[0].message, /accept/u);
});

test("退避等待期间 close()：立刻结束等待，不等完退避", async (t) => {
  withFakeGuest(t, async () => {
    const error = new Error("accept timed out");
    error.code = "ETIMEDOUT";
    throw error;
  });
  const { server } = await startServer(t);
  // 让至少一次 accept 失败（第一次退避 50 ms，随后翻倍；等到 2 次就进入更长的等待）。
  await delay(120);
  const started = Date.now();
  const closed = onceEvent(server, "close");
  server.close();
  await closed;
  assert.ok(Date.now() - started < 1000, "close 必须唤醒退避等待，不能干等定时器");
});
