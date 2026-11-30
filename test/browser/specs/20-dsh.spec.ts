/**
 * DSH 前端与同源预览代理。
 *
 * 页面壳对 DSH 的唯一出口是 `/proxy/<port>/`：iframe 走它，页面里的 `fetch` 也走它
 * （Service Worker → 页面 relay → guest 真 listener）。这两条路分开验证。
 */
import { expect, test } from "../fixtures.ts";

test.describe.configure({ mode: "serial" });

test("mounts the DSH frontend in the preview iframe", async ({ session }) => {
  const status = await session.status();
  const frame = await session.dshFrame();
  expect(frame.url()).toContain(`/proxy/${String(status.dsh.port)}/`);

  // 前端是 React 挂到 `#root`；空壳说明静态资源到了但脚本没跑起来。
  const mounted = await frame.evaluate(() => ({
    root: document.getElementById("root")?.childElementCount ?? 0,
    title: document.title,
  }));
  expect(mounted.root).toBeGreaterThan(0);
  expect(mounted.title.length).toBeGreaterThan(0);
});

test("serves the DSH frontend through the service-worker proxy", async ({ session }) => {
  const status = await session.status();
  // 从页面发起的请求必须经过 SW → 页面 relay → guest，返回真实 HTML（不是 502/504）。
  const result = await session.page.evaluate(async (port) => {
    const response = await fetch(`/proxy/${String(port)}/`, {
      headers: { accept: "text/html" },
      signal: AbortSignal.timeout(60_000),
    });
    const body = await response.text();
    return { status: response.status, contentType: response.headers.get("content-type"), body };
  }, status.dsh.port);

  expect(result.status).toBe(200);
  expect(result.contentType ?? "").toContain("text/html");
  expect(result.body).toContain('id="root"');
});
