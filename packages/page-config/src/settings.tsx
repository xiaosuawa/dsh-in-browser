/**
 * 资源 / 网络设置表单（设置页与启动失败页的「配置 VM」共用）。
 *
 * 只做展示与就地校验，不读控制面：草稿、保存结果、探测结果都由调用方通过 props 传入。
 * 设置页（`@dshweb/status`）与抢救面板（`packages/app/src/rescue/`）因此渲染的是同一张
 * 表单、同一套字段与校验，不会出现"设置页能保存、失败页却校验不过"的分叉。
 *
 * 文案走本包自己的命名空间（`./i18n.ts`）：DSH 设置页把字典挂到 `locale` 服务上，
 * 抢救面板直接指定页面壳的语言。
 */
import React, { type ReactNode } from "react";
import {
  Banner,
  Button,
  Card,
  ChoiceGroup,
  Field,
  Switch,
  formatDuration,
  formatGiB,
  pick,
} from "@dshweb/plugin-kit";
import { t } from "./i18n.ts";
import {
  isDraftDirty,
  tailscaleStateLabel,
  validateDraft,
  type ConfigState,
  type Draft,
  type MachineStatus,
  type ProbeResult,
} from "./model.ts";

export interface SettingsProps {
  readonly draft: Draft | null;
  readonly configState: ConfigState | null;
  readonly configError: string | null;
  readonly status: MachineStatus | null;
  readonly busy: string | null;
  readonly probes: readonly ProbeResult[] | null;
  readonly onDraft: (draft: Draft) => void;
  readonly onSave: (draft: Draft) => void;
  readonly onReset: () => void;
  readonly onProbe: () => void;
}

