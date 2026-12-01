/**
 * `@dshweb/plugin-kit` 的 `base.css` 以**文本**导入（`import css from "./base.css"`）。
 *
 * DSH 插件构建（rolldown）用 `moduleTypes: { ".css": "text" }` 提供这个语义；页面壳的
 * Vite 默认把 CSS 当副作用样式，`import css from "…css"` 会报 `MISSING_EXPORT`。
 *
 * 这里把 plugin-kit 的基础样式表解析成一个**不带 `.css` 后缀的虚拟模块**，再返回 JS 文本
 * 导出。不能只改 `load`：Vite 的 `vite:css` 仍会按 id 后缀把返回值当 CSS 交给 lightningcss。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";

const BASE_CSS = fileURLToPath(new URL("../../plugin-kit/src/base.css", import.meta.url));
const VIRTUAL_ID = "virtual:dshweb-plugin-kit-base-css";
const RESOLVED_ID = `\0${VIRTUAL_ID}`;

export function pluginKitCssText(): Plugin {
  return {
    name: "dshweb:plugin-kit-css-text",
    enforce: "pre",
    resolveId(source, importer) {
      if (source !== "./base.css") return undefined;
      // Vite 在 build 里给的是相对 importer（`../plugin-kit/src/index.tsx`），dev 里可能
      // 是绝对路径；两种分隔符都认。
      if (importer === undefined || !/plugin-kit[\\/]src[\\/]index\.tsx$/u.test(importer)) {
        return undefined;
      }
      return RESOLVED_ID;
    },
    load(id) {
      if (id !== RESOLVED_ID) return undefined;
      return `export default ${JSON.stringify(readFileSync(BASE_CSS, "utf8"))};`;
    },
  };
}
