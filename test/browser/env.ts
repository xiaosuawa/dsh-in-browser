/**
 * 浏览器套件共用的地址：`vite preview` 上的生产构建（不是 dev server）。
 *
 * 默认端口刻意不是 Vite 的 4173：本机经常同时开着 `pnpm dev` / 手工预览，套件要的是一台
 * 自己起的、带 COOP/COEP 头的服务器。端口被占用时套件直接失败（`--strictPort`），
 * 不会静默复用一台可能没有隔离头的服务。
 */
export const PORT = Number(process.env.DSHWEB_E2E_PORT ?? 4180);

/** 套件访问的站点根（页面壳自己的 origin；DSH 前端在 `/proxy/<port>/` 下）。 */
export const BASE_URL = process.env.DSHWEB_E2E_BASE_URL ?? `http://127.0.0.1:${String(PORT)}`;
