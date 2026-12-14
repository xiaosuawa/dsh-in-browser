/**
 * `guest-http/raw.ts`：绕过 Fetch guard 的原始头层。
 *
 * 钉住的是"我们在 `connect` 上补的那两段字节工程"：
 *
 *   - 请求侧：`Cookie` / `Origin` 这些禁止请求头必须出现在 head 里（`new Request()` 会丢，
 *     真实 Chromium 探针确认过），且 head 的形状（一次写、`\r\n\r\n` 结尾）不能猜错；
 *   - 响应侧：`Set-Cookie` 必须能旁路拿到（`new Response()` 会丢），而 body 字节一个都不能
 *     延迟或改动；
 *   - 1xx 跳过、head 跨块、无 tap 时零开销、CR/LF 头注入拒绝。
 *
 * 跑法：node_modules/.bin/node --test packages/runtime/test/guest-http-raw.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";

import { withRawHeaders } from "../src/guest-http/raw.ts";
import { fetchOver } from "../src/guest-http/vendor/http.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();

function concat(chunks) {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

/** 假 guest：`parts` 依次写进响应流；返回 `connect` 与发出去的请求字节。 */
function fakeGuest(parts) {
  const written = [];
  const connect = async () => {
    const readable = new ReadableStream({
      start(controller) {
        for (const part of parts) controller.enqueue(enc.encode(part));
        controller.close();
      },
    });
    const writable = new WritableStream({
      write(chunk) {
        written.push(new Uint8Array(chunk));
      },
    });
    return { readable, writable };
  };
  return {
    connect,
    written,
    request: () => dec.decode(concat(written)),
  };
}

const URL_ = "http://127.0.0.1:32857/api/session/list";

test("请求侧补 Cookie/Origin，响应侧拿到 Set-Cookie，body 原样", async () => {
  const guest = fakeGuest([
    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n" +
      "Set-Cookie: dsh-auth-abc=xyz; Path=/\r\nSet-Cookie: other=1\r\n" +
      "Content-Length: 2\r\n\r\n{}",
  ]);
  const heads = [];
  const response = await fetchOver(
    withRawHeaders(guest.connect, {
      requestLines: [
        ["Cookie", "dsh-auth-abc=xyz"],
        ["Origin", "http://127.0.0.1:32857"],
      ],
      onHead: (head) => heads.push(head),
    }),
    URL_,
    { method: "POST", headers: { "content-type": "application/json" }, body: enc.encode("{}") },
  );

  assert.equal(response.status, 200);
  assert.equal(await response.text(), "{}");

  const request = guest.request();
  assert.match(request, /^POST \/api\/session\/list HTTP\/1\.1\r\n/u);
  // Host 由 URL 决定（`Host` 是禁止请求头，`fetchOver` 拿不到 init 里的它）。
  assert.match(request, /\r\nHost: 127\.0\.0\.1:32857\r\n/u);
  assert.match(request, /\r\nCookie: dsh-auth-abc=xyz\r\n/u);
  assert.match(request, /\r\nOrigin: http:\/\/127\.0\.0\.1:32857\r\n/u);
  // 一次连接：`Connection: close` 必须是 fetchOver 自己加的。
  assert.match(request, /\r\nConnection: close\r\n/u);
  // body 是已知长度且很小：fetchOver 把 head+body 拼成一笔写，所以"空行之后"紧接着就是 body。
  assert.match(request, /\r\nOrigin: http:\/\/127\.0\.0\.1:32857\r\n\r\n\{\}$/u);

  assert.equal(heads.length, 1);
  assert.equal(heads[0].status, 200);
  assert.equal(heads[0].statusText, "OK");
  assert.deepEqual(
    heads[0].headers.filter(([name]) => name === "set-cookie"),
    [
      ["set-cookie", "dsh-auth-abc=xyz; Path=/"],
      ["set-cookie", "other=1"],
    ],
    "两条 set-cookie 都要保留（顺序与重复）",
  );
});

test("响应头跨块也能旁路到", async () => {
  const guest = fakeGuest([
    "HTTP/1.1 200 OK\r\nSet-Co",
    "okie: a=b\r\nContent-Length: 2\r\n\r\nhi",
  ]);
  const heads = [];
  const response = await fetchOver(
    withRawHeaders(guest.connect, { onHead: (head) => heads.push(head) }),
    URL_,
    {},
  );
  assert.equal(await response.text(), "hi");
  assert.deepEqual(
    heads[0].headers.filter(([name]) => name === "set-cookie"),
    [["set-cookie", "a=b"]],
  );
});

