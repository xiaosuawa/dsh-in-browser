/**
 * 页面控制面的数据形状与纯函数：字段来自 `parent.__dshwebBridge.control(...)`
 * （见 packages/app/src/main.ts），这里只做形状声明与投影/校验，不发请求、不读 DOM。
 *
 * 文案：导出的 `*_KEYS` 只放字典键，展示用的标签/取值由本文件在**调用时**经 `t()`
 * 翻译（`t` 与字典在 `./i18n.ts`），所以切语言后重渲染即可拿到新文案。
 */
import { formatDuration, formatMiB, formatUptime } from "@dshweb/plugin-kit";
import { t } from "./i18n.ts";

export interface Phase {
  readonly phase: string;
  readonly detail: string | null;
  readonly atMs: number;
}

/** Tailscale 节点的可展示状态（`status.network.tailscale.status`，不含任何密钥）。 */
export interface TailscaleStatusView {
  readonly state?: string;
  readonly name?: string;
  readonly addresses?: readonly string[];
  readonly exitNode?: {
    readonly selected?: string;
    readonly usable?: boolean;
    readonly reason?: string;
  } | null;
  readonly homeDERP?: number;
  readonly authURL?: string;
  readonly error?: string;
  readonly health?: readonly string[];
}

export interface MachineStatus {
  readonly phase?: string;
  readonly version?: string;
  readonly timestamp?: number;
  readonly uptimeMs?: number;
  readonly failure?: string | null;
  readonly vm?: {
    readonly state?: string;
    readonly startMs?: number | null;
    readonly cpus?: number;
    readonly memoryMiB?: number;
  };
  readonly dataDisk?: {
    readonly mode?: string | null;
    readonly persistent?: boolean;
    readonly sizeMiB?: number;
    readonly identity?: string | null;
    readonly notice?: string | null;
    readonly storagePersisted?: boolean | null;
    /** 实际后端：`opfs`（默认）或 `idb`（快照模式 / 环境不支持）。 */
    readonly backend?: string | null;
  };
  readonly dsh?: {
    readonly state?: string;
    readonly port?: number | null;
    readonly pid?: number | null;
    readonly failure?: string | null;
  };
  readonly network?: {
    readonly mode?: string;
    readonly servers?: readonly string[];
    /** 本次启动的明文 HTTP 路由回退（host → baseURL）；只有 HTTP:80 生效。 */
    readonly routes?: Readonly<Record<string, string>>;
    readonly applied?: boolean;
    readonly source?: string;
    /** tailnet：`enabled` 是配置，`status` 是 VM 里那个节点的真实快照（私钥不在其中）。 */
    readonly tailscale?: {
      readonly enabled?: boolean;
      readonly status?: TailscaleStatusView | null;
    };
  };
  readonly boot?: {
    readonly phases?: readonly Phase[];
    readonly assetsMs?: number | null;
    readonly machineReadyMs?: number | null;
    readonly dshReadyMs?: number | null;
    readonly liveMs?: number | null;
  };
  readonly page?: { readonly crossOriginIsolated?: boolean };
  readonly restartRequired?: readonly string[];
}

export interface VmMetrics {
  readonly timestamp: number;
  readonly kernel: {
    readonly uptimeMs: number;
    readonly cpus: number;
    readonly memoryMiB: number;
    readonly switches: number;
  };
  readonly guest: {
    readonly cpuBusyPct: number | null;
    readonly memoryTotalMiB: number | null;
    readonly memoryUsedMiB: number | null;
    readonly diskTotalMiB: number | null;
    readonly diskUsedMiB: number | null;
    readonly sampled: boolean;
    readonly error: string | null;
  };
  readonly block: {
    readonly reads: number;
    readonly writes: number;
    readonly readBytes: number;
    readonly writeBytes: number;
  };
  readonly net: {
    readonly rx: number;
    readonly tx: number;
    readonly tcpOpened: number;
    readonly dns: number;
  } | null;
  readonly vsock: {
    readonly open: number;
    readonly accepted: number;
    readonly connected: number;
  } | null;
  readonly dshPid?: number | null;
}

export interface PageNetwork {
  readonly mode: "off" | "wisp";
  readonly servers: readonly string[];
  /** 没有 wisp 时的明文 HTTP 回退（`host → baseURL`，仅 HTTP:80）；插件不编辑，只原样保留。 */
  readonly routes?: Readonly<Record<string, string>>;
  /** tailnet 配置（全是启动参数）；缺省 = 不加入。 */
  readonly tailscale?: PageTailscale;
}

