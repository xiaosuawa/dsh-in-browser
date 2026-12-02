/**
 * `createCapdTransport`：capd 控制面（`/tcp-listen` 等 JSON op）+ **mux 数据面**的单测
 * （mock capd，不跑真 guest）。
 *
 * 契约：
 *   - 出站 `connect` 只在 mux 上开流（没有 `/tcp-connect`、没有逐连接 token）；
 *   - 入站 `listen` 先走同步 `/tcp-listen` 拿真实端口，再异步收养（`LISTEN`）；
 *   - `accept` 拿 mux 交回来的流，`unlisten` 先发 `LISTEN_CLOSE` 再 `/tcp-unlisten`；
 *   - capd 错误映射成 Node errno，控制面缺失时诚实报不可用。
 */
import assert from "node:assert/strict";
import { MessageChannel } from "node:worker_threads";
import test from "node:test";
import { createCapdTransport } from "../src/net/capd-transport.ts";
import { createMockCapdBridge, createNodeDuplex, waitUntil } from "./net-capd-mock.mjs";

const newBridge = (options) => {
  const bridge = createMockCapdBridge(options);
  const ports = [];
  const transport = createCapdTransport({
    control: bridge.control,
    openMux: async () => {
      const port = await bridge.openMux();
      ports.push(port);
      return port;
    },
    createDuplex: createNodeDuplex,
    connectTimeoutMs: options?.connectTimeoutMs ?? 1000,
  });
  return { bridge, transport, ports };
};

/** 消费一条 transport 流（挂 data + resume；返回累计文本）。 */
const consume = (stream) => {
  const chunks = [];
  stream.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
  stream.resume();
  return {
    get text() {
      return Buffer.concat(chunks).toString();
    },
    get bytes() {
      return Buffer.concat(chunks);
    },
  };
};

test("connect：只走 mux 的 OPEN 帧（控制面没有 /tcp-connect）+ 双向字节 + 半关闭", async (t) => {
  const { bridge, transport } = newBridge();
  t.after(() => {
    transport.close();
    bridge.close();
  });
  const listener = transport.listen({ host: "127.0.0.1", port: 0 });
  assert.equal(listener.address, "127.0.0.1");
  assert.ok(listener.port > 0);

  const stream = await transport.connect("127.0.0.1", listener.port);
  const received = consume(stream);
  // 数据面只有 mux：控制面上不该出现旧的逐连接 token op。
  assert.equal(
    bridge.requests.some((request) => request.path === "/tcp-connect"),
    false,
    "connect 必须只走 mux，不再请求 /tcp-connect",
  );
  assert.equal(bridge.opens.length, 1, "应有一条 mux OPEN");
  assert.equal(bridge.opens[0].host, "127.0.0.1");
  assert.equal(bridge.opens[0].port, listener.port);

  const connection = bridge.connections.at(-1);
  assert.ok(connection, "guest 侧应看到一条连接");
  const guest = connection.guestServer;
  assert.equal(stream.remoteAddress, "127.0.0.1");
  assert.equal(stream.remotePort, listener.port);

  // Node → guest
  stream.write(Buffer.from("ping"));
  await guest.waitForBytes(4);
  assert.equal(guest.bytes.toString(), "ping");

  // guest → Node
  guest.write("pong");
  await waitUntil(() => received.text === "pong", 2000, "Node 收到 pong");
  assert.equal(received.text, "pong");

  // 半关闭：Node end() → guest 读到 EOF，反向仍可写
  stream.end();
  await waitUntil(() => guest.ended, 2000, "guest 读到 FIN");
  guest.write("after-eof");
  await waitUntil(() => received.text === "pongafter-eof", 2000, "半关闭后仍收到 guest 数据");

  guest.end();
  await waitUntil(() => stream.readableEnded === true, 2000, "Node 读到 EOF");
  stream.destroy();
  transport.close();
  bridge.close();
});

test("listen：先同步 /tcp-listen 拿真实端口，再异步收养（LISTEN → LISTEN_OK）", async (t) => {
  const { bridge, transport } = newBridge();
  t.after(() => {
    transport.close();
    bridge.close();
  });
  const listener = transport.listen({ host: "127.0.0.1", port: 0 });

  const request = bridge.requests.find((entry) => entry.path === "/tcp-listen");
  assert.ok(request, "listen 必须先走控制面 /tcp-listen");
  assert.deepEqual(request.body, { host: "127.0.0.1", port: 0, backlog: 128 });
  assert.equal(request.method, "POST");

  // 收养是异步的：端口已经返回，但 mux 的 LISTEN 稍后才到。
  await waitUntil(() => bridge.muxListens.length === 1, 2000, "mux 收养 listener");
  assert.deepEqual(bridge.muxListens[0], { id: listener.id, port: listener.port });
  assert.equal(listener.closed, false);

  transport.close();
  bridge.close();
});

