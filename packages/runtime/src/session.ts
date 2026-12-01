/**
 * 机器的状态机：机器可丢弃（没有快照与休眠），所以只有四态。
 * `start()` 只能从 cold 走 booting，失败进 failed，重试回到 cold。
 *
 * 允许的转移（图里没有的一律是 bug）：
 *
 *   cold    → booting
 *   booting → running | failed
 *   running → failed | cold
 *   failed  → cold
 *
 * 这里只有类型、没有守卫函数：没有任何调用点会在运行期查转移表，写一个没人用的
 * `canTransition` 只会让"状态机"看起来被强制，其实没有。
 */

export type MachineState =
  /** 没有机器（首次打开、或上一次失败后被重置）。 */
  | "cold"
  /** 正在冷启动到 capability 就绪。 */
  | "booting"
  /** capability server 在监听，可以服务文件/进程请求。 */
  | "running"
  /** 启动失败（镜像坏了、数据盘挂不上、capability 起不来）。页面给出真实原因。 */
  | "failed";
