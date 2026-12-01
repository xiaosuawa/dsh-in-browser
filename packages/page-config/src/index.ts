/**
 * `@dshweb/page-config`：页面启动配置（vCPU/内存/数据盘/wisp/tailnet）的形状、草稿、
 * 校验与设置表单。
 *
 * 两个消费者：
 *   - `@dshweb/status` DSH 设置页；
 *   - 页面壳的抢救面板（启动失败时直接改配置，不需要 DSH 起来）。
 */
export * from "./i18n.ts";
export * from "./model.ts";
export * from "./settings.tsx";
export * from "./styles.ts";
export * from "./i18n.ts";
