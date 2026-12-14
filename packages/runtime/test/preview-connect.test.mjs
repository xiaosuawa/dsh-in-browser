/**
 * `preview-connect` 的字节泵：页面 ↔ guest 一条原始 TCP 连接。
 *
 * 这里钉住的是**收尾语义**，不是 WS 协议本身（帧编解码在页面侧的 `proxy-ws.js`）：
 *
 *   - guest 正常关闭（FIN）→ 必须显式回一帧 `{t:"close"}`。`MessagePort` 的对端关闭对页面
 *     不可观测，只关端口的话页面只能等 40–50 s 的看门狗把它判成"后端失联"，然后重载整个
 *     DSH 前端（见 `preview-relay.ts` 的 `createPreviewBackendWatchdog`）。
 *   - guest 读失败 → `{t:"error"}` 带真实原因。
 *   - 页面自己 `close` → 不回声：那是正常关闭，回一帧只会让页面把一次干净的断开当成错误。
 *
 * 跑法：node_modules/.bin/node --test packages/runtime/test/preview-connect.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";

import { pumpPreviewConnect } from "../src/preview-connect.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

/** 假 MessagePort：收帧、可关闭，`onmessage` 由测试直接投递。 */
class FakeChannel {
  frames = [];
  closed = false;
  onmessage = null;

  postMessage(frame) {
    if (this.closed) throw new Error("the channel is closed");
    this.frames.push(frame);
  }

  close() {
    this.closed = true;
  }

  deliver(frame) {
    this.onmessage?.({ data: frame });
  }

  of(type) {
    return this.frames.filter((frame) => frame?.t === type);
  }
}

/** 假 GuestSocket：可控的读端（push/end/fail）+ 写入记录。 */
function makeSocket() {
  let readController;
  let resolveClosed = () => {};
  let gone = false;
  const readable = new ReadableStream({
    start(controller) {
      readController = controller;
    },
  });
  const writes = [];
  const writable = new WritableStream({
    write(chunk) {
      writes.push(new Uint8Array(chunk));
    },
  });
  const closed = new Promise((resolve) => {
    resolveClosed = resolve;
  });
  return {
    socket: {
      readable,
      writable,
      closed,
      close() {
        if (gone) return;
        gone = true;
        resolveClosed();
      },
    },
    push(bytes) {
      readController.enqueue(bytes);
    },
    end() {
      try {
        readController.close();
      } catch {
        // 已经关了。
      }
    },
    fail(error) {
      try {
        readController.error(error);
      } catch {
        // 已经关了。
      }
    },
    writes,
    get gone() {
      return gone;
    },
  };
}

/** 起一条泵；`options` 可覆盖 `connect`（建连失败用例）。 */
function start(options = {}) {
  const channel = new FakeChannel();
  const sock = makeSocket();
  pumpPreviewConnect({
    port: 32857,
    channel,
    connect: async () => sock.socket,
    log: () => {},
    // 心跳窗口拉长：这些用例只关心收尾，不要看门狗插进来。
    peerTimeoutMs: 60_000,
    peerCheckMs: 60_000,
    hiddenMaxMs: 60_000,
    describeError: (error) => (error instanceof Error ? error.message : String(error)),
    ...options,
  });
  return {
    channel,
    sock,
    /**
     * 收尾：走"页面主动关闭"那条路，把心跳定时器清掉。
     *
     * 不长大的 `setInterval` 会让 `node --test` 的 drain 卡住，所以每个用例都要么让
     * guest 先关（FIN），要么在 finally 里调它。
     */
    stop() {
      channel.deliver({ t: "close" });
    },
  };
}

test("guest 正常关闭（FIN）→ 页面收到 close 帧，端口与 socket 都收掉", async () => {
  const { channel, sock, stop } = start();
  try {
    await tick();
    sock.push(enc.encode("HTTP/1.1 101 Switching Protocols\r\n\r\n"));
    await tick();
    assert.equal(channel.of("data").length, 1);
    assert.equal(channel.of("data")[0].seq, 0);
    sock.end();
    await tick();
    assert.equal(channel.of("close").length, 1, "端口关闭页面观测不到，必须显式回一帧 close");
    assert.equal(channel.closed, true);
    assert.equal(sock.gone, true);
  } finally {
    stop();
  }
});

test("guest 读失败 → error 帧带真实原因，端口收掉", async () => {
  const { channel, sock, stop } = start();
  try {
    await tick();
    sock.fail(new Error("connection reset by guest"));
    await tick();
    const errors = channel.of("error");
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /connection reset by guest/u);
    assert.equal(channel.closed, true);
  } finally {
    stop();
  }
});

test("页面主动 close → 不回声（那是正常关闭，不是后端错误）", async () => {
  const { channel, sock, stop } = start();
  try {
    await tick();
    channel.deliver({ t: "close" });
    await tick();
    assert.equal(sock.gone, true);
    assert.equal(channel.of("close").length, 0);
    assert.equal(channel.of("error").length, 0);
  } finally {
    stop();
  }
});

test("页面 ping → 立刻回一帧带当前时刻的 pong", async () => {
  const { channel, stop } = start();
  try {
    await tick();
    const before = Date.now();
    channel.deliver({ t: "ping" });
    const pongs = channel.of("pong");
    assert.equal(pongs.length, 1);
    assert.ok(pongs[0].at >= before, "pong 的 at 必须是 VM 发出的时刻");
  } finally {
    stop();
  }
});

test("页面 data → 逐块写进 guest 连接", async () => {
  const { channel, sock, stop } = start();
  try {
    await tick();
    channel.deliver({ t: "data", data: enc.encode("hello").buffer });
    channel.deliver({ t: "data", data: enc.encode(" world").buffer });
    await tick();
    assert.equal(sock.writes.length, 2);
    assert.equal(dec.decode(sock.writes[0]), "hello");
    assert.equal(dec.decode(sock.writes[1]), " world");
  } finally {
    stop();
  }
});

test("建连失败 → error 帧 + 关端口（页面不能永远停在 CONNECTING）", async () => {
  const channel = new FakeChannel();
  pumpPreviewConnect({
    port: 32857,
    channel,
    connect: async () => {
      throw new Error("machine is not running; cannot reach the guest port");
    },
    log: () => {},
    peerTimeoutMs: 60_000,
    peerCheckMs: 60_000,
    hiddenMaxMs: 60_000,
    describeError: (error) => (error instanceof Error ? error.message : String(error)),
  });
  await tick();
  const errors = channel.of("error");
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /machine is not running/u);
  assert.equal(channel.closed, true);
});
