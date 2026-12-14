/**
 * guest TCP 数据面：**一个 socket 一条 AF_VSOCK 连接**。
 *
 * 这里没有任何帧格式、流表或信用窗口：一条 vsock 连接就是一个 socket，读到的 EOF 就是
 * 内核的 FIN，`reset()` 就是 RST。多路复用由 vsock 自己做（每条连接自带缓冲与流控），
 * 所以历史上那套"自己在一根管子上做多路复用"的代码（`net/mux.ts`、`capd/src/mux.rs`）
 * 连同它的 credit/顺序/生命周期问题一起没了。
 *
 * 对 guest 的两条通道（capd `--net-port`，同一份 6 字节头）：
 *
 * - 出站：宿主 `vsock.connect(netPort)` 之后写 `u16be port | 4 字节 IPv4`，capd 连上
 *   guest 的 TCP 后回一个状态字节，随后双向裸字节。
 * - 入站：capd 每 accept 一条 TCP，就连宿主 CID 2 的 {@link NET_ACCEPT_PORT} 并写
 *   `u16be localPort | u16be peerPort | 4 字节 IPv4`；宿主按 `localPort` 把连接交给
 *   注册过这个端口的运行时。
 *
 * 运行时（`node-runtime`）拿到的是**每条连接一个 MessagePort**，多路复用由浏览器自己的
 * 端口对象承担；这里只负责搬字节和一次 pull/write 的流水线控制。
 */

/** `VsockConnection` 的最小面（unkernel 的 `vm.vsock` 给的就是它）。 */
export interface GuestConnection {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array | string>;
  /** 优雅关闭：写出去的数据仍然会送达，然后对端看到 EOF。 */
  close(): void;
  /** 立刻重置（RST）。 */
  reset(): void;
}

/** `vm.vsock` 的最小面。 */
export interface GuestVsock {
  connect(port: number, options?: { timeout?: number }): Promise<GuestConnection>;
  listen(port: number, onConnection?: (connection: GuestConnection) => void): { close(): void };
}

/**
 * 入站连接交给宿主的 vsock 端口。
 *
 * 与 `--net-port`（1019）分开：一个是宿主主动连 capd，一个是 capd 主动连宿主，方向相反，
 * 用两个端口读代码时不会混。
 *
 * **不能选 1018–1022/1024**：那几个是 unkernel 自己在宿主侧监听的端口（VK 1018、GL 1019、
 * CMD 1020、WASI_EXEC 1021、TTY 1022、VA 1024），`vsock.listen` 会直接报
 * "vsock port N is already listening"。
 */
export const NET_ACCEPT_PORT = 1011;

/** 出站建连超时（capd 自己还有 10 s 的 TCP connect 超时）。 */
const CONNECT_TIMEOUT_MS = 10_000;

/** 建连失败的错误码：与 Node 的 `net` 错误同形，调用方可以直接透传。 */
export class GuestNetError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "GuestNetError";
    this.code = code;
  }
}

/** capd 回的状态字节。 */
const STATUS_OK = 0;
const STATUS_REFUSED = 1;
const STATUS_UNREACHABLE = 2;

const statusError = (status: number): GuestNetError => {
  switch (status) {
    case STATUS_REFUSED:
      return new GuestNetError("ECONNREFUSED", "the guest refused the connection");
    case STATUS_UNREACHABLE:
      return new GuestNetError(
        "EHOSTUNREACH",
        "the guest could not reach the target (unreachable or timed out)",
      );
    default:
      return new GuestNetError("EIO", `the guest data plane returned status ${String(status)}`);
  }
};

const header = (port: number, address: readonly number[]): Uint8Array => {
  const bytes = new Uint8Array(6);
  bytes[0] = (port >>> 8) & 0xff;
  bytes[1] = port & 0xff;
  bytes.set(address.slice(0, 4), 2);
  return bytes;
};

/** 把 `127.0.0.1` 解析成四个字节；不认识的地址一律报错（IPv6 不在链路里）。 */
const loopback = (host: string): number[] => {
  if (host === "localhost" || host === "127.0.0.1") return [127, 0, 0, 1];
  const parts = host.split(".");
  if (parts.length !== 4) {
    throw new GuestNetError(
      "EINVAL",
      `the guest data plane only accepts IPv4 literals, not ${host}`,
    );
  }
  const octets = parts.map((part) => Number(part));
  if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) {
    throw new GuestNetError("EINVAL", `not an IPv4 address: ${host}`);
  }
  return octets;
};

const writeAll = async (
  writer: WritableStreamDefaultWriter<Uint8Array | string>,
  bytes: Uint8Array,
): Promise<void> => {
  await writer.write(bytes);
};

/**
 * 从连接开头消费 `count` 字节，返回消费掉的内容和"接回去"的连接。
 *
 * 一次 `read()` 常常把头和正文一起带回来，多读的字节必须接回可读流，否则正文会丢。
 */
async function consumeHeader(
  connection: GuestConnection,
  count: number,
): Promise<{ bytes: Uint8Array; rest: GuestConnection }> {
  const reader = connection.readable.getReader();
  let buffered = new Uint8Array(0);
  while (buffered.byteLength < count) {
    const { done, value } = await reader.read();
    if (done) {
      connection.reset();
      throw new GuestNetError("ECONNRESET", "the guest closed the connection during its header");
    }
    if (value === undefined || value.byteLength === 0) continue;
    const merged = new Uint8Array(buffered.byteLength + value.byteLength);
    merged.set(buffered);
    merged.set(value, buffered.byteLength);
    buffered = merged;
  }
  const bytes = buffered.slice(0, count);
  const leftover = buffered.slice(count);
  const readable = new ReadableStream<Uint8Array>({
    start(controller) {
      if (leftover.byteLength > 0) controller.enqueue(leftover);
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          return;
        }
        if (value !== undefined && value.byteLength > 0) controller.enqueue(value);
      } catch (error) {
        controller.error(error);
      }
    },
    cancel(reason) {
      void reader.cancel(reason).catch(() => {});
      connection.reset();
    },
  });
  return {
    bytes,
    rest: {
      readable,
      writable: connection.writable,
      close: () => connection.close(),
      reset: () => connection.reset(),
    },
  };
}

