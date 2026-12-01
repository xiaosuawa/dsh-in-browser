/**
 * guest 网络后端的组装：
 *   - `wisp`：真 TCP（有服务器时）；
 *   - `fetchRoutes`：没有 wisp（或与 wisp 并存）时，把指定 host 的**明文 HTTP:80** 用页面
 *     fetch 代答，其它名字/连接一律拒绝。这是 guest 侧唯一的"无 wisp 回退"，只覆盖 HTTP；
 *   - `tailscale`：加入 tailnet（unkernel 的 Tailscale 节点跑在**宿主侧**，经 DERP 中继
 *     WireGuard，不需要 UDP）。tailnet 之外的流量仍旧走 `backend`，所以它可以单独存在
 *     （此时 `servers` 为空：非 tailnet 连接如实失败 "wisp server unavailable"）。
 *
 * 内核固定跑在内层 Worker（`createKernel({ worker: true, shared: true })`），只收**纯数据**
 * 的 spec：`NetBackend` 对象不能跨线程，所以这里只产出 spec，由内层 Worker 自己
 * `wispBackend` + `fetchRoutes`。
 */
import type { NetSpec, TailscaleSpec } from "unkernel/web";

export interface GuestNetworkSpecOptions {
  readonly servers: readonly string[];
  /**
   * `host → baseURL` 的明文 HTTP 路由表（unkernel `fetchRoutes`）。
   * 没有 wisp 时只靠它出网；只有 HTTP:80 生效。
   */
  readonly routes?: Readonly<Record<string, string>>;
  /** 加入 tailnet（`NetSpec.tailscale`）；事件由 `createKernel` 的 `onTailscale` 收。 */
  readonly tailscale?: TailscaleSpec;
}

/**
 * 创建内核用的网络 spec（纯数据，能跨线程）。
 *
 * unkernel `buildNet` 对 `backend.kind === "wisp"` 的 routes 走 `fetchRoutes`：没有 wisp 时
 * 只有路由表里的名字能用，且仅 HTTP:80；其它名字/连接如实失败。
 */
export function createGuestNetworkSpec(options: GuestNetworkSpecOptions): NetSpec {
  const servers = [...options.servers];
  const routes = Object.entries(options.routes ?? {}).filter(
    ([host, base]) => host !== "" && base !== "",
  );
  if (servers.length === 0 && routes.length === 0 && options.tailscale === undefined) {
    throw new Error(
      "guest network needs at least one wisp server, one fetch route or a tailnet; " +
        "with none of them the guest would silently have no network",
    );
  }
  return {
    kind: "net",
    backend: {
      kind: "wisp",
      servers,
      ...(routes.length === 0 ? {} : { routes: Object.fromEntries(routes) }),
    },
    ...(options.tailscale === undefined ? {} : { tailscale: options.tailscale }),
  };
}
