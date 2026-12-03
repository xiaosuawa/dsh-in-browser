/**
 * 复现：`mux OPEN to 127.0.0.1:<port> timed out` → 502（页面 relay 的报错原文）。
 *
 * 真机现象（后台挂一段时间后）：
 *   `[preview] GET /dsh-whale/last-turn.json failed (502): guestFetch: GET … :
 *    cannot connect to guest port 46187 (mux OPEN to 127.0.0.1:46187 timed out)`
 *
 * 这条消息只可能来自 `mux.ts` 的 `MuxConnection.connect` 自己的 5 s 定时器：capd 一个字节
 * 都没回。下面用**真实代码**（`MuxConnection` + `GuestConnectionPool` + `guestFetch`）证明
 * 这条链在"capd 已经走了、客户端还以为活着"时会稳定复现，并验证修复策略。
 *
 * 机制：
 *   1. capd 的 mux reactor 在"没有流/没有 listener/没有 connecting"时主动断开 vsock
 *      （`packages/capd/src/mux.rs`：`alive()` 为假 → break → drop conn）。预览 mux 一条
 *      listener 都没有，所以池子一空闲，capd 就把连接拆了。
 *   2. 客户端靠 VM Worker 的 `{type:"mux-error"}` 才知道（`vm-worker.ts` 的 `handleNetMux`）。
 *      这条通知与新的 `preview-fetch` **不共享端口**，没有跨端口顺序保证；整页冻结时
 *      reader 甚至观察不到 EOF。于是存在"通知没到/晚到"的窗口。
 *   3. 窗口里来的请求会拿一条"客户端以为还活着"的 mux 去 OPEN：帧 post 进死端口
 *      （`postMessage` 对已关闭端口**静默丢弃**）→ 5 s 后超时 → 502。
 *   4. 超时只清 `#pending`，**`closed` 仍是 false**，所以后续每个请求都再付 5 s。
 *
 * 跑法：node_modules/.bin/node --test packages/runtime/test/preview-mux-stale.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { MuxConnection, MuxDecoder, encodeMuxFrame } from "@dshweb/node-runtime/net/mux";
import { GuestConnectionPool, guestFetch } from "../src/bridge.ts";

const MAGIC = new Uint8Array([0x4b, 0x57, 0x4d, 0x31]);
const OPEN = 1;
const DATA = 2;
const FIN = 4;
const CLOSE = 5;
const OPEN_OK = 7;

const PORT = 46187;
const PATH = "/dsh-whale/last-turn.json";
const BODY = "{}";

/**
 * 修复策略要重试的错误码：这些只表示"这条 mux 已经不可信"，请求肯定没到 guest。
 *
 * `mux.ts` 的 `#failAll` / `connect` 超时 / 端口关闭都落在这里；`ECONNREFUSED` 这类是
 * guest 真的拒绝了，重试没有意义。
 */
const RETRYABLE_CONNECT_CODES = new Set([
  "ETIMEDOUT",
  "ERR_TRANSPORT_CLOSED",
  "ECONNRESET",
  "EPIPE",
]);

/** VM Worker 的 `createPreviewStream` 的最小等价物（`MuxConnection.createStream` 的形状）。 */
function createPreviewStream(handlers) {
  let controller = null;
  let ended = false;
  let resolveClosed = () => {};
  const closed = new Promise((resolve) => {
    resolveClosed = resolve;
  });
  const end = () => {
    if (ended) return;
    ended = true;
    try {
      controller?.close();
    } catch {
      /* 已经关了 */
    }
    resolveClosed();
  };
  const readable = new ReadableStream({
    start(next) {
      controller = next;
    },
    pull() {
      handlers.read();
    },
    cancel() {
      end();
    },
  });
  let torn = false;
  /** 与 `vm-worker.ts` 的同名逻辑一致：作废时必须让 mux 发 CLOSE，否则 capd 侧永远留流。 */
  const tear = (error) => {
    if (torn) return;
    torn = true;
    end();
    handlers.destroy(error ?? null, () => {});
  };
  const writable = new WritableStream({
    write: (chunk) =>
      new Promise((resolve, reject) => {
        handlers.write(chunk, "buffer", (error) => {
          if (error === null || error === undefined) resolve();
          else reject(error);
        });
      }),
    close: () =>
      new Promise((resolve) => {
        handlers.final(() => resolve());
      }),
    abort: (reason) => {
      tear(reason instanceof Error ? reason : null);
    },
  });
  return {
    readable,
    writable,
    closed,
    // 与 vm-worker 的预览流一致：消费方 `pull()` 时才补 credit（背压真生效）。
    readableFlowing: false,
    push(chunk) {
      if (chunk === null) {
        end();
        return false;
      }
      try {
        controller?.enqueue(chunk);
        return true;
      } catch {
        return false;
      }
    },
    destroy: (error) => tear(error),
    close: () => tear(null),
  };
}

