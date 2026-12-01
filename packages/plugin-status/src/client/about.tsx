import React, { type ReactNode } from "react";
import { Card, Row } from "@dshweb/plugin-kit";
import { t } from "./i18n.ts";

/**
 * 关于页：项目入口 + GPL 源码入口。
 *
 * 仓库改名/迁移时只改 `PROJECT_URL`；`dshweb` 这个内部标识（包名、设置 section id、
 * `__dshwebBridge`）保持不变，避免破坏已有配置与插件注册。
 */
export const PROJECT_NAME = "DSH in Browser";
export const PROJECT_URL = "https://github.com/xiaosuawa/dsh-in-browser";
export const LICENSE_ID = "GPL-3.0-or-later";
export const LICENSE_URL = `${PROJECT_URL}/blob/main/LICENSE`;
export const THIRD_PARTY_URL = `${PROJECT_URL}/blob/main/THIRD-PARTY.md`;
export const ISSUES_URL = `${PROJECT_URL}/issues`;

function ExternalLink(props: { readonly href: string; readonly children: ReactNode }): ReactNode {
  return (
    <a href={props.href} target="_blank" rel="noreferrer noopener">
      {props.children}
    </a>
  );
}

export function AboutPane(props: { readonly version: string }): ReactNode {
  return (
    <div className="dshweb-status__about">
      <Card title={PROJECT_NAME} aside={`v${props.version}`}>
        <p className="dshweb-status__aboutLead">{t("about.lead")}</p>
        <Row
          label={t("about.source")}
          value={
            <ExternalLink href={PROJECT_URL}>
              {PROJECT_URL.replace(/^https:\/\//u, "")}
            </ExternalLink>
          }
        />
        <Row
          label={t("about.license")}
          value={<ExternalLink href={LICENSE_URL}>{LICENSE_ID}</ExternalLink>}
        />
        <Row
          label={t("about.thirdParty")}
          value={<ExternalLink href={THIRD_PARTY_URL}>{t("about.thirdPartyValue")}</ExternalLink>}
        />
        <Row
          label={t("about.issues")}
          value={<ExternalLink href={ISSUES_URL}>{t("about.issuesLink")}</ExternalLink>}
        />
        <p className="dshweb-status__aboutNote">{t("about.note")}</p>
      </Card>
    </div>
  );
}
