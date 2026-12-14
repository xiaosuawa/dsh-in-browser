import { defineConfig } from "@playwright/test";

import { BASE_URL, PORT } from "./env.ts";

/**
 * 浏览器端到端套件：真 Chromium + unkernel VM + 真 DSH。
 *
 * 跑的是 `vite preview` 上的生产构建（`pnpm build` 的产物），不是 dev server：dev 下
 * Vite 自己会重载页面，SW 更新、Worker 拆分这些行为都和发布形态不同。
 *
 * `workers: 1` 是硬要求：一台机器只有一份数据盘（Web Lock），并发跑多个页面只会互相
 * 抢锁；真 VM 也要独占 CPU，否则冷启动时间会翻倍。
 */
export default defineConfig({
  testDir: "specs",
  timeout: 420_000,
  expect: { timeout: 60_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: process.env.CI !== undefined,
  reporter: process.env.CI === undefined ? [["list"]] : [["list"], ["html", { open: "never" }]],
  globalSetup: "./global-setup.ts",
  /**
   * 两个 project，先后各起一次浏览器：
   *
   * - `platform` 只等 VM 就绪（不启动/等待 DSH），跑平台面用例，快且不被 DSH 拖累；
   * - `dsh` 跑完整链路（VM + DSH + 预览 relay）的用例。
   *
   * 分成两个 project 是为了让两套夹具（`vmSession` / `session`）**先后**各起一次浏览器：
   * 同一个 worker 里两个 worker 级夹具会同时活着，两台 VM 抢 CPU，延迟类断言就不准了。
   */
  projects: [
    { name: "platform", testMatch: "**/05-platform.spec.ts" },
    { name: "dsh", testMatch: "**/*.spec.ts", testIgnore: "**/05-platform.spec.ts" },
  ],
  use: {
    baseURL: BASE_URL,
    // 页面壳按 `navigator.languages`/`navigator.language` 解析界面语言（`?lang=` 与
    // localStorage 都没有时）。e2e 断言的是中文文案（`打开终端`、`重新启动`…），所以让
    // 浏览器报告中文 locale，页面壳才会渲染中文。
    locale: "zh-CN",
    viewport: { width: 1280, height: 900 },
    actionTimeout: 60_000,
    screenshot: "only-on-failure",
  },
  webServer: {
    // 从 app 包里跑 `vite preview`：它带着 COOP/COEP 头（crossOriginIsolated 是硬要求）
    // 和 `.erofs` 不压缩的中间件。
    // 显式 `--host 127.0.0.1`：`vite preview` 默认按 `localhost` 解析，在 Windows 上会只绑
    // `::1`，而 Playwright 用 `127.0.0.1` 探活 —— 表现是"服务器起不来、测试永远不开始"。
    command: `pnpm --filter @dshweb/app exec vite preview --host 127.0.0.1 --port ${String(PORT)} --strictPort`,
    url: BASE_URL,
    // 默认不复用：本机 4173 之类的端口上经常跑着别的静态服务器，它们没有隔离头，
    // 复用了就会以"页面永远到不了 live"的形式失败。本地想省掉一次启动时显式设
    // `DSHWEB_E2E_REUSE=1`。
    reuseExistingServer: process.env.DSHWEB_E2E_REUSE === "1",
    timeout: 120_000,
  },
});
