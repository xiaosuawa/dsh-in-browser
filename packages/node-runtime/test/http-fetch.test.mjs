/**
 * `installHttpFetchFallback`：没有 wisp 时把 `http(s).request` 接到宿主 fetch；
 * 有 external transport 时保持原实现；请求体缓冲到 `end()`，响应合成 `IncomingMessage`。
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import test from "node:test";

import { installHttpFetchFallback } from "../src/net/http-fetch.ts";
import {
  createNetworkRouter,
  installNetworkRouter,
  uninstallNetworkRouter,
} from "../src/net/router.ts";

const encoder = new TextEncoder();

const transport = {
  async connect() {
    throw new Error("not used in this test");
  },
  async resolve(name) {
    return [name];
  },
  close() {},
};

function responseWith(bodyText) {
  return {
    status: 201,
    statusText: "Created",
    headers: {
      forEach(callback) {
        callback("1", "x-test");
        callback("a=1", "set-cookie");
      },
    },
    body: {
      getReader() {
        let sent = false;
        return {
          async read() {
            if (sent) return { done: true };
            sent = true;
            return { done: false, value: encoder.encode(bodyText) };
          },
        };
      },
    },
  };
}

function makeModules() {
  const httpModule = {
    request() {
      return { sentinel: "native-http" };
    },
    get() {
      return { sentinel: "native-http" };
    },
  };
  const httpsModule = {
    request() {
      return { sentinel: "native-https" };
    },
    get() {
      return { sentinel: "native-https" };
    },
  };
  const requireFn = (id) => {
    if (id === "http") return httpModule;
    if (id === "https") return httpsModule;
    if (id === "events") return EventEmitter;
    if (id === "stream") return { Readable };
    throw new Error(`unexpected module ${id}`);
  };
  return { httpModule, httpsModule, requireFn };
}

function collect(stream) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    stream.on("data", (chunk) => chunks.push(chunk));
    stream.on("end", () => resolve(Buffer.concat(chunks.map((c) => Buffer.from(c))).toString()));
    stream.on("error", reject);
  });
}

test("没有 wisp 时 https.request 走宿主 fetch，并合成 status/headers/body", async (t) => {
  t.after(() => uninstallNetworkRouter());
  uninstallNetworkRouter();
  const { httpsModule, requireFn } = makeModules();
  const calls = [];
  assert.equal(
    installHttpFetchFallback({
      require: requireFn,
      fetch: async (url, init) => {
        calls.push([url, init]);
        return responseWith("hello");
      },
    }),
    true,
  );

  const request = httpsModule.request({
    hostname: "api.example.test",
    port: 8443,
    path: "/v1/chat",
    method: "POST",
    headers: { authorization: "Bearer x" },
  });
  request.write("body-");
  request.end("part");
  const response = await new Promise((resolve, reject) => {
    request.on("response", resolve);
    request.on("error", reject);
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "https://api.example.test:8443/v1/chat");
  assert.equal(calls[0][1].method, "POST");
  assert.equal(calls[0][1].headers.authorization, "Bearer x");
  assert.equal(new TextDecoder().decode(calls[0][1].body), "body-part");
  assert.equal(response.statusCode, 201);
  assert.equal(response.statusMessage, "Created");
  assert.equal(response.headers["x-test"], "1");
  assert.deepEqual(response.headers["set-cookie"], ["a=1"]);
  assert.equal(await collect(response), "hello");
});

test("有 external transport 时保持原生实现", async (t) => {
  t.after(() => uninstallNetworkRouter());
  installNetworkRouter(createNetworkRouter({ guest: transport, external: transport }));
  const { httpModule, requireFn } = makeModules();
  let fetchCalls = 0;
  installHttpFetchFallback({
    require: requireFn,
    fetch: async () => {
      fetchCalls += 1;
      return responseWith("nope");
    },
  });
  const request = httpModule.request({ hostname: "api.example.test", path: "/x" });
  assert.deepEqual(request, { sentinel: "native-http" });
  assert.equal(fetchCalls, 0);
});

test("allGuest（wisp / tailnet）时保持原生实现：出网由 guest 内核负责", async (t) => {
  t.after(() => uninstallNetworkRouter());
  installNetworkRouter(createNetworkRouter({ guest: transport, allGuest: true }));
  const { httpsModule, requireFn } = makeModules();
  let fetchCalls = 0;
  installHttpFetchFallback({
    require: requireFn,
    fetch: async () => {
      fetchCalls += 1;
      return responseWith("nope");
    },
  });
  // pnpm 这类客户端用的是 https.request：tailnet 路径下必须走 capd 桥，不能落到浏览器。
  const request = httpsModule.request({ hostname: "registry.npmmirror.com", path: "/lodash" });
  assert.deepEqual(request, { sentinel: "native-https" });
  assert.equal(fetchCalls, 0, "allGuest 下不许用浏览器回退");
});

test("loopback 目标保持原生实现（guest 真路径）", async (t) => {
  t.after(() => uninstallNetworkRouter());
  uninstallNetworkRouter();
  const { httpModule, requireFn } = makeModules();
  let fetchCalls = 0;
  installHttpFetchFallback({
    require: requireFn,
    fetch: async () => {
      fetchCalls += 1;
      return responseWith("nope");
    },
  });
  const request = httpModule.request({ hostname: "127.0.0.1", port: 3000, path: "/" });
  assert.deepEqual(request, { sentinel: "native-http" });
  assert.equal(fetchCalls, 0);
});

test("在途回退请求占活动计数：响应体读空后释放（短命 CLI 不能提前退出）", async (t) => {
  t.after(() => uninstallNetworkRouter());
  uninstallNetworkRouter();
  const { httpsModule, requireFn } = makeModules();
  let active = 0;
  const activity = {
    ref() {
      active += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        active -= 1;
      };
    },
  };
  let deliver;
  const pending = new Promise((resolve) => {
    deliver = resolve;
  });
  installHttpFetchFallback({ require: requireFn, fetch: () => pending, activity });
  const request = httpsModule.request({ hostname: "registry.example.test", path: "/pkg" });
  request.end();
  // `end()` 里同步进入 dispatch：请求在宿主 fetch 上还挂着，此时进程绝不能看起来"空闲"。
  assert.equal(active, 1, "请求发出后必须占住事件循环");
  const responsePromise = new Promise((resolve, reject) => {
    request.on("response", resolve);
    request.on("error", reject);
  });
  deliver(responseWith("hello"));
  const response = await responsePromise;
  // 响应头到了但 body 还没读：真 Node 的 socket 也没关，计数必须继续占着。
  assert.equal(active, 1, "响应体未读完前仍要占住");
  assert.equal(await collect(response), "hello");
  assert.equal(active, 0, "响应体读空后释放");
});

test("回退请求 abort 立即释放活动计数（不把进程吊住）", async (t) => {
  t.after(() => uninstallNetworkRouter());
  uninstallNetworkRouter();
  const { httpsModule, requireFn } = makeModules();
  let active = 0;
  const activity = {
    ref() {
      active += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        active -= 1;
      };
    },
  };
  installHttpFetchFallback({ require: requireFn, fetch: () => new Promise(() => {}), activity });
  const request = httpsModule.request({ hostname: "hang.example.test", path: "/x" });
  request.end();
  assert.equal(active, 1);
  request.destroy();
  assert.equal(active, 0, "abort 后必须立即释放");
});

test("宿主 fetch 失败时抛出可区分的 ERR_FETCH_FALLBACK", async (t) => {
  t.after(() => uninstallNetworkRouter());
  uninstallNetworkRouter();
  const { httpsModule, requireFn } = makeModules();
  installHttpFetchFallback({
    require: requireFn,
    fetch: async () => {
      throw new TypeError("Failed to fetch");
    },
  });
  const request = httpsModule.request({ hostname: "cors.example.test", path: "/x" });
  request.end();
  await assert.rejects(
    () =>
      new Promise((resolve, reject) => {
        request.on("response", resolve);
        request.on("error", reject);
      }),
    (error) => error.code === "ERR_FETCH_FALLBACK" && /CORS/u.test(error.message),
  );
});

test("浏览器把 3xx 变成 opaque redirect 时，回退层按 follow 再发一次拿到真 body", async (t) => {
  t.after(() => uninstallNetworkRouter());
  uninstallNetworkRouter();
  const { httpsModule, requireFn } = makeModules();
  const redirects = [];
  installHttpFetchFallback({
    require: requireFn,
    fetch: async (_url, init) => {
      redirects.push(init.redirect);
      if (init.redirect === "manual") {
        // Chromium：cross-origin 3xx 的 manual 语义就是 status 0 / 无头 / 无 body。
        return {
          status: 0,
          statusText: "",
          type: "opaqueredirect",
          headers: { forEach() {} },
          body: null,
        };
      }
      return responseWith("tarball");
    },
  });
  const request = httpsModule.request({ hostname: "registry.example.test", path: "/pkg.tgz" });
  request.end();
  const response = await new Promise((resolve, reject) => {
    request.on("response", resolve);
    request.on("error", reject);
  });
  assert.deepEqual(redirects, ["manual", "follow"]);
  assert.equal(response.statusCode, 201);
  assert.equal(await collect(response), "tarball");
});

test("opaque 响应（无 CORS）不能伪装成空 200", async (t) => {
  t.after(() => uninstallNetworkRouter());
  uninstallNetworkRouter();
  const { httpsModule, requireFn } = makeModules();
  installHttpFetchFallback({
    require: requireFn,
    fetch: async () => ({
      status: 0,
      statusText: "",
      type: "opaque",
      headers: { forEach() {} },
      body: null,
    }),
  });
  const request = httpsModule.request({ hostname: "cdn.example.test", path: "/pkg.tgz" });
  request.end();
  await assert.rejects(
    () =>
      new Promise((resolve, reject) => {
        request.on("response", resolve);
        request.on("error", reject);
      }),
    (error) => error.code === "ERR_FETCH_FALLBACK" && /opaque/u.test(error.message),
  );
});

test("enabled:false：不安装回退，模块保持原生实现（彻底无网络）", async (t) => {
  t.after(() => uninstallNetworkRouter());
  uninstallNetworkRouter();
  const { httpModule, requireFn } = makeModules();
  let fetchCalls = 0;
  assert.equal(
    installHttpFetchFallback({
      require: requireFn,
      enabled: false,
      fetch: async () => {
        fetchCalls += 1;
        return responseWith("nope");
      },
    }),
    false,
  );
  const request = httpModule.request({ hostname: "example.test", path: "/x" });
  assert.deepEqual(request, { sentinel: "native-http" });
  assert.equal(fetchCalls, 0);
});