test("accept：mux 交回的流可双向读写（guest 在 accept 之前写的数据也不丢）", async (t) => {
  const { bridge, transport } = newBridge();
  t.after(() => {
    transport.close();
    bridge.close();
  });
  const listener = transport.listen({ host: "127.0.0.1", port: 0 });
  await waitUntil(() => bridge.muxListens.length === 1, 2000, "mux 收养 listener");

  const guest = bridge.guestConnect(listener.port);
  // guest 在宿主 accept 之前就发数据：ACCEPT 帧与这条 DATA 一起排在同一条 mux 上。
  guest.remote.write("GET / HTTP/1.1\r\n\r\n");

  const accepted = await transport.accept(listener);
  assert.ok(accepted, "accept 应拿到连接");
  const received = consume(accepted);
  await waitUntil(
    () => received.text === "GET / HTTP/1.1\r\n\r\n",
    2000,
    "accept 之前到达的首批载荷不应丢失",
  );
  assert.equal(accepted.remoteAddress, "127.0.0.1");
  assert.ok(typeof accepted.remotePort === "number");
  assert.equal(bridge.accepts.length, 1, "服务端用 ACCEPT 帧交付连接");

  accepted.write(Buffer.from("HTTP/1.1 200 OK\r\n\r\n"));
  await guest.remote.waitForBytes(19);
  assert.equal(guest.remote.bytes.toString(), "HTTP/1.1 200 OK\r\n\r\n");

  accepted.destroy();
  transport.close();
  bridge.close();
});

test("unlisten：先发 LISTEN_CLOSE，再 /tcp-unlisten；之后 accept 返回 null", async (t) => {
  const { bridge, transport } = newBridge();
  t.after(() => {
    transport.close();
    bridge.close();
  });
  const listener = transport.listen({ host: "127.0.0.1", port: 0 });
  await waitUntil(() => bridge.muxListens.length === 1, 2000, "mux 收养 listener");

  transport.unlisten(listener);
  assert.equal(listener.closed, true);
  // mux 的 LISTEN_CLOSE 必须发出去（否则 capd 会一直把连接派给一条已经不存在的 listener）。
  await waitUntil(() => bridge.muxListensClosed.length === 1, 2000, "mux LISTEN_CLOSE");
  assert.equal(bridge.muxListensClosed[0], listener.id);
  assert.ok(
    bridge.requests.some(
      (request) => request.path === "/tcp-unlisten" && request.body?.listener === listener.id,
    ),
    "控制面的 /tcp-unlisten 也必须发",
  );
  assert.equal(await transport.accept(listener), null);
  assert.equal(transport.stats.listeners, 0);

  transport.close();
  bridge.close();
});

test("错误：没有 openMux 直接拒绝构造；mux 打不开时 connect 报可读错误", async (t) => {
  const bridge = createMockCapdBridge();
  let noticesPort = null;
  t.after(() => {
    try {
      noticesPort?.close();
    } catch {
      /* 已经关了 */
    }
    bridge.close();
  });
  assert.throws(
    () => createCapdTransport({ control: bridge.control, createDuplex: createNodeDuplex }),
    (error) => {
      assert.match(error.message, /openMux/u);
      return true;
    },
  );

  // openMux 本身失败（Broker 没连上 / 端口不可 transfer）：错误原样上抛。
  const broken = createCapdTransport({
    control: bridge.control,
    openMux: async () => {
      throw Object.assign(new Error("capability port is not connected"), { code: "ENODEV" });
    },
    createDuplex: createNodeDuplex,
  });
  await assert.rejects(broken.connect("127.0.0.1", 3000), (error) => {
    assert.equal(error.code, "ENODEV");
    assert.match(error.message, /capability port is not connected/u);
    return true;
  });

  // VM Worker 报"没有 muxPort"：waitForMuxReady 抛出带 code 的错误，而不是挂到超时。
  const noMux = createCapdTransport({
    control: bridge.control,
    openMux: async () => {
      const channel = new MessageChannel();
      noticesPort = channel.port1;
      // 客户端拿 port1；VM Worker 侧从另一头发 `mux-error`（capd 没起 --mux-port）。
      queueMicrotask(() =>
        channel.port2.postMessage({
          type: "mux-error",
          code: "ENODEV",
          message: "the launcher reported no muxPort",
        }),
      );
      return channel.port1;
    },
    createDuplex: createNodeDuplex,
    connectTimeoutMs: 1000,
  });
  await assert.rejects(noMux.connect("127.0.0.1", 3001), (error) => {
    assert.equal(error.code, "ENODEV");
    assert.match(error.message, /no muxPort/u);
    return true;
  });
  broken.close();
  noMux.close();
});

