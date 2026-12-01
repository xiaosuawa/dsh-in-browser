/**
 * 共享包会经过两条构建链：DSH 插件（rolldown 把 CSS 当文本）与页面壳（Vite）。
 * 类型层面统一按"默认导出 CSS 文本"处理即可。
 */
declare module "*.css" {
  const text: string;
  export default text;
}
