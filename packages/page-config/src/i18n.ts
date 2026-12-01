/**
 * `@dshweb/page-config` 的语言入口。
 *
 * 两个宿主用不同的方式给它语言：
 *   - DSH 设置页（`@dshweb/status`）：`attachPageConfigLocale(ctx)`，把字典注册进 client 的
 *     `locale` 服务，跟 DSH 的语言选择走；
 *   - 页面壳的抢救面板：`usePageConfigLocale(shellLocale())`，没有服务时直接告诉它语言。
 *
 * 两个宿主都不认领时按浏览器语言兜底，所以本包单独渲染也能用。
 */
import { createPluginLocale } from "@dshweb/plugin-kit";
import { en, NS, zh } from "./locales.ts";

export const locale = createPluginLocale(NS, { zh, en });

/** 组件与纯函数用的翻译入口。 */
export const t = locale.t;

/** 当前界面语言 id（给 `toLocale*` 这类格式化用）。 */
export const pageConfigLocale = locale.locale;

/** DSH 设置页：把字典挂到 client 的 `locale` 服务上（服务缺席时保持浏览器语言兜底）。 */
export const attachPageConfigLocale = (ctx: Parameters<typeof locale.attach>[0]): void => {
  locale.attach(ctx);
};

/** 页面壳：没有 cordis 与 `locale` 服务，直接指定语言。 */
export const usePageConfigLocale = (localeId: string): void => {
  locale.use(localeId);
};