/**
 * 假 capd（mux 服务端）：只实现复现需要的部分。
 *
 * - 首帧 `KWM1`；`OPEN` → `OPEN_OK` + 一条固定 HTTP/1.1 应答；
 * - 流数归零时执行 capd 的**空闲拆除**：断开 vsock；
 * - `notify = "lost"`：死亡通知永远不到（reader 观察不到 EOF / 端口已经没了）；
 *   `notify = "late"`：通知迟到（跨端口乱序 / 节流）。
 *
 * 通知必须从**服务端端口** post，客户端（port1）才收得到。
 */
function createFakeCapd({ notify = "lost", notifyDelayMs = 1_000 } = {}) {
  const channel = new MessageChannel();
  const client = channel.port1;
  const server = channel.port2;
  const decoder = new MuxDecoder();
  const streams = new Map();
  let handshaked = false;
  let dead = false;
  let notified = false;

  const send = (stream, kind, flags, payload) => {
    if (dead && kind !== OPEN_OK) return;
    const frame = encodeMuxFrame(stream, kind, flags, payload ?? new Uint8Array(0));
    try {
      server.postMessage(frame, [frame.buffer]);
    } catch {
      /* 客户端端口已经关了 */
    }
  };

  const teardown = () => {
    if (dead) return;
    dead = true;
    server.onmessage = null;
    if (notified) return;
    notified = true;
    const post = () => {
      try {
        server.postMessage({
          type: "mux-error",
          code: "ECONNRESET",
          message: "capd closed the mux data plane",
        });
      } catch {
        /* 端口已经关了 */
      }
      try {
        server.close();
      } catch {
        /* 已经关了 */
      }
    };
    if (notify === "late") {
      // 端口先留着（真实 VM Worker 也是先 post 再 close），延迟投递。
      setTimeout(post, notifyDelayMs);
      return;
    }
    try {
      server.close();
    } catch {
      /* 已经关了 */
    }
  };

  const serve = (id, incoming) => {
    const state = streams.get(id);
    state.incoming = concatBytes(state.incoming, incoming);
    const end = findHeadEnd(state.incoming);
    if (end < 0 || state.answered) return;
    state.answered = true;
    const response = Buffer.from(
      `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n` +
        `Content-Length: ${String(BODY.length)}\r\n\r\n${BODY}`,
      "latin1",
    );
    send(id, DATA, 0, new Uint8Array(response));
    send(id, FIN, 1, new Uint8Array(0));
  };

  server.onmessage = (event) => {
    const data = event.data;
    if (dead) return;
    if (!(data instanceof Uint8Array) && !(data instanceof ArrayBuffer)) return;
    let bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    if (bytes.byteLength === 0) return;
    if (!handshaked) {
      for (const [index, byte] of MAGIC.entries()) assert.equal(bytes[index], byte);
      handshaked = true;
      bytes = bytes.subarray(MAGIC.length);
      if (bytes.byteLength === 0) return;
    }
    decoder.push(bytes);
    for (;;) {
      const frame = decoder.next();
      if (frame === null) return;
      if (frame.kind === OPEN) {
        streams.set(frame.stream, { incoming: new Uint8Array(0), answered: false });
        send(
          frame.stream,
          OPEN_OK,
          0,
          new TextEncoder().encode(
            JSON.stringify({
              peer: `127.0.0.1:${String(PORT)}`,
              local: `127.0.0.1:${String(PORT)}`,
              window: 256 * 1024,
            }),
          ),
        );
        continue;
      }
      if (frame.kind === DATA) {
        serve(frame.stream, frame.payload);
        continue;
      }
      if (frame.kind === CLOSE || frame.kind === FIN) {
        streams.delete(frame.stream);
        // 预览 mux 没有 listener：最后一条流关掉 = reactor 无事可做 → 主动断开。
        if (streams.size === 0) teardown();
      }
    }
  };
  server.start?.();
  return {
    client,
    teardown,
    get dead() {
      return dead;
    },
  };
}