export function SettingsPane(props: SettingsProps): ReactNode {
  const { draft, configState, status } = props;
  if (draft === null || configState === null) {
    return (
      <div className="dshweb-status__panel" role="tabpanel" data-dshweb-pane="settings">
        <p className="dshweb-kit__hint">{props.configError ?? t("settings.loading")}</p>
      </div>
    );
  }
  const issues = validateDraft(draft);
  const issueOf = (field: string): string | undefined =>
    issues.find((issue) => issue.field === field)?.message;
  const update = (patch: Partial<Draft>): void => {
    props.onDraft({ ...draft, ...patch });
  };
  const dirty = isDraftDirty(draft, configState.config);
  const restartKeys = configState.restartRequired;
  const suggested =
    typeof navigator !== "undefined" && typeof navigator.hardwareConcurrency === "number"
      ? Math.max(1, Math.min(4, Math.floor(navigator.hardwareConcurrency / 2)))
      : null;

  const cpuOptions = [1, 2, 4, 8].map((value) => ({ value, label: String(value) }));
  if (!cpuOptions.some((option) => option.value === draft.cpus) && Number.isInteger(draft.cpus)) {
    cpuOptions.push({ value: draft.cpus, label: String(draft.cpus) });
  }
  const memoryOptions = [1024, 2048, 4096, 8192].map((value) => ({
    value,
    label: `${value / 1024} GiB`,
  }));
  if (
    !memoryOptions.some((option) => option.value === draft.memoryMiB) &&
    Number.isInteger(draft.memoryMiB)
  ) {
    memoryOptions.push({ value: draft.memoryMiB, label: formatGiB(draft.memoryMiB) });
  }

  const actualCpus = status?.vm?.cpus ?? null;
  const actualMemory = status?.vm?.memoryMiB ?? null;
  const actualDisk = status?.dataDisk?.sizeMiB ?? null;
  const actualNetwork = status?.network ?? null;
  const appliedPath = actualNetwork?.path;
  const serverCount = actualNetwork?.servers?.length ?? 0;
  let networkHint: string;
  if (actualNetwork === null) {
    networkHint = t("hint.networkUnknown");
  } else if (actualNetwork.applied === true) {
    if (appliedPath === "tailnet") {
      networkHint = t("hint.networkAppliedTailnet", {
        exit:
          actualNetwork.exitNode === null || actualNetwork.exitNode === undefined
            ? t("value.exitNodeNone")
            : actualNetwork.exitNode,
      });
    } else if (appliedPath === "fallback") {
      networkHint = t("hint.networkAppliedFallback", {
        mode:
          actualNetwork.fallbackMode === "none" ? t("value.fallbackNone") : t("value.fallbackNode"),
      });
    } else {
      networkHint = t("hint.networkAppliedWisp", { servers: serverCount });
    }
  } else {
    networkHint = t("hint.networkNotApplied");
  }
  if (actualNetwork?.source === "url") {
    networkHint += t("hint.networkUrlOverride");
  }

  // tailnet：配置在页面、状态在 VM 里的节点上（页面只拿得到裁剪后的快照）。
  const actualTailscale = actualNetwork?.tailscale ?? null;
  const node = actualTailscale?.status ?? null;
  const tailscaleState = node?.state ?? null;
  let tailscaleHint =
    status === null
      ? // 抢救面板没有 status 快照：按草稿说，别在开关已打开时显示"关闭"。
        draft.tailscaleEnabled
        ? t("hint.tailscaleNoVm")
        : t("hint.tailscaleDisabled")
      : actualTailscale === null || actualTailscale.enabled !== true
        ? t("hint.tailscaleDisabled")
        : node === null
          ? t("hint.tailscaleNoVm")
          : t("hint.tailscaleStarted", {
              state: tailscaleStateLabel(tailscaleState ?? undefined),
            }) +
            ((node.addresses ?? []).length === 0 ? "" : ` · ${(node.addresses ?? []).join(", ")}`) +
            (node.exitNode === null || node.exitNode === undefined
              ? ""
              : node.exitNode.usable === false
                ? t("hint.tailscaleExit", {
                    reason: node.exitNode.reason ?? t("hint.tailscaleReasonUnknown"),
                  })
                : t("hint.tailscaleExitSelected", { name: node.exitNode.selected ?? "" })) +
            (node.error === undefined ? "" : ` · ${node.error}`);

  const probeList =
    props.probes !== null && props.probes.length > 0 ? (
      <div className="dshweb-status__probeList">
        {props.probes.map((result) => (
          <div key={result.server} className="dshweb-status__probe">
            <span className={result.ok ? "dshweb-status__probeOk" : "dshweb-status__probeBad"}>
              {result.ok ? t("probe.ok") : t("probe.failed")}
            </span>
            <span className="dshweb-kit__mono">{result.server}</span>
            <span className="dshweb-kit__hint">
              {result.ok
                ? formatDuration(result.ms, t)
                : pick(result.error, t("probe.unknownError"))}
            </span>
          </div>
        ))}
      </div>
    ) : null;

  return (
    // 用 <form> 包住整张表单：密码框（Tailscale pre-auth key）在 form 之外时 Chromium 会
    // 报 "Password field is not contained in a form"；这里只借语义，提交行为全部由按钮驱动。
    <form
      className="dshweb-status__panel dshweb-status__settingsForm"
      role="tabpanel"
      data-dshweb-pane="settings"
      onSubmit={(event) => {
        event.preventDefault();
      }}
    >
      {configState.warnings.length === 0 ? null : (
        <div className="dshweb-status__bannerStack">
          {configState.warnings.map((warning, index) => (
            <Banner key={index} kind="warn">
              {warning}
            </Banner>
          ))}
        </div>
      )}

      <Card dataGroup="计算" title={t("card.compute")}>
        <div className="dshweb-status__settingsGroup">
          <div className="dshweb-status__settingRow">
            <div className="dshweb-status__settingRowLabel">
              <b>vCPU</b>
              <span>
                {actualCpus === null
                  ? t("label.vcpuCurrent")
                  : t("label.vcpuActual", { cpus: actualCpus })}
              </span>
            </div>
            <Field
              dataField="cpus"
              label={t("label.cpus")}
              value={t("label.cpusValue", { cpus: draft.cpus })}
              hint={
                suggested === null
                  ? t("hint.cpusUnknown")
                  : t("hint.cpusSuggested", {
                      cpus: suggested,
                      threads: navigator.hardwareConcurrency,
                    })
              }
              error={issueOf("cpus")}
            >
              <ChoiceGroup
                label="vCPU"
                field="cpus"
                value={draft.cpus}
                options={cpuOptions}
                onChange={(value) => {
                  update({ cpus: value });
                }}
              />
            </Field>
          </div>

          <div className="dshweb-status__settingRow">
            <div className="dshweb-status__settingRowLabel">
              <b>{t("label.memoryTitle")}</b>
              <span>
                {actualMemory === null
                  ? t("label.memoryCurrent")
                  : t("label.memoryActual", { size: formatGiB(actualMemory) })}
              </span>
            </div>
            <Field
              dataField="memory"
              label={t("label.memory")}
              value={formatGiB(draft.memoryMiB)}
              hint={t("hint.memory")}
              error={issueOf("memory")}
            >
              <ChoiceGroup
                label={t("label.memory")}
                field="memory"
                value={draft.memoryMiB}
                options={memoryOptions}
                onChange={(value) => {
                  update({ memoryMiB: value });
                }}
              />
            </Field>
          </div>
        </div>
      </Card>

      <Card dataGroup="数据盘" title={t("card.dataDisk")}>
        <div className="dshweb-status__settingRow">
          <div className="dshweb-status__settingRowLabel">
            <b>{t("label.size")}</b>
            <span>
              {actualDisk === null
                ? t("label.diskCurrent")
                : t("label.diskActual", { size: formatGiB(actualDisk) })}
            </span>
          </div>
          <Field
            dataField="disk"
            label={t("label.diskSize")}
            hint={t("hint.disk")}
            error={issueOf("disk")}
          >
            <div className="dshweb-kit__actions">
              <input
                className="dshweb-kit__input"
                style={{ maxWidth: 140 }}
                type="number"
                min={4}
                max={64}
                step={1}
                value={draft.dataDiskGiB}
                aria-label={t("aria.diskSize")}
                data-dshweb-input="disk-size"
                onChange={(event) => {
                  update({ dataDiskGiB: Number(event.target.value) });
                }}
              />
              <span className="dshweb-kit__value">GiB</span>
            </div>
          </Field>
        </div>
      </Card>

      <Card
        dataGroup="网络"
        title={t("card.network")}
        aside={actualNetwork?.applied === true ? t("aside.networkApplied") : undefined}
      >
        <div className="dshweb-status__settingsGroup">
          <div className="dshweb-kit__field" data-dshweb-field="networkPath">
            <span className="dshweb-kit__label">{t("label.networkPath")}</span>
            <ChoiceGroup
              label={t("label.networkPath")}
              field="networkPath"
              value={draft.networkPath}
              options={[
                { value: "wisp", label: t("path.wisp") },
                { value: "tailnet", label: t("path.tailnet") },
                { value: "fallback", label: t("path.fallback") },
              ]}
              onChange={(path) => {
                update({ networkPath: path });
              }}
            />
            <p className="dshweb-kit__hint">{t(`hint.path.${draft.networkPath}`)}</p>
            {issueOf("path") === undefined ? null : (
              <p className="dshweb-kit__error" role="alert">
                {issueOf("path")}
              </p>
            )}
          </div>

          {draft.networkPath === "wisp" ? (
            <div className="dshweb-kit__field" data-dshweb-field="servers">
              <span className="dshweb-kit__label">{t("label.wispServers")}</span>
              <textarea
                className="dshweb-kit__textarea"
                value={draft.wispText}
                placeholder="wss://wisp.example.com/"
                spellCheck={false}
                aria-label={t("aria.wispServers")}
                onChange={(event) => {
                  update({ wispText: event.target.value });
                }}
              />
              <p className="dshweb-kit__hint">{t("hint.wispServers")}</p>
              {issueOf("servers") === undefined ? null : (
                <p className="dshweb-kit__error" role="alert">
                  {issueOf("servers")}
                </p>
              )}
            </div>
          ) : null}

          {draft.networkPath === "tailnet" ? (
            <div className="dshweb-kit__field" data-dshweb-field="tailnetExitNode">
              <span className="dshweb-kit__label">{t("label.exitNode")}</span>
              <input
                className="dshweb-kit__input"
                type="text"
                name="dshweb-tailnet-exit-node"
                value={draft.tailscaleExitNode}
                placeholder={t("placeholder.exitNode")}
                spellCheck={false}
                onChange={(event) => {
                  update({ tailscaleExitNode: event.target.value });
                }}
              />
              <p className="dshweb-kit__hint">{t("hint.exitNode")}</p>
              {issueOf("tailnetExitNode") === undefined ? null : (
                <p className="dshweb-kit__error" role="alert">
                  {issueOf("tailnetExitNode")}
                </p>
              )}
            </div>
          ) : null}

          {draft.networkPath === "fallback" ? (
            <div className="dshweb-kit__field" data-dshweb-field="fallbackMode">
              <span className="dshweb-kit__label">{t("label.fallbackMode")}</span>
              <ChoiceGroup
                label={t("label.fallbackMode")}
                field="fallbackMode"
                value={draft.fallbackMode}
                options={[
                  { value: "node", label: t("fallback.node") },
                  { value: "none", label: t("fallback.none") },
                ]}
                onChange={(mode) => {
                  update({ fallbackMode: mode });
                }}
              />
              <p className="dshweb-kit__hint">{t(`hint.fallback.${draft.fallbackMode}`)}</p>
            </div>
          ) : null}

          <p className="dshweb-kit__hint">{networkHint}</p>
          {draft.networkPath === "wisp" ? (
            <div className="dshweb-kit__actions">
              <Button
                variant="secondary"
                size="small"
                dataAction="probe"
                disabled={props.busy !== null}
                onClick={props.onProbe}
              >
                {props.busy === "probe" ? t("action.probing") : t("action.probe")}
              </Button>
              <span className="dshweb-kit__hint">{t("hint.probe")}</span>
            </div>
          ) : null}
          {probeList}
        </div>
      </Card>

      <Card
        dataGroup="tailnet"
        title={t("card.tailscale")}
        aside={
          actualTailscale?.enabled === true
            ? tailscaleState === null
              ? t("value.enabled")
              : tailscaleStateLabel(tailscaleState)
            : undefined
        }
      >
        <div className="dshweb-status__settingsGroup">
          <div className="dshweb-status__settingRow">
            <div className="dshweb-status__settingRowLabel">
              <b>{t("label.joinTailnet")}</b>
              <span>{draft.tailscaleEnabled ? t("value.enabled") : t("value.disabled")}</span>
            </div>
            <div className="dshweb-kit__field">
              <div className="dshweb-kit__actions">
                <Switch
                  checked={draft.tailscaleEnabled}
                  label={t("label.joinTailnet")}
                  dataField="tailscale"
                  onChange={(checked) => {
                    update({ tailscaleEnabled: checked });
                  }}
                />
                <span className="dshweb-kit__hint">
                  {draft.tailscaleEnabled ? t("hint.tailscaleOn") : t("hint.tailscaleOff")}
                </span>
              </div>
            </div>
          </div>

          {draft.tailscaleEnabled ? (
            <>
              <div className="dshweb-kit__field" data-dshweb-field="tailscaleAuthKey">
                <span className="dshweb-kit__label">{t("label.authKey")}</span>
                <input
                  className="dshweb-kit__input"
                  type="password"
                  name="dshweb-tailscale-auth-key"
                  autoComplete="new-password"
                  value={draft.tailscaleAuthKey}
                  placeholder={t("placeholder.authKey")}
                  spellCheck={false}
                  aria-label={t("aria.authKey")}
                  onChange={(event) => {
                    update({ tailscaleAuthKey: event.target.value });
                  }}
                />
                <p className="dshweb-kit__hint">{t("hint.authKey")}</p>
                {issueOf("tailscaleAuthKey") === undefined ? null : (
                  <p className="dshweb-kit__error" role="alert">
                    {issueOf("tailscaleAuthKey")}
                  </p>
                )}
              </div>

              <div className="dshweb-kit__field" data-dshweb-field="tailscaleHostname">
                <span className="dshweb-kit__label">{t("label.hostname")}</span>
                <input
                  className="dshweb-kit__input"
                  type="text"
                  name="dshweb-tailscale-hostname"
                  value={draft.tailscaleHostname}
                  placeholder={t("placeholder.hostname")}
                  spellCheck={false}
                  onChange={(event) => {
                    update({ tailscaleHostname: event.target.value });
                  }}
                />
                {issueOf("tailscaleHostname") === undefined ? null : (
                  <p className="dshweb-kit__error" role="alert">
                    {issueOf("tailscaleHostname")}
                  </p>
                )}
              </div>

              <div className="dshweb-kit__field">
                <div className="dshweb-kit__actions">
                  <Switch
                    checked={draft.tailscaleAcceptRoutes}
                    label={t("label.acceptRoutes")}
                    dataField="tailscaleAcceptRoutes"
                    onChange={(checked) => {
                      update({ tailscaleAcceptRoutes: checked });
                    }}
                  />
                  <span className="dshweb-kit__hint">{t("hint.acceptRoutes")}</span>
                </div>
              </div>

              <div className="dshweb-kit__field" data-dshweb-field="tailscaleControlURL">
                <span className="dshweb-kit__label">{t("label.controlURL")}</span>
                <input
                  className="dshweb-kit__input"
                  type="text"
                  name="dshweb-tailscale-control-url"
                  value={draft.tailscaleControlURL}
                  placeholder={t("placeholder.controlURL")}
                  spellCheck={false}
                  onChange={(event) => {
                    update({ tailscaleControlURL: event.target.value });
                  }}
                />
                {issueOf("tailscaleControlURL") === undefined ? null : (
                  <p className="dshweb-kit__error" role="alert">
                    {issueOf("tailscaleControlURL")}
                  </p>
                )}
              </div>
            </>
          ) : null}

          <p className="dshweb-kit__hint">{tailscaleHint}</p>
          {node?.authURL === undefined ? null : (
            <p className="dshweb-kit__hint">
              {t("hint.login")}
              <a href={node.authURL} target="_blank" rel="noreferrer">
                {t("action.login")}
              </a>
            </p>
          )}
        </div>
      </Card>

      <div className="dshweb-status__saveBar">
        <span className="dshweb-status__saveStatus">
          {dirty ? t("save.dirty") : restartKeys.length > 0 ? t("save.saved") : t("save.latest")}
        </span>
        <Button
          variant="secondary"
          dataAction="reset"
          disabled={props.busy !== null}
          onClick={props.onReset}
        >
          {t("action.reset")}
        </Button>
        <Button
          variant="primary"
          dataAction="save"
          disabled={props.busy !== null || !dirty || issues.length > 0}
          onClick={() => {
            props.onSave(draft);
          }}
        >
          {props.busy === "save" ? t("action.saving") : t("action.save")}
        </Button>
      </div>
    </form>
  );
}
