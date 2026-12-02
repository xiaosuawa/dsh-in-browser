/**
 * mux 客户端：帧编解码、流表、credit、半关闭、OPEN/LISTEN 状态机、VM 的带内通知，
 * 以及出站优先级（控制帧立即发 / DATA 按 tick 轮转、发送窗口 64 KiB）。
 * 用假端口喂帧，不需要 VM。
 */
import assert from "node:assert/strict";
import { Duplex } from "node:stream";
import test from "node:test";

import {
  MUX_ACCEPT,
  MUX_ACCEPT_OK,
  MUX_DATA,
  MUX_DATA_QUANTUM,
  MUX_DEFAULT_WINDOW,
  MUX_LISTEN,
  MUX_LISTEN_CLOSE,
  MUX_LISTEN_ERR,
  MUX_LISTEN_OK,
  MUX_MAX_PAYLOAD,
  MUX_OPEN,
  MUX_OPEN_ERR,
  MUX_OPEN_OK,
  MUX_CREDIT,
  MUX_FIN,
  MUX_MAGIC,
  MUX_HEADER_BYTES,
  MUX_SEND_WINDOW,
  MuxConnection,
  MuxDecoder,
  encodeMuxFrame,
} from "../src/net/mux.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const tick = () => new Promise((resolve) => setImmediate(resolve));
/** 只推进一个发送 tick：tick 是微任务，测试自己的 await 排在它后面。 */
const microtask = () => Promise.resolve();
/** 让排队的 tick 与端口消息都跑完（假端口是同步投递，只要让出事件循环）。 */
const settle = async (rounds = 2) => {
  for (let index = 0; index < rounds; index += 1) await tick();
};

class FakePort {
  sent = [];
  onmessage = null;
  started = false;

  start() {
    this.started = true;
  }

  close() {}

  postMessage(message) {
    this.sent.push(message);
  }

  /** 把一帧当作服务端发来的消息喂给客户端。 */
  receive(stream, kind, flags, payload) {
    const frame = encodeMuxFrame(stream, kind, flags, payload ?? new Uint8Array(0));
    this.onmessage?.({ data: frame });
  }
}

function createDuplex(handlers) {
  return new Duplex({
    read: handlers.read,
    write: (chunk, encoding, callback) => handlers.write(chunk, encoding, callback),
    final: (callback) => handlers.final(callback),
    destroy: (error, callback) => handlers.destroy(error, callback),
  });
}

function lastFrame(port) {
  const bytes = port.sent.at(-1);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    stream: view.getUint32(0, true),
    kind: bytes[4],
    flags: bytes[5],
    length: view.getUint32(8, true),
    payload: bytes.subarray(MUX_HEADER_BYTES),
  };
}

/** 解出端口上除握手魔数以外的全部帧（假端口不会因为 transfer 丢掉内容）。 */
function sentFrames(port) {
  return port.sent.slice(1).map((bytes) => {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return {
      stream: view.getUint32(0, true),
      kind: bytes[4],
      flags: bytes[5],
      payload: bytes.subarray(MUX_HEADER_BYTES),
    };
  });
}

const dataFrames = (port) => sentFrames(port).filter((frame) => frame.kind === MUX_DATA);

const bytesOf = (frames) => frames.reduce((sum, frame) => sum + frame.payload.byteLength, 0);

/** CREDIT 的 payload：u32 LE。 */
function creditPayload(bytes) {
  const payload = new Uint8Array(4);
  new DataView(payload.buffer).setUint32(0, bytes, true);
  return payload;
}

/** 连一条流并立刻回 OPEN_OK（窗口/身份字段用空对象，按默认值走）。 */
async function openStream(connection, port, stream = 1, host = "example.test") {
  const pending = connection.connect(host, 80);
  port.receive(stream, MUX_OPEN_OK, 0, encoder.encode("{}"));
  return pending;
}

test("握手先发魔数，OPEN 帧带目标和窗口", () => {
  const port = new FakePort();
  const connection = new MuxConnection({ port, createDuplex });
  assert.deepEqual([...port.sent[0]], [...MUX_MAGIC]);
  assert.equal(port.started, true);

  void connection.connect("registry.example.test", 8443).catch(() => {});
  const open = lastFrame(port);
  assert.equal(open.kind, MUX_OPEN);
  const body = JSON.parse(decoder.decode(open.payload));
  assert.equal(body.host, "registry.example.test");
  assert.equal(body.port, 8443);
  assert.equal(body.window, MUX_DEFAULT_WINDOW);
  connection.close();
});

