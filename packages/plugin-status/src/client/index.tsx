/**
 * `@dshweb/status` 的浏览器半边。源码在 `src/client/`，由 `packages/image` 的
 * `build/client-bundles.ts` 打成 `lib/client.js`：单文件经典脚本、只 `require('react')`。
 */
import { StatusSection, STYLE_TEXT } from "./app.tsx";
import { errorText, resolveControl } from "./api.ts";
import {
  TABS,
  describeStatus,
  draftFromConfig,
  draftToPatch,
  isDraftDirty,
  isWispUrl,
  parseServers,
  validateDraft,
} from "./model.ts";
import { formatBytes, formatDuration, formatGiB, formatUptime } from "@dshweb/plugin-kit";
import { attachPageConfigLocale, SettingsPane, tabs } from "@dshweb/page-config";
import { locale, t } from "./i18n.ts";
import { en, NS, zh } from "./locales.ts";

const SECTION_ID = "dshweb";
const SECTION_ORDER = 25;
const SECTION_LABEL = "DSH in Browser";
const STYLE_ID = "@dshweb/status/SettingsSection.module.css";
const POLL_INTERVAL_MS = 2000;
const HISTORY_LIMIT = 60;
const CONTROL_MISSING = "control.missing";

interface PluginContext {
  readonly slots: {
    inject(key: string, run: () => unknown): unknown;
    register(options: Record<string, unknown>, component: unknown): unknown;
  };
  effect?(run: () => unknown, label?: string): unknown;
  /** cordis 的"服务就绪后回调"（组合里没有 locale 服务时一直不回调）。 */
  inject?(
    deps: readonly string[],
    run: (sub: { get?(name: string): unknown; effect?(fn: () => unknown): unknown }) => void,
  ): unknown;
  get?(name: string): unknown;
}

export function apply(ctx: PluginContext): void {
  // 字典挂到 DSH 的 locale 服务上；服务缺席（裁剪组合/单测）时保留浏览器语言兜底。
  // 不把 "locale" 写进静态 inject：没有 dsh-client-locale 的组合也要能激活。
  const attach = (sub: {
    get?(name: string): unknown;
    effect?(fn: () => unknown): unknown;
  }): void => {
    locale.attach(sub);
    // 设置表单与概览投影来自共享包 `@dshweb/page-config`：同一个语言服务，独立命名空间。
    attachPageConfigLocale(sub);
  };
  if (typeof ctx.inject === "function") {
    // TEMP-DEBUG
    console.info("[i18n-debug] status apply: scheduling ctx.inject(['locale'])");
    ctx.inject(["locale"], attach);
  } else {
    // TEMP-DEBUG
    console.info("[i18n-debug] status apply: no ctx.inject, attaching directly");
    attach(ctx);
  }

  ctx.slots.inject("settings.section", () =>
    ctx.slots.register(
      {
        name: "settings.section",
        id: SECTION_ID,
        order: SECTION_ORDER,
        // 品牌名两种语言一致；传 thunk 让 slot 投影在切语言时重新读取。
        label: () => t("nav.label"),
      },
      StatusSection,
    ),
  );
}

export const inject = ["slots"] as const;

/** 测试/调试面（cordis 不读多余键）。 */
export const __internals = {
  SECTION_ID,
  SECTION_ORDER,
  SECTION_LABEL,
  POLL_INTERVAL_MS,
  HISTORY_LIMIT,
  STYLE_ID,
  STYLE_TEXT,
  CONTROL_MISSING,
  NS,
  t,
  locale,
  dictionaries: { zh, en },
  TABS,
  tabs,
  SettingsPane,
  StatusSection,
  describeStatus,
  draftFromConfig,
  draftToPatch,
  parseServers,
  isWispUrl,
  validateDraft,
  isDraftDirty,
  resolveControl,
  errorText,
  formatUptime,
  formatDuration,
  formatBytes,
  formatGiB,
};
