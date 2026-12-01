/**
 * 同步 lane（SAB）的帧统一契约：客户端写一条 wire 请求帧，Broker 只按 id 转发，
 * 响应帧原样回填（客户端自己解码）。
 *
 * 这里直接驱动 Broker 的 SAB 循环（模拟客户端写 control/data），因为真正的
 * `DshCapabilityClient.sync()` 会在同一线程上 `Atomics.wait`，测试里没法与 Broker
 * 同线程互等。VM 侧用假端口回帧。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { MessageChannel } from "node:worker_threads";

import { CapabilityBroker } from "../../runtime/src/capability/broker.ts";
import {
  WIRE_HEADER_BYTES,
  decodeResponseFrame,
  decodeWireHeader,
  decodeWireRequest,
  decodeWireResponse,
  encodeWireRequest,
  encodeWireResponse,
} from "../../runtime/src/capability/wire.ts";

/** 把一条响应帧解成 `{error, kind, body}`（错误帧不能过 `decodeResponseFrame`，它会 throw）。 */
const decodeFrame = (bytes) => {
  const header = decodeWireHeader(bytes.subarray(0, WIRE_HEADER_BYTES));
  return decodeWireResponse(header, bytes.subarray(WIRE_HEADER_BYTES));
};

const SYNC_CONTROL_WORDS = 16;
const DATA_BYTES = 1024 * 1024;

/** 等 control[0] 变成目标状态（Broker 在事件循环里推进，不能让测试线程阻塞）。 */
const waitForState = async (control, state) => {
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    if (Atomics.load(control, 0) === state) return;
    await Atomics.waitAsync(control, 0, Atomics.load(control, 0), 50).value;
  }
  throw new Error(`sync lane did not reach state ${String(state)}`);
};

/**
 * 把测试里的「VM 侧」MessageChannel 适配成 Broker 的直连处理器。
 *
 * 生产拓扑里 Broker 就在处理侧线程，`handle` 直接返回响应；这个适配器只是让测试继续用
 * "收一帧、答一帧"的写法驱动它，不改被测语义（Broker 不再有跨线程转发模式）。
 */
const directHandle = (vm) => {
  const waiting = new Map();
  vm.port1.onmessage = (event) => {
    const message = event.data;
    if (message?.type !== "cap-response") return;
    const settle = waiting.get(message.id);
    if (settle !== undefined) {
      waiting.delete(message.id);
      settle(message);
    }
  };
  return (request) =>
    new Promise((resolve) => {
      waiting.set(request.id, resolve);
      // 发给「VM 侧」：port1 → port2（`vm.port2.onmessage` 才是那条应答逻辑）。
      vm.port1.postMessage(request);
    });
};

const createHarness = (reply) => {
  const dsh = new MessageChannel();
  const vm = new MessageChannel();
  const broker = new CapabilityBroker({ handle: directHandle(vm) });
  // lane 由宿主注册（没有"主客户端"特权）：测试里直接把 DSH 侧端口挂上去。
  broker.registerLane("test-lane", dsh.port1);
  const seen = [];
  vm.port2.onmessage = (event) => {
    const message = event.data;
    if (message?.type !== "cap-request") return;
    const bytes = new Uint8Array(message.frame);
    const header = decodeWireHeader(bytes.subarray(0, WIRE_HEADER_BYTES));
    seen.push(decodeWireRequest(header, bytes.subarray(WIRE_HEADER_BYTES)));
    const response = encodeWireResponse(reply(seen.length)).slice();
    vm.port2.postMessage({ type: "cap-response", id: message.id, frame: response.buffer });
  };
  const control = new Int32Array(new SharedArrayBuffer(SYNC_CONTROL_WORDS * 4));
  const data = new Uint8Array(new SharedArrayBuffer(DATA_BYTES));
  const ready = new Promise((resolve) => {
    dsh.port2.onmessage = (event) => {
      if (event.data?.type === "sync-ready") resolve();
    };
  });
  dsh.port2.postMessage({
    type: "sync-init",
    control: control.buffer,
    data: data.buffer,
    realm: 7,
  });
  const send = (frame) => {
    data.set(frame, 0);
    Atomics.store(control, 1, frame.byteLength);
    Atomics.store(control, 2, 0);
    Atomics.store(control, 6, 1);
    Atomics.store(control, 0, 1);
    Atomics.notify(control, 0);
  };
  return {
    broker,
    seen,
    ready,
    control,
    data,
    send,
    close() {
      dsh.port1.close();
      dsh.port2.close();
      vm.port1.close();
      vm.port2.close();
    },
  };
};

test("同步 lane：Broker 转发客户端编码的帧，响应帧原样回填", async () => {
  const harness = createHarness(() => ({
    id: 0,
    error: false,
    kind: "json",
    body: new TextEncoder().encode(JSON.stringify({ fd: 9 })),
  }));
  try {
    await harness.ready;
    const frame = encodeWireRequest({
      id: 1,
      op: "fd-open",
      params: { path: "/data/x", flags: 0, mode: 438 },
      realm: 7,
    }).slice();
    harness.send(frame);
    await waitForState(harness.control, 2);

    // 请求帧被原样转发：VM 侧看到的 op/params/realm 都在帧里。
    assert.equal(harness.seen.length, 1);
    assert.equal(harness.seen[0].op, "fd-open");
    assert.deepEqual(harness.seen[0].params, { path: "/data/x", flags: 0, mode: 438 });
    assert.equal(harness.seen[0].realm, 7);

    // 响应帧原样回填：客户端按帧解码，control[4] 不再使用。
    const frameLength = Atomics.load(harness.control, 3);
    assert.equal(Atomics.load(harness.control, 4), 0);
    assert.equal(Atomics.load(harness.control, 5), 1);
    const reply = decodeResponseFrame(harness.data.slice(0, frameLength));
    assert.deepEqual(reply.value, { fd: 9 });
    assert.deepEqual(JSON.parse(new TextDecoder().decode(reply.body)), { fd: 9 });
  } finally {
    harness.close();
  }
});