test("OPEN_OK 之后写数据发 DATA 帧，收到 DATA 触发 data 事件并回 credit", async () => {
  const port = new FakePort();
  const connection = new MuxConnection({ port, createDuplex });
  const pending = connection.connect("example.test", 80);
  port.receive(
    1,
    MUX_OPEN_OK,
    0,
    encoder.encode('{"peer":"10.0.0.1:80","local":"127.0.0.1:5000"}'),
  );
  const stream = await pending;
  assert.equal(stream.remoteAddress, "10.0.0.1");
  assert.equal(stream.remotePort, 80);

  stream.write(encoder.encode("hello"));
  // 出站 DATA 走发送调度：当前任务结束后的第一个 tick 才真正 post。
  await microtask();
  const data = lastFrame(port);
  assert.equal(data.kind, MUX_DATA);
  assert.equal(decoder.decode(data.payload), "hello");

  const received = [];
  const ended = new Promise((resolve) => stream.on("end", resolve));
  stream.on("data", (chunk) => received.push(decoder.decode(chunk)));
  port.receive(1, MUX_DATA, 0, encoder.encode("world"));
  await tick();
  assert.deepEqual(received, ["world"]);
  // 读完立刻回 credit（窗口归还）。
  const credit = port.sent.filter((frame) => frame[4] === MUX_CREDIT).at(-1);
  assert.ok(credit, "a CREDIT frame should be sent after consuming data");
  assert.equal(new DataView(credit.buffer, credit.byteOffset).getUint32(MUX_HEADER_BYTES, true), 5);

  port.receive(1, MUX_FIN, 1);
  await ended;
  connection.close();
});

test("OPEN_ERR 映射成带 code 的 TransportError", async () => {
  const port = new FakePort();
  const connection = new MuxConnection({ port, createDuplex });
  const pending = connection.connect("refused.test", 9);
  port.receive(1, MUX_OPEN_ERR, 0, encoder.encode('{"code":"ECONNREFUSED","message":"nope"}'));
  await assert.rejects(pending, (error) => {
    assert.equal(error.code, "ECONNREFUSED");
    assert.equal(error.host, "refused.test");
    assert.equal(error.port, 9);
    return true;
  });
  connection.close();
});

test("两条流交错：帧按 streamId 分发，互不影响", async () => {
  const port = new FakePort();
  const connection = new MuxConnection({ port, createDuplex });
  const first = connection.connect("a.test", 1);
  const second = connection.connect("b.test", 2);
  port.receive(1, MUX_OPEN_OK, 0, encoder.encode("{}"));
  port.receive(2, MUX_OPEN_OK, 0, encoder.encode("{}"));
  const [one, two] = await Promise.all([first, second]);

  const oneData = [];
  const twoData = [];
  one.on("data", (chunk) => oneData.push(decoder.decode(chunk)));
  two.on("data", (chunk) => twoData.push(decoder.decode(chunk)));
  port.receive(2, MUX_DATA, 0, encoder.encode("two"));
  port.receive(1, MUX_DATA, 0, encoder.encode("one"));
  await tick();
  assert.deepEqual(oneData, ["one"]);
  assert.deepEqual(twoData, ["two"]);
  connection.close();
});

