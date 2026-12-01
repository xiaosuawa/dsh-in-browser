/**
 * 失败页的抢救面板（React，懒加载）。
 *
 * 卡片里只放**说明 + 按钮 + 状态**，终端与配置表单开在全屏弹窗里：终端要的是整块面积，
 * 配置表单要的是完整字段，塞进卡片只会和错误日志抢滚动条。能做什么按阶段给（见
 * `stage.ts`）：VM 在跑 → 终端 + 配置 + 导出 + 清除；VM 没起来 → 配置 + 导出 + 清除。
 *
 * 配置表单直接复用 `@dshweb/page-config`（与 DSH 设置页的 `@dshweb/status` 同一份
 * 组件与校验），保存写回 localStorage；坏配置本身就是最常见的启动失败原因之一。
 *
 * 这里**不做任何自动修复**：坏掉的文件由用户在终端里自己处理。
 *
 * 面板里所有给用户看的文案都走 `../locale.ts` 的 `t()`（`zh`/`en` 两份字典）；阶段判定
 * 仍由 `stage.ts` 给，阶段说明按 `stage.terminal` 取同一含义的本地化句子。
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  SETTINGS_STYLE_TEXT,
  SettingsPane,
  draftFromConfig,
  draftToPatch,
  parseServers,
  usePageConfigLocale,
  type ConfigState,
  type ConfigWriteResult,
  type Draft,
  type ProbeResult,
} from "@dshweb/page-config";

import { shellLocale, t } from "../locale.ts";
import { rescueStage } from "./stage.ts";
import { TerminalView } from "./terminal.tsx";

/** 页面壳提供给面板的宿主能力（在 `main.ts` 里逐步填好）。 */
export interface RescueHost {
  /** VM 是否在跑：决定终端能不能用。 */
  machineRunning(): boolean;
  /** 开一条 guest 终端（真 PTY）；VM 不在跑时抛错。 */
  openTerminal(size: { cols: number; rows: number }): MessagePort;
  /** 导出已落盘的数据盘（不需要 VM）。 */
  exportDataDisk(): Promise<void>;
  /**
   * 清除数据盘并重启。
   *
   * 启动失败时的"清除"也删页面配置：坏掉的网络/Tailscale 配置会让下一次启动继续失败，
   * 只清数据盘等于让用户反复踩同一个坑。
   */
  clearData(): Promise<void>;
  /** 重载页面（保留数据盘，VM/DSH 重起）。 */
  restart(): void;
  /** 读取页面配置（localStorage；不依赖 VM/DSH）。 */
  readConfig(): Promise<ConfigState>;
  /** 写回配置；坏值由页面逐项 warning 后忽略。 */
  saveConfig(patch: unknown): Promise<ConfigWriteResult>;
  /** 从页面发起真实 WebSocket 握手（`network.probe` 的同一实现）。 */
  probeNetwork(servers: readonly string[]): Promise<readonly ProbeResult[]>;
}

export interface RescuePanelProps {
  readonly host: RescueHost;
  /** 面板被再次显示时递增：VM 可能在这期间停了，阶段要重新判定。 */
  readonly revision: number;
}

