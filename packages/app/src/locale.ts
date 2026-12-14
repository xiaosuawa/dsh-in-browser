/**
 * 页面壳自己的 i18n 运行时（无框架、无依赖）。
 *
 * 页面壳不是 DSH 插件，拿不到 cordis 上下文与 `locale` 服务，所以这里按插件侧
 * （`packages/plugin-kit/src/i18n.ts`）的同一套字典约定自己实现最小的一份：
 *
 *   - `zh` 是键集来源（先写中文），`en` 是它的精确镜像（键、`{placeholder}` 名一一对应）；
 *   - `t(key, params?)` 用 `params` 填 `{name}`，缺键原样返回键名；
 *   - 当前语言查不到某个键时落到英文；未知语言（`fr` 之类）整体落到英文；
 *   - 平铺的点分键名，按区域分组（`boot.*`、`notice.*`、`config.warn.*`、`rescue.*`）。
 *
 * 模块加载时只做一次语言解析（`resolveShellLocale()`），之后 `t()` 读的是同一份模块级
 * 状态。`setShellLocale()` 给 `?lang=` 路径与单测用。
 *
 * 这个文件**不 import 任何东西**（也不碰 React）：`packages/app/test/locale.test.mjs`
 * 直接用 Node 跑它（Node 24 原生剥 TS 类型），所以模块顶层不能有 DOM 依赖。
 */

/** 界面语言 id（BCP 47 风格，取主语言子标签：`zh` / `en`）。 */
export type ShellLocale = string;

/** 一份语言的字典：扁平键 → 模板字符串。 */
export type Dictionary = Readonly<Record<string, string>>;

/** 语言偏好的存储键：`?lang=` 显式指定后写在这里，刷新仍生效。 */
export const SHELL_LOCALE_STORAGE_KEY = "dshweb-locale";

/** 兜底语言：未知语言、缺键都落到它（英文是产品默认语言）。 */
export const FALLBACK_SHELL_LOCALE: ShellLocale = "en";

/** 有字典的语言（主语言子标签）；其余语言一律按英文渲染。 */
const SUPPORTED_LOCALES: readonly string[] = ["en", "zh"];

