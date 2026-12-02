import React, { useEffect, useRef, useState, type ReactNode } from "react";
import {
  Banner,
  BASE_CSS,
  Button,
  Card,
  Meter,
  Row,
  Sparkline,
  Tabs,
  formatBytes,
  formatClock,
  formatDuration,
  formatGiB,
  formatMiB,
  formatUptime,
  pick,
} from "@dshweb/plugin-kit";
import { SETTINGS_CSS, SettingsPane } from "@dshweb/page-config";
import { errorText, resolveControl, type Control } from "./api.ts";
import {
  describeStatus,
  draftFromConfig,
  draftToPatch,
  parseServers,
  phaseLabel,
  restartLabel,
  tabs,
  validateDraft,
  type ConfigState,
  type Draft,
  type MachineStatus,
  type ProbeResult,
  type VmMetrics,
} from "./model.ts";
import statusCss from "./styles.css";
import { AboutPane } from "./about.tsx";
import { currentLocale, t } from "./i18n.ts";

export const STYLE_ID = "@dshweb/status/SettingsSection.module.css";
export const POLL_INTERVAL_MS = 2000;
export const HISTORY_LIMIT = 60;
/** 控制面缺席时的诊断文案键（`__internals.CONTROL_MISSING` 保留，值改为字典键）。 */
export const CONTROL_MISSING = "control.missing";

interface HistoryPoint {
  readonly t: number;
  readonly cpu: number | null;
  readonly mem: number | null;
  readonly disk: number | null;
}

interface Notice {
  readonly kind: "ok" | "warn" | "info" | "bad";
  readonly text: string;
}

function MetricCard(props: {
  readonly metric: string;
  readonly title: string;
  readonly aside?: ReactNode;
  readonly value: ReactNode;
  readonly unit?: ReactNode;
  readonly foot: ReactNode;
  readonly children?: ReactNode;
}): ReactNode {
  return (
    <section
      className="dshweb-kit__card dshweb-status__metricCard"
      data-dshweb-metric={props.metric}
    >
      <div className="dshweb-status__metricHead">
        <b>{props.title}</b>
        {props.aside === undefined ? null : <span>{props.aside}</span>}
      </div>
      <p className="dshweb-status__figure">
        <strong>{props.value}</strong>
        {props.unit === undefined ? null : <span>{props.unit}</span>}
      </p>
      {props.children}
      <p className="dshweb-status__metricFoot">{props.foot}</p>
    </section>
  );
}