/**
 * `vm-worker.ts` 的 `previewMuxConnection()` + `connectPreview` 的等价物。
 *
 * `retryOnConnectFailure = true` 就是修复后的行为：建连失败（请求肯定没到 guest）时整条
 * 预览 mux 作废，换一条新的重试**一次**。
 */
function createPreviewConnector({
  notify = "lost",
  notifyDelayMs = 1_000,
  retryOnConnectFailure = false,
} = {}) {
  const fakes = [];
  let connection = null;
  const openChannel = () => {
    const fake = createFakeCapd({ notify, notifyDelayMs });
    fakes.push(fake);
    return fake.client;
  };
  const mux = async () => {
    if (connection !== null && !connection.closed) return connection;
    connection = new MuxConnection({ port: openChannel(), createStream: createPreviewStream });
    return connection;
  };
  const dropMux = () => {
    const stale = connection;
    connection = null;
    try {
      stale?.close();
    } catch {
      /* 已经关了 */
    }
  };
  const connect = async (port) => {
    try {
      return await (await mux()).connect("127.0.0.1", port);
    } catch (error) {
      if (!retryOnConnectFailure || !RETRYABLE_CONNECT_CODES.has(error?.code)) throw error;
      dropMux();
      return await (await mux()).connect("127.0.0.1", port);
    }
  };
  return {
    connect,
    fakes,
    dropMux,
    get muxClosed() {
      return connection?.closed ?? null;
    },
  };
}

test("复现：capd 空闲拆除 + 通知丢失 ⇒ 下一次 OPEN 静默丢帧，5 s 超时后 502", async () => {
  const connector = createPreviewConnector({ notify: "lost" });
  // 走真的池子（与 `vm-worker.ts` 的 `previewPool` 同一条路）：响应在帧边界归还 →
  // 空闲回收（生产是 3 s，这里缩短）→ 最后一条流关掉 → capd 拆除 vsock。
  const pool = new GuestConnectionPool({ connect: connector.connect, maxPerPort: 12, idleMs: 20 });
  const pooledConnect = (port, options) => pool.connect(port, options);

  // 第一条请求：正常往返（证明链路本身是通的）。
  const first = await guestFetch(pooledConnect, PORT, {
    method: "GET",
    path: PATH,
    timeoutMs: 5_000,
  });
  assert.equal(first.status, 200);
  assert.equal(await first.text(), BODY);
  // 池子空闲回收；mux 上没有流了 → capd 立刻拆连接（与 mux.rs 的 alive() 一致）。
  await waitFor(() => connector.fakes[0].dead, 2_000, "capd 应该在流归零后断开 mux");

  // 此刻：capd 已经走了，客户端仍以为 mux 活着 → OPEN 帧 post 进死端口（静默丢弃）。
  const startedAt = Date.now();
  await assert.rejects(
    guestFetch(pooledConnect, PORT, { method: "GET", path: PATH, timeoutMs: 30_000 }),
    (error) => {
      const message = String(error.message);
      // 与真机日志逐字一致（除端口号）。
      assert.match(message, /cannot connect to guest port 46187/u);
      assert.match(message, /mux OPEN to 127\.0\.0\.1:46187 timed out/u);
      assert.match(message, /the request did not reach the guest/u);
      return true;
    },
  );
  const elapsed = Date.now() - startedAt;
  // 5 s 是 `MuxConnection.connect` 的默认期限：这就是"短请求被拖住"的那 5 秒。
  assert.ok(elapsed >= 4_800, `OPEN 超时应该等满 5 s，实际 ${String(elapsed)} ms`);
  assert.equal(connector.muxClosed, false, "超时之后客户端仍认为这条 mux 是活的（本 bug 的关键）");
});

test("复现：超时不清连接 ⇒ 通知到达前，每个请求都要再等满 5 s", async () => {
  const connector = createPreviewConnector({ notify: "lost" });
  await guestFetch(connector.connect, PORT, { method: "GET", path: PATH, timeoutMs: 5_000 });
  await waitFor(() => connector.fakes[0].dead, 2_000);
  for (const round of [1, 2]) {
    const startedAt = Date.now();
    await assert.rejects(
      guestFetch(connector.connect, PORT, { method: "GET", path: PATH, timeoutMs: 40_000 }),
      /timed out/u,
      `第 ${String(round)} 次请求应该也超时`,
    );
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed >= 4_800, `第 ${String(round)} 次也要等满 5 s，实际 ${String(elapsed)} ms`);
  }
});

