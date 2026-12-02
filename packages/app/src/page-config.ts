/**
 * 页面级启动配置的类型与**变化检测**。
 *
 * 从 `main.ts` 抽出来是为了能单测：Tailscale 曾经只改自己的字段时不会触发保存
 * （变化检测只认旧 wisp 字段），设置页显示"已保存"、重启后又变回去。这里把所有会影响
 * 下次启动的字段收在一处，保存与 `restartRequired` 共用。
 *
 * 网络模型（2026-12 重做）：`network.path` 三选一 + **正交**的 tailnet；出口节点只在
 * `tailnet` 路径下出现，避免"fallback 又配了 exit node"这种语义歧义。
 */

/** 公网出网路径。 */
export type NetworkPath = "wisp" | "tailnet" | "fallback";
/** `fallback` 路径的子模式：只有 node 走浏览器回退，或者彻底没有公网。 */
export type NetworkFallbackMode = "node" | "none";

export interface PageNetworkConfig {
  /** 公网出网路径。 */
  path: NetworkPath;
  /** `path === "wisp"`：wisp 服务器（`ws://` / `wss://`，至少一个）。 */
  wispServers: string[];
  /** `path === "fallback"`：`node` = 只有 DSH 走浏览器回退；`none` = 没有公网。 */
  fallbackMode: NetworkFallbackMode;
  /** `path === "tailnet"`：出口节点（设备名或 100.x）。 */
  tailnetExitNode: string;
  /** 加入 tailnet（unkernel `NetSpec.tailscale`）；关掉时其余键保留但不生效。 */
  tailscale: PageTailscaleConfig;
}

/**
 * Tailscale 配置（全是启动参数）。
 *
 * `authKey` 是**凭据**：它存在 localStorage，和别的启动参数一起被读取；登录成功后节点身份
 * （三把私钥）由 VM Worker 单独写 IndexedDB，不回页面。没有 authKey 时走交互登录，
 * control 给的 URL 经 `status.network.tailscale.authURL` 暴露。
 */
export interface PageTailscaleConfig {
  enabled: boolean;
  /** pre-auth key（`tskey-auth-…`）；留空 = 交互登录。 */
  authKey: string;
  /** 节点名（tailnet 里显示成 `<hostname>.<tailnet>.ts.net`）；空 = 由 unkernel 决定。 */
  hostname: string;
  /** 同时接受 peer 通告的子网路由（tailscaled 的 `--accept-routes`）。 */
  acceptRoutes: boolean;
  /** headscale 的 control 地址；空 = Tailscale 官方 control。 */
  controlURL: string;
}

export interface PageConfig {
  /**
   * 请求的数据盘大小（MiB）。下次启动生效：unkernel 的盘只增不减，而且实际大小还受
   * 内核里数据盘模板下限约束（模板 4 GiB，配更小不会缩小）——实际值看
   * `status.dataDisk.sizeMiB`，这里是"请求值"。
   */
  dataDiskSizeMiB: number;
  /** guest vCPU 数。下次启动生效。 */
  cpus: number;
  /** guest 内存（MiB）。下次启动生效；分配失败时内核会回退，以 `status.vm.memoryMiB` 为准。 */
  memoryMiB: number;
  /** guest 网络。下次启动生效。 */
  network: PageNetworkConfig;
}

/** tailnet 配置的稳定比较键；每个字段都影响下次启动，不能漏（尤其 authKey/controlURL）。 */
export function tailscaleKey(config: PageTailscaleConfig): string {
  return [
    config.enabled ? "1" : "0",
    config.authKey,
    config.hostname,
    config.acceptRoutes ? "1" : "0",
    config.controlURL,
  ].join("\u0001");
}

/** 网络配置的稳定比较键：路径、wisp 列表、fallback 子模式、出口节点、tailnet 全都要算。 */
export function networkKey(network: PageNetworkConfig): string {
  return [
    network.path,
    network.wispServers.join("\u0000"),
    network.fallbackMode,
    network.tailnetExitNode,
    tailscaleKey(network.tailscale),
  ].join("\u0001");
}

/**
 * 两次配置之间真正变化的顶层键。
 *
 * `network` 是复合键：路径、wisp 服务器、fallback 子模式、出口节点与 tailnet 任一变化都算
 * 网络变化。保存（`config.set`）与"重启后生效"都只认这一份判断。
 */
export function pageConfigChangedKeys(before: PageConfig, after: PageConfig): string[] {
  const changed: string[] = [];
  if (after.dataDiskSizeMiB !== before.dataDiskSizeMiB) changed.push("dataDiskSizeMiB");
  if (after.cpus !== before.cpus) changed.push("cpus");
  if (after.memoryMiB !== before.memoryMiB) changed.push("memoryMiB");
  if (networkKey(after.network) !== networkKey(before.network)) changed.push("network");
  return changed;
}
