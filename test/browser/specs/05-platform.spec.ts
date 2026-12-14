/**
 * 平台面：**不依赖 DSH** 就能跑起来的那一层。
 *
 * 验证的是"DSH 只是跑在平台上的第一个应用"：VM 一就绪（`status.vm.ready`），命令通道、
 * capd 能力面 fs 就已经可用，此时 DSH 还没起来。用例因此也快得多（VM 就绪 ~6.5 s，而不是
 * 等 DSH 冷启动的 ~13 s），并且不会因为 DSH 失败而连坐。
 *
 * 复用链路的用例（`/proxy/<port>` 预览、DSH 前端）仍然要用 `session`：预览 relay 是在 DSH
 * 报 ready 之后才装上的（它要拿 DSH 的真实 authority 去拼 cookie）。
 */
import { expect, test } from "../fixtures.ts";

test.describe.configure({ mode: "serial" });

/** 同步 lane 的单次往返耗时（诊断脚本，跑在被测运行时自己的事件循环里）。 */
const LATENCY = `const fs = require("fs");
const values = [];
for (let index = 0; index < 100; index += 1) {
  const started = performance.now();
  try { fs.statSync("/tmp"); } catch {}
  values.push(performance.now() - started);
}
values.sort((a, b) => a - b);
const at = (q) => values[Math.min(values.length - 1, Math.floor(values.length * q))];
console.log("p50=" + at(0.5).toFixed(2) + " p95=" + at(0.95).toFixed(2));
`;

test("the platform works without DSH: VM, command channel and capability fs", async ({
  vmSession,
}) => {
  const status = await vmSession.status();
  expect(status.vm.ready).toBe(true);
  // 这就是结论：用例跑到这里时 DSH 还没就绪，平台面照样能用。
  expect(status.dsh.state).not.toBe("ready");

  const result = await vmSession.exec("echo platform-ok; id -u");
  expect(result.error).toBeUndefined();
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("platform-ok");

  // 能力面 fs：写 / 读 / 列目录（page lane → Broker → capd），全程不经过 DSH。
  await vmSession.writeFile("/tmp/dshweb-platform.txt", "hello platform");
  expect(await vmSession.readFile("/tmp/dshweb-platform.txt")).toBe("hello platform");
  const listing = await vmSession.listDir("/tmp");
  expect(listing.some((entry) => entry.name === "dshweb-platform.txt")).toBe(true);
});

test("the sync capability round trip stays within its budget", async ({ vmSession }) => {
  await vmSession.writeFile("/tmp/dshweb-latency.cjs", LATENCY);
  const result = await vmSession.exec("/run/kw/bin/node /tmp/dshweb-latency.cjs");
  expect(result.code).toBe(0);
  const match = /p50=([\d.]+)/u.exec(result.stdout);
  expect(match, `unexpected output: ${result.stdout}`).not.toBeNull();
  const p50 = Number(match?.[1]);
  console.log(`[e2e] sync capability round trip p50=${String(p50)} ms`);
  // 实测 1.4 ms（tmpfs stat，一次往返）。上限只防灾难性回归：多一跳、多一次 JSON 往返、
  // 或者有人在同步 lane 上加了轮询，都会把它推到几十毫秒。
  expect(p50).toBeLessThan(20);
});