test("LISTEN_OK → ACCEPT：accept() 拿到服务端发起（入站）的流，并回 ACCEPT_OK", async () => {
  const port = new FakePort();
  const connection = new MuxConnection({ port, createDuplex });
  const pending = connection.listen(7);
  const listen = lastFrame(port);
  assert.equal(listen.kind, MUX_LISTEN);
  assert.equal(JSON.parse(decoder.decode(listen.payload)).adopt, 7);

  port.receive(1, MUX_LISTEN_OK, 0, encoder.encode('{"listener":7,"port":3456}'));
  const listener = await pending;
  assert.equal(listener.id, 7);
  assert.equal(listener.port, 3456);

  // 服务端分配的 streamId 带最高位（与 capd 的 SERVER_ID_BIT 一致）。
  const waiting = listener.accept();
  port.receive(
    0x8000_0001,
    MUX_ACCEPT,
    0,
    encoder.encode(
      '{"listener":7,"peer":"127.0.0.1:5000","local":"127.0.0.1:3456","window":65536}',
    ),
  );
  const stream = await waiting;
  assert.ok(stream, "accept 应拿到一条流");
  assert.equal(stream.remoteAddress, "127.0.0.1");
  assert.equal(stream.remotePort, 5000);
  assert.equal(stream.localPort, 3456);

  const acceptOk = port.sent.filter((frame) => frame[4] === MUX_ACCEPT_OK).at(-1);
  assert.ok(acceptOk, "拿到 ACCEPT 之后必须回 ACCEPT_OK（否则 capd 不会读 guest socket）");
  assert.equal(
    new DataView(acceptOk.buffer, acceptOk.byteOffset).getUint32(MUX_HEADER_BYTES, true),
    MUX_DEFAULT_WINDOW,
  );

  // 入站流与出站流走同一套 DATA/CREDIT 语义。
  const received = [];
  stream.on("data", (chunk) => received.push(decoder.decode(chunk)));
  port.receive(0x8000_0001, MUX_DATA, 0, encoder.encode("from-guest"));
  await tick();
  assert.deepEqual(received, ["from-guest"]);
  connection.close();
});

test("ACCEPT 早于 accept() 调用时排队，取用时按到达顺序交付", async () => {
  const port = new FakePort();
  const connection = new MuxConnection({ port, createDuplex });
  const pending = connection.listen(5);
  port.receive(1, MUX_LISTEN_OK, 0, encoder.encode('{"listener":5,"port":80}'));
  const listener = await pending;
  // 两条连接先到、还没有人 accept：排队，后到的不能盖掉先到的。
  port.receive(0x8000_0001, MUX_ACCEPT, 0, encoder.encode('{"listener":5,"peer":"127.0.0.1:1"}'));
  port.receive(0x8000_0002, MUX_ACCEPT, 0, encoder.encode('{"listener":5,"peer":"127.0.0.1:2"}'));
  const first = await listener.accept();
  const second = await listener.accept();
  assert.equal(first.remotePort, 1);
  assert.equal(second.remotePort, 2);
  connection.close();
});

test("LISTEN_ERR 拒绝：带上 capd 的错误码，不永久挂", async () => {
  const port = new FakePort();
  const connection = new MuxConnection({ port, createDuplex });
  const pending = connection.listen(9);
  port.receive(
    1,
    MUX_LISTEN_ERR,
    0,
    encoder.encode('{"code":"ENOENT","message":"listener 9 not found"}'),
  );
  await assert.rejects(pending, (error) => {
    assert.equal(error.code, "ENOENT");
    assert.match(error.message, /listener 9 not found/u);
    assert.equal(error.syscall, "listen");
    return true;
  });
  connection.close();
});

test("listener.close()：挂起的 accept 返回 null，并发 LISTEN_CLOSE", async () => {
  const port = new FakePort();
  const connection = new MuxConnection({ port, createDuplex });
  const pending = connection.listen(3);
  port.receive(1, MUX_LISTEN_OK, 0, encoder.encode('{"listener":3,"port":8080}'));
  const listener = await pending;
  const waiting = listener.accept();
  listener.close();
  assert.equal(await waiting, null);
  const closeFrame = port.sent.filter((frame) => frame[4] === MUX_LISTEN_CLOSE).at(-1);
  assert.ok(closeFrame, "关闭 listener 必须通知 capd（LISTEN_CLOSE）");
  assert.equal(JSON.parse(decoder.decode(closeFrame.subarray(MUX_HEADER_BYTES))).listener, 3);
  connection.close();
});

test('收到 {type:"mux-error"} 带内通知：pending 立即失败且连接关闭', async () => {
  const port = new FakePort();
  const connection = new MuxConnection({ port, createDuplex });
  const pending = connection.connect("late.test", 80);
  // VM Worker 在 capd 主动断开 mux vsock 时发这条消息（不是二进制帧）。
  port.onmessage?.({
    data: {
      type: "mux-error",
      code: "ECONNRESET",
      message: "capd closed the mux data plane",
    },
  });
  await assert.rejects(pending, (error) => {
    assert.equal(error.code, "ECONNRESET");
    assert.match(error.message, /capd closed the mux data plane/u);
    return true;
  });
  assert.equal(connection.closed, true);
});

