/**
 * 页面级启动配置的类型与**变化检测**。
 *
 * 从 `main.ts` 抽出来是为了能单测：Tailscale 曾经只改自己的字段时不会触发保存
 * （变化检测只认 wisp 的 mode/servers/routes），设置页显示"已保存"、重启后又变回去。
 * 这里把所有会影响下次启动的字段收在一处，保存与 `restartRequired` 共用。
 */

export interface PageNetworkConfig {
  /** `off` = guest 不装网卡；`wisp` = 经 wisp 服务器出网（guest 命令与宿主 Node 都走它）。 */
  mode: "off" | "wisp";
  /**
   * wisp 服务器（`ws://` / `wss://`）。启动时交给 unkernel 的 wisp 后端；多个会竞速。
   * 空数组 + mode=wisp 不会假装生效：`status.network.applied` 为 false。
   */
  servers: string[];
  /**
   * 没有 wisp 时的 guest 回退：`host → baseURL` 的**明文 HTTP** 路由表（unkernel `fetchRoutes`）。
   * 只对 HTTP:80 生效；与 wisp 并存时路由优先。空表 = 不启用。
   */
  routes: Record<string, string>;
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
  /** 出口节点（设备名或 100.x 地址）；空 = 不用。 */
  exitNode: string;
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
  /** guest 网络（wisp）。下次启动生效。 */
  network: PageNetworkConfig;
}

/** 路由表的稳定比较键（键排序后拼接，避免对象属性顺序影响"是否需要重启"）。 */
export function routesKey(routes: Record<string, string>): string {
  return Object.entries(routes)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([host, base]) => `${host}\u0001${base}`)
    .join("\u0000");
}

/** tailnet 配置的稳定比较键；每个字段都影响下次启动，不能漏（尤其 authKey/controlURL）。 */
export function tailscaleKey(config: PageTailscaleConfig): string {
  return [
    config.enabled ? "1" : "0",
    config.authKey,
    config.hostname,
    config.exitNode,
    config.acceptRoutes ? "1" : "0",
    config.controlURL,
  ].join("\u0001");
}

/**
 * 两次配置之间真正变化的顶层键。
 *
 * `network` 是复合键：wisp 模式、服务器、HTTP 路由与 tailnet 任一变化都算网络变化。
 * 保存（`config.set`）与"重启后生效"都只认这一份判断，避免出现"设置页说保存了、其实
 * 因为只改了 Tailscale 而没有落盘"这种分叉。
 */
export function pageConfigChangedKeys(before: PageConfig, after: PageConfig): string[] {
  const changed: string[] = [];
  if (after.dataDiskSizeMiB !== before.dataDiskSizeMiB) changed.push("dataDiskSizeMiB");
  if (after.cpus !== before.cpus) changed.push("cpus");
  if (after.memoryMiB !== before.memoryMiB) changed.push("memoryMiB");
  if (
    after.network.mode !== before.network.mode ||
    after.network.servers.join("\u0000") !== before.network.servers.join("\u0000") ||
    routesKey(after.network.routes) !== routesKey(before.network.routes) ||
    tailscaleKey(after.network.tailscale) !== tailscaleKey(before.network.tailscale)
  ) {
    changed.push("network");
  }
  return changed;
}
