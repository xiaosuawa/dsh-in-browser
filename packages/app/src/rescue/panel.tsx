/**
 * 失败页的抢救面板（React，懒加载）。
 *
 * 卡片里只放**说明 + 按钮 + 状态**，终端开在全屏弹窗里：终端要的是整块面积，塞进卡片
 * 只会和错误日志抢滚动条。能做什么按阶段给（见 `stage.ts`）：VM 在跑 → 终端 + 导出 +
 * 清除；VM 没起来 → 导出 + 清除。
 *
 * 这里**不做任何自动修复**：坏掉的文件由用户在终端里自己处理。
 */
import { useCallback, useEffect, useMemo, useState } from "react";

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
  /** 安排清除数据盘并重启。 */
  clearData(): Promise<void>;
  /** 重载页面（保留数据盘，VM/DSH 重起）。 */
  restart(): void;
}

export interface RescuePanelProps {
  readonly host: RescueHost;
  /** 面板被再次显示时递增：VM 可能在这期间停了，阶段要重新判定。 */
  readonly revision: number;
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export function RescuePanel({ host, revision }: RescuePanelProps): React.JSX.Element {
  const stage = useMemo(() => rescueStage(host.machineRunning()), [host, revision]);
  const [status, setStatus] = useState<{ text: string; error: boolean }>({
    text: "",
    error: false,
  });
  const [busy, setBusy] = useState<"export" | "clear" | null>(null);
  const [terminalOpen, setTerminalOpen] = useState(false);
  // 终端只在第一次打开时创建，之后**只隐藏不卸载**：关掉弹窗不该杀掉用户正在跑的 shell，
  // 重开也不该丢屏幕内容（xterm 的 scrollback 与 PTY 都还在）。
  const [terminalMounted, setTerminalMounted] = useState(false);

  // 弹窗打开时锁住页面滚动：失败页的滚动条只属于错误日志，弹窗自己有 xterm 的滚动。
  useEffect(() => {
    if (!terminalOpen) return;
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setTerminalOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.body.style.overflow = previous;
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [terminalOpen]);

  // VM 在弹窗开着的时候停了：终端已经没用，收掉。
  useEffect(() => {
    if (!stage.terminal) setTerminalOpen(false);
  }, [stage.terminal]);

  const open = useCallback(
    (size: { cols: number; rows: number }) => host.openTerminal(size),
    [host],
  );

  const onExport = (): void => {
    setBusy("export");
    setStatus({ text: "正在导出数据盘…", error: false });
    void host.exportDataDisk().then(
      () => {
        setBusy(null);
        setStatus({ text: "已导出数据盘", error: false });
      },
      (error: unknown) => {
        setBusy(null);
        setStatus({ text: `导出失败：${messageOf(error)}`, error: true });
      },
    );
  };

  const onClear = (): void => {
    const confirmed = window.confirm(
      "清除数据盘会删除 /data 下的全部内容（会话、配置、插件），且无法恢复。确定继续？",
    );
    if (!confirmed) return;
    setBusy("clear");
    setStatus({ text: "正在清除数据盘并重启…", error: false });
    void host.clearData().catch((error: unknown) => {
      setBusy(null);
      setStatus({ text: `清除失败：${messageOf(error)}`, error: true });
    });
  };

  return (
    <>
      <p className="boot__rescue-stage">{stage.summary}</p>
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
            打开终端
          </button>
        ) : null}
        <button
          type="button"
          className="boot__rescue-button"
          disabled={busy !== null}
          onClick={onExport}
        >
          {busy === "export" ? "导出中…" : "导出数据盘"}
        </button>
        <button
          type="button"
          className="boot__rescue-button boot__rescue-button--danger"
          disabled={busy !== null}
          onClick={onClear}
        >
          清除数据盘
        </button>
        <button
          type="button"
          className="boot__rescue-button"
          onClick={() => {
            setStatus({ text: "正在重新启动…", error: false });
            host.restart();
          }}
        >
          重新启动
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
          aria-label="抢救终端"
          hidden={!terminalOpen}
        >
          <div className="boot__rescue-modal-card">
            <header className="boot__rescue-modal-head">
              <span>抢救终端 · 关掉弹窗不会结束这个 shell</span>
              <button
                type="button"
                className="boot__rescue-modal-close"
                aria-label="关闭终端"
                onClick={() => setTerminalOpen(false)}
              >
                ×
              </button>
            </header>
            <TerminalView open={open} active={terminalOpen} />
          </div>
        </div>
      ) : null}
    </>
  );
}
