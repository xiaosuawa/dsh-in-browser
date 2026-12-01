/**
 * capability 异步 lane 的 v3 结果形状：成功是 `{value, body}`，`FLAG_ERROR` 的帧直接 throw。
 *
 * v3 帧没有状态码（`status` 与错误位重复、`content-type` 与 JSON 位重复），所以客户端不再
 * 构造 `Response`/`Headers`，也就不存在"204 是 null-body status"这类 Fetch 规范特判。
 *
 * 假 Broker 按真实链路收发帧：解 request 帧 → 回一条响应帧。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { attachDshCapabilityClient } from "../../runtime/src/capability/dsh-client.ts";
import {
  WIRE_HEADER_BYTES,
  decodeWireHeader,
  decodeWireRequest,
  encodeWireResponse,
} from "../../runtime/src/capability/wire.ts";

/** 建一条"客户端 ↔ 假 Broker"的 MessageChannel；假 Broker 按 reply 决定回什么响应帧。 */
function connectFakeBroker(reply) {
  const channel = new MessageChannel();
  const client = attachDshCapabilityClient(channel.port1);
  const seen = [];
  channel.port2.onmessage = (event) => {
    const message = event.data;
    if (message?.type !== "cap-call") return;
    const bytes = new Uint8Array(message.frame);
    const header = decodeWireHeader(bytes.subarray(0, WIRE_HEADER_BYTES));
    const request = decodeWireRequest(header, bytes.subarray(WIRE_HEADER_BYTES));
    seen.push(request);
    const response = reply(request);
    if (response === null) return;
    const frame = encodeWireResponse(response);
    channel.port2.postMessage({
      type: "cap-response",
      id: message.id,
      frame: frame.buffer,
    });
  };
  return { client, seen, close: () => channel.port1.close() };
}

test("空体响应（fd-close 这类）→ value 是 undefined、body 为空，不抛错", async () => {
  const { client, seen, close } = connectFakeBroker(() => ({
    id: 0,
    error: false,
    kind: "empty",
    body: new Uint8Array(0),
  }));
  try {
    const reply = await client.request("fd-close", { fd: 1 });
    assert.equal(reply.value, undefined, "空体没有 JSON 值");
    assert.equal(reply.body.byteLength, 0);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].op, "fd-close");
    assert.equal(seen[0].opcode, 28, "op 按 ops.ts 的码位上线");
    assert.equal(seen[0].realm, 0, "客户端编码的帧头带 realm（缺省 0）");
  } finally {
    close();
  }
});

test("JSON 响应 → value 就是解码好的对象", async () => {
  const { client, close } = connectFakeBroker(() => ({
    id: 0,
    error: false,
    kind: "json",
    body: new TextEncoder().encode(JSON.stringify({ fd: 7 })),
  }));
  try {
    const reply = await client.request("fd-open", { path: "/tmp/x", flags: 0, mode: 438 });
    assert.deepEqual(reply.value, { fd: 7 });
  } finally {
    close();
  }
});

test("二进制响应 → value 是 undefined，body 是原始字节", async () => {
  const { client, close } = connectFakeBroker(() => ({
    id: 0,
    error: false,
    kind: "binary",
    body: Uint8Array.of(1, 2, 3),
  }));
  try {
    const reply = await client.request("read", { path: "/tmp/x" });
    assert.equal(reply.value, undefined);
    assert.deepEqual([...reply.body], [1, 2, 3]);
  } finally {
    close();
  }
});

test("FLAG_ERROR 的帧 → throw 带 code/path/syscall 的 Error（错误体不吞）", async () => {
  const { client, close } = connectFakeBroker(() => ({
    id: 0,
    error: true,
    kind: "json",
    body: new TextEncoder().encode(
      JSON.stringify({
        code: "ENOENT",
        message: "no such file",
        path: "/tmp/nope",
        syscall: "stat",
      }),
    ),
  }));
  try {
    await assert.rejects(
      () => client.request("stat", { path: "/tmp/nope" }),
      (error) => {
        assert.equal(error.message, "no such file");
        assert.equal(error.code, "ENOENT");
        assert.equal(error.path, "/tmp/nope");
        assert.equal(error.syscall, "stat");
        return true;
      },
    );
  } finally {
    close();
  }
});