/** 简体中文字典（键集来源）。 */
export const SHELL_ZH: Dictionary = {
  // 加载页：阶段提示与失败页静态文案（`index.html` 里是英文默认值，`main.ts` 启动即替换）
  "boot.phase.checking": "正在检查浏览器能力…",
  "boot.phase.clearing": "正在清理这台设备上的持久数据…",
  "boot.phase.serviceWorker": "正在注册转发服务…",
  "boot.phase.startingVm": "正在启动 Linux 虚拟机…",
  "boot.phase.loadingKernel": "正在加载 Linux 内核…",
  "boot.phase.preparingDataDisk": "正在准备数据盘…",
  "boot.phase.startingKernel": "正在启动内核…",
  "boot.phase.mountingImage": "正在挂载 DeepSeek Harness 镜像…",
  "boot.phase.mountingDataDisk": "正在挂载数据盘…",
  "boot.phase.waitingForServices": "等待操作服务就绪…",
  "boot.phase.startingDsh": "正在启动 DeepSeek Harness…",
  "boot.phase.connectingHost": "正在连接另一个标签页里的主机…",
  "boot.detail.port": "端口 {port}",
  "boot.detail.resettingDataDisk": "重置数据盘",
  "boot.failure.title": "启动失败",
  "boot.failure.hint": "刷新页面可重试",

  // 顶部提示条（"数据是否保留"这类必须说清的事实）
  "notice.close": "关闭提示",
  "notice.noWebLocks":
    "这个浏览器不支持 Web Locks；数据盘仍挂在 OPFS 上，OPFS 自己是独占的（第二个标签页打不开），" +
    "所以这里直接使用持久数据盘。",
  "notice.dataDiskExported": "已导出数据盘（{size}，gzip）",
  "notice.noPersistentDataDisk": "本页没有持久数据盘，会话/插件/配置的改动不会保留。{reason}",
  "notice.otherTabHoldsDataDisk": "另一个标签页持有持久数据盘。",
  "notice.opfsUnavailable": "OPFS 不可用。",
  "notice.uncleanShutdown": "上次页面未正常关闭；已从持久数据盘启动，会话和配置应仍在。",
  "notice.platformMode": "平台模式：机器已就绪，本次启动不运行 DSH（app=none）。",

  // 页面配置校验的诊断（`control("config.get"/"config.set")` 的 warnings，设置页逐条原样展示）。
  // 键名、收到的值、上限这些必须原样出现在句子里 —— 用户要按它去改配置。
  "config.warn.patchNotObject": "配置必须是一个对象；这次写入已忽略",
  "config.warn.unknownKey": "未知配置项 {key}，已忽略",
  "config.warn.dataDiskSizeInvalid":
    "dataDiskSizeMiB 必须是 {min}–{max} 的整数（内核模板下限 4 GiB），收到 {value}，已忽略",
  "config.warn.cpusInvalid": "cpus 必须是 {min}–{max} 的整数，收到 {value}，已忽略",
  "config.warn.memoryInvalid": "memoryMiB 必须是 {min}–{max} 的整数，收到 {value}，已忽略",
  "config.warn.networkNotObject": "network 必须是一个对象，已忽略",
  "config.warn.unknownNetworkKey": "未知网络配置项 network.{key}，已忽略",
  "config.warn.networkModeInvalid": 'network.mode 只能是 "off" 或 "wisp"，收到 {value}，已忽略',
  "config.warn.serversNotArray": "network.servers 必须是字符串数组，已忽略",
  "config.warn.wispServerInvalid": "wisp 服务器 {url} 不是 ws:// 或 wss:// 地址，已忽略",
  "config.warn.serversDropped": "network.servers 有 {count} 项为空/非法/重复，已忽略",
  "config.warn.serversOverLimit": "最多保存 {max} 个 wisp 服务器，多的已忽略",
  "config.warn.routesDropped": "network.routes 有 {count} 项 host/baseURL 非法，已忽略",
  "config.warn.wispWithoutServers":
    "wisp 路径还没有服务器地址：本次启动不会装网卡（applied=false）",
  "config.warn.tailnetExitNodeRequired": "仅 tailnet 路径没有出口节点：公网不会生效",
  "config.warn.tailnetNeedsTailscale": "仅 tailnet 路径没有启用 Tailscale：网络不会生效",
  "config.warn.tailscaleWithoutAuthKey":
    "Tailscale 没有 authKey：第一次启动要交互登录（登录地址会出现在设置项中）",
  "config.warn.tailscaleNotObject": "network.tailscale 必须是一个对象，已忽略",
  "config.warn.unknownTailscaleKey": "未知网络配置项 network.tailscale.{key}，已忽略",
  "config.warn.tailscaleEnabledInvalid": "network.tailscale.enabled 必须是布尔值，已忽略",
  "config.warn.tailscaleAuthKeyNotString": "network.tailscale.authKey 必须是字符串，已忽略",
  "config.warn.tailscaleAuthKeyPrefix":
    "network.tailscale.authKey 不是 tskey- 开头的 pre-auth key，已忽略",
  "config.warn.tailscaleHostnameNotString": "network.tailscale.hostname 必须是字符串，已忽略",
  "config.warn.tailscaleHostnameInvalid":
    "network.tailscale.hostname {hostname} 不是合法主机名，已忽略",
  "config.warn.tailscaleExitNodeNotString": "network.tailscale.exitNode 必须是字符串，已忽略",
  "config.warn.tailscaleAcceptRoutesInvalid": "network.tailscale.acceptRoutes 必须是布尔值，已忽略",
  "config.warn.tailscaleControlUrlNotString": "network.tailscale.controlURL 必须是字符串，已忽略",
  "config.warn.tailscaleControlUrlInvalid":
    "network.tailscale.controlURL 必须是 http(s) 地址，已忽略",
  "config.warn.legacyNotObject": "v1 配置不是对象，已回退默认值",
  "config.warn.legacyDiskTooSmall":
    "v1 配置的数据盘 {size} MiB 低于内核模板的 4 GiB，已按 4 GiB 处理",
  "config.warn.legacyMigrated": "已从 v1 配置迁移；保存设置后会写入 v2 格式",
  "config.warn.storageUnavailable": "浏览器禁用了 localStorage：配置只在本次页面存活，刷新即失",
  "config.warn.storageWriteRefused": "浏览器拒绝写入 localStorage：配置只在本次页面存活，刷新即失",
  "config.warn.legacyReadFailed": "v1 配置读取失败（{error}），已回退默认值",
  "config.warn.readFailed": "配置读取失败（{error}），已回退默认值",

  // 失败页的抢救面板
  "rescue.aria": "抢救工具",
  "rescue.stage.running":
    "VM 正在运行，启动没有走完。「打开终端」启动 VM 内的 shell，可以用它排查并修复；" +
    "「配置 VM」与 DSH 设置页使用同一份表单（保存后重启生效）；清除前可先导出。",
  "rescue.stage.stopped":
    "VM 启动失败，终端不可用，仍可「配置 VM」（填错的网络/资源配置是最常见的失败原因之一）" +
    "或先导出，再清除数据盘与配置。",
  "rescue.terminal.open": "打开终端",
  "rescue.terminal.dialog": "抢救终端",
  "rescue.terminal.heading": "抢救终端 · 关掉弹窗不会结束这个 shell",
  "rescue.terminal.close": "关闭终端",
  "rescue.terminal.exited": "[终端已退出：{how}]",
  "rescue.export.action": "导出数据盘",
  "rescue.export.running": "导出中…",
  "rescue.export.status": "正在导出数据盘…",
  "rescue.export.done": "已导出数据盘",
  "rescue.export.failed": "导出失败：{error}",
  "rescue.clear.action": "清除数据盘与配置",
  "rescue.clear.confirm":
    "清除数据盘会删除 /data 下的全部内容（会话、插件），并同时清除本页的启动配置" +
    "（vCPU/内存/数据盘/网络/Tailscale），且无法恢复。确定继续？",
  "rescue.clear.status": "正在清除数据盘与页面配置并重启…",
  "rescue.clear.failed": "清除失败：{error}",
  "rescue.restart.action": "重新启动",
  "rescue.restart.status": "正在重新启动…",
  "rescue.config.open": "配置 VM",
  "rescue.config.dialog": "配置虚拟机",
  "rescue.config.heading": "配置虚拟机 · 与 DSH 设置页使用同一份表单；保存后重启页面生效",
  "rescue.config.close": "关闭配置",
  "rescue.config.note": "保存只写配置；重启后 VM 与 DSH 才会按新参数启动。",
  "rescue.config.unchanged": "设置没有变化，无需保存。",
  "rescue.config.savedUnpersisted": "已保存，但浏览器拒绝写入 localStorage：只在本次页面存活。",
  "rescue.config.saved": "配置已保存；重启页面后生效（数据盘与 guest 里的文件不受影响）。",
  "rescue.config.reset": "已填入默认值；点「保存设置」后写入（重启后生效）。",
  "rescue.config.saveFailed": "保存失败：{error}",
  "rescue.config.probeEmpty": "先填写至少一个 wisp 服务器地址",
  "rescue.config.probeFailed": "测试失败：{error}",
};