test("1xx 不算最终响应：只报 200 那一份", async () => {
  const guest = fakeGuest([
    "HTTP/1.1 100 Continue\r\n\r\n",
    "HTTP/1.1 201 Created\r\nContent-Length: 2\r\n\r\nok",
  ]);
  const heads = [];
  const response = await fetchOver(
    withRawHeaders(guest.connect, { onHead: (head) => heads.push(head) }),
    URL_,
    { method: "POST", body: enc.encode("{}") },
  );
  assert.equal(response.status, 201);
  assert.equal(await response.text(), "ok");
  assert.equal(heads.length, 1, "100 Continue 不该被当成响应头");
  assert.equal(heads[0].status, 201);
});

test("两个字段都不给：原样返回同一个 connect（零开销）", () => {
  const guest = fakeGuest(["HTTP/1.1 204 No Content\r\n\r\n"]);
  assert.equal(withRawHeaders(guest.connect, {}), guest.connect);
  assert.equal(
    withRawHeaders(guest.connect, { requestLines: [], onHead: undefined }),
    guest.connect,
  );
});

test("请求头行里出现 CR/LF 直接拒绝（不 sanitize）", () => {
  const guest = fakeGuest(["HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n"]);
  assert.throws(
    () => withRawHeaders(guest.connect, { requestLines: [["Cookie", "a=b\r\nX-Evil: 1"]] }),
    /CR\/LF/u,
  );
  assert.throws(
    () => withRawHeaders(guest.connect, { requestLines: [["", "v"]] }),
    /CR\/LF or an empty name/u,
  );
});

test("body 分块上传时只在第一笔写里动手", async () => {
  // 这个 fake 必须等整段 chunked body 到齐才回答：`fetchOver` 一旦把响应读完就会收掉连接，
  // 早回答的服务器会让上传提前中止（那是它对"服务器早退"的正确处理，不是我们要测的东西）。
  const chunks = [];
  const request = () => dec.decode(concat(chunks));
  let respond = () => {};
  const ready = new Promise((resolve) => {
    respond = resolve;
  });
  const connect = async () => {
    const readable = new ReadableStream({
      start(controller) {
        void ready.then(() => {
          controller.enqueue(enc.encode("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok"));
          controller.close();
        });
      },
    });
    const writable = new WritableStream({
      write(chunk) {
        chunks.push(new Uint8Array(chunk));
        if (request().endsWith("0\r\n\r\n")) respond();
      },
    });
    return { readable, writable };
  };
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(enc.encode("ab"));
      controller.enqueue(enc.encode("cd"));
      controller.close();
    },
  });
  const response = await fetchOver(
    withRawHeaders(connect, { requestLines: [["Cookie", "c=1"]] }),
    URL_,
    { method: "POST", body, duplex: "half" },
  );
  assert.equal(await response.text(), "ok");

  const sent = request();
  assert.match(sent, /Transfer-Encoding: chunked\r\n/u);
  assert.match(sent, /\r\nCookie: c=1\r\n/u, "注入的行必须落在 head 末尾");
  assert.equal(
    (sent.match(/Cookie: c=1/gu) ?? []).length,
    1,
    "注入只能发生一次（body 那几笔不能重复注入）",
  );
  // 流式 body 走 chunked 分帧，两块各自的字节都在。
  assert.match(sent, /\r\n2\r\nab\r\n/u);
  assert.match(sent, /\r\n2\r\ncd\r\n/u);
  assert.ok(sent.endsWith("0\r\n\r\n"), "chunked 结束符必须还在");
});

test("dropRequestHeaders 删掉 Connection: close，且 head 与正文之间不多出空行", async () => {
  const guest = fakeGuest(["HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}"]);
  await fetchOver(
    withRawHeaders(guest.connect, {
      dropRequestHeaders: ["connection"],
      requestLines: [["Connection", "keep-alive"]],
    }),
    URL_,
    { method: "POST", headers: { "content-type": "application/json" }, body: enc.encode("{}") },
  );

  const request = guest.request();
  assert.doesNotMatch(request, /connection:\s*close/iu, "Connection: close 必须被删掉");
  assert.match(request, /Connection: keep-alive\r\n/u, "替换成显式的 keep-alive");
  // 关键：head 之后必须**恰好**是 `\r\n{}`——多一个 CRLF 会让正文整体后移两字节，
  // content-length 对不上，服务器会直接断连接（真实 POST /api/** 的 502 就是这么来的）。
  assert.ok(
    request.endsWith("\r\n\r\n{}"),
    `head 与正文之间只应有一个空行，实际结尾：${JSON.stringify(request.slice(-24))}`,
  );
});
