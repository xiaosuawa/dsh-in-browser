/**
 * 预览请求的并发性：**一条慢响应不能堵住别的请求**。
 *
 * 背景（真机观察）：dsh-whale-widget 在预览页里轮询 `last-turn.json` / `wait.json`，打开 DSH
 * 插件页（`list` / `listBundles` / `listPlugins`，8–19 s）时这两个轮询的**响应时长被拉到和慢
 * 请求一样**，随后一起放出来（DevTools 里是一条衰减的尾巴）。
 *
 * 这个用例把"链路串行"从"服务端自己忙"里分离出来：服务端用 `setTimeout` 延迟（事件循环
 * 空闲），而请求走的是和 DSH 完全相同的链路（`/proxy/<port>` → relay → vsock → capd →
 * 运行时自己的 `http.Server`，即入站 accept 那一侧）。快请求如果要等慢请求，就只能是链路串行。
 *
 * 断言：慢请求在途 2.5 s 时，快请求必须 < 1.2 s 回来（并发时实测几十毫秒）。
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

test.describe.configure({ mode: "serial" });

test("preview requests are concurrent: a slow response does not block a fast one", async ({
  session,
}) => {
  await session.writeFile("/tmp/dshweb-concurrency-server.cjs", SERVER);
  const started = await session.exec(
    `setsid /run/kw/bin/node /tmp/dshweb-concurrency-server.cjs >/tmp/dshweb-concurrency-server.log 2>&1 </dev/null &`,
  );
  expect(started.error).toBeUndefined();

  // 用 DSH 的 iframe 发请求：同源 `/proxy/<port>/`，和真实预览走完全相同的链路。
  const frame = await session.dshFrame();
  const probe = async (path: string): Promise<number> => {
    try {
      return await frame.evaluate(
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
    const log = await session.readFile("/tmp/dshweb-concurrency-server.log").catch(() => "");
    expect(ready, `the guest test server never answered:\n${log}`).toBe(true);
  }

  const result = await frame.evaluate(async (port) => {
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

  await session.exec("pkill -f dshweb-concurrency-server.cjs || true");
});
