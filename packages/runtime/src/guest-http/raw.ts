/**
 * 上游 `fetchOver` 的 Fetch-guard 绕道层。
 *
 * 浏览器把 `Cookie` / `Origin` / `Host` 当作**禁止请求头**、把 `Set-Cookie` 当作**禁止响应头**，
 * 而 `fetchOver` 走的是 `new Request()` 取头、`new Response()` 造响应：这些头在构造器里被
 * 静默丢掉（真实 Chromium 探针确认，见 `packages/runtime/test/guest-http-raw.test.mjs`）。
 * DSH 的会话 cookie 名字绑在 `Host` 上（`dsh-auth-<sha256(authority)>`），所以客户端这条路
 * 必须从字节层绕。
 *
 * 为什么绕在 `connect` 上而不是改 `vendor/http.ts`：`GuestConnect` 是我们提供的，`ByteDuplex`
 * 的两个流在我们手里；上游文件保持逐字（升级 = 重新复制），代价只是"贴着 `fetchOver` 写 head
 * 的形状"——那里有断言，上游改了会立刻炸，不会悄悄坏。
 *
 * 两侧都不改变字节流：请求侧只把原始行插进 head 的最后一个 `\r\n\r\n` 之前；响应侧**原样
 * 透传每一块**，只在旁边解析 head（所以时序、背压、分段都不受影响）。
 */

import {
  HTTP_MAX_HEADER_BYTES,
  latin1Bytes,
  type ByteDuplex,
  type GuestConnect,
} from "./vendor/http.ts";

const CRLF = "\r\n";
const TERMINATOR = new Uint8Array([13, 10, 13, 10]);
const EMPTY = new Uint8Array(0);

/** 一份原始响应头。名一律小写；`set-cookie` 可能多条，顺序与重复都保留。 */
export interface RawHead {
  readonly status: number;
  readonly statusText: string;
  readonly headers: readonly (readonly [string, string])[];
}

export interface RawHeaderTap {
  /**
   * 直接拼进请求 head 的原始行（`Cookie` / `Origin` …）。
   *
   * 只允许 printable ASCII：值里出现 CR/LF 会直接抛错（防头注入），不会"尽量 sanitize"。
   */
  readonly requestLines?: readonly (readonly [string, string])[];
  /**
   * 从 head 里**删掉**的请求头（小写比较，行连同名字一起消失）。
   *
   * 存在的理由只有一个：`fetchOver` 的 head 硬写 `Connection: close`（`vendor/http.ts` 的
   * `head += "Connection: close\r\n\r\n"`），而 llhttp **不会**被后面追加的 `Connection:
   * keep-alive` 覆盖——`close` 是粘性的（实测 `close, keep-alive` 仍然 `should_keep_alive = 0`，
   * 服务器写完响应就 FIN）。所以要让服务器别关连接，只能把这一行从字节层删掉。
   */
  readonly dropRequestHeaders?: readonly string[];
  /** 响应头旁路。只在最终响应（跳过 1xx）上调一次，且在 body 字节出发**之前**。 */
  readonly onHead?: (head: RawHead) => void;
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.length === 0) return b;
  if (b.length === 0) return a;
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/** 字节串按 latin1 解码（头是字节串，不能按 UTF-8 解）。 */
function latin1Decode(bytes: Uint8Array): string {
  let out = "";
  for (let at = 0; at < bytes.length; at += 8192) {
    out += String.fromCharCode(...bytes.subarray(at, at + 8192));
  }
  return out;
}

function findTerminator(bytes: Uint8Array): number {
  for (let at = 0; at + 3 < bytes.length; at += 1) {
    if (bytes[at] === 13 && bytes[at + 1] === 10 && bytes[at + 2] === 13 && bytes[at + 3] === 10) {
      return at;
    }
  }
  return -1;
}

function encodeLines(lines: readonly (readonly [string, string])[]): Uint8Array {
  let text = "";
  for (const [name, value] of lines) {
    if (name === "" || /[\r\n]/u.test(name) || /[\r\n]/u.test(value)) {
      throw new Error(
        `guest-http/raw: a raw request header line has a CR/LF or an empty name: ${JSON.stringify(name)}`,
      );
    }
    text += `${name}: ${value}${CRLF}`;
  }
  return latin1Bytes(text);
}

/**
 * 把原始行插到 head 的终止符之前。
 *
 * `fetchOver` 的第一笔写不一定是"只有 head"：body 是已知长度且 ≤ 64 KiB 时，它把
 * `head + body` 拼成**一笔**写出去（`http.ts` 的 `concat(headBytes, bodyBytes)`）。所以这里
 * 找**第一个** `\r\n\r\n`（head 一定在 body 之前，body 里即使有同样的字节也不会更早），把行插在
 * 最后一个头行的 `\r\n` 之后（即终止符那对 CRLF 之前），其余字节原样保留。
 *
 * 找不到终止符就是上游换了 head 形状：报错，绝不写出一段坏 head。
 */
