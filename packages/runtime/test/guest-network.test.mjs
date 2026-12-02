/**
 * `createGuestNetworkSpec`：把页面的 `network.path` + tailnet 翻成内核的纯数据网络 spec。
 *
 * 重点：spec 必须能跨线程（只有数据）；三种路径各自成立；`fallback` 且没开 tailnet 时返回
 * `null`（真没网卡），其余配置矛盾（wisp 没服务器、tailnet 没出口节点）必须抛错——不能悄悄
 * 降级成另一种网络。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { createGuestNetworkSpec } from "../src/guest-network.ts";

test("wisp 路径：backend 是 wisp，servers 原样，没有 tailscale 键", () => {
  const spec = createGuestNetworkSpec({
    path: "wisp",
    wispServers: ["wss://wisp.example/"],
  });
  assert.equal(spec.kind, "net");
  assert.deepEqual(spec.backend, { kind: "wisp", servers: ["wss://wisp.example/"] });
  assert.equal("tailscale" in spec, false);
});

test("wisp 路径没服务器：抛错，不返回一台静默无网的机器", () => {
  assert.throws(() => createGuestNetworkSpec({ path: "wisp", wispServers: [] }), /no wisp server/u);
});

test("wisp + tailnet 共存：两边都保留，互不覆盖", () => {
  const spec = createGuestNetworkSpec({
    path: "wisp",
    wispServers: ["wss://wisp.example/"],
    tailscale: { authKey: "tskey-auth-abc", acceptRoutes: true },
  });
  assert.deepEqual(spec.backend, { kind: "wisp", servers: ["wss://wisp.example/"] });
  assert.deepEqual(spec.tailscale, { authKey: "tskey-auth-abc", acceptRoutes: true });
});

test("tailnet 路径：没有 wisp backend，exit node 并进 tailscale", () => {
  const spec = createGuestNetworkSpec({
    path: "tailnet",
    tailnetExitNode: "my-server",
    tailscale: { authKey: "tskey-auth-abc", hostname: "box" },
  });
  assert.deepEqual(spec.backend, { kind: "wisp", servers: [] });
  assert.deepEqual(spec.tailscale, {
    authKey: "tskey-auth-abc",
    hostname: "box",
    exitNode: "my-server",
  });
});

test("tailnet 路径缺出口节点 / 没开 tailnet：都抛错", () => {
  assert.throws(() => createGuestNetworkSpec({ path: "tailnet", tailscale: {} }), /no exit node/u);
  assert.throws(
    () => createGuestNetworkSpec({ path: "tailnet", tailnetExitNode: "my-server" }),
    /tailscale is not enabled/u,
  );
});

test("fallback：没开 tailnet 时返回 null（真没网卡）", () => {
  assert.equal(createGuestNetworkSpec({ path: "fallback" }), null);
});

test("fallback + tailnet：装网卡但 backend 没有 wisp 服务器（公网不可达）", () => {
  const spec = createGuestNetworkSpec({
    path: "fallback",
    tailscale: { authKey: "tskey-auth-abc" },
  });
  assert.deepEqual(spec.backend, { kind: "wisp", servers: [] });
  assert.deepEqual(spec.tailscale, { authKey: "tskey-auth-abc" });
});