interface PanelNotice {
  readonly text: string;
  readonly error: boolean;
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

// 配置表单在 `@dshweb/page-config` 里，有自己的字典与语言入口：页面壳没有 cordis 与
// `locale` 服务，所以直接告诉它页面壳当前的语言（DSH 设置页那边由插件 `attach`）。
// 页面壳的语言在模块加载时就定了，这里只做一次。
usePageConfigLocale(shellLocale());

export function RescuePanel({ host, revision }: RescuePanelProps): React.JSX.Element {
  const stage = useMemo(() => rescueStage(host.machineRunning()), [host, revision]);
  const [status, setStatus] = useState<PanelNotice>({ text: "", error: false });
  const [busy, setBusy] = useState<"export" | "clear" | null>(null);
  const [terminalOpen, setTerminalOpen] = useState(false);
  // 终端只在第一次打开时创建，之后**只隐藏不卸载**：关掉弹窗不该杀掉用户正在跑的 shell，
  // 重开也不该丢屏幕内容（xterm 的 scrollback 与 PTY 都还在）。
  const [terminalMounted, setTerminalMounted] = useState(false);

  const [configOpen, setConfigOpen] = useState(false);
  const [configState, setConfigState] = useState<ConfigState | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [configError, setConfigError] = useState<string | null>(null);
  const [configBusy, setConfigBusy] = useState<string | null>(null);
  const [probes, setProbes] = useState<readonly ProbeResult[] | null>(null);
  const [configNotice, setConfigNotice] = useState<PanelNotice | null>(null);

  const modalOpen = terminalOpen || configOpen;

  // 弹窗打开时锁住页面滚动：失败页的滚动条只属于错误日志，弹窗自己滚（终端/表单）。
  useEffect(() => {
    if (!modalOpen) return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      setTerminalOpen(false);
      setConfigOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.body.style.overflow = previous;
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [modalOpen]);

  // VM 在弹窗开着的时候停了：终端已经没用，收掉。配置弹窗不依赖 VM，保持打开。
  useEffect(() => {
    if (!stage.terminal) setTerminalOpen(false);
  }, [stage.terminal]);

  const open = useCallback(
    (size: { cols: number; rows: number }) => host.openTerminal(size),
    [host],
  );

  const onExport = (): void => {
    setBusy("export");
    setStatus({ text: t("rescue.export.status"), error: false });
    void host.exportDataDisk().then(
      () => {
        setBusy(null);
        setStatus({ text: t("rescue.export.done"), error: false });
      },
      (error: unknown) => {
        setBusy(null);
        setStatus({ text: t("rescue.export.failed", { error: messageOf(error) }), error: true });
      },
    );
  };

  const onClear = (): void => {
    const confirmed = window.confirm(t("rescue.clear.confirm"));
    if (!confirmed) return;
    setBusy("clear");
    setStatus({ text: t("rescue.clear.status"), error: false });
    void host.clearData().catch((error: unknown) => {
      setBusy(null);
      setStatus({ text: t("rescue.clear.failed", { error: messageOf(error) }), error: true });
    });
  };

  /** 打开配置弹窗：每次都从 localStorage 重新读，避免显示上一次的旧草稿。 */
  const onOpenConfig = (): void => {
    // 设置表单来自共享包，没有 cordis 的 `locale` 服务可挂：把页面壳当前语言告诉它。
    usePageConfigLocale(shellLocale());
    setConfigOpen(true);
    setConfigState(null);
    setDraft(null);
    setProbes(null);
    setConfigError(null);
    setConfigBusy(null);
    setConfigNotice(null);
    void host.readConfig().then(
      (state) => {
        setConfigState(state);
        setDraft(draftFromConfig(state.config));
      },
      (error: unknown) => {
        setConfigError(messageOf(error));
      },
    );
  };

  const onSaveConfig = (next: Draft): void => {
    setConfigBusy("save");
    setConfigNotice(null);
    void host.saveConfig(draftToPatch(next)).then(
      (result: ConfigWriteResult) => {
        setConfigBusy(null);
        setConfigState(result);
        setDraft(draftFromConfig(result.config));
        const changed = result.changed ?? [];
        if (changed.length === 0) {
          setConfigNotice({ text: t("rescue.config.unchanged"), error: false });
          return;
        }
        setConfigNotice({
          text: t(
            result.persisted === false ? "rescue.config.savedUnpersisted" : "rescue.config.saved",
          ),
          error: false,
        });
      },
      (error: unknown) => {
        setConfigBusy(null);
        setConfigNotice({
          text: t("rescue.config.saveFailed", { error: messageOf(error) }),
          error: true,
        });
      },
    );
  };

  const onResetConfig = (): void => {
    if (configState === null) return;
    setDraft(draftFromConfig(configState.defaults));
    setProbes(null);
    setConfigNotice({ text: t("rescue.config.reset"), error: false });
  };

  const onProbe = (): void => {
    if (draft === null) return;
    const servers = parseServers(draft.wispText);
    if (servers.length === 0) {
      setConfigNotice({ text: t("rescue.config.probeEmpty"), error: true });
      return;
    }
    setConfigBusy("probe");
    setConfigNotice(null);
    setProbes(null);
    void host.probeNetwork(servers).then(
      (results) => {
        setConfigBusy(null);
        setProbes(results);
      },
      (error: unknown) => {
        setConfigBusy(null);
        setConfigNotice({
          text: t("rescue.config.probeFailed", { error: messageOf(error) }),
          error: true,
        });
      },
    );
  };

  return (
    <>
      {/* 阶段说明的文案在 `locale.ts`（`rescue.stage.*`）；`stage.ts` 只决定工具集。 */}
      <p className="boot__rescue-stage">
        {t(stage.terminal ? "rescue.stage.running" : "rescue.stage.stopped")}
      </p>
      <div className="boot__rescue-actions">
        {stage.terminal ? (
          <button
            type="button"
            className="boot__rescue-button boot__rescue-button--primary"
            onClick={() => {
              setTerminalMounted(true);
              setTerminalOpen(true);
            }}
          >
            {t("rescue.terminal.open")}
          </button>
        ) : null}
        <button type="button" className="boot__rescue-button" onClick={onOpenConfig}>
          {t("rescue.config.open")}
        </button>
        <button
          type="button"
          className="boot__rescue-button"
          disabled={busy !== null}
          onClick={onExport}
        >
          {busy === "export" ? t("rescue.export.running") : t("rescue.export.action")}
        </button>
        <button
          type="button"
          className="boot__rescue-button boot__rescue-button--danger"
          disabled={busy !== null}
          onClick={onClear}
        >
          {t("rescue.clear.action")}
        </button>
        <button
          type="button"
          className="boot__rescue-button"
          onClick={() => {
            setStatus({ text: t("rescue.restart.status"), error: false });
            host.restart();
          }}
        >
          {t("rescue.restart.action")}
        </button>
      </div>
      <p
        className="boot__rescue-status"
        role="status"
        aria-live="polite"
        data-kind={status.error ? "error" : undefined}
      >
        {status.text}
      </p>
      {terminalMounted && stage.terminal ? (
        <div
          className="boot__rescue-modal"
          role="dialog"
          aria-modal="true"
          aria-label={t("rescue.terminal.dialog")}
          hidden={!terminalOpen}
        >
          <div className="boot__rescue-modal-card">
            <header className="boot__rescue-modal-head">
              <span>{t("rescue.terminal.heading")}</span>
              <button
                type="button"
                className="boot__rescue-modal-close"
                aria-label={t("rescue.terminal.close")}
                onClick={() => setTerminalOpen(false)}
              >
                ×
              </button>
            </header>
            <TerminalView open={open} active={terminalOpen} />
          </div>
        </div>
      ) : null}
      {configOpen ? (
        <div
          className="boot__rescue-modal"
          role="dialog"
          aria-modal="true"
          aria-label={t("rescue.config.dialog")}
        >
          <div className="boot__rescue-config-card">
            <header className="boot__rescue-modal-head">
              <span>{t("rescue.config.heading")}</span>
              <button
                type="button"
                className="boot__rescue-modal-close"
                aria-label={t("rescue.config.close")}
                onClick={() => setConfigOpen(false)}
              >
                ×
              </button>
            </header>
            <div className="boot__rescue-config-body">
              <style data-dshweb-config-css="">{SETTINGS_STYLE_TEXT}</style>
              <SettingsPane
                draft={draft}
                configState={configState}
                configError={configError}
                status={null}
                busy={configBusy}
                probes={probes}
                onDraft={setDraft}
                onSave={onSaveConfig}
                onReset={onResetConfig}
                onProbe={onProbe}
              />
              <p
                className="boot__rescue-status"
                role="status"
                aria-live="polite"
                data-kind={configNotice?.error === true ? "error" : undefined}
              >
                {configNotice?.text ?? ""}
              </p>
            </div>
            <footer className="boot__rescue-config-foot">
              <span className="boot__rescue-config-note">{t("rescue.config.note")}</span>
              <button
                type="button"
                className="boot__rescue-button"
                onClick={() => {
                  setStatus({ text: t("rescue.restart.status"), error: false });
                  host.restart();
                }}
              >
                {t("rescue.restart.action")}
              </button>
            </footer>
          </div>
        </div>
      ) : null}
    </>
  );
}