test("同步 lane：错误响应帧保留 FLAG_ERROR 与错误体（不是被 Broker 重新编码的 JSON）", async () => {
  const harness = createHarness(() => ({
    id: 0,
    error: true,
    kind: "json",
    body: new TextEncoder().encode(JSON.stringify({ code: "ENOENT", message: "missing" })),
  }));
  try {
    await harness.ready;
    harness.send(
      encodeWireRequest({ id: 2, op: "stat", params: { path: "/nope" }, realm: 7 }).slice(),
    );
    await waitForState(harness.control, 2);
    const frameLength = Atomics.load(harness.control, 3);
    const response = decodeFrame(harness.data.slice(0, frameLength));
    assert.equal(response.error, true);
    assert.equal(response.kind, "json");
    assert.deepEqual(JSON.parse(new TextDecoder().decode(response.body)), {
      code: "ENOENT",
      message: "missing",
    });
  } finally {
    harness.close();
  }
});

test("同步 lane：坏帧（magic/version 不对）回一条固定错误帧，不让 Broker 崩", async () => {
  const harness = createHarness(() => ({
    id: 0,
    error: false,
    kind: "empty",
    body: new Uint8Array(0),
  }));
  try {
    await harness.ready;
    const garbage = new Uint8Array(48);
    harness.data.set(garbage, 0);
    Atomics.store(harness.control, 1, garbage.byteLength);
    Atomics.store(harness.control, 2, 0);
    Atomics.store(harness.control, 6, 3);
    Atomics.store(harness.control, 0, 1);
    Atomics.notify(harness.control, 0);
    await waitForState(harness.control, 2);
    const frameLength = Atomics.load(harness.control, 3);
    const response = decodeFrame(harness.data.slice(0, frameLength));
    assert.equal(response.error, true);
    assert.equal(JSON.parse(new TextDecoder().decode(response.body)).code, "EINVAL");
    assert.equal(harness.seen.length, 0, "坏帧不能转发给 VM");
  } finally {
    harness.close();
  }
});

/** 轮询等待一个谓词（Broker 在事件循环里推进，不能让测试线程阻塞）。 */
const waitFor = async (predicate, message, attempts = 200) => {
  for (let index = 0; index < attempts; index += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(message);
};

test("同步 lane：客户端放弃后 Broker 不再被旧请求堵住，迟到响应也不覆盖新请求", async () => {
  const dsh = new MessageChannel();
  const vm = new MessageChannel();
  const broker = new CapabilityBroker({ handle: directHandle(vm) });
  broker.registerLane("test-lane", dsh.port1);
  const seen = [];
  let answerSlow = null;
  vm.port2.onmessage = (event) => {
    const message = event.data;
    if (message?.type !== "cap-request") return;
    const bytes = new Uint8Array(message.frame);
    const request = decodeWireRequest(
      decodeWireHeader(bytes.subarray(0, WIRE_HEADER_BYTES)),
      bytes.subarray(WIRE_HEADER_BYTES),
    );
    seen.push(request.op);
    const answer = (body) => {
      const response = encodeWireResponse({
        id: 0,
        error: false,
        kind: "json",
        body: new TextEncoder().encode(JSON.stringify(body)),
      }).slice();
      vm.port2.postMessage({ type: "cap-response", id: message.id, frame: response.buffer });
    };
    if (request.op === "stat") answerSlow = () => answer({ from: "stat" });
    else answer({ from: "lstat" });
  };
  const control = new Int32Array(new SharedArrayBuffer(SYNC_CONTROL_WORDS * 4));
  const data = new Uint8Array(new SharedArrayBuffer(DATA_BYTES));
  const ready = new Promise((resolve) => {
    dsh.port2.onmessage = (event) => {
      if (event.data?.type === "sync-ready") resolve();
    };
  });
  dsh.port2.postMessage({
    type: "sync-init",
    control: control.buffer,
    data: data.buffer,
    realm: 7,
  });
  const send = (frame, requestId) => {
    data.set(frame, 0);
    Atomics.store(control, 1, frame.byteLength);
    Atomics.store(control, 2, 0);
    Atomics.store(control, 6, requestId);
    Atomics.store(control, 0, 1);
    Atomics.notify(control, 0);
  };
  try {
    await ready;
    send(encodeWireRequest({ id: 1, op: "stat", params: { path: "/slow" }, realm: 7 }).slice(), 1);
    await waitFor(() => seen.length === 1, "Broker 没有转发第一条请求");
    // 模拟客户端超时后立刻重发：control[6] 换代号、state 重新置 1。
    send(encodeWireRequest({ id: 2, op: "lstat", params: { path: "/fast" }, realm: 7 }).slice(), 2);
    await waitFor(() => seen.length === 2, "放弃的请求仍然堵住了 lane（第二条请求没被转发）");
    await waitForState(control, 2);
    let frameLength = Atomics.load(control, 3);
    assert.deepEqual(decodeResponseFrame(data.slice(0, frameLength)).value, { from: "lstat" });

    // 旧命令迟到的响应：不能回填到新请求的缓冲里。
    answerSlow?.();
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(Atomics.load(control, 6), 2);
    frameLength = Atomics.load(control, 3);
    assert.deepEqual(decodeResponseFrame(data.slice(0, frameLength)).value, { from: "lstat" });
  } finally {
    dsh.port1.close();
    dsh.port2.close();
    vm.port1.close();
    vm.port2.close();
  }
});