/** `network.tailscale`：页面配置里的 tailnet 参数（`authKey` 是凭据，落 localStorage）。 */
export interface PageTailscale {
  readonly enabled?: boolean;
  readonly authKey?: string;
  readonly hostname?: string;
  readonly exitNode?: string;
  readonly acceptRoutes?: boolean;
  readonly controlURL?: string;
}

export interface PageConfig {
  readonly cpus: number;
  readonly memoryMiB: number;
  readonly dataDiskSizeMiB: number;
  readonly network: PageNetwork;
}

export interface ConfigState {
  readonly config: PageConfig;
  readonly defaults: PageConfig;
  readonly persisted: boolean;
  readonly restartRequired: readonly string[];
  readonly warnings: readonly string[];
}

/** `config.set` 的返回值：状态 + 这次真正改掉的顶层键（没有变化时为空数组）。 */
export interface ConfigWriteResult extends ConfigState {
  readonly changed: readonly string[];
}

export interface Draft {
  readonly cpus: number;
  readonly memoryMiB: number;
  readonly dataDiskGiB: number;
  readonly networkMode: "off" | "wisp";
  readonly wispText: string;
  readonly tailscaleEnabled: boolean;
  readonly tailscaleAuthKey: string;
  readonly tailscaleHostname: string;
  readonly tailscaleExitNode: string;
  readonly tailscaleAcceptRoutes: boolean;
  readonly tailscaleControlURL: string;
}

export interface DraftIssue {
  readonly field: string;
  readonly message: string;
}

export interface RowData {
  readonly label: string;
  readonly value: string;
  readonly tone?: "ok" | "warn" | "bad";
  readonly mono?: boolean;
}

export interface ProbeResult {
  readonly server: string;
  readonly ok: boolean;
  readonly ms: number;
  readonly error: string | null;
}

/** 状态词 → 字典键（`PHASE_KEYS` / `VM_KEYS` / `DSH_KEYS` 这类映射只放键，取值时才翻译）。 */
export const PHASE_KEYS: Record<string, string> = {
  boot: "phase.boot",
  live: "phase.live",
  failed: "phase.failed",
};
export const VM_KEYS: Record<string, string> = {
  cold: "vm.cold",
  booting: "vm.booting",
  running: "vm.running",
  failed: "vm.failed",
};
export const DSH_KEYS: Record<string, string> = {
  pending: "dsh.pending",
  ready: "dsh.ready",
  failed: "dsh.failed",
};
export const DISK_MODE_KEYS: Record<string, string> = {
  persistent: "disk.persistent",
  snapshot: "disk.snapshot",
};
export const RESTART_KEYS: Record<string, string> = {
  cpus: "restart.cpus",
  memoryMiB: "restart.memoryMiB",
  dataDiskSizeMiB: "restart.dataDiskSizeMiB",
  network: "restart.network",
};
/** 页签表：`labelKey` 交给 {@link tabs} 翻译（页签文案属于本包的命名空间）。 */
export const TABS = [
  { key: "overview", labelKey: "tab.overview" },
  { key: "settings", labelKey: "tab.settings" },
  { key: "data", labelKey: "tab.data" },
  { key: "about", labelKey: "tab.about" },
] as const;

/**
 * 页签的显示文案（按当前语言）。
 * @returns 页签键与翻译后的文案（顺序与 `TABS` 一致）。
 */
export function tabs(): ReadonlyArray<{ readonly key: string; readonly label: string }> {
  return TABS.map((tab) => ({ key: tab.key, label: t(tab.labelKey) }));
}

/**
 * 页面阶段的状态词。
 * @param phase `status.phase`（未知值原样显示）。
 * @returns 当前语言下的文案。
 */
export function phaseLabel(phase: string | undefined): string {
  const key = PHASE_KEYS[phase ?? ""];
  return key === undefined ? pick(phase, "—") : t(key);
}

/**
 * "重启后生效"提示里的配置键名。
 * @param key `restartRequired` 里的配置键（未知值原样显示）。
 * @returns 当前语言下的标签。
 */
export function restartLabel(key: string): string {
  const id = RESTART_KEYS[key];
  return id === undefined ? key : t(id);
}

