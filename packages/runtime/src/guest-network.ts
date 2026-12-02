/**
 * guest 网络后端的组装（`network.path` 三选一 + 正交的 tailnet）。
 *
 *   - `wisp`：真 TCP（wisp 服务器）；tailnet 可共存，tailnet 之外的流量走 wisp。
 *   - `tailnet`：不配 wisp backend（`servers: []`，非 tailnet 流量如实失败），
 *     tailscale 必须带 `exitNode`——所有公网流量经出口节点，DNS 也走它。
 *   - `fallback`：guest 没有公网 backend；只有启用 tailnet 时才装 NIC（tailnet 内可达），
 *     没有 tailnet 就完全不装网卡（真没网络）。公网由 node 侧的浏览器回退负责。
 *
 * 内核固定跑在内层 Worker（`createKernel({ worker: true, shared: true })`），只收**纯数据**
 * 的 spec：`NetBackend` 对象不能跨线程，所以这里只产出 spec，由内层 Worker 自己
 * `wispBackend`。
 */
import type { NetSpec, TailscaleSpec } from "unkernel/web";

export type GuestNetworkPath = "wisp" | "tailnet" | "fallback";

export interface GuestNetworkSpecOptions {
  readonly path: GuestNetworkPath;
  /** `path === "wisp"`：至少一个服务器。 */
  readonly wispServers?: readonly string[];
  /** `path === "tailnet"`：出口节点（设备名或 100.x）。 */
  readonly tailnetExitNode?: string;
  /** 任何路径下都可以启用；缺省 = 不加入 tailnet。 */
  readonly tailscale?: TailscaleSpec;
}

/**
 * 创建内核用的网络 spec（纯数据，能跨线程）。
 *
 * @returns `null` = 不装 NIC（`fallback` 且没开 tailnet 的"彻底没网络"）。
 * @throws 配置自相矛盾（wisp 路径没有服务器、tailnet 路径没有出口节点）时，启动失败并
 *   写清缺什么——不能悄悄降级成另一种网络。
 */
export function createGuestNetworkSpec(options: GuestNetworkSpecOptions): NetSpec | null {
  const tailscale = options.tailscale;
  if (options.path === "wisp") {
    const servers = [...(options.wispServers ?? [])].filter((server) => server !== "");
    if (servers.length === 0) {
      throw new Error("network.path is 'wisp' but no wisp server is configured");
    }
    return {
      kind: "net",
      backend: { kind: "wisp", servers },
      ...(tailscale === undefined ? {} : { tailscale }),
    };
  }
  if (options.path === "tailnet") {
    if (tailscale === undefined) {
      throw new Error("network.path is 'tailnet' but tailscale is not enabled");
    }
    const exitNode = options.tailnetExitNode?.trim() ?? "";
    if (exitNode === "") {
      throw new Error("network.path is 'tailnet' but no exit node is configured");
    }
    return {
      kind: "net",
      // 没有 wisp：非 tailnet 流量由内核拒绝（不会悄悄从别的通道出去）。
      backend: { kind: "wisp", servers: [] },
      tailscale: { ...tailscale, exitNode },
    };
  }
  // fallback：只有 tailnet 时才需要网卡；没有 tailnet 就完全不装 NIC。
  if (tailscale === undefined) return null;
  return { kind: "net", backend: { kind: "wisp", servers: [] }, tailscale };
}