function OverviewPane(props: {
  readonly status: MachineStatus | null;
  readonly metrics: VmMetrics | null;
  readonly history: readonly HistoryPoint[];
  readonly metricsError: string | null;
}): ReactNode {
  const { status, metrics, history } = props;
  const guest = metrics?.guest ?? null;
  const description = describeStatus(status);

  const cpuPct = typeof guest?.cpuBusyPct === "number" ? guest.cpuBusyPct : null;
  const memTotal =
    typeof guest?.memoryTotalMiB === "number"
      ? guest.memoryTotalMiB
      : (status?.vm?.memoryMiB ?? null);
  const memUsed = typeof guest?.memoryUsedMiB === "number" ? guest.memoryUsedMiB : null;
  const diskTotal =
    typeof guest?.diskTotalMiB === "number"
      ? guest.diskTotalMiB
      : (status?.dataDisk?.sizeMiB ?? null);
  const diskUsed = typeof guest?.diskUsedMiB === "number" ? guest.diskUsedMiB : null;
  const net = metrics?.net ?? null;
  const diskMode = status?.dataDisk?.mode ?? null;
  const networkApplied = status?.network?.applied === true;
  // 出网路径以启动快照为准（`path`）；旧快照没有它时退回 `mode`，别把"配了 wisp"当成已生效。
  const networkPath = status?.network?.path ?? (status?.network?.mode === "wisp" ? "wisp" : null);
  const sampled = guest === null ? null : guest.sampled === true;
  const sampleNote =
    sampled === false
      ? t("overview.sample.failed", { error: pick(guest?.error, t("overview.sample.noGuest")) })
      : sampled === null
        ? props.metricsError !== null
          ? t("overview.sample.failed", { error: props.metricsError })
          : t("overview.sample.waiting")
        : null;

  const cpuCard = (
    <MetricCard
      metric="cpu"
      title={t("overview.cpu.title")}
      aside={
        status?.vm ? t("overview.cpu.cores", { count: String(status.vm.cpus ?? "—") }) : undefined
      }
      value={cpuPct === null ? "—" : String(Math.round(cpuPct))}
      unit={cpuPct === null ? undefined : "%"}
      foot={sampleNote ?? t("overview.cpu.foot")}
    >
      <Sparkline
        points={history}
        get={(point) => point.cpu}
        label={t("overview.cpu.spark")}
        emptyText={t("overview.cpu.empty")}
      />
    </MetricCard>
  );

  const memCard = (
    <MetricCard
      metric="memory"
      title={t("overview.memory.title")}
      aside={
        memTotal === null ? undefined : t("overview.memory.total", { size: formatGiB(memTotal) })
      }
      value={memUsed === null ? "—" : formatGiB(memUsed)}
      unit={memTotal === null ? undefined : `/ ${formatGiB(memTotal)}`}
      foot={
        sampleNote ??
        (memUsed !== null && memTotal !== null
          ? t("overview.memory.free", { size: formatGiB(Math.max(0, memTotal - memUsed)) })
          : t("overview.memory.foot"))
      }
    >
      <Meter used={memUsed ?? 0} total={memTotal ?? 0} label={t("overview.memory.meter")} />
      <Sparkline
        points={history}
        get={(point) => point.mem}
        label={t("overview.memory.spark")}
        emptyText={t("overview.memory.empty")}
      />
    </MetricCard>
  );

  const diskCard = (
    <MetricCard
      metric="disk"
      title={t("overview.disk.title")}
      aside={
        diskMode === "persistent"
          ? t("overview.disk.persistent")
          : diskMode === "snapshot"
            ? t("overview.disk.snapshot")
            : undefined
      }
      value={diskUsed === null ? "—" : formatGiB(diskUsed)}
      unit={diskTotal === null ? undefined : `/ ${formatGiB(diskTotal)}`}
      foot={
        sampleNote ??
        (diskMode === "persistent"
          ? t("overview.disk.footPersistent")
          : t("overview.disk.footSnapshot"))
      }
    >
      <Meter used={diskUsed ?? 0} total={diskTotal ?? 0} label={t("overview.disk.meter")} />
      <Sparkline
        points={history}
        get={(point) => point.disk}
        label={t("overview.disk.spark")}
        emptyText={t("overview.disk.empty")}
      />
    </MetricCard>
  );

  const netCard = (
    <MetricCard
      metric="network"
      title={t("overview.network.title")}
      aside={
        networkApplied
          ? t(`overview.network.path.${networkPath ?? "wisp"}`)
          : t("overview.network.off")
      }
      value={net === null ? "—" : t("overview.network.rx", { value: formatBytes(net.rx) })}
      unit={net === null ? undefined : t("overview.network.tx", { value: formatBytes(net.tx) })}
      foot={
        net === null
          ? networkApplied
            ? t("overview.network.footNoTraffic")
            : t("overview.network.footOff")
          : t("overview.network.footCounters", {
              tcp: String(net.tcpOpened),
              dns: String(net.dns),
            })
      }
    />
  );

  const extras: Array<{ label: string; value: string }> = [];
  if (metrics !== null) {
    extras.push({
      label: t("overview.extras.blockIo"),
      value: t("overview.extras.blockIoValue", {
        read: formatBytes(metrics.block.readBytes),
        write: formatBytes(metrics.block.writeBytes),
      }),
    });
    extras.push({
      label: t("overview.extras.requests"),
      value: t("overview.extras.requestsValue", {
        reads: String(metrics.block.reads),
        writes: String(metrics.block.writes),
      }),
    });
    extras.push({
      label: t("overview.extras.switches"),
      value: String(metrics.kernel.switches),
    });
    if (metrics.vsock !== null) {
      extras.push({
        label: t("overview.extras.vsock"),
        value: t("overview.extras.vsockValue", {
          open: String(metrics.vsock.open),
          connected: String(metrics.vsock.connected),
        }),
      });
    }
  }

  return (
    <div className="dshweb-status__panel" role="tabpanel" data-dshweb-pane="overview">
      <div className="dshweb-status__metricGrid">
        {cpuCard}
        {memCard}
        {diskCard}
        {netCard}
      </div>

      <Card
        dataGroup="运行状态"
        title={t("overview.runtime.title")}
        aside={
          typeof status?.timestamp === "number"
            ? t("overview.runtime.snapshot", {
                time: formatClock(status.timestamp, currentLocale()),
              })
            : undefined
        }
      >
        {description.runtime.length === 0 ? (
          <p className="dshweb-kit__hint">{t("overview.runtime.empty")}</p>
        ) : (
          <div className="dshweb-kit__rows">
            {description.runtime.map((row) => (
              <Row
                key={row.label}
                label={row.label}
                value={row.value}
                mono={row.mono}
                tone={row.tone}
              />
            ))}
          </div>
        )}
      </Card>

      <Card
        dataGroup="启动耗时"
        title={t("overview.boot.title")}
        aside={
          typeof status?.boot?.assetsMs === "number"
            ? t("overview.boot.assets", { duration: formatDuration(status.boot.assetsMs, t) })
            : undefined
        }
      >
        <div className="dshweb-status__bootGrid">
          {description.boot.map((row) => (
            <div key={row.label} className="dshweb-status__bootCell">
              <span>{row.label}</span>
              <b>{row.value}</b>
            </div>
          ))}
        </div>
        {description.phases.length === 0 ? null : (
          <details className="dshweb-status__details">
            <summary className="dshweb-status__summary">
              {t("overview.boot.phases", { count: description.phases.length })}
            </summary>
            <ul className="dshweb-status__phaseList">
              {description.phases.map((phase, index) => (
                <li key={index}>
                  <span>{phase.phase + (phase.detail ? ` · ${phase.detail}` : "")}</span>
                  <span>{formatDuration(phase.atMs, t)}</span>
                </li>
              ))}
            </ul>
          </details>
        )}
        {extras.length === 0 ? null : (
          <details className="dshweb-status__details">
            <summary className="dshweb-status__summary">{t("overview.extras.summary")}</summary>
            <div className="dshweb-kit__rows" style={{ marginTop: 6 }}>
              {extras.map((row) => (
                <Row key={row.label} label={row.label} value={row.value} mono />
              ))}
            </div>
          </details>
        )}
      </Card>
    </div>
  );
}

