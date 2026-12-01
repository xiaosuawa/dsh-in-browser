/**
 * capability 帧读取：底层是**字节流**，一次 `read()` 的切分与帧边界无关。
 *
 * 这里钉住三件事：整帧一次到达、两帧粘在一起、头被切开 —— 任何一种都不能丢字节。
 * 之前 `readWireFrame` 先 `readExactly(24)` 再 `readExactly(payload)`，多读到的尾巴会被
 * 静默丢掉（能跑通只是因为 capd 把 header/body 分两次写、vsock 没合并）。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { readWireFrame } from "../src/capability/wire-io.ts";
import { encodeWireResponse } from "../src/capability/wire.ts";

const encoder = new TextEncoder();

const frameOf = (id, text) =>
  encodeWireResponse({ id, error: false, kind: "binary", body: encoder.encode(text) });

const socketOf = (chunks) => ({
  readable: new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  }),
  writable: new WritableStream(),
});

const concat = (left, right) => {
  const out = new Uint8Array(left.byteLength + right.byteLength);
  out.set(left, 0);
  out.set(right, left.byteLength);
  return out;
};

test("header 与 body 在同一次 read 里到达：解析出一整帧", async () => {
  const bytes = frameOf(7, "hello");
  const frame = await readWireFrame(socketOf([bytes]), 1_000);
  assert.deepEqual(frame, bytes);
});

test("两帧粘在一次 read 里：第二帧不会被丢掉", async () => {
  const first = frameOf(1, "aaa");
  const second = frameOf(2, "bbbb");
  const socket = socketOf([concat(first, second)]);
  assert.deepEqual(await readWireFrame(socket, 1_000), first);
  assert.deepEqual(await readWireFrame(socket, 1_000), second);
});

test("逐字节到达（头被切开）也能读满", async () => {
  const bytes = frameOf(3, "xyz");
  const socket = socketOf([...bytes].map((byte) => Uint8Array.of(byte)));
  assert.deepEqual(await readWireFrame(socket, 1_000), bytes);
});

test("帧中途关闭：报错而不是返回半帧", async () => {
  const bytes = frameOf(4, "hello");
  const socket = socketOf([bytes.subarray(0, 10)]);
  await assert.rejects(readWireFrame(socket, 1_000), /closed mid-frame/u);
});

test("整帧落在一次 read 里：直接返回缓冲区的视图（不复制）", async () => {
  const bytes = frameOf(5, "view");
  const socket = socketOf([bytes]);
  const frame = await readWireFrame(socket, 1_000);
  assert.deepEqual(frame, bytes);
  // 同一个底层缓冲区、同一个偏移：热路径上不多拷一份。
  assert.equal(frame.buffer, bytes.buffer);
  assert.equal(frame.byteOffset, bytes.byteOffset);
});

test("读超时：一条连接的读取共用一个 deadline，超时后连接作废", async () => {
  // 永远不吐数据的 readable：不 pull 任何 chunk。
  const socket = {
    readable: new ReadableStream({ pull() {} }),
    writable: new WritableStream(),
  };
  const startedAt = Date.now();
  await assert.rejects(readWireFrame(socket, 60), /timed out/u);
  assert.ok(Date.now() - startedAt < 1_000, "超时必须按时返回，不能挂在 read 上");
  // 连接已作废：下一次读取立刻失败（不会把半帧留在状态里）。
  await assert.rejects(readWireFrame(socket, 60));
});