/** `SHELL_ZH` 的英文镜像（键与占位名必须一一对应）。 */
export const SHELL_EN: Dictionary = {
  "boot.phase.checking": "Checking the browser capabilities…",
  "boot.phase.clearing": "Clearing the persistent data on this device…",
  "boot.phase.serviceWorker": "Registering the forwarding service…",
  "boot.phase.startingVm": "Starting the Linux virtual machine…",
  "boot.phase.loadingKernel": "Loading the Linux kernel…",
  "boot.phase.preparingDataDisk": "Preparing the data disk…",
  "boot.phase.startingKernel": "Starting the kernel…",
  "boot.phase.mountingImage": "Mounting the DeepSeek Harness image…",
  "boot.phase.mountingDataDisk": "Mounting the data disk…",
  "boot.phase.waitingForServices": "Waiting for the operation services…",
  "boot.phase.startingDsh": "Starting DeepSeek Harness…",
  "boot.phase.connectingHost": "Connecting to the host in another tab…",
  "boot.detail.port": "Port {port}",
  "boot.detail.resettingDataDisk": "Resetting the data disk",
  "boot.failure.title": "Startup failed",
  "boot.failure.hint": "Reload the page to try again",

  "notice.close": "Dismiss the notice",
  "notice.noWebLocks":
    "This browser has no Web Locks; the data disk still lives on OPFS, which is exclusive on its own " +
    "(a second tab cannot open it), so this page uses the persistent data disk directly.",
  "notice.dataDiskExported": "Exported the data disk ({size}, gzip)",
  "notice.noPersistentDataDisk":
    "This page has no persistent data disk; changes to sessions, plugins, and configuration will not be kept. {reason}",
  "notice.otherTabHoldsDataDisk": "Another tab holds the persistent data disk.",
  "notice.opfsUnavailable": "OPFS is unavailable.",
  "notice.uncleanShutdown":
    "The previous page did not shut down cleanly; started from the persistent data disk, so sessions and configuration should still be there.",
  "notice.platformMode": "Platform mode: the machine is ready and DSH is not running (app=none).",

  // Page-configuration diagnostics (the settings page shows these `warnings` verbatim).
  // Keys, received values and limits stay verbatim: the user fixes the configuration by them.
  "config.warn.patchNotObject": "The configuration must be an object; this write was ignored.",
  "config.warn.unknownKey": "Unknown configuration key {key}; ignored.",
  "config.warn.dataDiskSizeInvalid":
    "dataDiskSizeMiB must be an integer between {min} and {max} (the kernel template floor is 4 GiB); received {value}, ignored.",
  "config.warn.cpusInvalid":
    "cpus must be an integer between {min} and {max}; received {value}, ignored.",
  "config.warn.memoryInvalid":
    "memoryMiB must be an integer between {min} and {max}; received {value}, ignored.",
  "config.warn.networkNotObject": "network must be an object; ignored.",
  "config.warn.unknownNetworkKey": "Unknown network configuration key network.{key}; ignored.",
  "config.warn.networkModeInvalid":
    'network.mode must be "off" or "wisp"; received {value}, ignored.',
  "config.warn.serversNotArray": "network.servers must be an array of strings; ignored.",
  "config.warn.wispServerInvalid": "wisp server {url} is not a ws:// or wss:// URL; ignored.",
  "config.warn.serversDropped":
    "network.servers has {count} empty/invalid/duplicate entries; ignored.",
  "config.warn.serversOverLimit": "At most {max} wisp servers are stored; the others were ignored.",
  "config.warn.routesDropped": "network.routes has {count} invalid host/baseURL entries; ignored.",
  "config.warn.wispWithoutServers":
    "the wisp path has no server address yet: this start installs no NIC (applied=false).",
  "config.warn.tailnetExitNodeRequired":
    "The tailnet path has no exit node: public egress will not be applied.",
  "config.warn.tailnetNeedsTailscale":
    "The tailnet path needs Tailscale enabled: the network will not be applied.",
  "config.warn.tailscaleWithoutAuthKey":
    "Tailscale has no authKey: the first start needs an interactive login (the login URL appears in the status panel).",
  "config.warn.tailscaleNotObject": "network.tailscale must be an object; ignored.",
  "config.warn.unknownTailscaleKey":
    "Unknown network configuration key network.tailscale.{key}; ignored.",
  "config.warn.tailscaleEnabledInvalid": "network.tailscale.enabled must be a boolean; ignored.",
  "config.warn.tailscaleAuthKeyNotString": "network.tailscale.authKey must be a string; ignored.",
  "config.warn.tailscaleAuthKeyPrefix":
    "network.tailscale.authKey is not a pre-auth key starting with tskey-; ignored.",
  "config.warn.tailscaleHostnameNotString": "network.tailscale.hostname must be a string; ignored.",
  "config.warn.tailscaleHostnameInvalid":
    "network.tailscale.hostname {hostname} is not a valid host name; ignored.",
  "config.warn.tailscaleExitNodeNotString": "network.tailscale.exitNode must be a string; ignored.",
  "config.warn.tailscaleAcceptRoutesInvalid":
    "network.tailscale.acceptRoutes must be a boolean; ignored.",
  "config.warn.tailscaleControlUrlNotString":
    "network.tailscale.controlURL must be a string; ignored.",
  "config.warn.tailscaleControlUrlInvalid":
    "network.tailscale.controlURL must be an http(s) URL; ignored.",
  "config.warn.legacyNotObject":
    "The v1 configuration is not an object; fell back to the defaults.",
  "config.warn.legacyDiskTooSmall":
    "The v1 data disk of {size} MiB is below the kernel template's 4 GiB; treated as 4 GiB.",
  "config.warn.legacyMigrated":
    "Migrated from the v1 configuration; saving the settings writes the v2 format.",
  "config.warn.storageUnavailable":
    "The browser disabled localStorage: this configuration only lasts for this page and is lost on a reload.",
  "config.warn.storageWriteRefused":
    "The browser refused the localStorage write: this configuration only lasts for this page and is lost on a reload.",
  "config.warn.legacyReadFailed":
    "Failed to read the v1 configuration ({error}); fell back to the defaults.",
  "config.warn.readFailed":
    "Failed to read the configuration ({error}); fell back to the defaults.",

  "rescue.aria": "Rescue tools",
  "rescue.stage.running":
    'The VM is running, but startup did not finish. "Open terminal" starts a shell inside the VM for ' +
    'troubleshooting and repairs; "Configure VM" uses the same form as the DSH settings page (a restart ' +
    "applies it); export before clearing if you need the data.",
  "rescue.stage.stopped":
    'The VM failed to start, so the terminal is unavailable. You can still use "Configure VM" (a wrong ' +
    "network or resource setting is one of the most common causes) or export the data, then clear the data disk and configuration.",
  "rescue.terminal.open": "Open terminal",
  "rescue.terminal.dialog": "Rescue terminal",
  "rescue.terminal.heading": "Rescue terminal · closing this dialog does not end the shell",
  "rescue.terminal.close": "Close terminal",
  "rescue.terminal.exited": "[terminal exited: {how}]",
  "rescue.export.action": "Export data disk",
  "rescue.export.running": "Exporting…",
  "rescue.export.status": "Exporting the data disk…",
  "rescue.export.done": "Exported the data disk",
  "rescue.export.failed": "Export failed: {error}",
  "rescue.clear.action": "Clear data disk and config",
  "rescue.clear.confirm":
    "Clearing the data disk deletes everything under /data (sessions, plugins) and also clears this page's " +
    "startup configuration (vCPU/memory/data disk/network/Tailscale); this cannot be undone. Continue?",
  "rescue.clear.status": "Clearing the data disk and page configuration, then restarting…",
  "rescue.clear.failed": "Clear failed: {error}",
  "rescue.restart.action": "Restart",
  "rescue.restart.status": "Restarting…",
  "rescue.config.open": "Configure VM",
  "rescue.config.dialog": "Configure virtual machine",
  "rescue.config.heading":
    "Configure virtual machine · same form as the DSH settings page; changes take effect after the page restarts",
  "rescue.config.close": "Close configuration",
  "rescue.config.note":
    "Saving only writes the configuration; the VM and DSH start with the new values after a restart.",
  "rescue.config.unchanged": "No changes to save.",
  "rescue.config.savedUnpersisted":
    "Saved, but the browser refused the localStorage write: it only lasts for this page.",
  "rescue.config.saved":
    "Configuration saved; it takes effect after the page restarts (the data disk and files in the guest are unaffected).",
  "rescue.config.reset":
    'Defaults filled in; press "Save settings" to write them (applies after a restart).',
  "rescue.config.saveFailed": "Save failed: {error}",
  "rescue.config.probeEmpty": "Enter at least one wisp server address first",
  "rescue.config.probeFailed": "Test failed: {error}",
};

