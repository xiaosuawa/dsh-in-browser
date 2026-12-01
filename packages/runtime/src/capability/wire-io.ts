/**
 * capability 二进制帧的 socket 读写：给 VM Worker 的 capd 连接池用。
 * 帧是固定 {@link WIRE_HEADER_BYTES} 字节头 + params/body，请求一问一答。
 *
 * **底层是字节流，不是消息边界**：capd 把 header 与 payload 分两次 `write_all`，但 vsock 是
 * 流式套接字，宿主侧一次 `read()` 完全可能带回"头 + 半截体"甚至两帧。所以读头时多读到的
 * 字节必须留给下一次读 —— 否则那些字节会被静默丢掉，之后要么等超时，要么把下一帧的
 * 开头当成帧头解析。
 *
 * 热路径上只做三件事：一条连接一个常驻 reader（不每帧 `getReader()`）、每次读只起**一个**
 * deadline 计时器（不每 chunk 一个），以及**不复制** —— 整帧落在一次 read 里时直接返回
 * 缓冲区的视图；跨 chunk 时只分配一次、直接填满整帧。
 */
import type { GuestSocket } from "../bridge.ts";
import { WIRE_HEADER_BYTES, WIRE_MAGIC } from "./wire.ts";

const HEADER_BYTES = WIRE_HEADER_BYTES;
const EMPTY = new Uint8Array(0);

/**
 * 每条**流**一条常驻 reader + 上一次读多了的尾巴（帧边界只由 header 决定）。
 *
 * 键必须是 `socket.readable` 而不是 `GuestSocket`：连接池每次借出都会**新建一个租约对象**
 * （`GuestConnectionPool.lease()` 返回 `{readable, writable, closed, reused, release, discard}`），
 * 同一个底层流在不同租约里是不同的对象。按租约对象做键会让常驻 reader 每借一次就丢一次，
 * 下一次 `getReader()` 直接抛 "…can only accept readable streams that are not yet locked…"。
 */
interface ConnectionReader {
  readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  /** 还没被帧消费掉的字节；可能是底层 chunk 的视图。 */
  leftover: Uint8Array;
}

type ReadableSide = GuestSocket["readable"];

const connections = new WeakMap<ReadableSide, ConnectionReader>();

const connectionOf = (socket: GuestSocket): ConnectionReader => {
  const existing = connections.get(socket.readable);
  if (existing !== undefined) return existing;
  const created: ConnectionReader = { reader: socket.readable.getReader(), leftover: EMPTY };
  connections.set(socket.readable, created);
  return created;
};

/**
 * 读端已经不可信（超时/断流/坏帧）时丢掉常驻 reader。
 *
 * 不这样做的话，超时后仍在飞的那次 `read()` 会把下一帧的字节写进一个没人再看的
 * `leftover`，下一个使用者拿到的就是错位的帧。
 *
 * `cancel()` 让在飞的 `read()` 立刻以 done 收尾；随后**必须** `releaseLock()`，否则这条流
 * 永远处于 locked 状态，池子把它再借出去时连 `getReader()` 都做不到。
 */
const discard = (socket: GuestSocket, connection: ConnectionReader): void => {
  connections.delete(socket.readable);
  void (async () => {
    try {
      await connection.reader.cancel();
    } catch {
      // 已经出错/已关闭：cancel 失败不影响后面的 release。
    }
    try {
      connection.reader.releaseLock();
    } catch {
      // 仍有未结算的 read()：下一个使用者读到的会是"连接已关闭"这条诚实错误。
    }
  })();
};

const concat = (left: Uint8Array, right: Uint8Array): Uint8Array => {
  const out = new Uint8Array(left.byteLength + right.byteLength);
  out.set(left, 0);
  out.set(right, left.byteLength);
  return out;
};

/** 把 leftover 填到至少 `HEADER_BYTES` 字节；对端干净关闭时报错（半帧比没帧更糟）。 */
const fillHeader = async (connection: ConnectionReader): Promise<void> => {
  while (connection.leftover.byteLength < HEADER_BYTES) {
    const { done, value } = await connection.reader.read();
    if (done === true) {
      throw new Error(
        connection.leftover.byteLength === 0
          ? "capability connection closed before a frame"
          : "capability connection closed mid-frame",
      );
    }
    if (value === undefined || value.byteLength === 0) continue;
    connection.leftover =
      connection.leftover.byteLength === 0 ? value : concat(connection.leftover, value);
  }
};

/** 读一条完整 response 帧（header + payload）。返回的可能是底层缓冲区的视图。 */
const readFrame = async (connection: ConnectionReader): Promise<Uint8Array> => {
  await fillHeader(connection);
  const buffered = connection.leftover;
  if (buffered[0] !== WIRE_MAGIC) {
    throw new Error("invalid capability response frame magic");
  }
  const view = new DataView(buffered.buffer, buffered.byteOffset, HEADER_BYTES);
  const total = HEADER_BYTES + view.getUint32(16, true) + view.getUint32(20, true);
  if (buffered.byteLength >= total) {
    // 整帧已经在缓冲区里：零拷贝切成两段（帧 + 下一帧的开头）。
    connection.leftover = buffered.subarray(total);
    return buffered.subarray(0, total);
  }
  // 跨 chunk：只分配一次，按顺序把已缓冲的部分与后续 chunk 填进去。
  const frame = new Uint8Array(total);
  frame.set(buffered.subarray(0, HEADER_BYTES), 0);
  let offset = HEADER_BYTES;
  const pending = buffered.subarray(HEADER_BYTES);
  if (pending.byteLength > 0) {
    const take = Math.min(pending.byteLength, total - offset);
    frame.set(pending.subarray(0, take), offset);
    offset += take;
    connection.leftover = take < pending.byteLength ? pending.subarray(take) : EMPTY;
  } else {
    connection.leftover = EMPTY;
  }
  while (offset < total) {
    const { done, value } = await connection.reader.read();
    if (done === true) throw new Error("capability connection closed mid-frame");
    if (value === undefined || value.byteLength === 0) continue;
    const take = Math.min(value.byteLength, total - offset);
    frame.set(value.subarray(0, take), offset);
    offset += take;
    connection.leftover = take < value.byteLength ? value.subarray(take) : EMPTY;
  }
  return frame;
};

/** 读一条完整 response 帧（header + payload）；超时/断流/坏帧都会让这条连接的 reader 作废。 */
export async function readWireFrame(socket: GuestSocket, timeoutMs: number): Promise<Uint8Array> {
  const connection = connectionOf(socket);
  let timer: ReturnType<typeof setTimeout> | undefined;
  // 整个读取共用一个 deadline（不是每个 chunk 一个计时器）。
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("capability frame read timed out")), timeoutMs);
  });
  try {
    return await Promise.race([readFrame(connection), deadline]);
  } catch (error) {
    discard(socket, connection);
    throw error;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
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