test("对照：通知即使到达，也只有下一次请求才受益（本次请求仍然 502）", async () => {
  const connector = createPreviewConnector({ notify: "late", notifyDelayMs: 800 });
  await guestFetch(connector.connect, PORT, { method: "GET", path: PATH, timeoutMs: 5_000 });
  await waitFor(() => connector.fakes[0].dead, 2_000);
  // 迟到通知在 800 ms 后把在途 OPEN 打断：比 5 s 快，但仍然是一次失败。
  await assert.rejects(
    guestFetch(connector.connect, PORT, { method: "GET", path: PATH, timeoutMs: 30_000 }),
    /cannot connect to guest port 46187/u,
  );
  await waitFor(() => connector.muxClosed === true, 2_000, "mux-error 应该把连接标记为 closed");
  // 之后才恢复正常（重建一条新 mux）。
  const response = await guestFetch(connector.connect, PORT, {
    method: "GET",
    path: PATH,
    timeoutMs: 5_000,
  });
  assert.equal(response.status, 200);
});

test("修复策略：建连失败即作废整条预览 mux 并重试一次 ⇒ 后台回来后的第一个请求成功", async () => {
  const connector = createPreviewConnector({ notify: "lost", retryOnConnectFailure: true });
  await guestFetch(connector.connect, PORT, { method: "GET", path: PATH, timeoutMs: 5_000 });
  await waitFor(() => connector.fakes[0].dead, 2_000);

  // 同一个"capd 已走、通知未到"的窗口：修复后应当自愈（一次重试就打到新的 vsock 上）。
  const startedAt = Date.now();
  const response = await guestFetch(connector.connect, PORT, {
    method: "GET",
    path: PATH,
    timeoutMs: 30_000,
  });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), BODY);
  assert.equal(connector.fakes.length, 2, "应当重开了一条 mux 数据面");
  // 仍然要付一次 5 s（客户端才知道那条连接死了），但请求不会变成 502。
  assert.ok(Date.now() - startedAt >= 4_800);
});

test("修复策略：真实 refusal（ECONNREFUSED）不重试，原样如实上报", async () => {
  // 直接造一个「guest 拒绝」的假 capd：OPEN → OPEN_ERR。
  const channel = new MessageChannel();
  const decoder = new MuxDecoder();
  let handshaked = false;
  channel.port2.onmessage = (event) => {
    const data = event.data;
    if (!(data instanceof Uint8Array) && !(data instanceof ArrayBuffer)) return;
    let bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    if (!handshaked) {
      handshaked = true;
      bytes = bytes.subarray(MAGIC.length);
      if (bytes.byteLength === 0) return;
    }
    decoder.push(bytes);
    for (;;) {
      const frame = decoder.next();
      if (frame === null) return;
      if (frame.kind !== OPEN) continue;
      const payload = new TextEncoder().encode(
        JSON.stringify({
          code: "ECONNREFUSED",
          message: `Connection refused 127.0.0.1:${String(PORT)}`,
        }),
      );
      const reply = encodeMuxFrame(frame.stream, 8, 0, payload);
      channel.port2.postMessage(reply, [reply.buffer]);
    }
  };
  channel.port2.start?.();
  const mux = new MuxConnection({ port: channel.port1, createStream: createPreviewStream });
  let attempts = 0;
  const connect = async (port) => {
    attempts += 1;
    try {
      return await mux.connect("127.0.0.1", port, 500);
    } catch (error) {
      if (!RETRYABLE_CONNECT_CODES.has(error?.code)) throw error;
      return await mux.connect("127.0.0.1", port, 500);
    }
  };
  await assert.rejects(
    guestFetch(connect, PORT, { method: "GET", path: PATH, timeoutMs: 5_000 }),
    /ECONNREFUSED|Connection refused/u,
  );
  assert.equal(attempts, 1, "guest 明确拒绝不是连接不可信，不能重试");
});

function concatBytes(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function findHeadEnd(buf) {
  for (let index = 0; index + 3 < buf.length; index += 1) {
    if (
      buf[index] === 13 &&
      buf[index + 1] === 10 &&
      buf[index + 2] === 13 &&
      buf[index + 3] === 10
    )
      return index;
  }
  return -1;
}

function waitFor(predicate, timeoutMs, label = "condition") {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer);
        resolve();
        return;
      }
      if (Date.now() - startedAt > timeoutMs) {
        clearInterval(timer);
        reject(new Error(`timed out waiting for ${label}`));
      }
    }, 5);
  });
}
