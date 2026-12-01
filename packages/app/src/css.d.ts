/**
 * 页面壳里 `*.css` 的默认导入。
 *
 * 目前只有从 `@dshweb/plugin-kit` 进来的 `base.css` 需要（由 `build/css-text.ts` 提供
 * 文本导出）；页面自己的样式都是副作用导入。Vite 的 `?inline` 另有类型。
 */
declare module "*.css" {
  const text: string;
  export default text;
}
