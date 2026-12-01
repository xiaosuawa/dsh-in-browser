/**
 * 界面语言：DSH 的语言设置必须驱动我们自己的界面。
 *
 * 这条链最容易断的是"接线"：插件的字典挂在 DSH 的 `locale` 服务上
 * （`packages/plugin-kit/src/i18n.ts` 的 `createPluginLocale`，`apply()` 里
 * `ctx.inject(["locale"], …)` + `internal/service` + 首帧兜底三条路），设置表单来自共享包
 * `@dshweb/page-config`（自己的命名空间，同一个服务）。
 *
 * 用例按 DSH 自己的持久化格式把语言置为英文再启动，然后断言我们的设置页渲染英文文案——
 * 也就是"语言从哪里来"这件事真的接通了。用 DOM `click()` 而不是 Playwright 命中测试：
 * 官方前端的首发说明/上手引导弹窗会给主界面加 `inert`，这里直接用 DSH 的配置项把两个
 * 弹窗关掉（DSH 是官方包，我们不 patch 它）。
 */
import { expect, test } from "../fixtures.ts";

test.describe.configure({ mode: "serial" });

/** DSH profile 的 patch 文件（设置服务也写这里）。 */
const PROFILE_PATCH = "/data/dshhome/profiles/web/cordis.patch.yml";

/** 在 DSH iframe 里按可见文案点一个元素；先精确匹配，再退化到包含匹配。 */
async function clickByText(
  frame: import("@playwright/test").Frame,
  text: string,
): Promise<boolean> {
  return frame.evaluate((value) => {
    const nodes = [
      ...document.querySelectorAll(
        "button,[role='menuitem'],[role='option'],[role='radio'],[role='button'],a",
      ),
    ];
    const exact = nodes.find((node) => node.textContent?.trim() === value);
    if (exact !== undefined) {
      (exact as HTMLElement).click();
      return true;
    }
    // 设置行的按钮文案是"标签 + 当前值"（例如「语言中文」），按包含匹配更稳。
    const loose = nodes.find((node) => {
      const label = node.textContent?.trim() ?? "";
      return label.length <= value.length + 12 && label.includes(value);
    });
    if (loose === undefined) return false;
    (loose as HTMLElement).click();
    return true;
  }, text);
}

/** 等某个文案出现再点（弹层/行是异步挂载的，固定 sleep 会偶发点空）。 */
async function clickByTextEventually(
  frame: import("@playwright/test").Frame,
  text: string,
  timeoutMs = 5_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await clickByText(frame, text)) return true;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return false;
}

/** 在 iframe 里点一个按 `aria-label` 定位的按钮。 */
async function clickByLabel(
  frame: import("@playwright/test").Frame,
  label: string,
): Promise<boolean> {
  return frame.evaluate((value) => {
    const target = [...document.querySelectorAll("button")].find(
      (node) => node.getAttribute("aria-label") === value,
    );
    if (target === undefined) return false;
    (target as HTMLButtonElement).click();
    return true;
  }, label);
}

/** 打开设置面板（账号菜单 → 设置），返回是否打开。 */
async function openSettings(frame: import("@playwright/test").Frame): Promise<boolean> {
  const opened = (): Promise<boolean> =>
    frame.evaluate(() => document.body.innerText.includes("General"));
  for (let attempt = 0; attempt < 5; attempt += 1) {
    if (await opened()) return true;
    await clickByLabel(frame, "Account menu");
    await new Promise((resolve) => setTimeout(resolve, 400));
    await frame.evaluate(() => {
      const item = [...document.querySelectorAll("[role='menuitem']")].find((node) =>
        node.textContent?.trim().startsWith("Settings"),
      );
      (item as HTMLElement | undefined)?.click();
    });
    await new Promise((resolve) => setTimeout(resolve, 700));
  }
  return opened();
}

test("our settings section follows the DSH language setting", async ({ session }) => {
  // 按 DSH 的持久化格式写好三件事，再启动：
  //   * `locale.preference = en`：DSH 的语言设置（LocaleRuntime 从这里 adopt）；
  //   * 关掉首发说明与 API Key 上手引导（官方前端的配置项），否则设置入口被弹窗盖住；
  //   * 模板 patch 是"注释 + 空数组 `[]`"：追加条目前必须去掉那个 `[]`，否则整份文件
  //     变成两个 YAML 文档，DSH 会拒绝这个 overlay。
  let existing = "";
  try {
    existing = await session.readFile(PROFILE_PATCH);
  } catch {
    // 全新数据盘上这个文件可能还不存在：launcher 会在启动时按需创建。
  }
  const base = existing.replace(/^\s*\[\]\s*$/mu, "").replace(/\s+$/u, "");
  const entries = [
    "- id: locale",
    "  config:",
    "    preference: en",
    "- id: ui-settings-general",
    "  config:",
    '    welcomeNoticeVersion: "2026-09-28.1"',
    "- id: ui-settings-models",
    "  config:",
    "    credentialOnboarding: false",
  ].join("\n");
  await session.writeFile(PROFILE_PATCH, base === "" ? `${entries}\n` : `${base}\n${entries}\n`);

  await session.restart();
  await session.waitLive();

  const frame = await session.dshFrame();
  // DSH 自己的语言确实变成了英文（`<html lang>` 由 locale 插件同步）。
  await expect
    .poll(async () => frame.evaluate(() => document.documentElement.lang), { timeout: 20_000 })
    .toBe("en");

  expect(await openSettings(frame)).toBe(true);

  // 我们的 section（label 是 `t("nav.label")` 的 thunk；品牌名中英一致）。
  expect(await clickByText(frame, "DSH in Browser")).toBe(true);
  const panel = frame.locator("[data-dshweb-status]");
  await expect(panel).toBeVisible({ timeout: 15_000 });
  // 英文界面下，我们的文案必须来自同一个语言服务：Overview/Settings/Data disk/About。
  await expect(panel).toContainText("Overview");
  await expect(panel).toContainText("Settings");
  await expect(panel).toContainText("Data disk");
  await expect(panel.locator("[data-dshweb-tab]")).toHaveCount(4);
  // 页签标题是我们自己的文案，必须全部变成英文（引导阶段的 phase 名是运行时协议值，
  // 由 `packages/runtime` 定义、不属于界面文案，这里不拿它当判据）。
  const tabs = await panel.locator("[data-dshweb-tab]").allInnerTexts();
  expect(tabs.map((label) => label.trim())).toEqual(["Overview", "Settings", "Data disk", "About"]);
  await expect(panel).not.toContainText("概览");
  await expect(panel).not.toContainText("关于");

  // 真实用户流程：设置面板一次只显示一个 section，改语言要先回到「General」。
  // 语言菜单里的选项是自述语言名（中文/English），所以按文案点击是稳的。
  expect(await clickByTextEventually(frame, "General")).toBe(true);
  expect(await clickByTextEventually(frame, "English")).toBe(true);
  expect(await clickByTextEventually(frame, "中文")).toBe(true);
  await expect
    .poll(async () => frame.evaluate(() => document.documentElement.lang), { timeout: 15_000 })
    .toBe("zh-CN");

  // 回到我们的 section：同一份组件、同一个语言服务，这次渲染中文。
  expect(await clickByTextEventually(frame, "DSH in Browser")).toBe(true);
  await expect(panel).toContainText("概览");
  const chineseTabs = await panel.locator("[data-dshweb-tab]").allInnerTexts();
  expect(chineseTabs.map((label) => label.trim())).toEqual(["概览", "设置", "数据盘", "关于"]);
});