/** 查找链上的字典：只有这两份，其余语言落到英文。 */
const DICTIONARIES: Readonly<Record<string, Dictionary | undefined>> = {
  zh: SHELL_ZH,
  en: SHELL_EN,
};

/**
 * 取 BCP 47 标签的主语言子标签（`zh-CN` → `zh`、`EN` → `en`）。
 * @param tag 语言标签。
 * @returns 小写主语言子标签（可能是空串）。
 */
function primaryLocale(tag: string): string {
  return tag.trim().toLowerCase().split(/[-_]/u)[0] ?? "";
}

/**
 * 把任意候选值归一成受支持的语言 id。
 * @param value 语言标签（`?lang=`、localStorage、`navigator` 都可能是任意字符串）。
 * @returns `zh` / `en`；不是字符串或语言不在字典里时为 `null`。
 */
function normalizeLocale(value: unknown): ShellLocale | null {
  if (typeof value !== "string") return null;
  const primary = primaryLocale(value);
  return SUPPORTED_LOCALES.includes(primary) ? primary : null;
}

/** 页面壳里会读的全局面：测试里可以只有其中一部分，甚至一个都没有。 */
interface ShellScope {
  readonly localStorage?: {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
  };
  readonly location?: { readonly search?: string };
  readonly navigator?: { readonly languages?: unknown; readonly language?: unknown };
}

