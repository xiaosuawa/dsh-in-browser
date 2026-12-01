/**
 * 页面配置变化检测：保存（`config.set`）与 restartRequired 共用这一份判断。
 *
 * 回归用例：只改 Tailscale（开关/pre-auth key/control 地址）时必须算 `network` 变化。
 * 之前的变化检测只看 wisp 的 mode/servers/routes，Tailscale 表单提交后 `changed` 为空，
 * 页面显示"已保存"但根本没写 localStorage，重启后又变回旧值。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { pageConfigChangedKeys, routesKey } from "../src/page-config.ts";

const tailscale = (overrides = {}) => ({
  enabled: false,
  authKey: "",
  hostname: "",
  exitNode: "",
  acceptRoutes: false,
  controlURL: "",
  ...overrides,
});

const config = (overrides = {}) => ({
  dataDiskSizeMiB: 4096,
  cpus: 2,
  memoryMiB: 2048,
  network: { mode: "off", servers: [], routes: {}, tailscale: tailscale() },
  ...overrides,
});

const withNetwork = (base, patch) => ({
  ...base,
  network: { ...base.network, ...patch },
});

test("an unchanged config reports no changes", () => {
  assert.deepEqual(pageConfigChangedKeys(config(), config()), []);
});

test("compute / disk changes are reported separately", () => {
  assert.deepEqual(pageConfigChangedKeys(config(), config({ cpus: 4 })), ["cpus"]);
  assert.deepEqual(pageConfigChangedKeys(config(), config({ memoryMiB: 4096 })), ["memoryMiB"]);
  assert.deepEqual(pageConfigChangedKeys(config(), config({ dataDiskSizeMiB: 8192 })), [
    "dataDiskSizeMiB",
  ]);
});

test("turning Tailscale on is a network change", () => {
  const before = config();
  const after = withNetwork(before, { tailscale: tailscale({ enabled: true }) });
  assert.deepEqual(pageConfigChangedKeys(before, after), ["network"]);
});

test("changing only the pre-auth key or control URL is a network change", () => {
  const before = withNetwork(config(), { tailscale: tailscale({ enabled: true }) });
  const keyed = withNetwork(before, {
    tailscale: tailscale({ enabled: true, authKey: "tskey-auth-example" }),
  });
  assert.deepEqual(pageConfigChangedKeys(before, keyed), ["network"]);

  const controlled = withNetwork(before, {
    tailscale: tailscale({ enabled: true, controlURL: "https://headscale.example.com" }),
  });
  assert.deepEqual(pageConfigChangedKeys(before, controlled), ["network"]);

  const routed = withNetwork(before, {
    tailscale: tailscale({ enabled: true, acceptRoutes: true }),
  });
  assert.deepEqual(pageConfigChangedKeys(before, routed), ["network"]);
});

test("wisp server order and route object order are stable", () => {
  const first = withNetwork(config(), { mode: "wisp", servers: ["wss://a", "wss://b"] });
  const reordered = withNetwork(config(), { mode: "wisp", servers: ["wss://b", "wss://a"] });
  assert.deepEqual(pageConfigChangedKeys(first, reordered), ["network"]);

  const left = withNetwork(config(), {
    routes: { "a.example": "http://127.0.0.1:1", "b.example": "http://127.0.0.1:2" },
  });
  const right = withNetwork(config(), {
    routes: { "b.example": "http://127.0.0.1:2", "a.example": "http://127.0.0.1:1" },
  });
  assert.equal(routesKey(left.network.routes), routesKey(right.network.routes));
  assert.deepEqual(pageConfigChangedKeys(left, right), []);
});

test("several changes are reported in a stable order", () => {
  const before = config();
  const after = {
    ...before,
    dataDiskSizeMiB: 8192,
    cpus: 4,
    memoryMiB: 4096,
    network: { ...before.network, mode: "wisp", servers: ["wss://wisp.example.com/"] },
  };
  assert.deepEqual(pageConfigChangedKeys(before, after), [
    "dataDiskSizeMiB",
    "cpus",
    "memoryMiB",
    "network",
  ]);
});
