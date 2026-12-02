/**
 * 浏览器回退（宿主 fetch）的总开关。
 *
 * 两个消费者：`http(s).request` 的合成回退（`net/http-fetch.ts`）和 undici `fetch` 的
 * 回退（`shims/fetch-globals.ts`）。开关是**运行期**的：boot 帧里的 `network.pageFetchFallback`
 * 晚于 globals 安装到达，所以不能只在安装时决定。
 *
 * 语义：只有 `path === "fallback" && fallbackMode === "node"` 才允许回退。wisp / tailnet
 * 路径下关掉——那两条路应该由 guest 内核承载，连不上就如实失败，绝不能悄悄从浏览器绕过去。
 */
let pageFetchFallbackEnabled = true;

export function setPageFetchFallback(enabled: boolean): void {
  pageFetchFallbackEnabled = enabled;
}

export function isPageFetchFallbackEnabled(): boolean {
  return pageFetchFallbackEnabled;
}
