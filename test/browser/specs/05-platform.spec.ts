/**
 * 平台面：**DSH 根本不启动**也能跑起来的那一层。
 *
 * 页面用 `?app=none` 启动（平台模式）：只启动机器，不拉起 DSH。VM、命令通道、能力面 fs、
 * 预览 relay 都在 —— 这正是"node runtime 通用化"要保证的东西：DSH 只是跑在上面的第一个
 * 应用。用例因此也快得多（VM 就绪 ~7 s，而不是等 DSH 冷启动的 ~13-30 s）。
 *
 * 覆盖的链路和 DSH 在时完全一样：`/proxy/<port>` → SW → 页面 relay → VM worker → vsock →
 * capd → 运行时自己的 `http.Server`。
 */
import { expect, test } from "../fixtures.ts";

/** 测试专用的 guest 服务端端口（避开 DSH 与能力面用过的端口）。 */
const PORT = 18371;

/**
 * 服务端：`/slow` 用 `setTimeout` 延迟 2.5 s（事件循环空闲），`/fast` 立即回。
 *
 * 写在文件里再启动，避免 `-e` 的引号穿过 PowerShell → sh → node 三层。
 */
const SERVER = `const http = require("http");
const body = (res, text) => {
  res.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store" });
  res.end(text);
};
http
  .createServer((req, res) => {
    if (req.url.startsWith("/slow")) {
      setTimeout(() => body(res, "slow"), 2500);
      return;
    }
    body(res, "fast");
  })
  .listen(${String(PORT)}, "127.0.0.1", () => console.log("test server ready"));
`;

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

test.describe.configure({ mode: "serial" });

test("the platform boots without DSH", async ({ vmSession }) => {
  const status = await vmSession.status();
  expect(status.vm.ready).toBe(true);
  // 平台模式：DSH 从未启动，而不是"启动失败"。
  expect(status.dsh.state).toBe("disabled");
  expect(status.phase).toBe("live");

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

test("preview requests are concurrent: a slow response does not block a fast one", async ({
  vmSession,
}) => {
  await vmSession.writeFile("/tmp/dshweb-concurrency-server.cjs", SERVER);
  const started = await vmSession.exec(
    `setsid /run/kw/bin/node /tmp/dshweb-concurrency-server.cjs >/tmp/dshweb-concurrency-server.log 2>&1 </dev/null &`,
  );
  expect(started.error).toBeUndefined();

  // 页面主框架发的请求：同源 `/proxy/<port>/`，和真实预览走完全相同的链路。
  const probe = async (path: string): Promise<number> => {
    try {
      return await vmSession.page.evaluate(
        async (target) => {
          const response = await fetch(target, { cache: "no-store" });
          await response.text();
          return response.status;
        },
        `/proxy/${String(PORT)}${path}`,
      );
    } catch {
      return 0;
    }
  };

  const deadline = Date.now() + 30_000;
  let ready = false;
  while (!ready && Date.now() < deadline) {
    ready = (await probe("/fast")) === 200;
    if (!ready) await new Promise((done) => setTimeout(done, 250));
  }
  if (!ready) {
    const log = await vmSession.readFile("/tmp/dshweb-concurrency-server.log").catch(() => "");
    expect(ready, `the guest test server never answered:\n${log}`).toBe(true);
  }

  const result = await vmSession.page.evaluate(async (port) => {
    // 慢请求先发出去，确保它已经占住一条连接（服务端只是在 setTimeout，事件循环是空的）。
    const slow = fetch(`/proxy/${port}/slow`, { cache: "no-store" }).then((r) => r.text());
    await new Promise((done) => setTimeout(done, 200));
    const fastStartedAt = performance.now();
    const fast = await fetch(`/proxy/${port}/fast`, { cache: "no-store" }).then((r) => r.text());
    const fastMs = performance.now() - fastStartedAt;
    const slowBody = await slow;
    return { fastMs, fast, slowBody };
  }, PORT);

  expect(result.slowBody).toBe("slow");
  expect(result.fast).toBe("fast");
  // 并发正确时快请求是几十毫秒；链路串行时它会等满 2.5 s。
  expect(
    result.fastMs,
    `a fast preview request waited ${String(Math.round(result.fastMs))} ms while a slow one was in flight`,
  ).toBeLessThan(1200);

  await vmSession.exec("pkill -f dshweb-concurrency-server.cjs || true");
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
