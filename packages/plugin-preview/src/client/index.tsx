/**
 * `@dshweb/preview` 的浏览器半边：工具条 + iframe，用户只输入 URL。本机地址在
 * `address.ts` 里映射成 `/proxy/<port>`，这个内部实现不出现在 UI 里。
 * `lib/client.js` 由 `packages/image` 的 `build/client-bundles.ts` 打成单文件经典脚本，
 * 运行时只 `require('react')`。
 */
import { PreviewBody, PreviewTitle, STYLE_TEXT } from "./app.tsx";
import { displayUrlForLocal, initialUrlFromParams, resolvePreviewAddress } from "./address.ts";
import { locale, t } from "./i18n.ts";
import { en, NS, zh } from "./locales.ts";

/** 只依赖右侧边栏服务与 slot 服务；不需要页面控制面。 */
export const inject = ["slots", "sidebarRightTabs"] as const;

interface PluginContext {
  readonly slots: {
    inject(key: string, run: () => unknown): unknown;
    register(options: Record<string, unknown>, component: unknown): unknown;
  };
  readonly sidebarRightTabs: {
    register(options: Record<string, unknown>): unknown;
  };
  effect(run: () => unknown, label?: string): unknown;
  /** cordis 的"服务就绪后回调"（组合里没有 locale 服务时一直不回调）。 */
  inject?(
    deps: readonly string[],
    run: (sub: { get?(name: string): unknown; effect?(fn: () => unknown): unknown }) => void,
  ): unknown;
}

const PLUGIN_ID = "@dshweb/preview";
const TAB_KIND = "preview";

export function apply(ctx: PluginContext): void {
  // 字典挂到 DSH 的 locale 服务上；服务缺席（裁剪组合/单测）时保留浏览器语言兜底。
  if (typeof ctx.inject === "function") ctx.inject(["locale"], (sub) => locale.attach(sub));
  else locale.attach(ctx);

  ctx.effect(
    () =>
      ctx.sidebarRightTabs.register({
        id: PLUGIN_ID,
        kind: TAB_KIND,
        multiple: true,
        priority: "builtin",
        title: () => t("tab.title"),
        guide: [
          {
            id: "new",
            order: 35,
            title: () => t("guide.title"),
            description: () => t("guide.description"),
          },
        ],
      }),
    "dshweb-preview: sidebar tab type",
  );

  ctx.slots.inject("sidebar.right.pane.tab", () =>
    ctx.slots.register({ name: "sidebar.right.pane.tab", key: PLUGIN_ID }, PreviewBody),
  );
  ctx.slots.inject("sidebar.right.pane.tab.title", () =>
    ctx.slots.register({ name: "sidebar.right.pane.tab.title", key: PLUGIN_ID }, PreviewTitle),
  );
}

/** 测试/调试面（cordis 不读多余键）。 */
export const __internals = {
  PreviewBody,
  PreviewTitle,
  STYLE_TEXT,
  NS,
  t,
  locale,
  dictionaries: { zh, en },
  resolvePreviewAddress,
  initialUrlFromParams,
  displayUrlForLocal,
};
