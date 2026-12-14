/**
 * `createCapdTransport`：capd 控制面（`/tcp-listen` 等 JSON op）+ **数据面**
 * （一个 socket 一条 vsock 连接，mock capd，不跑真 guest）。
 *
 * 契约：
 *   - 出站 `connect` 在控制端口上要一个连接端口，字节只走那条连接（没有 `/tcp-connect`）；
 *   - 入站 `listen` 先走同步 `/tcp-listen` 拿真实端口，再把端口登记给数据面，之后由它推送
 *     `accept`（没有长轮询、没有退避）；
 *   - `unlisten` 先注销登记再 `/tcp-unlisten`，排队的入站连接被关掉；
 *   - capd 错误映射成 Node errno，控制面缺失时诚实报不可用。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createCapdTransport } from "../src/net/capd-transport.ts";
import { createMockCapdBridge, createNodeDuplex, waitUntil } from "./net-capd-mock.mjs";

const newBridge = (options) => {
  const bridge = createMockCapdBridge(options);
  const transport = createCapdTransport({
    control: bridge.control,
    openNet: () => bridge.openNet(),
    createChannel: () => bridge.createChannel(),
    createDuplex: createNodeDuplex,
    connectTimeoutMs: options?.connectTimeoutMs ?? 1000,
  });
  return { bridge, transport };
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

test("connect：控制面没有 /tcp-connect，字节走这条连接，双向 + 半关闭", async (t) => {
  const { bridge, transport } = newBridge();
  t.after(() => {
    transport.close();
    bridge.close();
  });

  const stream = await transport.connect("198.18.0.7", 8080);
  const received = consume(stream);
  assert.deepEqual(bridge.connects, [{ host: "198.18.0.7", port: 8080 }]);
  assert.equal(
    bridge.requests.filter((request) => request.path === "/tcp-connect").length,
    0,
    "出站连接不走控制面",
  );

  const guest = bridge.connections[0].guestServer;
  guest.write("hello");
  await waitUntil(() => received.text === "hello", 1000, "guest → host");

  stream.write("world");
  await waitUntil(() => guest.bytes.toString() === "world", 1000, "host → guest");

  // 半关闭：Node 侧 end() 只关写方向，guest 仍能继续发。
  stream.end();
  await waitUntil(() => guest.ended, 1000, "guest 收到 FIN");
  guest.write("tail");
  await waitUntil(() => received.text === "hellotail", 1000, "FIN 之后 guest 仍能写");
});

test("connect 失败：capd 的 errno 原样变成 TransportError", async (t) => {
  const { bridge, transport } = newBridge();
  t.after(() => {
    transport.close();
    bridge.close();
  });
  bridge.connectError = { code: "ECONNREFUSED", message: "connect refused by the guest" };
  await assert.rejects(
    () => transport.connect("198.18.0.7", 9),
    (error) => {
      assert.equal(error.code, "ECONNREFUSED");
      assert.match(error.message, /connect refused by the guest/u);
      return true;
    },
  );
  assert.equal(transport.stats.connectFailures, 1);
});

test("listen：同步拿端口 → 登记数据面 → 入站连接被推回来，双向字节", async (t) => {
  const { bridge, transport } = newBridge();
  t.after(() => {
    transport.close();
    bridge.close();
  });
  const listener = transport.listen({ host: "127.0.0.1", port: 0 });
  assert.equal(listener.address, "127.0.0.1");
  assert.ok(listener.port > 0);
  await waitUntil(() => bridge.listens.length === 1, 1000, "端口登记");
  assert.deepEqual(bridge.listens[0], { port: listener.port });

  const pending = transport.accept(listener);
  const guest = bridge.guestConnect(listener.port).connection.guestServer;
  const stream = await pending;
  assert.notEqual(stream, null);
  const received = consume(stream);

  guest.write("from-guest");
  await waitUntil(() => received.text === "from-guest", 1000, "guest → host");
  stream.write("from-host");
  await waitUntil(() => guest.bytes.toString() === "from-host", 1000, "host → guest");
  assert.equal(bridge.accepts.length, 1);
  assert.equal(bridge.accepts[0].localPort, listener.port);
});

test("accept 排队：连接先到，accept 后到也不丢", async (t) => {
  const { bridge, transport } = newBridge();
  t.after(() => {
    transport.close();
    bridge.close();
  });
  const listener = transport.listen({ host: "127.0.0.1", port: 0 });
  await waitUntil(() => bridge.listens.length === 1, 1000, "端口登记");

  const guest = bridge.guestConnect(listener.port).connection.guestServer;
  await waitUntil(() => bridge.accepts.length === 1, 1000, "推送到达");
  // 连接已经到了、还没人 accept：transport 必须先排队，不能丢。
  const stream = await transport.accept(listener);
  assert.notEqual(stream, null);
  const received = consume(stream);
  await waitUntil(() => received.text === "", 100, "还没有字节");
  guest.write("queued");
  await waitUntil(() => received.text === "queued", 1000, "排队的连接仍可读");
});

test("入站连接在交给消费者之前被 RST：transport 自己消费 error，不把 runtime 打掉", async (t) => {
  const { bridge, transport } = newBridge();
  t.after(() => {
    transport.close();
    bridge.close();
  });
  const listener = transport.listen({ host: "127.0.0.1", port: 0 });
  await waitUntil(() => bridge.listens.length === 1, 1000, "端口登记");
  const guest = bridge.guestConnect(listener.port).connection.guestServer;
  await waitUntil(() => bridge.accepts.length === 1, 1000, "推送到达");
  // accept 出来的流还没有 `error` 监听器（TCPHandle 接手时才挂）：这期间对端 RST 的
  // `error` 必须由 transport 自己消费，否则就是一条 uncaughtException。
  const stream = await transport.accept(listener);
  assert.notEqual(stream, null);
  guest.reset();
  await waitUntil(() => stream.destroyed, 1000, "流被 RST 拆掉");
});

test("unlisten：注销登记 + /tcp-unlisten，accept 返回 null，排队连接被关掉", async (t) => {
  const { bridge, transport } = newBridge();
  t.after(() => {
    transport.close();
    bridge.close();
  });
  const listener = transport.listen({ host: "127.0.0.1", port: 0 });
  await waitUntil(() => bridge.listens.length === 1, 1000, "端口登记");

  const guest = bridge.guestConnect(listener.port).connection.guestServer;
  await waitUntil(() => bridge.accepts.length === 1, 1000, "推送到达");
  const queued = transport.accept(listener);
  await queued;

  transport.unlisten(listener);
  await waitUntil(() => bridge.unlistens.length === 1, 1000, "注销登记");
  assert.equal(listener.closed, true);
  assert.equal(
    bridge.requests.filter((request) => request.path === "/tcp-unlisten").length,
    1,
    "控制面的 listener 也要关",
  );

  // 已经关掉的 listener 不再接连接：guest 侧直接 ECONNREFUSED。
  assert.throws(() => bridge.guestConnect(listener.port), /ECONNREFUSED/u);
  assert.equal(await transport.accept(listener), null);
});

test("accept 的 signal 中止时返回 null（不留下悬挂的等待者）", async (t) => {
  const { bridge, transport } = newBridge();
  t.after(() => {
    transport.close();
    bridge.close();
  });
  const listener = transport.listen({ host: "127.0.0.1", port: 0 });
  await waitUntil(() => bridge.listens.length === 1, 1000, "端口登记");
  const controller = new AbortController();
  const pending = transport.accept(listener, { signal: controller.signal });
  controller.abort();
  assert.equal(await pending, null);

  // 中止之后来的连接仍然能等到（等待者是按端口登记的）。
  const next = transport.accept(listener);
  bridge.guestConnect(listener.port);
  assert.notEqual(await next, null);
});

test("listen 没有同步控制面时诚实报不可用", async (t) => {
  const bridge = createMockCapdBridge();
  const transport = createCapdTransport({
    control: { request: (request) => bridge.control.request(request) },
    openNet: () => bridge.openNet(),
    createChannel: () => bridge.createChannel(),
    createDuplex: createNodeDuplex,
  });
  t.after(() => {
    transport.close();
    bridge.close();
  });
  assert.throws(
    () => transport.listen({ host: "127.0.0.1", port: 0 }),
    (error) => {
      assert.equal(error.code, "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM");
      return true;
    },
  );
});

test("构造：缺 openNet / createChannel / createDuplex 都直接拒绝", () => {
  const bridge = createMockCapdBridge();
  try {
    assert.throws(() => createCapdTransport({ control: bridge.control }), /openNet/u);
    assert.throws(
      () => createCapdTransport({ control: bridge.control, openNet: () => bridge.openNet() }),
      /openNet/u,
    );
  } finally {
    bridge.close();
  }
});

test("关闭后 connect 立刻失败（不是挂到超时）", async (t) => {
  const { bridge, transport } = newBridge();
  t.after(() => bridge.close());
  transport.close();
  await assert.rejects(
    () => transport.connect("198.18.0.7", 80),
    (error) => {
      assert.equal(error.code, "ERR_TRANSPORT_CLOSED");
      return true;
    },
  );
});