function injectIntoHead(chunk: Uint8Array, lines: Uint8Array, drop: readonly string[]): Uint8Array {
  const end = findTerminator(chunk);
  if (end < 0) {
    throw new Error(
      "guest-http/raw: the first request write has no CRLFCRLF terminator " +
        "(upstream fetchOver changed how it writes the request head; update raw.ts)",
    );
  }
  // `end` 是 head 里最后一条头行的 CRLF 起点：`chunk[0, end)` 正好是全部头行（不含 CRLF），
  // `chunk[end]` 起是 `CRLF CRLF [body]`。所以删行只要重排 `[0, end)`，再拼回尾部。
  const tailAt = end + CRLF.length;
  let head = chunk.subarray(0, tailAt);
  if (drop.length > 0) {
    // `head` 以最后那条头行的 CRLF 结尾：先去掉它，按行切分、过滤，再原样补回来。
    const text = latin1Decode(head);
    const kept = (text.endsWith(CRLF) ? text.slice(0, -CRLF.length) : text)
      .split(CRLF)
      .filter((line) => {
        const colon = line.indexOf(":");
        if (colon <= 0) return true;
        return !drop.includes(line.slice(0, colon).trim().toLowerCase());
      });
    // `chunk[0, end)` 不含最后那条头行的 CRLF，删行之后必须把它补回来，否则 head 与 `\r\n\r\n`
    // 之间会多出一个空行：请求正文整体后移两个字节，`content-length` 对不上，服务器直接断连接。
    head = latin1Bytes(`${kept.join(CRLF)}${CRLF}`);
  }
  const out = new Uint8Array(head.length + lines.length + (chunk.length - tailAt));
  out.set(head, 0);
  out.set(lines, head.length);
  out.set(chunk.subarray(tailAt), head.length + lines.length);
  return out;
}

function parseRawHead(bytes: Uint8Array): RawHead | null {
  const lines = latin1Decode(bytes).split(CRLF);
  const status = /^HTTP\/1\.[01] (\d{3})(?: (.*))?$/u.exec(lines[0] ?? "");
  if (status === null) return null;
  const headers: [string, string][] = [];
  for (const line of lines.slice(1)) {
    const at = line.indexOf(":");
    if (at <= 0) continue;
    headers.push([line.slice(0, at).trim().toLowerCase(), line.slice(at + 1).trim()]);
  }
  return { status: Number(status[1]), statusText: status[2] ?? "", headers };
}

/** 请求侧：第一笔写（head）里插入原始行，其余字节原样转发。 */
function tapWritable(
  target: WritableStream<Uint8Array>,
  lines: Uint8Array,
  drop: readonly string[],
): WritableStream<Uint8Array> {
  let inner: WritableStreamDefaultWriter<Uint8Array> | null = null;
  let first = true;
  return new WritableStream<Uint8Array>({
    start() {
      inner = target.getWriter();
    },
    async write(chunk) {
      const writer = inner as WritableStreamDefaultWriter<Uint8Array>;
      if (!first) {
        await writer.write(chunk);
        return;
      }
      first = false;
      await writer.write(injectIntoHead(chunk, lines, drop));
    },
    async close() {
      await inner?.close();
    },
    async abort(reason) {
      await inner?.abort(reason);
    },
  });
}

/** 响应侧：每一块原样透传，同时在旁边攒 head（不改变投递时序）。 */
function tapReadable(
  target: ReadableStream<Uint8Array>,
  onHead: (head: RawHead) => void,
): ReadableStream<Uint8Array> {
  let pending: Uint8Array = EMPTY;
  let tapped = false;
  return target.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        // 先透传：旁路解析不能给消费方增加任何延迟或缓冲。
        controller.enqueue(chunk);
        if (tapped) return;
        pending = concat(pending, chunk);
        for (;;) {
          const end = findTerminator(pending);
          if (end < 0) {
            // 头都攒到上限了还不成形：不再旁路，让 fetchOver 自己报它的错。
            if (pending.length > HTTP_MAX_HEADER_BYTES) tapped = true;
            return;
          }
          const head = parseRawHead(pending.subarray(0, end));
          pending = pending.subarray(end + TERMINATOR.length);
          if (head === null) {
            tapped = true;
            return;
          }
          // 1xx（100 Continue 之类）不是最终响应：继续等下一段头。
          if (head.status >= 100 && head.status < 200) continue;
          tapped = true;
          onHead(head);
          return;
        }
      },
    }),
  );
}

/**
 * 给一条 `GuestConnect` 套上原始头旁路。
 *
 * 两个字段都不给时原样返回（零开销），方便调用方只在需要时（DSH 的 RPC 通道）启用。
 */
export function withRawHeaders(connect: GuestConnect, tap: RawHeaderTap): GuestConnect {
  const lines =
    tap.requestLines === undefined || tap.requestLines.length === 0
      ? null
      : encodeLines(tap.requestLines);
  const onHead = tap.onHead;
  const drop = tap.dropRequestHeaders ?? [];
  if (lines === null && onHead === undefined && drop.length === 0) return connect;
  return async (port, options) => {
    const duplex = await connect(port, options);
    const tapped: ByteDuplex = {
      readable: onHead === undefined ? duplex.readable : tapReadable(duplex.readable, onHead),
      writable:
        lines === null && drop.length === 0
          ? duplex.writable
          : tapWritable(duplex.writable, lines ?? EMPTY, drop),
    };
    return tapped;
  };
}