test("解码器处理半帧与多帧粘包", () => {
  const frame = encodeMuxFrame(7, MUX_DATA, 0, encoder.encode("abcdef"));
  const split = new MuxDecoder();
  split.push(frame.subarray(0, 5));
  assert.equal(split.next(), null);
  split.push(frame.subarray(5));
  const parsed = split.next();
  assert.equal(parsed.stream, 7);
  assert.equal(decoder.decode(parsed.payload), "abcdef");
  assert.equal(split.next(), null);

  const glued = new MuxDecoder();
  glued.push(
    new Uint8Array([
      ...encodeMuxFrame(1, MUX_DATA, 0, encoder.encode("x")),
      ...encodeMuxFrame(2, MUX_FIN, 1, new Uint8Array(0)),
    ]),
  );
  assert.equal(glued.next().stream, 1);
  assert.equal(glued.next().kind, MUX_FIN);
});

test("控制帧不会被排队的 DATA 挡住：最多等一个 tick（64 KiB）", async () => {
  const port = new FakePort();
  const connection = new MuxConnection({ port, createDuplex });
  const stream = await openStream(connection, port, 1, "long.test");
  stream.on("error", () => {});

  // 192 KiB：一个发送窗口（64 KiB）装不下，剩下的必须留在调度队列里。
  stream.write(new Uint8Array(192 * 1024).fill(0x61));
  // 只推进第一 tick。
  await microtask();
  const beforeControl = dataFrames(port);
  assert.equal(beforeControl.length, 1, "一个 tick 只应 post 一帧 DATA");
  assert.equal(bytesOf(beforeControl), MUX_DATA_QUANTUM, "第一 tick 最多 64 KiB");

  // 立刻触发一个控制帧（LISTEN）：它必须紧跟在已 post 的 DATA 之后，而不是排在剩下 128 KiB 后面。
  const controlIndex = port.sent.length;
  void connection.listen(11).catch(() => {});
  assert.equal(lastFrame(port).kind, MUX_LISTEN, "控制帧应当立即 post");

  // 继续驱动调度器：发送窗口已满，没有 CREDIT 时剩余 DATA 一格也发不出去。
  await settle();
  assert.equal(dataFrames(port).length, beforeControl.length, "没有 CREDIT 时不得继续 post DATA");
  assert.equal(port.sent.length, controlIndex + 1, "控制帧之后不应有任何帧排在它前面");

  // 归还 credit 之后剩余的 DATA 才能继续，而且只能排在控制帧之后。
  port.receive(1, MUX_CREDIT, 0, creditPayload(MUX_SEND_WINDOW));
  await settle();
  const frames = sentFrames(port);
  const controlAt = frames.findIndex((frame) => frame.kind === MUX_LISTEN);
  assert.ok(controlAt >= 0, "应当能看到 LISTEN 帧");
  const afterControl = frames.slice(controlAt + 1).filter((frame) => frame.kind === MUX_DATA);
  assert.ok(afterControl.length > 0, "收到 CREDIT 后剩余的 DATA 应继续 post");
  assert.deepEqual(
    [...afterControl[0].payload.subarray(0, 4)],
    [0x61, 0x61, 0x61, 0x61],
    "控制帧之后继续发的是同一条流的剩余载荷（不丢不重）",
  );
  connection.close();
});