const pick = <T>(value: T | null | undefined | "", fallback: T): T =>
  value === undefined || value === null || value === "" ? fallback : value;

const toneOf = (
  value: string | undefined,
  ok: readonly string[],
  bad: readonly string[],
): RowData["tone"] =>
  bad.includes(value ?? "") ? "bad" : ok.includes(value ?? "") ? "ok" : undefined;

export function describeStatus(status: MachineStatus | null): {
  readonly runtime: RowData[];
  readonly boot: RowData[];
  readonly phases: readonly Phase[];
} {
  if (status === null) return { runtime: [], boot: [], phases: [] };
  const vm = status.vm ?? {};
  const disk = status.dataDisk ?? {};
  const dsh = status.dsh ?? {};
  const net = status.network ?? {};
  const boot = status.boot ?? {};
  const page = status.page ?? {};
  const runtime: RowData[] = [
    {
      label: t("row.page"),
      value: phaseLabel(status.phase),
      tone: toneOf(status.phase, ["live"], ["failed"]),
    },
    {
      label: t("row.vm"),
      value: t("row.vmStarted", {
        state:
          VM_KEYS[vm.state ?? ""] === undefined ? pick(vm.state, "—") : t(VM_KEYS[vm.state ?? ""]),
        duration: formatDuration(vm.startMs, t),
      }),
      tone: toneOf(vm.state, ["running"], ["failed"]),
    },
    {
      label: t("row.dsh"),
      value:
        DSH_KEYS[dsh.state ?? ""] === undefined
          ? pick(dsh.state, "—")
          : t(DSH_KEYS[dsh.state ?? ""]),
      tone: toneOf(dsh.state, ["ready"], ["failed"]),
    },
    {
      label: t("row.webserver"),
      value: typeof dsh.port === "number" ? `127.0.0.1:${String(dsh.port)}` : "—",
      mono: true,
    },
    {
      label: t("row.guestPid"),
      value: typeof dsh.pid === "number" ? String(dsh.pid) : "—",
      mono: true,
    },
    { label: t("row.uptime"), value: formatUptime(status.uptimeMs, t) },
    {
      label: t("row.dataDisk"),
      value: t("value.diskDetail", {
        mode:
          DISK_MODE_KEYS[disk.mode ?? ""] === undefined
            ? pick(disk.mode, "—")
            : t(DISK_MODE_KEYS[disk.mode ?? ""]),
        size: formatMiB(disk.sizeMiB),
        backend: disk.backend === undefined || disk.backend === null ? "" : ` · ${disk.backend}`,
      }),
    },
    {
      label: t("row.network"),
      value:
        net.applied === true
          ? t("value.wispApplied", { count: net.servers?.length ?? 0 })
          : net.mode === "wisp"
            ? t("value.wispInactive")
            : t("value.offNetwork"),
      tone: net.applied === true ? "ok" : net.mode === "wisp" ? "warn" : undefined,
    },
    {
      label: t("row.tailnet"),
      value: describeTailscale(net.tailscale),
      ...(tailscaleTone(net.tailscale) === undefined ? {} : { tone: tailscaleTone(net.tailscale) }),
    },
    {
      label: t("row.crossOrigin"),
      value: page.crossOriginIsolated === true ? t("value.on") : t("value.off"),
      tone: page.crossOriginIsolated === true ? "ok" : "bad",
    },
  ];
  if (typeof dsh.failure === "string" && dsh.failure !== "") {
    runtime.push({ label: t("row.dshFailure"), value: dsh.failure, tone: "bad" });
  }
  if (typeof status.failure === "string" && status.failure !== "") {
    runtime.push({ label: t("row.pageFailure"), value: status.failure, tone: "bad" });
  }
  return {
    runtime,
    boot: [
      { label: t("row.machineReady"), value: formatDuration(boot.machineReadyMs, t) },
      { label: t("row.dshReady"), value: formatDuration(boot.dshReadyMs, t) },
      { label: t("row.liveReady"), value: formatDuration(boot.liveMs, t) },
    ],
    phases: boot.phases ?? [],
  };
}

