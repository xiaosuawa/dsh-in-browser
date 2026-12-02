/**
 * `capd-control.ts`（capability 通道 → `CapdControlPlane`）的接线单测。
 *
 * 这里验的是控制面的帧形状/错误契约：任何一端改 shape，这组用例先红。数据面在
 * `net-capd.test.mjs`（mux，见 `net-capd-mock.mjs`）。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createCapdCapabilityControl } from "../src/net/capd-control.ts";
import { createMockCapdBridge } from "./net-capd-mock.mjs";

/** 把 mock capd 的控制面包成 capability 客户端（fetch + sync）。 */
function createMockCapabilityClient(bridge) {
  const calls = { request: [], sync: [] };
  return {
    calls,
    async request(op, params = {}) {
      calls.request.push({ op, params });
      const response = await bridge.control.request({
        method: "POST",
        path: `/${op}`,
        body: params,
      });
      // v3：失败是 throw（带 code），成功是 `{value, body}`（没有状态码/头）。
      if (response.status >= 400 || (response.headers?.["x-dsh-cap-error"] ?? "") !== "") {
        throw Object.assign(new Error(response.body?.message ?? "request failed"), {
          code: response.body?.code ?? "EIO",
        });
      }
      return { value: response.body, body: new Uint8Array(0) };
    },
    sync(method, params = {}) {
      calls.sync.push({ method, params });
      const response = bridge.control.requestSync({
        method: "POST",
        path: `/${method}`,
        body: params,
        query: {},
      });
      if (response.status >= 400 || (response.headers?.["x-dsh-cap-error"] ?? "") !== "") {
        throw Object.assign(new Error(response.body?.message ?? "sync failed"), {
          code: response.body?.code ?? "EIO",
        });
      }
      return { value: response.body };
    },
  };
}

test("capd-control：/dns-resolve 走异步 capability 请求，capd 的 errno 原样上抛", async () => {
  const bridge = createMockCapdBridge();
  const client = createMockCapabilityClient(bridge);
  const control = createCapdCapabilityControl(client);
  try {
    const reply = await control.request({
      method: "POST",
      path: "/dns-resolve",
      body: { host: "example.com" },
    });
    assert.equal(reply.status, 200);
    assert.deepEqual(reply.body, { addresses: ["198.18.0.7"] });
    assert.equal(client.calls.request[0].op, "dns-resolve");
    assert.deepEqual(client.calls.request[0].params, { host: "example.com" });

    // capd 的 errno 必须变成带 code 的异常（capd-transport 再映射一次）。
    bridge.dnsError = { code: "ENOTFOUND", message: "no such host" };
    await assert.rejects(
      () =>
        control.request({
          method: "POST",
          path: "/dns-resolve",
          body: { host: "missing.test" },
        }),
      (error) => {
        assert.equal(error.code, "ENOTFOUND");
        assert.match(error.message, /no such host/u);
        return true;
      },
    );
  } finally {
    bridge.close();
  }
});

test("capd-control：/tcp-listen 走同步 lane（引用交给 sync，不吞真实端口/错误）", () => {
  const bridge = createMockCapdBridge();
  const client = createMockCapabilityClient(bridge);
  const control = createCapdCapabilityControl(client);
  try {
    const listener = control.requestSync({
      method: "POST",
      path: "/tcp-listen",
      body: { host: "127.0.0.1", port: 0, backlog: 128 },
    });
    assert.equal(listener.status, 200);
    assert.equal(typeof listener.body.port, "number");
    assert.ok(listener.body.port > 0);
    assert.equal(client.calls.sync[0].method, "tcp-listen");
    assert.deepEqual(client.calls.sync[0].params, { host: "127.0.0.1", port: "0", backlog: "128" });

    // 端口冲突：capd 的 EADDRINUSE 必须作为带 code 的异常上抛（capd-transport 再映射）。
    assert.throws(
      () =>
        control.requestSync({
          method: "POST",
          path: "/tcp-listen",
          body: { host: "127.0.0.1", port: listener.body.port },
        }),
      (error) => error.code === "EADDRINUSE",
    );
  } finally {
    bridge.close();
  }
});