interface DataProps {
  readonly status: MachineStatus | null;
  readonly metrics: VmMetrics | null;
  readonly busy: string | null;
  readonly onRefresh: () => void;
  readonly onExport: () => void;
  readonly onImport: (file: File) => void;
  readonly onClear: () => void;
}

function DataPane(props: DataProps): ReactNode {
  const { status, metrics } = props;
  const guest = metrics?.guest ?? null;
  const disk = status?.dataDisk ?? null;
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);

  const facts: Array<{
    label: string;
    value: string;
    tone?: "ok" | "warn" | "bad";
    mono?: boolean;
  }> = [];
  if (disk !== null) {
    facts.push({
      label: t("data.lease"),
      value:
        disk.mode === "persistent"
          ? t("data.lease.persistent")
          : disk.mode === "snapshot"
            ? t("data.lease.snapshot")
            : "—",
      tone: disk.mode === "persistent" ? "ok" : disk.mode === "snapshot" ? "warn" : undefined,
    });
    facts.push({
      label: t("data.persistedLabel"),
      value: disk.persistent === true ? t("data.persistedYes") : t("data.persistedNo"),
      tone: disk.persistent === true ? "ok" : "warn",
    });
    facts.push({ label: t("data.capacity"), value: formatMiB(disk.sizeMiB) });
    facts.push({
      label: t("data.used"),
      value: typeof guest?.diskUsedMiB === "number" ? formatMiB(guest.diskUsedMiB) : "—",
    });
    facts.push({ label: t("data.identity"), value: pick(disk.identity, "—"), mono: true });
    facts.push({
      label: t("data.quotaLabel"),
      value:
        disk.storagePersisted === null
          ? t("data.quotaUnknown")
          : disk.storagePersisted === true
            ? t("data.quotaPersisted")
            : t("data.quotaNotPersisted"),
      tone: disk.storagePersisted === true ? "ok" : undefined,
    });
    if (typeof disk.notice === "string" && disk.notice !== "") {
      facts.push({ label: t("data.notice"), value: disk.notice, tone: "warn" });
    }
  }

  const onFileChange = (event: React.ChangeEvent<HTMLInputElement>): void => {
    const input = event.target;
    const file = input.files?.[0];
    if (file === undefined) return;
    input.value = "";
    props.onImport(file);
  };

  const clear = (): void => {
    if (!confirmClear) {
      setConfirmClear(true);
      return;
    }
    setConfirmClear(false);
    props.onClear();
  };

  return (
    <div className="dshweb-status__panel" role="tabpanel" data-dshweb-pane="data">
      <Card dataGroup="数据盘" title={t("data.cardDisk")}>
        {facts.length === 0 ? (
          <p className="dshweb-kit__hint">{t("data.empty")}</p>
        ) : (
          <div className="dshweb-kit__rows">
            {facts.map((row) => (
              <Row
                key={row.label}
                label={row.label}
                value={row.value}
                tone={row.tone}
                mono={row.mono}
              />
            ))}
          </div>
        )}
      </Card>

      <Card
        dataGroup="操作"
        title={t("data.cardActions")}
        aside={props.busy === null ? undefined : t("data.busy")}
      >
        <div className="dshweb-kit__actions" data-dshweb-actions="">
          <Button
            variant="secondary"
            dataAction="refresh"
            disabled={props.busy !== null}
            onClick={props.onRefresh}
          >
            {t("data.action.refresh")}
          </Button>
          <Button
            variant="primary"
            dataAction="export"
            disabled={props.busy !== null}
            onClick={props.onExport}
          >
            {props.busy === "export" ? t("data.action.exportBusy") : t("data.action.export")}
          </Button>
          <Button
            variant="secondary"
            dataAction="import"
            disabled={props.busy !== null}
            onClick={() => {
              fileRef.current?.click();
            }}
          >
            {props.busy === "import" ? t("data.action.importBusy") : t("data.action.import")}
          </Button>
          <Button
            variant="danger"
            dataAction={confirmClear ? "clear-confirm" : "clear"}
            disabled={props.busy !== null}
            onClick={clear}
          >
            {props.busy === "clear"
              ? t("data.action.clearBusy")
              : confirmClear
                ? t("data.action.clearConfirm")
                : t("data.action.clear")}
          </Button>
          {confirmClear ? (
            <Button
              variant="secondary"
              dataAction="clear-cancel"
              onClick={() => setConfirmClear(false)}
            >
              {t("data.action.cancel")}
            </Button>
          ) : null}
          <input
            ref={fileRef}
            type="file"
            accept=".kwsparse,.img,.bin,application/octet-stream"
            style={{ display: "none" }}
            data-dshweb-status-file=""
            onChange={onFileChange}
          />
        </div>
        <p className="dshweb-kit__hint">{t("data.hint")}</p>
      </Card>
    </div>
  );
}

