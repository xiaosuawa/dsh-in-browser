/**
 * `@dshweb/preview` 的语言入口：字典注册进 DSH 的 `locale` 服务，组件直接调用 `t`。
 * 组合里没有 `locale` 服务时（单测、裁剪组合）按浏览器语言回退到本插件字典。
 */
import { createPluginLocale } from "@dshweb/plugin-kit";
import { en, NS, zh } from "./locales.ts";

export const locale = createPluginLocale(NS, { zh, en });

/** 组件与纯函数用的翻译入口。 */
export const t = locale.t;

/** 当前界面语言 id（给 `toLocale*` 这类格式化用）。 */
export const currentLocale = locale.locale;
