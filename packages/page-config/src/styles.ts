/**
 * 设置表单的样式（设置页与抢救面板共用）。
 *
 * 以字符串常量而不是 `.css` import 暴露：DSH 插件构建把 CSS 当文本（rolldown
 * `moduleTypes`），页面壳的 Vite 却把 CSS 当副作用样式，两边没有共同语义。字符串常量
 * 让两个构建都能直接内联，也保证抢救面板独立渲染时样式跟着组件走。
 */
import { BASE_CSS } from "@dshweb/plugin-kit";

export const SETTINGS_CSS = `
.dshweb-status__panel {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
  padding-top: 2px;
}
.dshweb-status__settingsForm {
  margin: 0;
}
.dshweb-status__bannerStack {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.dshweb-status__settingsGroup {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.dshweb-status__settingRow {
  display: grid;
  grid-template-columns: minmax(120px, 180px) minmax(0, 1fr);
  gap: 10px 16px;
  align-items: start;
}
.dshweb-status__settingRowLabel {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.dshweb-status__settingRowLabel b {
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
}
.dshweb-status__settingRowLabel span {
  color: var(--dsw-alias-label-tertiary, #8f959e);
  font-size: 11px;
  line-height: 16px;
}
.dshweb-status__saveBar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding-top: 2px;
}
.dshweb-status__saveStatus {
  margin-right: auto;
  color: var(--dsw-alias-label-tertiary, #8f959e);
  font-size: 12px;
  line-height: 18px;
}
.dshweb-status__probeList {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.dshweb-status__probe {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 6px 10px;
  font-size: 12px;
  line-height: 18px;
}
.dshweb-status__probeOk {
  color: var(--dsw-alias-state-success-primary, #16803c);
}
.dshweb-status__probeBad {
  color: var(--dsw-alias-state-error-primary, #d83931);
}
@media (max-width: 480px) {
  .dshweb-status__settingRow {
    grid-template-columns: minmax(0, 1fr);
  }
}
`;

/** 控件基础样式 + 设置表单布局；独立渲染（抢救面板）时一次注入。 */
export const SETTINGS_STYLE_TEXT = `${BASE_CSS}\n${SETTINGS_CSS}`;