export function StatusSection(): ReactNode {
  const [tab, setTab] = useState("overview");
  const [status, setStatus] = useState<MachineStatus | null>(null);
  const [metrics, setMetrics] = useState<VmMetrics | null>(null);
  const [history, setHistory] = useState<readonly HistoryPoint[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [metricsError, setMetricsError] = useState<string | null>(null);
  const [configState, setConfigState] = useState<ConfigState | null>(null);
  const [configError, setConfigError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [probes, setProbes] = useState<readonly ProbeResult[] | null>(null);
  const [confirmRestart, setConfirmRestart] = useState(false);

  const pushHistory = (value: VmMetrics): void => {
    const guest = value.guest;
    const memPct =
      typeof guest.memoryUsedMiB === "number" &&
      typeof guest.memoryTotalMiB === "number" &&
      guest.memoryTotalMiB > 0
        ? (guest.memoryUsedMiB / guest.memoryTotalMiB) * 100
        : null;
    const diskPct =
      typeof guest.diskUsedMiB === "number" &&
      typeof guest.diskTotalMiB === "number" &&
      guest.diskTotalMiB > 0
        ? (guest.diskUsedMiB / guest.diskTotalMiB) * 100
        : null;
    const point: HistoryPoint = {
      t: typeof value.timestamp === "number" ? value.timestamp : Date.now(),
      cpu: typeof guest.cpuBusyPct === "number" ? guest.cpuBusyPct : null,
      mem: memPct,
      disk: diskPct,
    };
    setHistory((previous) => {
      const next = [...previous, point];
      return next.length > HISTORY_LIMIT ? next.slice(next.length - HISTORY_LIMIT) : next;
    });
  };

  const pull = (): void => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    const control = resolveControl();
    if (control === undefined) {
      setLoadError(t(CONTROL_MISSING));
      return;
    }
    control("status").then(
      (value) => {
        setStatus(value as MachineStatus);
        setLoadError(null);
      },
      (error: unknown) => {
        setLoadError(errorText(error));
      },
    );
    control("metrics").then(
      (value) => {
        const metricsValue = value as VmMetrics;
        setMetrics(metricsValue);
        setMetricsError(null);
        pushHistory(metricsValue);
      },
      (error: unknown) => {
        setMetricsError(errorText(error));
      },
    );
  };

  useEffect(() => {
    let disposed = false;
    const tick = (): void => {
      if (!disposed) pull();
    };
    tick();
    const timer = setInterval(tick, POLL_INTERVAL_MS);
    return () => {
      disposed = true;
      clearInterval(timer);
    };
    // 轮询只注册一次；pull 只依赖稳定的 setState 与 window。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const control = resolveControl();
    if (control === undefined) {
      setConfigError(t(CONTROL_MISSING));
      return undefined;
    }
    let disposed = false;
    control("config.get").then(
      (value) => {
        if (disposed) return;
        const state = value as ConfigState;
        setConfigState(state);
        setDraft(draftFromConfig(state.config));
        setConfigError(null);
      },
      (error: unknown) => {
        if (!disposed) setConfigError(errorText(error));
      },
    );
    return () => {
      disposed = true;
    };
  }, []);

  const requireControl = (): Control | undefined => {
    const control = resolveControl();
    if (control === undefined) setActionError(t(CONTROL_MISSING));
    return control;
  };

  /** 重启提示里的配置键：标签由共享包（page-config）按当前语言给出。 */
  const restartLabels = (keys: readonly string[]): string =>
    keys.map(restartLabel).join(t("list.separator"));

  const save = (nextDraft: Draft): void => {
    const control = requireControl();
    if (control === undefined) return;
    const issues = validateDraft(nextDraft);
    if (issues.length > 0) {
      setActionError(issues[0]?.message ?? t("save.invalid"));
      return;
    }
    setBusy("save");
    setActionError(null);
    setNotice(null);
    control("config.set", draftToPatch(nextDraft)).then(
      (value) => {
        const result = value as ConfigState & { changed?: readonly string[] };
        setBusy(null);
        setConfigState(result);
        setDraft(draftFromConfig(result.config));
        const changed = result.changed ?? [];
        if (changed.length === 0) {
          setNotice({ kind: "info", text: t("save.noChanges") });
          return;
        }
        const keys = result.restartRequired ?? [];
        const suffix =
          keys.length > 0
            ? t("save.restartSuffix", { keys: restartLabels(keys) })
            : t("save.immediate");
        setNotice(
          result.persisted === false
            ? { kind: "warn", text: t("save.notPersisted") }
            : { kind: "ok", text: t("save.persisted", { suffix }) },
        );
      },
      (error: unknown) => {
        setBusy(null);
        setActionError(t("save.failed", { error: errorText(error) }));
      },
    );
  };

  const reset = (): void => {
    if (configState === null) return;
    setDraft(draftFromConfig(configState.defaults));
    setNotice({ kind: "info", text: t("reset.done") });
  };

  const restart = (): void => {
    if (!confirmRestart) {
      setConfirmRestart(true);
      return;
    }
    const control = requireControl();
    if (control === undefined) return;
    setConfirmRestart(false);
    setBusy("restart");
    setActionError(null);
    control("restart").then(
      () => {
        setBusy(null);
        setNotice({ kind: "info", text: t("restart.done") });
      },
      (error: unknown) => {
        setBusy(null);
        setActionError(t("restart.failed", { error: errorText(error) }));
      },
    );
  };

  const probe = (): void => {
    if (draft === null) return;
    const control = requireControl();
    if (control === undefined) return;
    const servers = parseServers(draft.wispText);
    if (servers.length === 0) {
      setActionError(t("probe.noServers"));
      return;
    }
    setBusy("probe");
    setActionError(null);
    setProbes(null);
    control("network.probe", { servers }).then(
      (value) => {
        const result = value as { results?: readonly ProbeResult[] };
        setBusy(null);
        setProbes(Array.isArray(result?.results) ? result.results : []);
      },
      (error: unknown) => {
        setBusy(null);
        setActionError(t("probe.failed", { error: errorText(error) }));
      },
    );
  };

  const exportDisk = (): void => {
    const control = requireControl();
    if (control === undefined) return;
    setBusy("export");
    setActionError(null);
    setNotice(null);
    control("exportDataDisk", { download: true }).then(
      (value) => {
        const result = value as { filename?: string; sizeBytes?: number };
        setBusy(null);
        const details =
          (typeof result.filename === "string"
            ? t("export.filename", { filename: result.filename })
            : "") +
          (typeof result.sizeBytes === "number"
            ? t("export.size", { size: formatBytes(result.sizeBytes) })
            : "");
        setNotice({ kind: "ok", text: t("export.done", { details }) });
      },
      (error: unknown) => {
        setBusy(null);
        setActionError(t("export.failed", { error: errorText(error) }));
      },
    );
  };

  const importDisk = (file: File): void => {
    const control = requireControl();
    if (control === undefined) return;
    setBusy("import");
    setActionError(null);
    setNotice(null);
    control("importDataDisk", file).then(
      (value) => {
        const result = value as { blocks?: number; sizeBytes?: number };
        setBusy(null);
        const details =
          typeof result.blocks === "number"
            ? t("import.details", {
                blocks: String(result.blocks),
                size:
                  typeof result.sizeBytes === "number"
                    ? t("import.size", { size: formatBytes(result.sizeBytes) })
                    : "",
              })
            : "";
        setNotice({ kind: "ok", text: t("import.done", { details }) });
      },
      (error: unknown) => {
        setBusy(null);
        setActionError(t("import.failed", { error: errorText(error) }));
      },
    );
  };

  const clearDisk = (): void => {
    const control = requireControl();
    if (control === undefined) return;
    setBusy("clear");
    setActionError(null);
    setNotice(null);
    control("clearData").then(
      (value) => {
        const result = value as { url?: string };
        setBusy(null);
        setNotice({
          kind: "ok",
          text: t("clear.done", {
            url: typeof result.url === "string" ? t("clear.url", { url: result.url }) : "",
          }),
        });
      },
      (error: unknown) => {
        setBusy(null);
        setActionError(t("clear.failed", { error: errorText(error) }));
      },
    );
  };

  let failureText: string | null = null;
  if (status !== null) {
    if (typeof status.failure === "string" && status.failure !== "") failureText = status.failure;
    else if (typeof status.dsh?.failure === "string" && status.dsh.failure !== "")
      failureText = status.dsh.failure;
  }
  const phase = status?.phase ?? null;
  const phaseTone = phase === "live" ? "ok" : phase === "failed" ? "bad" : "warn";
  const pendingRestart = configState?.restartRequired ?? status?.restartRequired ?? [];

  const restartAction = (
    <Button
      variant="secondary"
      size="small"
      dataAction="restart"
      disabled={busy !== null}
      onClick={restart}
    >
      {busy === "restart"
        ? t("restart.busy")
        : confirmRestart
          ? t("restart.confirm")
          : t("restart.action")}
    </Button>
  );

  const banners: ReactNode[] = [];
  if (failureText !== null) {
    banners.push(
      <Banner key="failure" kind="bad">
        {t("banner.failure", { failure: failureText })}
      </Banner>,
    );
  }
  if (actionError !== null) {
    banners.push(
      <Banner key="action" kind="bad">
        {actionError}
      </Banner>,
    );
  }
  if (loadError !== null) {
    banners.push(
      <Banner key="load" kind="bad">
        {status === null ? loadError : t("banner.loadStale", { error: loadError })}
      </Banner>,
    );
  }
  if (pendingRestart.length > 0) {
    banners.push(
      <Banner key="restart" kind="warn" action={restartAction}>
        {t("banner.restart", { keys: restartLabels(pendingRestart) })}
      </Banner>,
    );
  }
  if (notice !== null) {
    banners.push(
      <Banner key="notice" kind={notice.kind}>
        {notice.text}
      </Banner>,
    );
  }

  let content: ReactNode;
  if (tab === "settings") {
    content = (
      <SettingsPane
        draft={draft}
        configState={configState}
        configError={configError}
        status={status}
        busy={busy}
        probes={probes}
        onDraft={setDraft}
        onSave={save}
        onReset={reset}
        onProbe={probe}
      />
    );
  } else if (tab === "data") {
    content = (
      <DataPane
        status={status}
        metrics={metrics}
        busy={busy}
        onRefresh={pull}
        onExport={exportDisk}
        onImport={importDisk}
        onClear={clearDisk}
      />
    );
  } else if (tab === "about") {
    content = <AboutPane version={status === null ? "dev" : pick(status.version, "dev")} />;
  } else {
    content = (
      <OverviewPane
        status={status}
        metrics={metrics}
        history={history}
        metricsError={metricsError}
      />
    );
  }

  return (
    <section className="dshweb-status" data-dshweb-status="" aria-label={t("head.title")}>
      <style data-plugin-css={STYLE_ID}>{STYLE_TEXT}</style>
      <div className="dshweb-status__head">
        <h2 className="dshweb-status__title">{t("head.title")}</h2>
        <p className="dshweb-status__intro">{t("head.intro")}</p>
        <div className="dshweb-status__meta">
          <span className="dshweb-status__state">
            <i className={`dshweb-status__dot dshweb-status__dot--${phaseTone}`} />
            {phase === null || phase === undefined || phase === ""
              ? t("head.phaseUnknown")
              : phaseLabel(phase)}
          </span>
          <span>
            {t("head.uptime", { uptime: status === null ? "—" : formatUptime(status.uptimeMs, t) })}
          </span>
          <span>
            {t("head.version", { version: status === null ? "—" : pick(status.version, "dev") })}
          </span>
          <span>
            {t("head.dataDisk", {
              size: status?.dataDisk ? formatGiB(status.dataDisk.sizeMiB) : "—",
            })}
          </span>
        </div>
      </div>
      {banners.length === 0 ? null : <div className="dshweb-status__bannerStack">{banners}</div>}
      <Tabs tabs={tabs()} active={tab} onChange={setTab} label={t("tabs.aria")} />
      {content}
    </section>
  );
}

/** 导出给测试：样式必须同时包含共享控件、状态页布局与共享设置表单。 */
export const STYLE_TEXT = `${BASE_CSS}\n${statusCss}\n${SETTINGS_CSS}`;
