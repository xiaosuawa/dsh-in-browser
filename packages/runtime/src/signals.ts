/**
 * guest 信号编号 → 名字。
 *
 * unkernel 的进程结束事件给的是 **guest 内的信号编号**（`{ type: "signal", signal: 15 }`），
 * 而 Node 的 `child_process` 契约是名字（`'SIGTERM'`）：`ChildProcess.signalCode` 与
 * `'exit'`/`'close'` 事件的值会被调用方直接拿去查表（execa 的
 * `signalsByName[signal].description` 就是一个例子）。把 `"15"` 这种数字字符串交出去，
 * 调用方会在 `undefined.description` 上抛 `TypeError`，真正的失败原因被盖掉。
 *
 * 表与 Linux 的 1–31 一致（guest 侧 kwcmd/kwtty 的同一张表）。
 */
export const SIGNAL_NAMES: Readonly<Record<number, string>> = {
  1: "SIGHUP",
  2: "SIGINT",
  3: "SIGQUIT",
  4: "SIGILL",
  5: "SIGTRAP",
  6: "SIGABRT",
  7: "SIGBUS",
  8: "SIGFPE",
  9: "SIGKILL",
  10: "SIGUSR1",
  11: "SIGSEGV",
  12: "SIGUSR2",
  13: "SIGPIPE",
  14: "SIGALRM",
  15: "SIGTERM",
  16: "SIGSTKFLT",
  17: "SIGCHLD",
  18: "SIGCONT",
  19: "SIGSTOP",
  20: "SIGTSTP",
  21: "SIGTTIN",
  22: "SIGTTOU",
  23: "SIGURG",
  24: "SIGXCPU",
  25: "SIGXFSZ",
  26: "SIGVTALRM",
  27: "SIGPROF",
  28: "SIGWINCH",
  29: "SIGIO",
  30: "SIGPWR",
  31: "SIGSYS",
};

/**
 * 把信号编号（或 `"15"`/`"TERM"` 这类写法）归一成 `'SIGTERM'` 形式。
 *
 * 未知编号保留 `SIG<n>`：名字查不到时也不能退回数字字符串，那正是 Node 侧会炸的形状。
 */
export function signalNameOf(signal: number | string): string {
  if (typeof signal === "number") return SIGNAL_NAMES[signal] ?? `SIG${String(signal)}`;
  const text = signal.trim();
  if (/^\d+$/u.test(text)) return signalNameOf(Number(text));
  const upper = text.toUpperCase();
  return upper.startsWith("SIG") ? upper : `SIG${upper}`;
}
