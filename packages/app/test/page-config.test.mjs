/**
 * 页面配置变化检测：保存（`config.set`）与 restartRequired 共用这一份判断。
 *
 * 回归用例：只改 Tailscale（开关/pre-auth key/control 地址）时必须算 `network` 变化，
 * 否则表格提交后 `changed` 为空，页面显示"已保存"但根本没写 localStorage。
 * 新模型（path + 正交 tailnet）下，路径、wisp 列表、fallback 子模式、出口节点任一变化
 * 也都是网络变化。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { pageConfigChangedKeys } from "../src/page-config.ts";

const tailscale = (overrides = {}) => ({
  enabled: false,
  authKey: "",
  hostname: "",
  acceptRoutes: false,
  controlURL: "",
  ...overrides,
});

const config = (overrides = {}) => ({
  dataDiskSizeMiB: 4096,
  cpus: 2,
  memoryMiB: 2048,
  network: {
    path: "fallback",
    wispServers: [],
    fallbackMode: "node",
    tailnetExitNode: "",
    tailscale: tailscale(),
  },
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

test("switching the egress path or its per-path fields is a network change", () => {
  const before = config();
  assert.deepEqual(
    pageConfigChangedKeys(before, withNetwork(before, { path: "wisp", wispServers: ["wss://a"] })),
    ["network"],
  );
  assert.deepEqual(pageConfigChangedKeys(before, withNetwork(before, { fallbackMode: "none" })), [
    "network",
  ]);
  assert.deepEqual(
    pageConfigChangedKeys(before, withNetwork(before, { tailnetExitNode: "my-server" })),
    ["network"],
  );
});

test("wisp server list changes are reported (order included)", () => {
  const first = withNetwork(config(), { path: "wisp", wispServers: ["wss://a", "wss://b"] });
  const reordered = withNetwork(config(), { path: "wisp", wispServers: ["wss://b", "wss://a"] });
  assert.deepEqual(pageConfigChangedKeys(first, reordered), ["network"]);
  assert.deepEqual(pageConfigChangedKeys(first, withNetwork(first, {})), []);
});

test("several changes are reported in a stable order", () => {
  const before = config();
  const after = {
    ...before,
    dataDiskSizeMiB: 8192,
    cpus: 4,
    memoryMiB: 4096,
    network: { ...before.network, path: "wisp", wispServers: ["wss://wisp.example.com/"] },
  };
  assert.deepEqual(pageConfigChangedKeys(before, after), [
    "dataDiskSizeMiB",
    "cpus",
    "memoryMiB",
    "network",
  ]);
});