test("每 tick 至多 64 KiB，且跨流轮转（单流不能独占一个 tick）", async () => {
  const port = new FakePort();
  const connection = new MuxConnection({ port, createDuplex });
  const first = connection.connect("one.test", 1);
  const second = connection.connect("two.test", 2);
  port.receive(1, MUX_OPEN_OK, 0, encoder.encode("{}"));
  port.receive(2, MUX_OPEN_OK, 0, encoder.encode("{}"));
  const [one, two] = await Promise.all([first, second]);
  one.on("error", () => {});
  two.on("error", () => {});

  // 两条流都先写、再只推进一个 tick：轮转必须让两条流都拿到发送机会。
  one.write(new Uint8Array(160 * 1024).fill(1));
  two.write(new Uint8Array(160 * 1024).fill(2));
  await microtask();

  const frames = dataFrames(port);
  const perStream = new Map();
  for (const frame of frames) {
    perStream.set(frame.stream, (perStream.get(frame.stream) ?? 0) + frame.payload.byteLength);
  }
  assert.ok((perStream.get(1) ?? 0) > 0, "第一条流必须在本 tick 拿到发送机会");
  assert.ok((perStream.get(2) ?? 0) > 0, "第二条流也必须拿到（round-robin，而不是先写的独占）");
  assert.equal(frames.filter((frame) => frame.stream === 1).length, 1, "每流每轮最多 post 一帧");
  assert.equal(frames.filter((frame) => frame.stream === 2).length, 1, "每流每轮最多 post 一帧");

  const total = bytesOf(frames);
  assert.ok(total <= MUX_DATA_QUANTUM, `一个 tick 最多 64 KiB，实际 ${total}`);
  assert.ok(total <= MUX_DATA_QUANTUM + MUX_MAX_PAYLOAD);
  connection.close();
});

test("发送窗口 64 KiB：写回调要等字节真正 post，窗口打满后靠 CREDIT 续发", async () => {
  const port = new FakePort();
  const connection = new MuxConnection({ port, createDuplex });
  const stream = await openStream(connection, port, 1, "window.test");
  stream.on("error", () => {});

  let completed = 0;
  const payload = new Uint8Array(96 * 1024);
  for (let index = 0; index < payload.byteLength; index += 1) payload[index] = index & 0xff;
  stream.write(payload, () => {
    completed += 1;
  });
  await microtask();
  assert.equal(bytesOf(dataFrames(port)), MUX_SEND_WINDOW, "第一 tick 打满 64 KiB 发送窗口");
  assert.equal(completed, 0, "还没发完，写回调必须挂起");

  // 没有 CREDIT：继续驱动也不会多发一字节。
  await settle();
  assert.equal(bytesOf(dataFrames(port)), MUX_SEND_WINDOW, "没有 CREDIT 时不得超窗发送");
  assert.equal(completed, 0);

  // 只还 24 KiB：只续发 24 KiB，回调仍然挂起。
  port.receive(1, MUX_CREDIT, 0, creditPayload(24 * 1024));
  await settle();
  assert.equal(bytesOf(dataFrames(port)), MUX_SEND_WINDOW + 24 * 1024);
  assert.equal(completed, 0);

  // 再还 32 KiB：剩余 8 KiB 发完，写回调恰好触发一次。
  port.receive(1, MUX_CREDIT, 0, creditPayload(32 * 1024));
  await settle();
  const frames = dataFrames(port);
  assert.equal(bytesOf(frames), 96 * 1024, "全部字节都 post 出去了");
  assert.equal(completed, 1, "写回调只在全部字节 post 之后触发一次");
  for (const frame of frames) {
    assert.ok(frame.payload.byteLength <= MUX_MAX_PAYLOAD, "单帧不得超过 64 KiB");
  }
  // 每流 FIFO：跨 tick/跨 CREDIT 拼接回来的字节必须和写入完全一致。
  const posted = Buffer.concat(frames.map((frame) => Buffer.from(frame.payload)));
  assert.equal(Buffer.compare(posted, Buffer.from(payload)), 0, "字节顺序必须与写入一致");
  connection.close();
});

test("连接关闭时：调度队列里未 post 的写以 ERR_TRANSPORT_CLOSED 失败", async () => {
  const port = new FakePort();
  const connection = new MuxConnection({ port, createDuplex });
  const stream = await openStream(connection, port, 1, "closing.test");
  stream.on("error", () => {});

  let callbackError = null;
  stream.write(new Uint8Array(160 * 1024).fill(3), (error) => {
    callbackError = error ?? null;
  });
  await microtask();
  // 第一 tick 只 post 了 64 KiB，剩余 96 KiB 还在调度队列里。
  assert.equal(bytesOf(dataFrames(port)), MUX_DATA_QUANTUM);

  connection.close();
  await settle();
  assert.ok(callbackError, "未 post 的写必须回调错误，不能永远挂着");
  assert.equal(callbackError.code, "ERR_TRANSPORT_CLOSED");
});
