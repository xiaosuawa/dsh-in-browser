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
    text: document.body.innerText ?? "",
  }));
  expect(mounted.root).toBeGreaterThan(0);
  expect(mounted.title).toMatch(/DeepSeek|Harness/u);
  // 侧栏真的渲染了（不是只有骨架）：至少要有这两块界面文案之一。
  // 套件以 `locale: "zh-CN"` 跑（页面壳要断言中文文案），DSH 自己的前端也跟随浏览器语言，
  // 所以这里按两种语言任取其一，别把 DSH 的语言固定成测试环境的语言。
  expect(mounted.text).toMatch(/New Session|Workspaces|新会话|工作区/u);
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

/**
 * **"DSH 起来了"的硬标志**（不看 console，看它自己干了什么）：
 *
 * 1. 前端加载的每一条请求都成功（≥10 条，且没有 4xx/5xx/网络错误）；
 * 2. 它自己的 RPC 网关真的应答：`POST /api/session/list` 返回 200 + JSON 信封
 *    （`{"type":"server-response",…}`，说明 webserver、会话认证、路由都通了）；
 * 3. 页面没有未捕获异常。
 *
 * 之前只断言 `body.live`，DSH 内部报错时套件仍然全绿 —— 这条是补上的真验证。
 */
test("the DSH app really runs: no failed requests and a live RPC gateway", async ({ session }) => {
  const status = await session.status();
  expect(status.dsh.state).toBe("ready");

  // 它在启动时发起的请求：数量够多（真的把前端资源拉全了），且没有一条失败。
  expect(session.frameAudit.requests).toBeGreaterThan(10);
  expect(session.frameAudit.failures).toEqual([]);

  const rpc = await session.dshRequest("/api/session/list", { method: "POST", body: "{}" });
  expect(rpc.status).toBe(200);
  expect(rpc.contentType).toContain("application/json");
  const payload = JSON.parse(rpc.body) as { type?: string };
  // 请求体是空的，业务上必然失败；关键是**网关应答了**（认证/路由/序列化这条链是通的）。
  expect(payload.type).toBe("server-response");

  expect(session.errors).toEqual([]);
});
