/**
 * capability 二进制帧的 socket 读写：给 VM Worker 的 capd 连接池用。
 * 帧是固定 {@link WIRE_HEADER_BYTES} 字节头 + op/meta/body，请求一问一答。
 *
 * **底层是字节流，不是消息边界**：capd 把 header 与 body 分两次 `write_all`，但 vsock 是
 * 流式套接字，宿主侧一次 `read()` 完全可能带回"头 + 半截体"甚至两帧。所以读头时多读到的
 * 字节必须留给下一次读 —— 否则那些字节会被静默丢掉，之后要么等超时，要么把下一帧的
 * 开头当成帧头解析。
 */
import type { GuestSocket } from "../bridge.ts";
import { WIRE_HEADER_BYTES, WIRE_MAGIC } from "./wire.ts";

const HEADER_BYTES = WIRE_HEADER_BYTES;

/** 每条连接上"读多了"的尾巴（帧边界只由 header 决定，不能假设 read 的切分）。 */
const leftovers = new WeakMap<GuestSocket, Uint8Array>();

const readExactly = async (
  socket: GuestSocket,
  length: number,
  deadline: number,
): Promise<Uint8Array> => {
  const chunks: Uint8Array[] = [];
  let received = 0;
  // 先消费上一次多读到的字节。
  const carried = leftovers.get(socket);
  if (carried !== undefined) {
    leftovers.delete(socket);
    if (carried.byteLength >= length) {
      if (carried.byteLength > length) leftovers.set(socket, carried.slice(length));
      return carried.slice(0, length);
    }
    chunks.push(carried);
    received = carried.byteLength;
  }
  const reader = socket.readable.getReader();
  try {
    while (received < length) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("capability frame read timed out");
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("capability frame read timed out")), remaining);
      });
      let result: { done: boolean; value?: Uint8Array };
      try {
        result = await Promise.race([reader.read(), timeout]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
      if (result.done === true) throw new Error("capability connection closed mid-frame");
      if (result.value === undefined || result.value.byteLength === 0) continue;
      const value = result.value;
      const room = length - received;
      if (value.byteLength > room) {
        // 多读到的部分属于下一帧：复制一份留着（底层缓冲可能被复用）。
        chunks.push(value.slice(0, room));
        leftovers.set(socket, value.slice(room));
        received = length;
        break;
      }
      chunks.push(value);
      received += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  if (chunks.length === 1) return chunks[0] as Uint8Array;
  const out = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};

/** 读一条完整 response 帧（header + payload）。 */
export async function readWireFrame(socket: GuestSocket, timeoutMs: number): Promise<Uint8Array> {
  const deadline = Date.now() + timeoutMs;
  const header = await readExactly(socket, HEADER_BYTES, deadline);
  if (header[0] !== WIRE_MAGIC) throw new Error("invalid capability response frame magic");
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  const opLen = view.getUint16(8, true);
  const metaLen = view.getUint32(12, true);
  const bodyLen = view.getUint32(16, true);
  const payload = await readExactly(socket, opLen + metaLen + bodyLen, deadline);
  const out = new Uint8Array(HEADER_BYTES + payload.byteLength);
  out.set(header, 0);
  out.set(payload, HEADER_BYTES);
  return out;
}

/** 写一整帧（header + payload）。 */
export async function writeWireFrame(socket: GuestSocket, frame: Uint8Array): Promise<void> {
  const writer = socket.writable.getWriter();
  try {
    await writer.write(frame);
    await writer.ready;
  } finally {
    writer.releaseLock();
  }
}
