/**
 * 抢救终端：xterm 渲染 + 一条真 PTY（`machine.openTerminal()`）。
 *
 * 为什么是 xterm 而不是自己拼一个输入框：终端要跑的是 guest 里真的 shell —— 行编辑、
 * 颜色、Ctrl-C、`vi`/`top` 这类全屏程序都是 ANSI 序列。自己解析 ANSI 等于重写一个终端
 * 模拟器；xterm 是这块的标准件，而且只在失败时才下载（这个文件属于懒加载分包）。
 *
 * 主题**固定深色**，不跟页面主题走：终端里的 ANSI 调色板是按深色底设计的，浅色底上
 * 默认前景色是白的，等于看不见。
 *
 * 数据面只有一条 MessagePort：页面发 `TerminalInput`（键盘/尺寸/关闭），VM 回
 * `TerminalOutput`（ready/data/exit/error）。见 `@dshweb/runtime` 的 protocol.ts。
 */
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { useEffect, useRef } from "react";

import type { TerminalInput, TerminalOutput } from "@dshweb/runtime/protocol";

import { t } from "../locale.ts";

export interface TerminalViewProps {
  /** 打开一条终端；VM 不在跑时抛错（面板按阶段决定要不要渲染这个组件）。 */
  readonly open: (size: { cols: number; rows: number }) => MessagePort;
  /** 弹窗是否可见：可见时把焦点给终端，用户不用先点一下才能打字。 */
  readonly active: boolean;
}

/** 屏幕缓冲区里最近的行，给 e2e/排障用（xterm 默认画在 canvas 上，DOM 里没有文字）。 */
function bufferText(terminal: Terminal, maxLines = 400): string {
  const buffer = terminal.buffer.active;
  const lines: string[] = [];
  const end = Math.min(buffer.length, buffer.baseY + buffer.cursorY + 1);
  for (let index = Math.max(0, end - maxLines); index < end; index += 1) {
    lines.push(buffer.getLine(index)?.translateToString(true) ?? "");
  }
  return lines.join("\n");
}

export function TerminalView({ open, active }: TerminalViewProps): React.JSX.Element {
  const hostRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<Terminal | null>(null);

  // 弹窗一打开就把焦点交给终端：点完「打开终端」（英文界面是 "Open terminal"）直接能打字。
  useEffect(() => {
    if (!active) return;
    const frame = requestAnimationFrame(() => terminalRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [active]);

  useEffect(() => {
    const container = hostRef.current;
    if (container === null) return;
    const terminal = new Terminal({
      convertEol: false,
      cursorBlink: true,
      fontFamily:
        '"SF Mono", "JetBrains Mono", "Fira Code", Consolas, "Liberation Mono", Menlo, "PingFang SC", "Microsoft YaHei", monospace',
      fontSize: 13,
      lineHeight: 1.35,
      scrollback: 5000,
      theme: {
        background: "#101215",
        foreground: "#e6e6e6",
        cursor: "#e6e6e6",
        cursorAccent: "#101215",
        selectionBackground: "#3b82f680",
      },
    });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(container);
    fit.fit();
    terminalRef.current = terminal;

    let port: MessagePort | null = null;
    try {
      port = open({ cols: terminal.cols, rows: terminal.rows });
    } catch (error) {
      terminal.write(
        `\r\n\x1b[31m${error instanceof Error ? error.message : String(error)}\x1b[0m\r\n`,
      );
    }
    const channel = port;
    if (channel === null) {
      return () => {
        if (terminalRef.current === terminal) terminalRef.current = null;
        terminal.dispose();
      };
    }

    channel.onmessage = (event: MessageEvent<TerminalOutput>): void => {
      const frame = event.data;
      if (frame.type === "data") {
        terminal.write(frame.data);
        return;
      }
      if (frame.type === "exit") {
        // 退出码/信号是真实值；外面那句"终端已退出"是界面文案（`locale.ts`）。
        const how =
          frame.code !== null
            ? `code ${String(frame.code)}`
            : `signal ${String(frame.signal ?? "?")}`;
        terminal.write(`\r\n\x1b[2m${t("rescue.terminal.exited", { how })}\x1b[0m\r\n`);
        return;
      }
      if (frame.type === "error") {
        terminal.write(`\r\n\x1b[31m${frame.message}\x1b[0m\r\n`);
      }
    };
    const send = (frame: TerminalInput): void => {
      try {
        channel.postMessage(frame);
      } catch {
        // 端口已关（VM 停了）：下一次输入自然什么也不会发生。
      }
    };
    terminal.onData((data) => send({ type: "write", data }));
    terminal.onResize(({ cols, rows }) => send({ type: "resize", cols, rows }));

    // fit 只在布局稳定后做一次：弹窗打开时容器尺寸会连续变化，每帧都 fit 会不停给 guest
    // 发 SIGWINCH，shell 于是反复重画提示符（屏幕上出现一串重复的提示符）。
    let frame = 0;
    const scheduleFit = (): void => {
      if (frame !== 0) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        // 弹窗关着时容器是 0×0：fit 会把 cols/rows 算成 0，等它重新可见时再算。
        if (container.clientWidth === 0 || container.clientHeight === 0) return;
        try {
          fit.fit();
        } catch {
          // 容器尺寸还没稳定：下一次 ResizeObserver 会再来一次。
        }
      });
    };
    const observer = new ResizeObserver(scheduleFit);
    observer.observe(container);
    // 排障/自动化入口：xterm 画在 canvas 上，屏幕内容读不到 DOM。
    (globalThis as { __dshwebRescueText?: () => string }).__dshwebRescueText = () =>
      bufferText(terminal);
    return () => {
      observer.disconnect();
      if (frame !== 0) cancelAnimationFrame(frame);
      send({ type: "close" });
      if (terminalRef.current === terminal) terminalRef.current = null;
      terminal.dispose();
    };
  }, [open]);

  return <div className="boot__rescue-terminal" ref={hostRef} />;
}