function shellScope(): ShellScope {
  return globalThis as ShellScope;
}

/**
 * 读 `?lang=`（大小写不敏感，主语言子标签决定）。
 *
 * `location` 在单测里可能整个缺席，`URLSearchParams` 也可能被策略挡住，所以这里
 * 只做"有就用、没有就算了"，绝不把异常抛给启动流程。
 * @returns 受支持的语言 id；没有/不认识时为 `null`。
 */
function queryLocale(): ShellLocale | null {
  try {
    const search = shellScope().location?.search;
    if (typeof search !== "string" || search === "") return null;
    return normalizeLocale(new URLSearchParams(search).get("lang"));
  } catch {
    return null;
  }
}

/** 读 localStorage 里的语言偏好；隐私窗口里 storage 本身就会抛，一律当作没有。 */
function storedLocale(): ShellLocale | null {
  try {
    return normalizeLocale(shellScope().localStorage?.getItem(SHELL_LOCALE_STORAGE_KEY));
  } catch {
    return null;
  }
}

/** 记住显式选择的语言；写不进去（隐私模式、配额）不影响本次渲染与启动。 */
function storeLocale(locale: ShellLocale): void {
  try {
    shellScope().localStorage?.setItem(SHELL_LOCALE_STORAGE_KEY, locale);
  } catch {
    // 语言偏好落不了盘：本次页面仍然按它渲染。
  }
}