test("listen：真实 EADDRINUSE，且没有同步控制面时诚实报不可用", (t) => {
  const { bridge, transport } = newBridge();
  t.after(() => {
    transport.close();
    bridge.close();
  });
  const first = transport.listen({ host: "127.0.0.1", port: 0 });
  assert.throws(
    () => transport.listen({ host: "127.0.0.1", port: first.port }),
    (error) => {
      assert.equal(error.code, "EADDRINUSE");
      assert.match(error.message, /\/tcp-listen failed/u);
      return true;
    },
  );

  const asyncOnly = createCapdTransport({
    control: { request: async () => ({ status: 200, body: {} }) },
    openMux: bridge.openMux,
    createDuplex: createNodeDuplex,
  });
  assert.throws(
    () => asyncOnly.listen({ port: 0 }),
    (error) => {
      assert.equal(error.code, "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM");
      assert.match(error.message, /requestSync/u);
      return true;
    },
  );
  transport.close();
  bridge.close();
});

test("close：销毁存活流、关闭全部 listener；之后的 connect 报 ERR_TRANSPORT_CLOSED", async (t) => {
  const { bridge, transport } = newBridge();
  t.after(() => {
    transport.close();
    bridge.close();
  });
  const listener = transport.listen({ host: "127.0.0.1", port: 0 });
  await transport.connect("127.0.0.1", listener.port);
  assert.equal(transport.stats.liveStreams, 1);
  transport.close();
  await waitUntil(() => transport.stats.liveStreams === 0, 1000, "存活流被销毁");
  assert.equal(listener.closed, true);
  await assert.rejects(transport.connect("127.0.0.1", listener.port), (error) => {
    assert.equal(error.code, "ERR_TRANSPORT_CLOSED");
    return true;
  });
  bridge.close();
});

test("capd 断开 mux（mux-error）后：pending 立刻失败，下一次 connect 重新建连", async (t) => {
  const { bridge, transport, ports } = newBridge();
  t.after(() => {
    transport.close();
    bridge.close();
  });
  const listener = transport.listen({ host: "127.0.0.1", port: 0 });
  await transport.connect("127.0.0.1", listener.port);
  assert.equal(bridge.muxServers.length, 1);
  assert.equal(ports.length, 1);

  // capd 在"最后一个 LISTEN_CLOSE + 没有活动流"时主动断开 vsock：VM Worker 转发一条
  // `mux-error`。在途的 OPEN 必须立刻失败，而不是等 5 s 超时。
  const pending = transport.connect("127.0.0.1", listener.port);
  bridge.muxServers[0].notify({
    type: "mux-error",
    code: "ECONNRESET",
    message: "capd closed the mux data plane",
  });
  await assert.rejects(pending, (error) => {
    assert.equal(error.code, "ECONNRESET");
    assert.match(error.message, /capd closed the mux data plane/u);
    return true;
  });

  // 断开的 connection 不能复用：下一次 connect 让 openMux 重新跑一遍。
  const again = await transport.connect("127.0.0.1", listener.port);
  assert.ok(again);
  assert.equal(bridge.muxServers.length, 2, "断开之后必须重新建一条 mux 连接");
  assert.equal(ports.length, 2);

  transport.close();
  bridge.close();
});

test("resolve：字面量本地处理，域名走 capd 的 /dns-resolve", async (t) => {
  const { transport, bridge } = newBridge();
  t.after(() => {
    transport.close();
    bridge.close();
  });
  assert.deepEqual(await transport.resolve("localhost"), ["127.0.0.1"]);
  assert.deepEqual(await transport.resolve("127.0.0.1"), ["127.0.0.1"]);
  assert.deepEqual(await transport.resolve("::1"), ["::1"]);
  // 域名交给 guest 的 getaddrinfo（假 IP 由 guest 内核在 connect 时换成真实目标）。
  assert.deepEqual(await transport.resolve("example.com"), ["198.18.0.7"]);
  assert.ok(
    bridge.requests.some(
      (request) => request.path === "/dns-resolve" && request.body?.host === "example.com",
    ),
    "the transport should ask capd to resolve the hostname",
  );
  transport.close();
  bridge.close();
});

test("tcpStats：透传 capd 的 /tcp-stats（诊断用）", async (t) => {
  const { bridge, transport } = newBridge();
  t.after(() => {
    transport.close();
    bridge.close();
  });
  const stats = await transport.tcpStats();
  assert.equal(stats.listeners, 0);
  assert.equal(typeof stats.liveConnections, "number");
  transport.close();
  bridge.close();
});
