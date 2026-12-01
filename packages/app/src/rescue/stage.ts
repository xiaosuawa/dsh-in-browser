/**
 * 失败阶段 → 能给用户什么工具。
 *
 * 启动分两段：unkernel 的 VM 起来之后才有 guest，DSH 只是 guest 里的一个普通进程。所以
 * 失败时还能做什么，取决于卡在哪一段：
 *
 * - **内核在跑、启动没走完**（挂盘 / capd / DSH）：交互式终端可用（真 PTY，与 DSH 无关），
 *   配置改完重启即可生效，导出与清除也在。
 * - **VM 也没起来**：命令没有地方执行，只留配置、导出与清除 —— 配置读写 localStorage、
 *   导出/清除只碰已落盘的数据块，都不需要 guest。
 *
 * 纯函数、不碰 DOM：单测钉住"VM 没起来就没有终端"这条规则。
 */

export interface RescueStage {
  /** 终端是否可用。 */
  readonly terminal: boolean;
  /** 给用户看的一段话：现在能做什么、为什么少了某些工具。 */
  readonly summary: string;
}

export function rescueStage(machineRunning: boolean): RescueStage {
  return machineRunning
    ? {
        terminal: true,
        summary:
          "VM 正在运行，启动没有走完。「打开终端」启动 VM 内的 shell，可以用它排查并修复；「配置 VM」与 DSH 设置页使用同一份表单（保存后重启生效）；清除前可先导出。",
      }
    : {
        terminal: false,
        summary:
          "VM 启动失败，终端不可用，仍可「配置 VM」（填错的网络/资源配置是最常见的失败原因之一）或先导出，再清除数据盘与配置。",
      };
}