/** 浏览器给出的语言候选（`navigator.languages`，再补 `navigator.language`）。 */
function navigatorLocales(): readonly string[] {
  // 整个读取都包在 try 里：`navigator` 可能整个不存在，属性也可能被策略挡住。
  try {
    const navigator = shellScope().navigator;
    if (navigator === undefined || navigator === null) return [];
    const languages = Array.isArray(navigator.languages)
      ? navigator.languages.filter((value): value is string => typeof value === "string")
      : [];
    const single = typeof navigator.language === "string" ? [navigator.language] : [];
    return [...languages, ...single];
  } catch {
    return [];
  }
}

/**
 * 解析界面语言：显式 `?lang=` → localStorage → `navigator` → 英文。
 *
 * 显式 `?lang=` 会写进 localStorage，所以刷新/下次打开仍是同一语言。所有 storage 与
 * `location` 访问都是防御式的：拿不到就继续往下一条候选走，绝不抛异常。
 * @returns 受支持的语言 id。
 */
export function resolveShellLocale(): ShellLocale {
  const explicit = queryLocale();
  if (explicit !== null) {
    storeLocale(explicit);
    return explicit;
  }
  const stored = storedLocale();
  if (stored !== null) return stored;
  for (const tag of navigatorLocales()) {
    const locale = normalizeLocale(tag);
    if (locale !== null) return locale;
  }
  return FALLBACK_SHELL_LOCALE;
}

/** 当前界面语言：模块加载时解析一次，之后由 `setShellLocale()` 改。 */
let activeLocale: ShellLocale = resolveShellLocale();

/**
 * 当前界面语言 id（给 `toLocale*` 这类格式化与 `<html lang>` 用）。
 * @returns 受支持的语言 id。
 */
export function shellLocale(): ShellLocale {
  return activeLocale;
}

/**
 * 切换界面语言（`?lang=` 路径与单测用）。
 *
 * 只改模块级状态、不写 storage（持久化由 `resolveShellLocale()` 的显式参数分支负责）。
 * 不认识的语言落到英文，与 `t()` 的兜底一致。
 * @param locale 语言标签（`zh`、`zh-CN`、`en-US`…）。
 * @returns 实际生效的语言 id。
 */
export function setShellLocale(locale: string): ShellLocale {
  activeLocale = normalizeLocale(locale) ?? FALLBACK_SHELL_LOCALE;
  return activeLocale;
}

/**
 * 按当前语言查模板：命中即返回，查不到返回 `undefined`（再落到英文）。
 * @param key 字典键。
 * @param locale 当前语言。
 * @returns 模板字符串或 `undefined`。
 */
function templateOf(key: string, locale: ShellLocale): string | undefined {
  for (const candidate of [locale, FALLBACK_SHELL_LOCALE]) {
    const template = DICTIONARIES[candidate]?.[key];
    if (template !== undefined) return template;
  }
  return undefined;
}

/**
 * 翻译一个键：`{name}` 用 `params` 填充，未提供的占位原样保留。
 *
 * 缺失的键返回键名本身（不伪造文案，缺哪个键一眼能看出来）。
 * @param key 字典键（`boot.phase.checking` 这类点分平铺键）。
 * @param params `{name}` 占位值。
 * @returns 当前语言下的文案。
 */
export function t(key: string, params?: Record<string, unknown>): string {
  const template = templateOf(key, activeLocale);
  if (template === undefined) return key;
  if (params === undefined) return template;
  return template.replace(/\{(\w+)\}/gu, (match, name: string) =>
    name in params ? String(params[name]) : match,
  );
}
