/**
 * `createGuestNetworkSpec`：把页面配置翻成内核的纯数据网络 spec。
 *
 * 重点：spec 必须能跨线程（只有数据）；三种"要装网卡"的来源各自单独成立；三者都没有时
 * 必须抛错而不是给一台静默无网的机器。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { createGuestNetworkSpec } from "../src/guest-network.ts";

test("三种来源都没有时抛错，不返回一台静默无网的机器", () => {
  assert.throws(() => createGuestNetworkSpec({ servers: [] }), /needs at least one wisp server/);
});

test("wisp 服务器：backend 是 wisp，servers 原样，没有 routes/tailscale 键", () => {
  const spec = createGuestNetworkSpec({ servers: ["wss://wisp.example/"] });
  assert.equal(spec.kind, "net");
  assert.deepEqual(spec.backend, { kind: "wisp", servers: ["wss://wisp.example/"] });
  assert.equal("routes" in spec.backend, false);
  assert.equal("tailscale" in spec, false);
});

test("明文 HTTP 路由：并进 backend.routes，空项被丢掉", () => {
  const spec = createGuestNetworkSpec({
    servers: [],
    routes: { "deb.debian.org": "https://mirror.example", "": "https://x.example" },
  });
  assert.deepEqual(spec.backend, {
    kind: "wisp",
    servers: [],
    routes: { "deb.debian.org": "https://mirror.example" },
  });
});

test("只有 tailnet：servers 为空也成立（非 tailnet 流量如实失败）", () => {
  const spec = createGuestNetworkSpec({
    servers: [],
    tailscale: { authKey: "tskey-auth-abc", hostname: "box" },
  });
  assert.deepEqual(spec.backend, { kind: "wisp", servers: [] });
  assert.deepEqual(spec.tailscale, { authKey: "tskey-auth-abc", hostname: "box" });
});

test("tailnet 与 wisp 并存：两边都保留，互不覆盖", () => {
  const spec = createGuestNetworkSpec({
    servers: ["wss://wisp.example/"],
    routes: { "api.local": "http://localhost:8080" },
    tailscale: { exitNode: "my-server", acceptRoutes: true },
  });
  assert.deepEqual(spec.backend, {
    kind: "wisp",
    servers: ["wss://wisp.example/"],
    routes: { "api.local": "http://localhost:8080" },
  });
  assert.deepEqual(spec.tailscale, { exitNode: "my-server", acceptRoutes: true });
});
