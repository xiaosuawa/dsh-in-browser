/**
 * WebSocket 帧编解码（RFC 6455）：预览 relay 在原始 TCP 字节流上自建帧层。
 *
 * 这里钉住三件容易回归的事：长度分档（7/16/64 位扩展长度）、客户端的掩码约定、
 * 以及"半包"输入 —— 解析器必须把不完整的尾巴原样留在 `rest` 里等下一次拼接。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { encodeWebSocketFrame, parseWebSocketFrames, WS_OPCODE } from "../src/ws-codec.ts";

/** 生成确定性的载荷：第 i 字节是 i & 0xff。 */
const pattern = (length) => Uint8Array.from({ length }, (_, index) => index & 0xff);

test("编码：载荷 <126 用 7 位长度，未掩码时逐字节拷贝", () => {
  const payload = pattern(125);
  const frame = encodeWebSocketFrame(WS_OPCODE.TEXT, payload, false);
  assert.equal(frame[0], 0x80 | WS_OPCODE.TEXT);
  assert.equal(frame[1], 125);
  assert.equal(frame.length, 2 + payload.length);
  assert.deepEqual([...frame.subarray(2)], [...payload]);
});

test("编码：126..65535 用 16 位扩展长度，65536 起用 64 位", () => {
  for (const length of [126, 0xffff]) {
    const frame = encodeWebSocketFrame(WS_OPCODE.BINARY, pattern(length), false);
    assert.equal(frame[1], 126, `length ${length} 应使用 16 位扩展长度`);
    assert.equal((frame[2] << 8) | frame[3], length);
    assert.equal(frame.length, 4 + length);
  }
  const frame = encodeWebSocketFrame(WS_OPCODE.BINARY, pattern(0x10000), false);
  assert.equal(frame[1], 127, "length 65536 应使用 64 位扩展长度");
  assert.equal(frame.length, 10 + 0x10000);
  // 64 位长度是大端：前 4 字节 0，后 4 字节 = 0x00010000。
  assert.deepEqual([...frame.subarray(2, 10)], [0, 0, 0, 0, 0, 1, 0, 0]);
});

test("往返：所有 opcode × 分档边界长度 × 掩码开关都能原样还原", () => {
  const opcodes = [
    WS_OPCODE.TEXT,
    WS_OPCODE.BINARY,
    WS_OPCODE.CLOSE,
    WS_OPCODE.PING,
    WS_OPCODE.PONG,
  ];
  for (const opcode of opcodes) {
    for (const length of [0, 1, 125, 126, 0xffff, 0x10000]) {
      const payload = pattern(length);
      for (const masked of [false, true]) {
        const frame = encodeWebSocketFrame(opcode, payload, masked);
        assert.equal(frame[1] & 0x80, masked ? 0x80 : 0, `masked=${String(masked)}`);
        const { frames, rest } = parseWebSocketFrames(frame);
        assert.equal(rest.length, 0);
        assert.equal(frames.length, 1);
        assert.equal(frames[0].opcode, opcode);
        assert.deepEqual([...frames[0].payload], [...payload]);
      }
    }
  }
});

test("增量解析：头部/掩码/载荷任一不完整都留在 rest，补齐后拼回", () => {
  const first = encodeWebSocketFrame(WS_OPCODE.TEXT, new TextEncoder().encode("hello"), true);
  const second = encodeWebSocketFrame(WS_OPCODE.BINARY, pattern(300), false);
  const joined = new Uint8Array(first.length + second.length);
  joined.set(first);
  joined.set(second, first.length);

  // 只有一个字节：连 opcode/length 都还没凑齐。
  let result = parseWebSocketFrames(joined.subarray(0, 1));
  assert.equal(result.frames.length, 0);
  assert.equal(result.rest.length, 1);

  // 第一条帧缺最后一个载荷字节：整条都应留在 rest，不能吐半条。
  result = parseWebSocketFrames(joined.subarray(0, first.length - 1));
  assert.equal(result.frames.length, 0);
  assert.equal(result.rest.length, first.length - 1);

  // 第一条完整、第二条只给了 2 字节头。
  result = parseWebSocketFrames(joined.subarray(0, first.length + 2));
  assert.equal(result.frames.length, 1);
  assert.equal(result.frames[0].payload.length, 5);
  assert.equal(result.rest.length, 2);

  // 全部补齐：两条帧、无剩余。
  result = parseWebSocketFrames(joined);
  assert.deepEqual(
    result.frames.map((frame) => [frame.opcode, frame.payload.length]),
    [
      [WS_OPCODE.TEXT, 5],
      [WS_OPCODE.BINARY, 300],
    ],
  );
  assert.equal(result.rest.length, 0);
});

test("掩码：解析器按 4 字节循环掩码还原载荷，且不修改输入缓冲区", () => {
  const payload = pattern(64);
  const frame = encodeWebSocketFrame(WS_OPCODE.BINARY, payload, true);
  const snapshot = Uint8Array.from(frame);
  const { frames } = parseWebSocketFrames(frame);
  assert.deepEqual([...frames[0].payload], [...payload]);
  // rest 是输入的子视图，解析完成后输入必须保持原样。
  assert.deepEqual([...frame], [...snapshot]);
  assert.notDeepEqual([...frame.subarray(6)], [...payload], "掩码后的线上字节不应等于明文");
});
