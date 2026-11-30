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
  use: {
    baseURL: BASE_URL,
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
