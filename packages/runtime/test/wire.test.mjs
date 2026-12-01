/**
 * capability 帧协议 v3：24 字节固定头（opcode u16 取代 op 字符串，params/body 分段）。
 *
 * 这个用例钉布局本身：任何一侧（`wire.ts` / `capd/src/wire.rs`）改字段顺序、宽度或 flags
 * 语义都会在这里失败，而不是等到页面上出现"参数缺失"这种玄学错误。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { CAPABILITY_OPS } from "../src/capability/ops.ts";
import {
  WIRE_FLAG_ERROR,
  WIRE_FLAG_JSON,
  WIRE_HEADER_BYTES,
  WIRE_MAGIC,
  WIRE_TYPE_REQUEST,
  WIRE_TYPE_RESPONSE,
  WIRE_VERSION,
  decodeResponseFrame,
  decodeWireHeader,
  decodeWireRequest,
  decodeWireResponse,
  encodeWireRequest,
  encodeWireResponse,
  peekWireRequestOp,
} from "../src/capability/wire.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const viewOf = (bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

test("帧头布局：magic/version/type/flags/id/opcode/reserved/realm/paramLen/bodyLen", () => {
  assert.equal(WIRE_HEADER_BYTES, 24);
  assert.equal(WIRE_VERSION, 3);
  const frame = encodeWireRequest({ id: 7, op: "stat", params: { path: "/data/x" }, realm: 9 });
  assert.equal(frame[0], WIRE_MAGIC);
  assert.equal(frame[1], 3);
  assert.equal(frame[2], WIRE_TYPE_REQUEST);
  assert.equal(frame[3], 0);
  const view = viewOf(frame);
  assert.equal(view.getUint32(4, true), 7);
  assert.equal(view.getUint16(8, true), 8, "stat 的码位是 8");
  assert.equal(view.getUint16(10, true), 0, "reserved 必须是 0");
  assert.equal(view.getUint32(12, true), 9, "realm 在偏移 12");
  assert.ok(view.getUint32(16, true) > 0, "paramLen 非 0");
  assert.equal(view.getUint32(20, true), 0, "body 为空");
  // payload 从偏移 24 开始：params JSON。
  assert.equal(decoder.decode(frame.subarray(24, 25)), "{");
});

test("request 往返：op 走码位，params JSON 原样，body 跟在 params 之后", () => {
  const frame = encodeWireRequest({
    id: 42,
    op: "write",
    params: { path: "/data/x", mode: 420 },
    body: encoder.encode("hello"),
    realm: 7,
  });
  const header = decodeWireHeader(frame.subarray(0, WIRE_HEADER_BYTES));
  assert.equal(header.id, 42);
  assert.equal(header.realm, 7);
  assert.equal(header.opcode, CAPABILITY_OPS.find((op) => op.name === "write").code);
  const request = decodeWireRequest(header, frame.subarray(WIRE_HEADER_BYTES));
  assert.equal(request.op, "write");
  assert.deepEqual(request.params, { path: "/data/x", mode: 420 });
  assert.equal(decoder.decode(request.body), "hello");
});

test("peekWireRequestOp：只读 header 就能拿到 op 名（Broker 错误标签/VM Worker 拦截用）", () => {
  const frame = encodeWireRequest({ id: 1, op: "proc-spawn", params: { cmd: "/bin/sh" } });
  assert.equal(peekWireRequestOp(frame), "proc-spawn");
  assert.equal(peekWireRequestOp(new Uint8Array(48)), null, "垃圾字节返回 null 而不是抛错");
});

test("未知 op 名直接 EINVAL（不猜码位、不退化）", () => {
  assert.throws(
    () => encodeWireRequest({ id: 1, op: "no-such-op" }),
    (error) => error.code === "EINVAL",
  );
});

test("response 只有两位 flags：错误位与 JSON 体位", () => {
  const json = encodeWireResponse({
    id: 5,
    error: false,
    kind: "json",
    body: encoder.encode('{"ok":true}'),
    realm: 42,
  });
  assert.equal(json[2], WIRE_TYPE_RESPONSE);
  assert.equal(json[3], WIRE_FLAG_JSON);
  const jsonHeader = decodeWireHeader(json.subarray(0, WIRE_HEADER_BYTES));
  assert.equal(jsonHeader.realm, 42);
  assert.equal(jsonHeader.paramLen, 0, "response 没有 params");
  const jsonResponse = decodeWireResponse(jsonHeader, json.subarray(WIRE_HEADER_BYTES));
  assert.equal(jsonResponse.kind, "json");
  assert.equal(jsonResponse.error, false);
  assert.equal(decoder.decode(jsonResponse.body), '{"ok":true}');

  const binary = encodeWireResponse({
    id: 6,
    error: false,
    kind: "binary",
    body: Uint8Array.of(1),
  });
  assert.equal(binary[3], 0, "二进制体不置位（有 body 且没 JSON 位就是二进制）");
  const binaryResponse = decodeWireResponse(
    decodeWireHeader(binary.subarray(0, WIRE_HEADER_BYTES)),
    binary.subarray(WIRE_HEADER_BYTES),
  );
  assert.equal(binaryResponse.kind, "binary");

  const empty = encodeWireResponse({ id: 7, error: false, kind: "empty", body: new Uint8Array(0) });
  const emptyResponse = decodeWireResponse(
    decodeWireHeader(empty.subarray(0, WIRE_HEADER_BYTES)),
    empty.subarray(WIRE_HEADER_BYTES),
  );
  assert.equal(emptyResponse.kind, "empty");
  assert.equal(emptyResponse.body.byteLength, 0);

  const failure = encodeWireResponse({
    id: 8,
    error: true,
    kind: "json",
    body: encoder.encode('{"code":"ENOENT","message":"x"}'),
  });
  assert.equal(failure[3], WIRE_FLAG_ERROR | WIRE_FLAG_JSON, "错误体也是 JSON");
});

test("客户端解码：成功给 {value, body}，错误直接 throw（错误体不被吞）", () => {
  const json = encodeWireResponse({
    id: 1,
    error: false,
    kind: "json",
    body: encoder.encode('{"ok":true}'),
  });
  assert.deepEqual(decodeResponseFrame(json).value, { ok: true });

  const binary = encodeWireResponse({
    id: 2,
    error: false,
    kind: "binary",
    body: Uint8Array.of(1, 2),
  });
  const binaryReply = decodeResponseFrame(binary);
  assert.equal(binaryReply.value, undefined);
  assert.deepEqual([...binaryReply.body], [1, 2]);

  const empty = encodeWireResponse({ id: 3, error: false, kind: "empty", body: new Uint8Array(0) });
  assert.equal(decodeResponseFrame(empty).value, undefined);

  const failure = encodeWireResponse({
    id: 9,
    error: true,
    kind: "json",
    body: encoder.encode('{"code":"ENOENT","message":"x","path":"/a","syscall":"stat"}'),
  });
  assert.throws(
    () => decodeResponseFrame(failure),
    (error) => {
      assert.equal(error.code, "ENOENT");
      assert.equal(error.message, "x");
      assert.equal(error.path, "/a");
      assert.equal(error.syscall, "stat");
      return true;
    },
  );
});

test("版本不匹配（v2 头）直接 EINVAL，不做兼容猜测", () => {
  const frame = encodeWireRequest({ id: 1, op: "stat", params: {} });
  const v2 = frame.slice();
  v2[1] = 2;
  assert.throws(
    () => decodeWireHeader(v2),
    (error) => error.code === "EINVAL",
  );
});