/**
 * 打开一条到 guest `host:port` 的连接。
 *
 * 返回的连接已经把 6 字节头和状态字节消费掉了：`readable` 从响应正文的第一个字节开始。
 */
export async function openGuestConnection(
  vsock: GuestVsock,
  netPort: number,
  host: string,
  port: number,
  options: { signal?: AbortSignal } = {},
): Promise<GuestConnection> {
  if (netPort <= 0) {
    throw new GuestNetError(
      "ENODEV",
      "the launcher reported no netPort: capd must start with --net-port",
    );
  }
  const address = loopback(host);
  const connection = await vsock.connect(netPort, { timeout: CONNECT_TIMEOUT_MS });
  if (options.signal?.aborted === true) {
    connection.reset();
    throw new GuestNetError("ABORT_ERR", "the connection attempt was aborted");
  }
  const writer = connection.writable.getWriter();
  try {
    await writeAll(writer, header(port, address));
  } catch (error) {
    connection.reset();
    throw new GuestNetError("ECONNRESET", `cannot reach the guest data plane: ${String(error)}`);
  } finally {
    writer.releaseLock();
  }

  // 状态字节之后可能已经跟着响应正文：consumeHeader 会把多读到的字节接回去。
  const { bytes, rest } = await consumeHeader(connection, 1);
  const status = bytes[0] ?? 0;
  if (status !== STATUS_OK) {
    rest.reset();
    throw statusError(status);
  }
  return rest;
}

/** 入站连接的头：`localPort`（guest 侧被连的端口）+ 对端四元组。 */
export interface GuestAcceptHeader {
  readonly localPort: number;
  readonly peerPort: number;
  /** 对端 IPv4 的四个字节（IPv6 不在这套链路里）。 */
  readonly peerAddress: readonly number[];
  /** 头已经消费掉的连接，正文从第一个字节开始。 */
  readonly connection: GuestConnection;
}

/** 消费入站连接的 8 字节头。 */
export async function readAcceptHeader(connection: GuestConnection): Promise<GuestAcceptHeader> {
  const { bytes, rest } = await consumeHeader(connection, 8);
  return {
    localPort: ((bytes[0] ?? 0) << 8) | (bytes[1] ?? 0),
    peerPort: ((bytes[2] ?? 0) << 8) | (bytes[3] ?? 0),
    peerAddress: [bytes[4] ?? 0, bytes[5] ?? 0, bytes[6] ?? 0, bytes[7] ?? 0],
    connection: rest,
  };
}

/** 连接端口上的线上类型与 Node 运行时共用一份（`node-runtime/src/net/guest-wire.ts`）。 */
import type { GuestPortIn, GuestPortOut } from "@dshweb/node-runtime/net/guest-wire";

export type { GuestPortIn, GuestPortOut };

/**
 * 把一条 vsock 连接接到一个 MessagePort 上（运行时那一侧自己造 Duplex）。
 *
 * 流水线是**拉驱动**的：运行时要数据就发 `pull`，这里读一块就发 `data`（同一时刻最多一块
 * 在飞）。反方向每次 `write` 写进 vsock 之后回 `written`，运行时的 `_write` 回调等到它 ——
 * 这样两端都不会无界排队，也就不需要信用窗口。
 */
export function bridgeConnection(connection: GuestConnection, port: MessagePort): void {
  let closed = false;
  const reader = connection.readable.getReader();
  const writer = connection.writable.getWriter();
  let reading = false;
  let writes: Promise<void> = Promise.resolve();

  const shutdown = (): void => {
    if (closed) return;
    closed = true;
    port.onmessage = null;
    try {
      port.close();
    } catch {
      // 已经关了。
    }
    void reader.cancel().catch(() => {});
    void writer.close().catch(() => {});
  };

  const send = (message: GuestPortOut, transfer?: ArrayBuffer[]): void => {
    if (closed) return;
    try {
      port.postMessage(message, transfer ?? []);
    } catch {
      shutdown();
    }
  };

  const pull = async (): Promise<void> => {
    if (reading || closed) return;
    reading = true;
    try {
      const { done, value } = await reader.read();
      if (done) {
        send({ k: "done" });
        shutdown();
        return;
      }
      if (value !== undefined && value.byteLength > 0) {
        const bytes = value.slice();
        send({ k: "data", bytes: bytes.buffer as ArrayBuffer }, [bytes.buffer as ArrayBuffer]);
      }
    } catch (error) {
      send({ k: "error", message: error instanceof Error ? error.message : String(error) });
      shutdown();
    } finally {
      reading = false;
    }
  };

  port.onmessage = (event: MessageEvent<GuestPortIn>): void => {
    const message = event.data;
    if (closed) return;
    switch (message.k) {
      case "pull":
        void pull();
        return;
      case "write":
        writes = writes.then(async () => {
          if (closed) return;
          try {
            await writer.write(new Uint8Array(message.bytes));
            send({ k: "written" });
          } catch {
            shutdown();
          }
        });
        return;
      case "end":
        writes = writes.then(async () => {
          if (closed) return;
          try {
            await writer.close();
            send({ k: "written" });
          } catch {
            shutdown();
          }
        });
        return;
      case "close":
        shutdown();
        connection.close();
        return;
    }
  };
}