export function draftFromConfig(config: PageConfig): Draft {
  const network = config.network ?? { mode: "off", servers: [] };
  const tailscale = network.tailscale ?? {};
  return {
    cpus: typeof config.cpus === "number" ? config.cpus : 2,
    memoryMiB: typeof config.memoryMiB === "number" ? config.memoryMiB : 2048,
    dataDiskGiB:
      typeof config.dataDiskSizeMiB === "number" ? Math.round(config.dataDiskSizeMiB / 1024) : 4,
    networkMode: network.mode === "wisp" ? "wisp" : "off",
    wispText: Array.isArray(network.servers) ? network.servers.join("\n") : "",
    tailscaleEnabled: tailscale.enabled === true,
    tailscaleAuthKey: typeof tailscale.authKey === "string" ? tailscale.authKey : "",
    tailscaleHostname: typeof tailscale.hostname === "string" ? tailscale.hostname : "",
    tailscaleExitNode: typeof tailscale.exitNode === "string" ? tailscale.exitNode : "",
    tailscaleAcceptRoutes: tailscale.acceptRoutes === true,
    tailscaleControlURL: typeof tailscale.controlURL === "string" ? tailscale.controlURL : "",
  };
}

export function parseServers(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const piece of text.split(/[\n,]/u)) {
    const value = piece.trim();
    if (value === "" || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

/**
 * wisp 服务器必须是 `ws://` / `wss://` 的**绝对** URL。
 *
 * 不能只靠 `new URL()`：WHATWG 解析器会把 `ws:/127.0.0.1:6001` 这种少一条斜杠的写法
 * 补成 `ws://127.0.0.1:6001/`（`protocol` 仍是 `ws:`），而运行时（unkernel/node-runtime）
 * 用 `^wss?://` 的字符串前缀校验，会直接抛错。这种值一旦落盘，下次启动就会因为一个
 * 网络配置把整台机器带崩，所以这里按运行时的规则校验。
 */
export function isWispUrl(value: string): boolean {
  if (!/^wss?:\/\//iu.test(value)) return false;
  try {
    const url = new URL(value);
    return (url.protocol === "ws:" || url.protocol === "wss:") && url.host !== "";
  } catch {
    return false;
  }
}

export function draftToPatch(draft: Draft): {
  cpus: number;
  memoryMiB: number;
  dataDiskSizeMiB: number;
  network: {
    mode: "off" | "wisp";
    servers: string[];
    tailscale: {
      enabled: boolean;
      authKey: string;
      hostname: string;
      exitNode: string;
      acceptRoutes: boolean;
      controlURL: string;
    };
  };
} {
  return {
    cpus: Number(draft.cpus),
    memoryMiB: Number(draft.memoryMiB),
    dataDiskSizeMiB: Math.round(Number(draft.dataDiskGiB) * 1024),
    network: {
      mode: draft.networkMode === "wisp" ? "wisp" : "off",
      servers: parseServers(draft.wispText),
      tailscale: {
        enabled: draft.tailscaleEnabled,
        authKey: draft.tailscaleAuthKey.trim(),
        hostname: draft.tailscaleHostname.trim(),
        exitNode: draft.tailscaleExitNode.trim(),
        acceptRoutes: draft.tailscaleAcceptRoutes,
        controlURL: draft.tailscaleControlURL.trim(),
      },
    },
  };
}

export function validateDraft(draft: Draft): DraftIssue[] {
  const issues: DraftIssue[] = [];
  if (!Number.isInteger(Number(draft.cpus)) || Number(draft.cpus) < 1 || Number(draft.cpus) > 8) {
    issues.push({ field: "cpus", message: t("validate.cpus") });
  }
  if (
    !Number.isInteger(Number(draft.memoryMiB)) ||
    Number(draft.memoryMiB) < 512 ||
    Number(draft.memoryMiB) > 8192
  ) {
    issues.push({ field: "memory", message: t("validate.memory") });
  }
  if (
    !Number.isInteger(Number(draft.dataDiskGiB)) ||
    Number(draft.dataDiskGiB) < 4 ||
    Number(draft.dataDiskGiB) > 64
  ) {
    issues.push({ field: "disk", message: t("validate.disk") });
  }
  const servers = parseServers(draft.wispText);
  if (servers.length > 8) issues.push({ field: "servers", message: t("validate.serversMax") });
  for (const server of servers) {
    if (!isWispUrl(server)) {
      issues.push({ field: "servers", message: t("validate.serversScheme", { server }) });
      break;
    }
  }
  if (draft.networkMode === "wisp" && servers.length === 0) {
    issues.push({ field: "servers", message: t("validate.serversRequired") });
  }
  if (draft.tailscaleEnabled) {
    const authKey = draft.tailscaleAuthKey.trim();
    if (authKey !== "" && !authKey.startsWith("tskey-")) {
      issues.push({ field: "tailscaleAuthKey", message: t("validate.authKey") });
    }
    const hostname = draft.tailscaleHostname.trim();
    if (hostname !== "" && !/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/iu.test(hostname)) {
      issues.push({ field: "tailscaleHostname", message: t("validate.hostname") });
    }
    const controlURL = draft.tailscaleControlURL.trim();
    if (controlURL !== "") {
      try {
        const url = new URL(controlURL);
        if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("scheme");
      } catch {
        issues.push({ field: "tailscaleControlURL", message: t("validate.controlURL") });
      }
    }
  }
  return issues;
}

export function isDraftDirty(draft: Draft | null, config: PageConfig | null): boolean {
  if (draft === null || config === null) return false;
  const patch = draftToPatch(draft);
  const savedServers = config.network?.servers ?? [];
  const savedTailscale = config.network?.tailscale ?? {};
  return (
    patch.cpus !== config.cpus ||
    patch.memoryMiB !== config.memoryMiB ||
    patch.dataDiskSizeMiB !== config.dataDiskSizeMiB ||
    patch.network.mode !== config.network?.mode ||
    patch.network.servers.join("\n") !== savedServers.join("\n") ||
    patch.network.tailscale.enabled !== (savedTailscale.enabled === true) ||
    patch.network.tailscale.authKey !== (savedTailscale.authKey ?? "") ||
    patch.network.tailscale.hostname !== (savedTailscale.hostname ?? "") ||
    patch.network.tailscale.exitNode !== (savedTailscale.exitNode ?? "") ||
    patch.network.tailscale.acceptRoutes !== (savedTailscale.acceptRoutes === true) ||
    patch.network.tailscale.controlURL !== (savedTailscale.controlURL ?? "")
  );
}

/** `TailscaleState` 的字典键（未知值原样显示，不猜）。 */
export const TAILSCALE_STATE_KEYS: Record<string, string> = {
  idle: "tailscale.state.idle",
  starting: "tailscale.state.starting",
  "needs-login": "tailscale.state.needsLogin",
  "needs-machine-auth": "tailscale.state.needsMachineAuth",
  connecting: "tailscale.state.connecting",
  running: "tailscale.state.running",
  stopped: "tailscale.state.stopped",
  "logged-out": "tailscale.state.loggedOut",
};

/**
 * tailnet 状态词（未知值原样显示）。
 * @param state `status.network.tailscale.status.state`。
 * @returns 当前语言下的状态文案。
 */
export function tailscaleStateLabel(state: string | undefined): string {
  const key = TAILSCALE_STATE_KEYS[state ?? ""];
  return key === undefined ? pick(state, t("value.unknown")) : t(key);
}

type TailscaleView = NonNullable<MachineStatus["network"]>["tailscale"];

/** 概览卡里 tailnet 那一行：关闭 / 已启用但还没起 / 状态 + 地址。 */
function describeTailscale(value: TailscaleView): string {
  if (value === undefined || value.enabled !== true) return t("tailscale.off");
  const status = value.status;
  if (status === null || status === undefined) return t("tailscale.enabledNoVm");
  const state = tailscaleStateLabel(status.state);
  const address = (status.addresses ?? [])[0];
  const base = typeof address === "string" && address !== "" ? `${state} · ${address}` : state;
  // 出口节点选了但不可用时，非 tailnet 流量会被拒绝：必须说出来，不能显示成"已连接"。
  const exit = status.exitNode;
  if (exit !== undefined && exit !== null && exit.usable === false) {
    const suffix =
      exit.selected === undefined
        ? t("tailscale.exitUnavailable")
        : t("tailscale.exitUnavailableNamed", { name: exit.selected });
    return `${base} · ${suffix}`;
  }
  return base;
}

function tailscaleTone(value: TailscaleView): "ok" | "warn" | "bad" | undefined {
  if (value === undefined || value.enabled !== true) return undefined;
  const status = value.status;
  if (status === null || status === undefined) return "warn";
  if (status.state === "running") {
    const exit = status.exitNode;
    return exit !== undefined && exit !== null && exit.usable === false ? "warn" : "ok";
  }
  if (status.state === "stopped" || status.state === "logged-out") return "bad";
  return "warn";
}
