/**
 * VM worker：一台只提供"文件 + 进程能力"的 Linux（unkernel 里跑 Alpine）。
 * 只读树挂 `/opt/dsh`、数据盘挂 `/data`，起 guest 侧的 capability server；DSH 的 JS 在浏览器
 * Worker 里原生跑，文件操作回这边。没有机器快照：数据盘（IndexedDB 里的 CowDisk）是唯一跨会话状态。
 */
import {
  clearMovedDataDisk,
  createKernel,
  bundledKernelUrl,
  dataDiskInfo,
  loadKernelModule,
  migrateDataDisk,
  type CreateKernelOptions,
  type DiskSpec,
  type HostCommandContext,
  type HostCommandResult,
  type TailscaleEvent as KernelTailscaleEvent,
  type TailscaleStatus,
  type WorkerKernel,
} from "unkernel/web";
import type { Pty, PtyEnd } from "unkernel";
import { RUNTIME_ASSETS } from "virtual:runtime-assets";
import {
  guestFetch,
  GuestConnectionPool,
  rawResponseHeaders,
  type GuestConnect,
  type GuestSocket,
} from "./bridge.ts";
import { MuxConnection, waitForMuxReady } from "@dshweb/node-runtime/net/mux";
import type {
  MessageDuplexHandlers,
  MessagePortLike,
  MuxStream,
} from "@dshweb/node-runtime/net/mux";
import { clearTailscaleState, loadTailscaleState, saveTailscaleState } from "./tailscale-state.ts";
import {
  createPageAssetsReceiver,
  completePtyOpenSync,
  decodeGuestCommandFrame,
  encodeGuestCommandFrame,
  GUEST_COMMAND_MAX_CHUNK,
  GUEST_COMMAND_MAX_PROCS,
  GUEST_PTY_MAX,
  type CapabilityRequest,
  type CapabilityResponse,
  type GuestCommandExec,
  type GuestCommandFrame,
  type GuestCommandReply,
  type GuestCommandStartFrame,
  type GuestPtyFrame,
  type GuestPtyOpenFrame,
  type MainToWorker,
  type NetworkConfig,
  type PreviewFetchFrame,
  type PreviewFetchReply,
  type PreviewSocketFrame,
  previewHeadTimeoutMs,
  type TailscaleSnapshot,
  type TerminalInput,
  type TerminalOutput,
  type VmMetrics,
  type WorkerToMain,
} from "./protocol.ts";
import { createGuestProcessService } from "./guest-process.ts";
import { createGuestNetworkSpec } from "./guest-network.ts";
import { CapabilityBroker } from "./capability/broker.ts";
import { readWireFrame, writeWireFrame } from "./capability/wire-io.ts";
import {
  peekWireRequestOp,
  encodeWireRequest,
  decodeWireHeader,
  decodeWireResponse,
  WIRE_HEADER_BYTES,
} from "./capability/wire.ts";

const scope = self as unknown as {
  postMessage(message: WorkerToMain, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent<MainToWorker>) => void) | null;
  addEventListener(type: "message", listener: (event: MessageEvent<unknown>) => void): void;
};

const post = (message: WorkerToMain, transfer?: Transferable[]): void =>
  scope.postMessage(message, transfer ?? []);
const progress = (phase: string): void => post({ type: "progress", phase });
/** 诊断日志：默认关闭，页面订阅后转给调试代码或 e2e。 */
const log = (message: string): void => post({ type: "log", message });
const guestProcess = createGuestProcessService(log);
const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * 页面投递的运行时资产接收器：VM 这边**不再需要**它们（`/opt/dsh` 是块 erofs 盘，按
 * `RUNTIME_ASSETS` 的 URL 自己懒读），但接收器要在，否则页面的 `page-assets` 消息变成
 * `MessagePort` 上的孤儿消息（e2e 会看到未消费的消息错误）。
 */
createPageAssetsReceiver(scope, {
  onPageFailure: (message) =>
    log(`[assets] page failed to fetch runtime assets (the VM worker reads its own): ${message}`),
});

/** guest 里 capability server 的监听端口；由启动器 ready 行给出。 */
let capabilityPort = 1017;
/**
 * capd 多路复用数据面的 vsock 端口（ready 行的 `muxPort`，capd `--mux-port`）。
 *
 * 0 = 没起 mux：此时 guest TCP 不可用，`net-mux` / 预览连接都如实报错（mux 是唯一的数据面）。
 */
let muxPort = 0;
/** 当前 guest 启动器输出的 ready 行（冷启动期间有效）。 */
let bootReady: {
  readonly promise: Promise<{ capabilityPort: number; muxPort?: number }>;
  readonly resolve: (value: { capabilityPort: number; muxPort?: number }) => void;
  readonly reject: (error: Error) => void;
} | null = null;

/**
 * 内核句柄：内核固定跑在内层 Worker（`createKernel({ worker: true, shared: true })`），
 * 所以只有 `WorkerKernel` 一种。本文件用到的成员（`spawn`/`exec`/`addCommand`/`vsock`/
 * `stats`/`sync`/`stop`/`memoryMiB`）都在它的面上。
 */
type Machine = WorkerKernel;

let vm: Machine | null = null;
/**
 * 页面预建的 guest 命令直连端口（VM↔DSH MessageChannel）的 VM 侧。
 *
 * guest 命令不经过 Broker：命令帧带流式数据（stdout/stdin）与体积/时延语义，
 * 塞进同步 SAB lane 会拖住文件调用。页面只把两个端口分别交给两个 Worker。
 */
let commandChannel: MessagePort | null = null;
/** Node 版本（`node -v` 快路径；来自页面共享的 node-runtime/index.json）。 */
let nodeVersion: string | null = null;
let starting: Promise<void> | null = null;
/** 只编译一次内核：盘 spec 与 createKernel 用的是同一份 module。 */
let kernelModule: WebAssembly.Module | null = null;
let dataDiskSizeMiB = 512;
/**
 * 数据盘后端：只有 OPFS（后端可写的同步文件句柄，不再是每块一次 IndexedDB 事务）。
 *
 * 没有 IndexedDB 回退：OPFS 不可用时机器起不来并如实报错，不会悄悄换一块"看起来能用"的盘。
 * 老 IndexedDB 盘在启动时被自动搬到 OPFS（见 {@link migrateDataDiskToOpfs}）。
 */
const DATA_DISK_BACKEND = "opfs" as const;
/**
 * 数据盘的实况。
 *
 * spec 由内层 Worker 建，本文件拿不到 `CowDisk` 对象，所以从 `WorkerKernel.disks` 的
 * 最近快照读回 persistent/identity/size/notice；读不到就是 undefined（不伪造）。
 */
let workerDataDisk: {
  persistent?: boolean;
  identity?: string;
  size?: number;
  notice?: string;
} | null = null;

/** 从内核的盘快照读回数据盘（`disks[0]`，见 {@link kernelOptions}）信息。 */
function readWorkerDataDiskState(): void {
  if (vm === null) return;
  const state = vm.disks[0];
  if (state === undefined) {
    log(
      "[data] kernel worker mode: the kernel reported no disk state (data disk info unavailable)",
    );
    return;
  }
  workerDataDisk = {
    persistent: state.persistent,
    ...(state.identity === undefined ? {} : { identity: state.identity }),
    ...(state.size === undefined ? {} : { size: state.size }),
    ...(state.notice === undefined ? {} : { notice: state.notice }),
  };
  log(
    `[data] kernel worker mode: ${state.persistent ? "persistent" : "in-memory"}, ` +
      `${String(Math.round(state.size / 1048576))} MiB, identity=${state.identity ?? "?"}` +
      `${state.notice === undefined ? "" : `; ${state.notice}`}`,
  );
}
/** 网络配置；guest 不启动网卡时保持 undefined。 */
let networkConfig: NetworkConfig | undefined;
/** guest 里 DSH 进程的 pid（页面/监控用）；没启动或已退出时为 null。 */
let dshPid: number | null = null;

/** guest 里的能力进程。 */
let guest: Pty | null = null;
/**
 * 进程退出码。`undefined` = 还活着，数字 = 退出码，`null` = 被信号杀掉/未知。
 * 它是"启动失败"唯一的真相来源：不靠等 HTTP 超时去猜。
 */
let guestExit: number | null | undefined;
/** 我们主动停机器时，进程退出不算失败。 */
let stopping = false;
/** guest 输出的最后若干行，启动失败时贴给用户。 */
const GUEST_TAIL_LINES = 200;
const guestTail: string[] = [];

/** 创建冷启动期间等待启动器 ready 行的等待器。 */
function createBootReady(): NonNullable<typeof bootReady> {
  let resolve!: (value: { capabilityPort: number }) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<{ capabilityPort: number }>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** 在 guest 里跑一条 shell 命令（`user` 默认是镜像里的普通用户）。 */
async function sh(
  command: string,
  options: { user?: string; cwd?: string; timeoutMs?: number } = {},
): Promise<string> {
  if (vm === null) throw new Error("machine is not running");
  const result = await vm.exec("sh", ["-c", command], {
    cwd: options.cwd ?? "/",
    maxBuffer: 4 << 20,
    signal: AbortSignal.timeout(options.timeoutMs ?? 180_000),
    ...(options.user === undefined ? {} : { user: options.user }),
  });
  return `${result.stdout}${result.stderr}`;
}

/**
 * 把老的 IndexedDB 数据盘一次性搬到 OPFS（老用户自动迁移）。
 *
 * 只在"OPFS 还没有盘 + IndexedDB 有一块没被 fence 的盘"时发生。搬完 unkernel 会把
 * IndexedDB 那份 fence 掉（身份改成 `… moved=opfs` 的墓碑，旧 SDK 再也不会往里写），
 * 块在后台分批删；删到一半页面关掉，下次启动接着删。
 *
 * 必须在 `createKernel` 之前跑：迁移要求盘没有被挂载。
 */
async function migrateDataDiskToOpfs(): Promise<void> {
  const spec = { name: DATA_DISK_NAME, version: DATA_DISK_VERSION };
  const opfs = await dataDiskInfo({ ...spec, backend: "opfs" });
  if (opfs.exists) return;
  const idb = await dataDiskInfo({ ...spec, backend: "idb" });
  if (!idb.exists || idb.fenced === true) return;
  progress("迁移数据盘到 OPFS");
  const result = await migrateDataDisk({
    ...spec,
    log,
    onProgress: ({ done, total }) => {
      if (total > 0) progress(`迁移数据盘到 OPFS（${String(done)}/${String(total)}）`);
    },
  });
  log(
    `[data] migrated ${String(result.blocks)} blocks ` +
      `(${String(Math.round(result.bytes / 1048576))} MiB) from IndexedDB to OPFS`,
  );
  // 后台删已 fence 的块：分批事务、可中断，页面中途关掉下次接着删。
  void clearMovedDataDisk({ ...spec, log }).catch((error: unknown) => {
    log(`[data] cannot clear the moved IndexedDB blocks yet: ${errorText(error)}`);
  });
}

/**
 * 内核参数：`/dev/wda` 是发行版，`wdb` 是数据盘，`wdc` 是 `/opt/dsh` 的只读 erofs。
 * 没有 9p、也没有宿主侧的文件副本。
 *
 * 盘/网全部是 **spec**（内核 worker 模式只收纯数据：`BlockDevice`/`NetBackend` 对象不能跨
 * 线程），由内层 Worker 自己构建：
 * `{kind:"http", readOnly:true}` → `BaseDisk` + `HttpBase.open(strict)`，
 * `{kind:"data"}` → `openDataDisk` 的 OPFS / IndexedDB 后端。
 */
async function kernelOptions(memoryMiB: number, cpus: number): Promise<CreateKernelOptions> {
  // 发行版（wda）之后依次是：数据盘（wdb）、`/opt/dsh` 的 erofs（wdc）。erofs 必须单文件
  // 才能按 Range 懒读（见 `copy-runtime-assets` 的上限检查）。
  const disks: DiskSpec[] = [
    // 数据盘 spec：名字/版本/大小与 `openDataDisk` 完全一致，换开法不会换一份盘。
    {
      kind: "data",
      template: "bundled",
      backend: DATA_DISK_BACKEND,
      name: DATA_DISK_NAME,
      version: DATA_DISK_VERSION,
      size: dataDiskSizeMiB * 1024 * 1024,
    },
    // 只读 erofs spec：逻辑 URL 走 Service Worker 的 `serveSplitAsset`（SW 把 `Range` 翻译到
    // `.part-NN.bin` 分片并应答 `206` + `Content-Range`）。`readOnly` 让 unkernel 用
    // `HttpBase.open({strict:true})` + `BaseDisk`：没有 overlay，guest 的写落到 EROFS，与
    // `mount -o ro` 一致；打开时就做一次 Range 探测，所以"SW 没接手/资产清单缺失/服务器不给
    // 206"这类问题在 `createKernel` 之前就以可读错误暴露，而不是让内核只报 EIO。
    {
      kind: "http",
      url: new URL(RUNTIME_ASSETS.dshErofs.path, self.location.origin).href,
      readOnly: true,
      chunkSize: 1 << 20,
    },
  ];
  // 装不装网卡：`fallback` 且没开 tailnet 时是真没网络（不装）；wisp / tailnet 一定装；
  // fallback + tailnet 也装（tailnet 内可达，公网没有）。
  const tailscaleSpec = networkConfig?.tailscale;
  const wantsNetwork =
    networkConfig !== undefined &&
    (networkConfig.path !== "fallback" || tailscaleSpec !== undefined);
  // 节点身份（三把私钥）只从本地库读：上一次 `"state"` 事件存下的就是它。
  const tailscaleState = tailscaleSpec === undefined ? undefined : await loadTailscaleState();
  const guestNetwork = (): CreateKernelOptions["net"] => {
    if (networkConfig === undefined) return undefined;
    const spec = createGuestNetworkSpec({
      path: networkConfig.path,
      ...(networkConfig.wispServers === undefined
        ? {}
        : { wispServers: networkConfig.wispServers }),
      ...(networkConfig.tailnetExitNode === undefined
        ? {}
        : { tailnetExitNode: networkConfig.tailnetExitNode }),
      ...(tailscaleSpec === undefined
        ? {}
        : {
            tailscale: {
              ...(tailscaleSpec.authKey === undefined ? {} : { authKey: tailscaleSpec.authKey }),
              ...(tailscaleSpec.hostname === undefined ? {} : { hostname: tailscaleSpec.hostname }),
              ...(tailscaleSpec.acceptRoutes === undefined
                ? {}
                : { acceptRoutes: tailscaleSpec.acceptRoutes }),
              ...(tailscaleSpec.controlURL === undefined
                ? {}
                : { controlURL: tailscaleSpec.controlURL }),
              ...(tailscaleSpec.ephemeral === undefined
                ? {}
                : { ephemeral: tailscaleSpec.ephemeral }),
              ...(tailscaleSpec.tags === undefined ? {} : { tags: [...tailscaleSpec.tags] }),
              ...(tailscaleState === undefined ? {} : { state: tailscaleState }),
            },
          }),
    });
    // `null` = 不装网卡（fallback 且没开 tailnet）；`undefined` 让 unkernel 用无网 spec。
    return spec === null ? undefined : spec;
  };
  return {
    // 发行版镜像按 HTTP Range 懒读：Pages 单文件上限 25 MiB，镜像被切成 `.part-NN.bin`，
    // Service Worker 把逻辑 URL 上的 Range 翻译到具体分片（见 `app/sw.ts` 的
    // `serveSplitAsset`）。`HttpBase` 只认"一个 URL + 206"，所以必须走逻辑 URL。
    distro: {
      kind: "http",
      url: new URL(RUNTIME_ASSETS.distro.path, self.location.origin).href,
      // 1 MiB 一块：SW 一次 Range 就覆盖更多块（生产上 = 1 MiB 粒度，仍然够懒），
      // 也把"每 256 KiB 一次消息往返"的固定开销摊薄。
      chunkSize: 1 << 20,
    },
    memoryMiB,
    cpus,
    jit: true,
    // 1 MiB 的 vsock 窗口（默认 256 KiB）：能力响应的单块上限跟着它走。
    vsock: { bufferSize: 1 << 20 },
    // 发行版镜像占 /dev/wda；`disks[0]` = 数据盘（/dev/wdb），`disks[1]` = erofs（/dev/wdc）。
    disks,
    ...(kernelModule === null ? {} : { kernel: kernelModule }),
    ...(wantsNetwork ? { net: guestNetwork() } : {}),
    // 节点事件在两种内核模式下都在这条线程（unkernel 保证），所以直接在这里收。
    ...(tailscaleSpec === undefined ? {} : { onTailscale: handleTailscaleEvent }),
  };
}

/** Tailscale 节点最后一次状态：`tailscale status` 的直接答案（状态变化另有推送）。 */
let tailscaleStatus: TailscaleStatus | null = null;
/**
 * 交互登录 URL（没有 authKey 时 control 给一个）。
 *
 * 留着是因为页面可能晚到（设置页还没打开）；重新问一次也要能拿到同一个 URL。
 */
let tailscaleAuthUrl: string | null = null;

/** 把 unkernel 的状态裁成页面要的那几个字段（三把私钥不在其中）。 */
function tailscaleSnapshot(status: TailscaleStatus): TailscaleSnapshot {
  return {
    state: status.state,
    name: status.name,
    addresses: [...status.addresses],
    exitNode:
      status.exitNode === null
        ? null
        : {
            selected: status.exitNode.selected,
            usable: status.exitNode.usable,
            ...(status.exitNode.reason === undefined ? {} : { reason: status.exitNode.reason }),
          },
    exitNodes: status.exitNodes.map((node) => ({
      name: node.name,
      address: node.address,
      online: node.online,
    })),
    homeDERP: status.homeDERP,
    ...(tailscaleAuthUrl === null ? {} : { authURL: tailscaleAuthUrl }),
    ...(status.error === undefined ? {} : { error: status.error }),
    health: [...(status.health ?? [])],
  };
}

/**
 * `onTailscale` 的唯一入口。
 *
 * - `"state"`：节点身份（三把私钥）→ IndexedDB。**只在这里出现**：不回页面、不进日志。
 * - `"authurl"`：交互登录地址 → 页面（由页面决定怎么给用户看）。
 * - `"status"`：裁剪后推给页面，并留一份给 `tailscale status`。
 */
function handleTailscaleEvent(event: KernelTailscaleEvent): void {
  switch (event.type) {
    case "state":
      void saveTailscaleState(event.state).catch((error: unknown) => {
        log(`[tailscale] cannot save node state: ${errorText(error)}`);
      });
      return;
    case "authurl":
      tailscaleAuthUrl = event.url;
      log("[tailscale] interactive login required");
      post({ type: "tailscale-event", event: { kind: "authurl", url: event.url } });
      return;
    case "status":
      tailscaleStatus = event.status;
      // 登录完成（或已登出）后旧的登录地址就过期了。
      if (event.status.state !== "needs-login" && event.status.state !== "needs-machine-auth") {
        tailscaleAuthUrl = null;
      }
      post({
        type: "tailscale-event",
        event: { kind: "status", snapshot: tailscaleSnapshot(event.status) },
      });
      return;
  }
}

/** 数据盘在 IndexedDB 里的名字/格式版本。 */
const DATA_DISK_NAME = "dshweb-data";
const DATA_DISK_VERSION = "v1";

/**
 * 编译一次内核（SMP）。
 *
 * `createKernel` 与盘 spec 必须来自同一份 module：两边各加载一次会让构建后的 wasm 被
 * 下载/编译两遍。这里只保留一份。
 */
async function ensureKernelModule(): Promise<WebAssembly.Module> {
  if (kernelModule !== null) return kernelModule;
  progress("加载内核");
  kernelModule = await loadKernelModule(bundledKernelUrl, { smp: true });
  return kernelModule;
}

/**
 * 把 `/dev/wdc`（`/opt/dsh` 的只读 erofs）挂到 `/opt/dsh`。
 *
 * boot.sh 与 capd 都在这块盘上，所以**必须在 `vm.spawn` 之前**挂好 —— 脚本自己做不到
 * 自举挂载。盘序见 {@link kernelOptions}：发行版占 wda，数据盘是 wdb，erofs 排在其后。
 *
 * 挂不上必须整体失败：少一棵只读树时 guest 只会吐 `/bin/sh: can't open '…boot.sh'`，
 * 看不出是挂载没做还是镜像缺文件。
 */
async function mountOptDsh(): Promise<void> {
  // 数据盘（wdb）由内层 Worker 按 spec 建，非 optional：建不出来就整体启动失败，
  // 所以 erofs 恒为 wdc。
  const device = "/dev/wdc";
  const result = await sh(
    "if ! grep -q ' /opt/dsh ' /proc/mounts; then " +
      `mkdir -p /opt/dsh && mount -t erofs -o ro ${device} /opt/dsh; fi; ` +
      "if ! grep -q ' /opt/dsh ' /proc/mounts; then echo DSHWEB_OPTDSH_NOT_MOUNTED; exit 1; fi; " +
      "if [ ! -x /opt/dsh/bin/capd ]; then echo DSHWEB_OPTDSH_INCOMPLETE; exit 1; fi",
    { user: "root" },
  );
  const details = result.trim();
  if (result.includes("DSHWEB_OPTDSH_NOT_MOUNTED")) {
    throw new Error(
      `the DSH image (${device}) is not mounted on /opt/dsh (the mount command failed); ` +
        "the guest cannot start the capability service without it" +
        (details === "" ? "." : `: ${details}`) +
        " The HTTP Range open succeeded before boot, so this is the guest's erofs mount itself" +
        " (check the erofs image and the kernel log), not a missing or stale asset.",
    );
  }
  if (result.includes("DSHWEB_OPTDSH_INCOMPLETE")) {
    throw new Error(
      "the DSH image is mounted on /opt/dsh but /opt/dsh/bin/capd is missing: rebuild it with " +
        "`pnpm image:build && pnpm image:lower && pnpm image:index && pnpm image:erofs && pnpm worker:assets`.",
    );
  }
  log(`[boot] /opt/dsh mounted: erofs ${device}, read-only`);
}

/**
 * 把 /dev/wdb 挂到 /data，并准备 DSH 的持久 HOME。
 *
 * unkernel 的 base init 通常会自动挂载带 `kwdata` 标签的数据盘；这里再检查一次，
 * 避免静默把 `$DSH_HOME` 写回内存层。挂载失败必须报错，不能假装数据会保留。
 */
async function prepareDataHome(): Promise<void> {
  const result = await sh(
    "if ! grep -q ' /data ' /proc/mounts; then " +
      "mkdir -p /data && mount -t ext4 /dev/wdb /data; fi; " +
      "if ! grep -q ' /data ' /proc/mounts; then echo DSHWEB_DATA_NOT_MOUNTED; exit 1; fi; " +
      "mkdir -p /data/dshhome /data/home && chown -R 1000:1000 /data/dshhome /data/home",
    { user: "root" },
  );
  if (result.includes("DSHWEB_DATA_NOT_MOUNTED")) {
    throw new Error(
      "the data disk /dev/wdb is not mounted on /data (the mount command failed). " +
        "Persistent state is not silently put on the in-memory layer; check the data disk template or the kernel log.",
    );
  }
}

// guest 命令 `node`（guest → runtime-host 子 Worker）。
//
// 这里只做三件事：Node CLI 解析（-v 本地快路径、未知 flag 退出 9）、进程表与并发上限、
// 把 host command 的 ctx 翻译成帧并把 stdout/stderr/stdin/exit 桥回来。真正的 Node 运行时与
// 模块加载在 DSH Worker 的子 Worker 里：VM Worker 不能当 JS 中转，一次同步 fs 阻塞就会拖死
// erofs 懒读与 vsock。

/** `node` 能同时跑的 guest 进程上限。一个进程 = DSH 侧一个子 Worker = 一个宿主线程。 */
const GUEST_NODE_MAX_PROCS = GUEST_COMMAND_MAX_PROCS;
/** `node` 无脚本且非 TTY 时把 stdin 当脚本；上限防止无限缓冲。 */
const NODE_STDIN_SCRIPT_LIMIT = 8 << 20;
/** Node 对未知选项的退出码（`node --bad` → 9，与真 Node 一致）。 */
const NODE_BAD_OPTION_EXIT = 9;
/**
 * start 帧发出后等 DSH 侧回第一帧（start-ok/输出/退出）的上限。
 *
 * handler 不能无限阻塞：DSH Worker 挂了/命令服务没起时会一帧都不回。超时按真实原因
 * （runtime-host 无响应）报错并取消子进程；正常路径 start-ok 在 ~150 ms 内到。
 */
const GUEST_COMMAND_START_TIMEOUT_MS = 30_000;
/**
 * cmd 端口心跳：有活进程时每 5 s ping 一次；30 s 没有 pong 视为 DSH Worker 失联。
 *
 * MessagePort 没有 close 事件：DSH Worker 整个死掉时 VM 只看到一个永远安静的端口，仍在跑的
 * guest `node` 进程会永久挂着（等待 start-ok/exit 帧）。30 s 足够长到不会误杀启动期的大同步
 * 调用，又足够短到孤儿不是永久。
 *
 * **超时不能直接 kill**：移动端把页面挂到后台时会把所有 Worker 一起挂起（iOS 尤其明显），
 * 回到前台时 VM 的 interval 先恢复，看到的"沉默时长"是整段后台时间——直接把 DSH 判死就是
 * `DSH child process exited (code=null signal=SIGKILL)`。所以沉默超限后先补一针探测，再给
 * 一个宽限；探测有 pong 就整体重置（后台挂起），仍然没有才按真失联处理。
 */
const GUEST_COMMAND_HEARTBEAT_INTERVAL_MS = 5_000;
const GUEST_COMMAND_HEARTBEAT_TIMEOUT_MS = 30_000;
/** 探测发出后等 pong 的宽限；要覆盖整页解冻后宿主 Worker 的恢复调度。 */
const GUEST_COMMAND_HEARTBEAT_PROBE_GRACE_MS = 15_000;
/** 读 guest `/proc/<pid>/stat` 的上限：只为填 ppid/pgid，不能拖慢命令启动。 */
const GUEST_PROC_STAT_TIMEOUT_MS = 2_000;

/** VM 侧一条 `node` guest 进程。 */
interface GuestNodeProc {
  readonly id: number;
  readonly ctx: HostCommandContext;
  /** 输出按到达顺序串行写进 guest（stdout/stderr 帧可能交替到达，顺序不能乱）。 */
  outputTail: Promise<void>;
  /** 已经结束（exit/error/cancel）：迟到的帧直接丢。 */
  settled: boolean;
  /** 丢弃输出（输出由 supervisor 消费、guest 管道无读者时用）。 */
  readonly discardOutput: boolean;
  /** discardOutput 时的输出尾部（失败现场：DSH 日志/堆栈）。 */
  tail: string;
  readonly done: (result: HostCommandResult) => void;
  /** start 帧的看门狗（收到第一帧就清掉）。 */
  startTimer?: ReturnType<typeof setTimeout>;
  /** stdin 拉模式状态：guest 的 stdin 是 pull 流，子进程要一帧才读一次。 */
  readonly stdin: {
    reader: ReadableStreamDefaultReader<Uint8Array> | null;
    reading: boolean;
    /** 子进程攒下的 want 数（不能合并丢失，否则子进程会少读几帧）。 */
    wants: number;
    done: boolean;
  };
}

let nextGuestProcId = 1;
const guestNodeProcs = new Map<number, GuestNodeProc>();

/** guest `xdg-open` 请求的等回执表（页面转发成功后回 `open-path-result`）。 */
let nextOpenPathId = 1;
const openPathWaiters = new Map<number, (answer: { ok: boolean; error?: string }) => void>();
/** 最近一次心跳 pong 的到达时刻（`Date.now()`）；心跳只在有活进程时开。 */
let lastHeartbeatPongAt = 0;
/**
 * 沉默超限后补发的那针探测的发出时刻（0 = 没有待决探测）。
 *
 * 只用 `lastHeartbeatPongAt` 一个时间戳判断"挂起"和"真死"是分不开的：两者都表现为
 * 一大段沉默。多这一层状态后，恢复顺序（VM 先跑、宿主 Worker 稍后）不再影响结论。
 */
let heartbeatProbeSentAt = 0;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
/** 页面已隐藏：暂停 cmd 心跳（整页冻结时宿主 Worker 也停摆，不能按沉默判死）。 */
let pageHidden = false;

/** 往 DSH 侧发一帧；端口没了就只记日志（guest 已经拿到 127/1 的真实原因）。 */
const postGuestCommand = (frame: GuestCommandFrame): void => {
  const channel = commandChannel;
  if (channel === null) return;
  const encoded = encodeGuestCommandFrame(frame);
  try {
    channel.postMessage(encoded.message, encoded.transfer);
  } catch (error) {
    log(`[cmd] failed to post guest command frame ${frame.op}: ${errorText(error)}`);
  }
};

/** 开 cmd 端口心跳（有活进程时）；已经开着就复用。 */
function startCommandHeartbeat(): void {
  if (heartbeatTimer !== null) return;
  lastHeartbeatPongAt = Date.now();
  heartbeatProbeSentAt = 0;
  log(
    "[cmd] heartbeat started (live node processes; ping every 5 s, 30 s without pong = DSH Worker lost)",
  );
  heartbeatTimer = setInterval(() => {
    if (commandChannel === null || guestNodeProcs.size === 0) {
      stopCommandHeartbeat();
      return;
    }
    // 页面隐藏时暂停；回到前台由 `setPageVisibility(false)` 重置并补一针。
    if (pageHidden) return;
    const now = Date.now();
    if (heartbeatProbeSentAt !== 0) {
      // 已经补发过探测：宽限期内只等 pong。整页解冻时 VM 的 interval 往往比宿主 Worker
      // 先跑，这里必须给对端一个真正被调度的机会，不能拿挂起时长直接判死。
      if (now - heartbeatProbeSentAt < GUEST_COMMAND_HEARTBEAT_PROBE_GRACE_MS) return;
      log(
        `[cmd] heartbeat timed out: no pong for ${String(Math.round((now - lastHeartbeatPongAt) / 1000))} s ` +
          `after probing (DSH Worker may be gone); cancelling all ${String(guestNodeProcs.size)} guest node processes`,
      );
      for (const proc of [...guestNodeProcs.values()]) {
        // 心跳失败 = runtime-host 已不可达：只能按"立刻收掉"处理，并给 guest 一句真话。
        postGuestCommand({
          v: 1,
          kind: "cmd",
          op: "cancel",
          id: proc.id,
          reason: "runtime-host heartbeat timeout",
        });
        void writeGuestStream(
          proc.ctx.stderr,
          `node: runtime-host unreachable (no heartbeat reply for ${String(Math.round((now - lastHeartbeatPongAt) / 1000))} s); child process terminated\n`,
        ).then(() => finishGuestProc(proc, 1));
      }
      stopCommandHeartbeat();
      return;
    }
    const silence = now - lastHeartbeatPongAt;
    if (silence > GUEST_COMMAND_HEARTBEAT_TIMEOUT_MS) {
      heartbeatProbeSentAt = now;
      log(
        `[cmd] heartbeat silent for ${String(Math.round(silence / 1000))} s ` +
          `(the page or the DSH Worker may be suspended); probing before cancelling ${String(guestNodeProcs.size)} guest node process(es)`,
      );
      postGuestCommand({ v: 1, kind: "cmd", op: "ping", id: 0, at: now });
      return;
    }
    postGuestCommand({ v: 1, kind: "cmd", op: "ping", id: 0, at: now });
  }, GUEST_COMMAND_HEARTBEAT_INTERVAL_MS);
}

function stopCommandHeartbeat(): void {
  if (heartbeatTimer === null) return;
  clearInterval(heartbeatTimer);
  heartbeatTimer = null;
  heartbeatProbeSentAt = 0;
}

/**
 * 页面可见性变化：隐藏时暂停 cmd 心跳，恢复时重新计时并立刻探测一针。
 *
 * 隐藏期间整页可能被冻结，宿主 Worker 也停摆；继续按沉默判死会把仍然活着的 DSH 进程
 * cancel 掉。若隐藏期间 DSH Worker 真的死了，恢复后的 probe 仍会按正常超时发现。
 */
function setPageVisibility(hidden: boolean): void {
  if (pageHidden === hidden) return;
  pageHidden = hidden;
  if (hidden) {
    log("[cmd] page hidden; pausing the runtime-host heartbeat");
    return;
  }
  log("[cmd] page visible; resuming the runtime-host heartbeat");
  lastHeartbeatPongAt = Date.now();
  heartbeatProbeSentAt = 0;
  if (commandChannel === null || guestNodeProcs.size === 0) return;
  if (heartbeatTimer === null) startCommandHeartbeat();
  else postGuestCommand({ v: 1, kind: "cmd", op: "ping", id: 0, at: Date.now() });
}

/** posix 路径归一（guest 里没有 path 模块；只处理 `.`/`..`/重复斜杠）。 */
function normalizeGuestPath(input: string): string {
  const absolute = input.startsWith("/") ? input : `/${input}`;
  const parts: string[] = [];
  for (const part of absolute.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  return `/${parts.join("/")}`;
}

/** Node CLI 解析结果（-v/-e/-p/脚本/--input-type；未知 flag 退 9）。 */
type NodeCliParse =
  | { readonly kind: "version" }
  | {
      readonly kind: "exec";
      readonly exec: GuestCommandExec;
      readonly argv: readonly string[];
    }
  | { readonly kind: "stdin"; readonly argv: readonly string[] }
  | { readonly kind: "error"; readonly message: string; readonly code: number };

/**
 * 解析 guest `node` 的 argv（不含命令名）。
 *
 * 为什么放在 VM 侧：这些是 guest 命令自己的 CLI 语义；`-v` 不进子 Worker 是硬要求，
 * 未知 flag 的 `node: bad option: …` 与退出码 9 也不需要子运行时参与。
 */
function parseNodeCli(
  args: readonly string[],
  cwd: string,
  isTTY: { readonly stdin: boolean },
): NodeCliParse {
  const execPath = "/usr/bin/node";
  let inputType: "commonjs" | "module" = "commonjs";
  let script: string | null = null;
  let evalSource: string | null = null;
  let print = false;
  const scriptArgs: string[] = [];
  let noMoreFlags = false;

  const badOption = (option: string): NodeCliParse => ({
    kind: "error",
    message: `node: bad option: ${option}`,
    code: NODE_BAD_OPTION_EXIT,
  });

  let index = 0;
  for (; index < args.length; index++) {
    const arg = args[index] as string;
    if (!noMoreFlags && arg === "--") {
      noMoreFlags = true;
      continue;
    }
    if (!noMoreFlags && arg.length > 1 && arg.startsWith("-")) {
      const equals = arg.indexOf("=");
      const name = equals < 0 ? arg : arg.slice(0, equals);
      const inline = equals < 0 ? undefined : arg.slice(equals + 1);
      switch (name) {
        case "-v":
        case "--version":
          return { kind: "version" };
        case "-e":
        case "--eval":
        case "-p":
        case "--print": {
          if (evalSource !== null) return badOption(arg);
          const source = inline ?? args[++index];
          if (source === undefined) {
            return {
              kind: "error",
              message: `node: ${name} requires an argument`,
              code: NODE_BAD_OPTION_EXIT,
            };
          }
          evalSource = source;
          print = name === "-p" || name === "--print";
          // Node 在 -e/-p 之后停止解析选项：剩下的都是脚本参数。
          for (let rest = index + 1; rest < args.length; rest++)
            scriptArgs.push(args[rest] as string);
          index = args.length;
          break;
        }
        case "--input-type": {
          const value = inline ?? args[++index];
          if (value !== "commonjs" && value !== "module") {
            return badOption(`--input-type=${String(value)}`);
          }
          inputType = value;
          break;
        }
        case "--inspect":
        case "--inspect-brk":
        case "--inspect-wait":
          // 明确不支持：不要假装能连 DevTools，也不要落到宿主 Worker 的调试端口。
          return {
            kind: "error",
            message: `node: ${name} is not supported: the browser runtime has no inspector (DevTools debugging is unavailable)`,
            code: 1,
          };
        default:
          return badOption(arg);
      }
      continue;
    }
    // 第一个非选项参数是脚本；之后的参数原样进 process.argv。
    script = arg;
    for (let rest = index + 1; rest < args.length; rest++) scriptArgs.push(args[rest] as string);
    index = args.length;
  }

  if (evalSource !== null) {
    return {
      kind: "exec",
      exec: { mode: "eval", source: evalSource, print, inputType },
      argv: [execPath, ...scriptArgs],
    };
  }
  if (script !== null && script !== "-") {
    const absolute = script.startsWith("/")
      ? normalizeGuestPath(script)
      : normalizeGuestPath(`${cwd}/${script}`);
    return {
      kind: "exec",
      exec: { mode: "script", script: absolute },
      argv: [execPath, absolute, ...scriptArgs],
    };
  }
  // 没有脚本：`node -` 或非 TTY 的 `node` 从 stdin 读脚本；TTY 下 Node 会开 REPL，我们不支持。
  if (isTTY.stdin) {
    return {
      kind: "error",
      message:
        "node: interactive REPL is not supported (the browser runtime has no TTY REPL); use node -e '<code>' or node <script>",
      code: 1,
    };
  }
  return {
    kind: "stdin",
    argv: [execPath, ...(script === "-" ? [script] : []), ...scriptArgs],
  };
}

/** 把 stdin 收完当脚本源码（`node` / `node -` 的非 TTY 语义）；超限时如实报错。 */
async function readAllStdinSource(ctx: HostCommandContext): Promise<string> {
  const reader = ctx.stdin.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      total += value.byteLength;
      if (total > NODE_STDIN_SCRIPT_LIMIT) {
        throw new Error(
          `stdin script exceeds the ${String(NODE_STDIN_SCRIPT_LIMIT)} byte limit (the browser runtime does not buffer without bound)`,
        );
      }
      chunks.push(decoder.decode(value, { stream: true }));
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // 流已经关闭。
    }
  }
  chunks.push(decoder.decode());
  return chunks.join("");
}

/** 往 guest 的流写一段数据（文本或字节）；guest 已经没了就静默（返回码由调用方如实给出）。 */
async function writeGuestStream(
  stream: WritableStream<Uint8Array | string>,
  data: Uint8Array | string,
): Promise<void> {
  let writer: WritableStreamDefaultWriter<Uint8Array | string> | null = null;
  try {
    writer = stream.getWriter();
    await writer.write(data);
  } catch {
    // guest 进程已消失：不把"写不进去"包装成成功。
  } finally {
    try {
      writer?.releaseLock();
    } catch {
      // 流已经出错/关闭。
    }
  }
}

/** 结束一条进程记录（幂等）：从进程表删掉并 resolve handler 的返回值。 */
function finishGuestProc(proc: GuestNodeProc, result: HostCommandResult): void {
  if (proc.settled) return;
  proc.settled = true;
  if (proc.startTimer !== undefined) clearTimeout(proc.startTimer);
  guestNodeProcs.delete(proc.id);
  // 没有活进程就不需要心跳（停止时也避免常驻定时器拖住 VM Worker）。
  if (guestNodeProcs.size === 0) stopCommandHeartbeat();
  proc.done(result);
}

/** 子进程要 stdin：读 guest stdin 一帧交过去（拉模式，一次 want 一帧）。 */
async function pumpGuestStdin(proc: GuestNodeProc, max: number): Promise<void> {
  const state = proc.stdin;
  state.wants += 1;
  if (state.reading || state.done) return;
  state.reading = true;
  const limit = max > 0 ? max : GUEST_COMMAND_MAX_CHUNK;
  try {
    while (state.wants > 0 && !state.done) {
      state.wants -= 1;
      if (state.reader === null) state.reader = proc.ctx.stdin.getReader();
      let result: ReadableStreamReadResult<Uint8Array>;
      try {
        result = await state.reader.read();
      } catch {
        result = { done: true, value: undefined };
      }
      if (result.done) {
        state.done = true;
        postGuestCommand({ v: 1, kind: "cmd", op: "stdin-eof", id: proc.id });
        try {
          state.reader.releaseLock();
        } catch {
          // 流已经关闭。
        }
        return;
      }
      const value = result.value;
      if (value === undefined || value.byteLength === 0) continue;
      const chunk = value.byteLength > limit ? value.subarray(0, limit) : value;
      // 拷一份独立 ArrayBuffer：guest 侧的数据视图可能指向 SAB（不能 transfer）。
      const copy = chunk.slice();
      postGuestCommand({
        v: 1,
        kind: "cmd",
        op: "stdin",
        id: proc.id,
        chunk: copy.buffer,
      });
    }
  } finally {
    state.reading = false;
  }
}

/** `discardOutput` 进程保留的输出尾部上限（只给失败现场看）。 */
const GUEST_DISCARD_TAIL_LIMIT = 8 * 1024;

/** 追加丢弃型输出的尾部（保留最近 N 字符；stderr 加标记区分）。 */
function appendGuestOutputTail(
  proc: GuestNodeProc,
  stream: "stdout" | "stderr",
  bytes: Uint8Array,
): void {
  const text = new TextDecoder().decode(bytes);
  proc.tail += stream === "stderr" ? `[stderr] ${text}` : text;
  if (proc.tail.length > GUEST_DISCARD_TAIL_LIMIT)
    proc.tail = proc.tail.slice(-GUEST_DISCARD_TAIL_LIMIT);
}

/** 处理 DSH 侧回来的帧（stdout/stderr/stdin-want/exit/error/pong）。 */
function handleGuestCommandReply(frame: GuestCommandReply): void {
  // 心跳回执不绑进程（id=0）：先于进程表查找处理，否则会被当成"迟到帧"丢掉。
  if (frame.op === "pong") {
    lastHeartbeatPongAt = Date.now();
    // 探测有回执：整段沉默来自页面/Worker 挂起，不是失联。
    heartbeatProbeSentAt = 0;
    return;
  }
  const proc = guestNodeProcs.get(frame.id);
  if (proc === undefined) return; // 已结束进程的迟到帧。
  switch (frame.op) {
    case "start-ok":
      // 第一帧到了：start 阶段结束，看门狗撤掉（脚本接着跑多久都正常）。
      if (proc.startTimer !== undefined) {
        clearTimeout(proc.startTimer);
        proc.startTimer = undefined;
      }
      return;
    case "stdout":
    case "stderr": {
      const bytes = new Uint8Array(frame.chunk);
      // DSH 的输出由 supervisor 消费（抓 URL/日志），guest 管道没有读者；
      // 只留尾部做失败现场，并立刻回 credit —— 不回写 guest 管道、不攒背压。
      if (proc.discardOutput) {
        appendGuestOutputTail(proc, frame.op, bytes);
        postGuestCommand({
          v: 1,
          kind: "cmd",
          op: "credit",
          id: proc.id,
          stream: frame.op,
          bytes: bytes.byteLength,
        });
        return;
      }
      const stream = frame.op === "stdout" ? proc.ctx.stdout : proc.ctx.stderr;
      proc.outputTail = proc.outputTail
        .then(async () => {
          try {
            // guest 收下才算完成：这个 await 就是端到端背压的关键一步。
            await writeGuestStream(stream, bytes);
          } catch {
            // guest 进程没了：不再归还 credit（子 Worker 会被 terminate）。
            return;
          }
          postGuestCommand({
            v: 1,
            kind: "cmd",
            op: "credit",
            id: proc.id,
            stream: frame.op,
            bytes: bytes.byteLength,
          });
        })
        .catch((error: unknown) => {
          log(`[cmd] writing ${frame.op} to guest failed: ${errorText(error)}`);
        });
      return;
    }
    case "stdin-want":
      void pumpGuestStdin(proc, frame.max);
      return;
    case "exit": {
      const result: HostCommandResult =
        frame.signal === null ? (frame.code ?? 0) : { signal: frame.signal };
      void proc.outputTail.then(
        () => finishGuestProc(proc, result),
        () => finishGuestProc(proc, result),
      );
      return;
    }
    case "error": {
      if (proc.discardOutput) {
        proc.tail += `[error] ${frame.message}\n`;
        if (proc.tail.length > GUEST_DISCARD_TAIL_LIMIT)
          proc.tail = proc.tail.slice(-GUEST_DISCARD_TAIL_LIMIT);
        finishGuestProc(proc, 1);
        return;
      }
      const message = frame.message.startsWith("node:")
        ? `${frame.message}\n`
        : `node: ${frame.message}\n`;
      proc.outputTail = proc.outputTail
        .then(async () => {
          try {
            await writeGuestStream(proc.ctx.stderr, message);
          } catch {
            // guest 进程没了。
          }
        })
        .catch(() => {});
      void proc.outputTail.then(() => finishGuestProc(proc, 1));
      return;
    }
    default:
      return;
  }
}

/** 端口上的一条消息 → 帧；陌生消息忽略，坏帧要记日志（不能静默）。 */
function handleCommandMessage(data: unknown): void {
  let frame: GuestCommandFrame | null;
  try {
    frame = decodeGuestCommandFrame(data);
  } catch (error) {
    log(`[cmd] bad frame: ${errorText(error)}`);
    return;
  }
  if (frame === null) return;
  if (frame.kind === "pty") {
    handlePtyFrame(frame);
    return;
  }
  switch (frame.op) {
    case "start-ok":
    case "stdout":
    case "stderr":
    case "stdin-want":
    case "exit":
    case "error":
    case "pong":
      handleGuestCommandReply(frame);
      return;
    default:
      log(`[cmd] ignoring a frame the VM should not receive: ${frame.op}`);
      return;
  }
}

/**
 * 接上页面预建的 guest 命令直连端口（VM 侧）。
 *
 * 端口被页面重载/重连替换时，把还在跑的 guest 进程 / 终端一并取消，不留 dangling promise。
 */
function attachCommandPort(port: MessagePort): void {
  if (commandChannel !== null && commandChannel !== port) {
    stopCommandHeartbeat();
    for (const proc of [...guestNodeProcs.values()]) {
      postGuestCommand({
        v: 1,
        kind: "cmd",
        op: "cancel",
        id: proc.id,
        reason: "VM command port replaced",
      });
      finishGuestProc(proc, 0);
    }
    closeAllPtys("VM command port replaced");
    try {
      commandChannel.close();
    } catch {
      // 已经关闭。
    }
  }
  commandChannel = port;
  // 新端口从"现在"重新计时，别拿上一个端口的过期 pong 判死新端口。
  lastHeartbeatPongAt = Date.now();
  heartbeatProbeSentAt = 0;
  port.onmessage = (event: MessageEvent<unknown>): void => handleCommandMessage(event.data);
  log("[cmd] guest command port connected (VM↔DSH direct; the page does not relay data)");
}

// 真 PTY（DSH 终端面板 → unkernel kwtty）。
//
// DSH 的 node-pty.spawn 经 GuestPtyFrame 走到 `vm.spawn(...,{pty:true})` 的 Pty（output
// pull 流 / write / resize / kill / ended），guest 里是真 `/dev/pts`。
// pid 必须同步回：node-pty 的 spawn 是同步 API，DSH 立刻用 pid 去 `/proc` 查进程组、对负
// pgid 发信号；`pty-open` 的 `sync` 缓冲让 VM 侧 spawn 完成后写入真实 pid（VM 线程不阻塞）。

/** 输出合并的上限：小块攒到 16 KiB 或一个 macrotask 后发，减少帧数与拷贝。 */
const PTY_DATA_FLUSH_BYTES = 16 * 1024;

/** VM 侧一条真 PTY。 */
interface GuestPtyProc {
  readonly id: number;
  readonly pty: Pty;
  /** 键盘输入串行化：`Pty.write()` 是 Promise，帧可能比它先到。 */
  writeTail: Promise<void>;
  /** 还没发出去的输出块（到达顺序即字节顺序）。 */
  pending: Uint8Array[];
  pendingBytes: number;
  flushTimer: ReturnType<typeof setTimeout> | null;
  /** 已结束/已关闭：迟到的帧和 ended 竞态都按它幂等收尾。 */
  closed: boolean;
}

const guestPtys = new Map<number, GuestPtyProc>();
/** 打开还在进行（`vm.spawn` 未返回）就被 DSH 放弃的 id：spawn 一落地立刻收掉。 */
const pendingPtyClose = new Set<number>();
const pendingPtySignal = new Map<number, string | null>();

/** 发一帧 pty 输出/回执（端口没了只记日志）。 */
const postPtyFrame = (frame: GuestPtyFrame): void => postGuestCommand(frame);

/** 发掉当前缓冲的输出（合并成一块，transfer 它的 buffer）。 */
function flushPtyData(proc: GuestPtyProc): void {
  if (proc.flushTimer !== null) {
    clearTimeout(proc.flushTimer);
    proc.flushTimer = null;
  }
  if (proc.pendingBytes === 0) return;
  const total = proc.pendingBytes;
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of proc.pending) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  proc.pending = [];
  proc.pendingBytes = 0;
  postPtyFrame({
    v: 1,
    kind: "pty",
    op: "data",
    id: proc.id,
    chunk: merged.buffer,
  });
}

/** 小块输出不立刻发：攒一个 macrotask，多个块就能合并成一帧。 */
function schedulePtyFlush(proc: GuestPtyProc): void {
  if (proc.flushTimer !== null || proc.closed) return;
  proc.flushTimer = setTimeout(() => {
    proc.flushTimer = null;
    flushPtyData(proc);
  }, 0);
}

/** 结束一条终端（幂等）：先 flush 输出再发 `pty-exit`（DSH 侧的顺序依赖它）。 */
function finishPty(proc: GuestPtyProc, end: PtyEnd | { type: "error"; message: string }): void {
  if (proc.closed) return;
  proc.closed = true;
  guestPtys.delete(proc.id);
  flushPtyData(proc);
  const code = end.type === "exit" ? end.code : null;
  const signal = end.type === "signal" ? end.signal : null;
  postPtyFrame({ v: 1, kind: "pty", op: "exit", id: proc.id, code, signal });
  const detail =
    end.type === "exit"
      ? `exit code ${String(end.code)}`
      : end.type === "signal"
        ? `terminated by signal ${String(end.signal)}`
        : end.type === "closed"
          ? "closed"
          : end.type === "lost"
            ? "connection lost"
            : `failed: ${end.message}`;
  log(`[pty] terminal ${String(proc.id)} ended (pid=${String(proc.pty.pid)}, ${detail})`);
}

/** 读 Pty.output 并转发给 DSH（**必须一直读**：vsock 信用跟着读走，不读 guest 会写阻塞）。 */
async function pumpPtyOutput(proc: GuestPtyProc): Promise<void> {
  const reader = proc.pty.output.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        flushPtyData(proc);
        return;
      }
      if (value === undefined || value.byteLength === 0) continue;
      // slice() 拷贝一份独立字节：块要 transfer 给 DSH，不能让别人继续持有同一段内存。
      proc.pending.push(value.slice());
      proc.pendingBytes += value.byteLength;
      if (proc.pendingBytes >= PTY_DATA_FLUSH_BYTES) flushPtyData(proc);
      else schedulePtyFlush(proc);
    }
  } catch (error) {
    // 输出流出错通常是终端已经没了；由 ended 收尾，这里只记日志（不吞成成功）。
    if (!proc.closed)
      log(`[pty] failed to read terminal ${String(proc.id)} output: ${errorText(error)}`);
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // 流已经关闭。
    }
  }
}

/** 关闭一条终端（不是 kill：连接一起挂断）。 */
function closePty(proc: GuestPtyProc, reason: string): void {
  if (proc.closed) return;
  proc.closed = true;
  guestPtys.delete(proc.id);
  if (proc.flushTimer !== null) {
    clearTimeout(proc.flushTimer);
    proc.flushTimer = null;
  }
  // 关闭时不再 flush：DSH 已经放弃这条终端，发出去也没人收。
  proc.pending = [];
  proc.pendingBytes = 0;
  void proc.pty.close().catch((error: unknown) => {
    log(`[pty] failed to close terminal ${String(proc.id)} (${reason}): ${errorText(error)}`);
  });
}

/** 端口替换 / 机器停止：挂断全部终端。 */
function closeAllPtys(reason: string): void {
  for (const proc of [...guestPtys.values()]) closePty(proc, reason);
  pendingPtyClose.clear();
  pendingPtySignal.clear();
}

/** 打开一个终端：spawn 成功后写 SAB 回执（DSH 靠它同步拿 pid），失败也要 notify。 */
function openPty(frame: GuestPtyOpenFrame): void {
  const sync = frame.sync;
  const fail = (message: string, code?: string): void => {
    // **成功失败都必须回执**：否则 DSH 侧白等到 10 s 超时。
    if (sync !== undefined)
      completePtyOpenSync(sync, {
        message,
        ...(code === undefined ? {} : { code }),
      });
    postPtyFrame({
      v: 1,
      kind: "pty",
      op: "open-fail",
      id: frame.id,
      message,
      ...(code === undefined ? {} : { code }),
    });
    log(`[pty] failed to open terminal ${String(frame.id)}: ${message}`);
  };
  const machine = vm;
  if (machine === null) {
    fail("machine is not running; cannot open a terminal", "ENODEV");
    return;
  }
  if (guestPtys.size >= GUEST_PTY_MAX) {
    fail(
      `terminal limit reached (${String(GUEST_PTY_MAX)}, EAGAIN); close an unused terminal and retry`,
      "EAGAIN",
    );
    return;
  }
  if (guestPtys.has(frame.id)) {
    fail(`pty id ${String(frame.id)} already exists (protocol error)`, "EEXIST");
    return;
  }
  void (async () => {
    const started = performance.now();
    try {
      const pty = await machine.spawn(
        frame.shell === "" ? undefined : frame.shell,
        [...frame.args],
        {
          pty: true,
          cwd: frame.cwd,
          cols: frame.cols > 0 ? frame.cols : 80,
          rows: frame.rows > 0 ? frame.rows : 24,
          env: { ...frame.env },
          ...(frame.user === undefined ? {} : { user: frame.user }),
        },
      );
      const proc: GuestPtyProc = {
        id: frame.id,
        pty,
        writeTail: Promise.resolve(),
        pending: [],
        pendingBytes: 0,
        flushTimer: null,
        closed: false,
      };
      guestPtys.set(frame.id, proc);
      log(
        `[pty] terminal ${String(frame.id)} opened: pid=${String(pty.pid)} pts=${String(pty.pts)} ` +
          `${String(frame.cols)}x${String(frame.rows)} / ${(performance.now() - started).toFixed(0)} ms ` +
          `shell=${JSON.stringify(frame.shell)} args=${JSON.stringify(frame.args)} cwd=${JSON.stringify(frame.cwd)} ` +
          `user=${frame.user === undefined ? "(default)" : JSON.stringify(frame.user)}`,
      );
      if (sync !== undefined) completePtyOpenSync(sync, { pid: pty.pid });
      postPtyFrame({
        v: 1,
        kind: "pty",
        op: "opened",
        id: frame.id,
        pid: pty.pid,
      });
      // DSH 在打开超时后可能已经发过 close/signal：spawn 一落地就执行，别留孤进程。
      const pendingSignal = pendingPtySignal.get(frame.id);
      pendingPtySignal.delete(frame.id);
      if (pendingSignal !== undefined) {
        try {
          pty.kill(pendingSignal === null ? undefined : pendingSignal);
        } catch (error) {
          log(
            `[pty] failed to deliver pending signal ${String(pendingSignal)}: ${errorText(error)}`,
          );
        }
      }
      if (pendingPtyClose.delete(frame.id)) {
        closePty(proc, "DSH gave up before the open completed");
        return;
      }
      void pumpPtyOutput(proc);
      void pty.ended.then(
        (end) => finishPty(proc, end),
        (error: unknown) => finishPty(proc, { type: "error", message: errorText(error) }),
      );
    } catch (error) {
      pendingPtyClose.delete(frame.id);
      pendingPtySignal.delete(frame.id);
      const code = (error as { code?: unknown }).code;
      fail(
        `failed to open terminal: ${errorText(error)}`,
        typeof code === "string" ? code : undefined,
      );
    }
  })();
}

/** 处理 DSH → VM 的 pty 帧。 */
function handlePtyFrame(frame: GuestPtyFrame): void {
  switch (frame.op) {
    case "open":
      openPty(frame);
      return;
    case "data": {
      const proc = guestPtys.get(frame.id);
      if (proc === undefined || proc.closed) return;
      const bytes = new Uint8Array(frame.chunk);
      proc.writeTail = proc.writeTail
        .then(() => proc.pty.write(bytes))
        .catch((error: unknown) => {
          log(`[pty] failed to write to terminal ${String(frame.id)}: ${errorText(error)}`);
        });
      return;
    }
    case "resize": {
      const proc = guestPtys.get(frame.id);
      if (proc === undefined || proc.closed) return;
      try {
        proc.pty.resize(frame.cols > 0 ? frame.cols : 80, frame.rows > 0 ? frame.rows : 24);
        // 诊断：e2e 从 `[vm]` 日志确认 resize 真的到了 guest（不是 DSH 侧自嗨）。
        log(
          `[pty] terminal ${String(frame.id)} resized to ${String(frame.cols)}x${String(frame.rows)}`,
        );
      } catch (error) {
        log(`[pty] failed to resize terminal ${String(frame.id)}: ${errorText(error)}`);
      }
      return;
    }
    case "signal": {
      const proc = guestPtys.get(frame.id);
      if (proc === undefined || proc.closed) {
        // 打开还没完成：记下来，spawn 落地后补发（null = node-pty 缺省的 SIGHUP）。
        pendingPtySignal.set(frame.id, frame.signal);
        return;
      }
      try {
        proc.pty.kill(frame.signal === null ? undefined : frame.signal);
        log(`[pty] terminal ${String(frame.id)} got signal ${frame.signal ?? "SIGHUP"}`);
      } catch (error) {
        log(`[pty] failed to signal terminal ${String(frame.id)}: ${errorText(error)}`);
      }
      return;
    }
    case "close": {
      const proc = guestPtys.get(frame.id);
      if (proc === undefined) {
        // 打开还在进行：标记，spawn 成功后立刻关闭。
        pendingPtyClose.add(frame.id);
        return;
      }
      closePty(proc, "DSH requested close");
      return;
    }
    default:
      // DSH 不该发 opened/open-fail/exit/data(输出) 这些 VM→DSH 的帧。
      log(`[pty] ignoring a pty frame the VM should not receive: ${frame.op}`);
      return;
  }
}

// 抢救终端（失败页 → VM Worker，走 `terminal-open` 给出的 MessagePort）。
//
// 与上面的 DSH 终端是**两条独立通道**：那条由 DSH 的 node-pty 假面驱动、帧走 guest 命令
// 端口；这条由页面直接驱动，帧走独立的 MessagePort。两者都落到同一套 `vm.spawn(pty)`，
// 所以 guest 里看到的都是真 `/dev/pts`。一个页面只留一条：重开先挂断上一条。

interface RescueTerminal {
  readonly port: MessagePort;
  readonly pty: Pty;
  /** 键盘输入串行化：`Pty.write()` 是 Promise，帧可能比它先到。 */
  writeTail: Promise<void>;
  closed: boolean;
}

let rescueTerminal: RescueTerminal | null = null;

/** 发一帧输出（端口已经关了就静默：页面卸载是正常路径）。 */
function postTerminal(terminal: RescueTerminal, frame: TerminalOutput): void {
  try {
    terminal.port.postMessage(frame);
  } catch {
    // 端口没了。
  }
}

/** 挂断抢救终端（幂等）：先给页面一帧 exit，再关端口与 guest 侧 pty。 */
function closeRescueTerminal(
  reason: string,
  code: number | null = null,
  signal: number | null = null,
): void {
  const terminal = rescueTerminal;
  if (terminal === null) return;
  rescueTerminal = null;
  terminal.closed = true;
  postTerminal(terminal, { type: "exit", code, signal });
  try {
    terminal.port.close();
  } catch {
    // 已经关闭。
  }
  void terminal.pty.close().catch((error: unknown) => {
    log(`[pty] failed to close the rescue terminal (${reason}): ${errorText(error)}`);
  });
}

/** 打开抢救终端：`vm.spawn(pty)` 成功后把输出泵到端口，输入走端口上的 `TerminalInput`。 */
function handleTerminalOpen(message: Extract<MainToWorker, { type: "terminal-open" }>): void {
  const port = message.channel;
  const fail = (text: string): void => {
    try {
      port.postMessage({ type: "error", message: text } satisfies TerminalOutput);
      port.close();
    } catch {
      // 端口没了。
    }
  };
  const machine = vm;
  if (machine === null) {
    fail("machine is not running; cannot open a terminal");
    return;
  }
  closeRescueTerminal("reopened by the page");
  const cols = message.cols > 0 ? message.cols : 80;
  const rows = message.rows > 0 ? message.rows : 24;
  void (async () => {
    const started = performance.now();
    let pty: Pty;
    try {
      pty = await machine.spawn(message.shell ?? "/bin/sh", [...(message.args ?? ["-i"])], {
        pty: true,
        cwd: "/",
        cols,
        rows,
        env: {
          TERM: "xterm-256color",
          HOME: "/root",
          // `/opt/dsh/bin` 里有 `dsh`（官方 CLI 分发器）与镜像自带工具：抢救终端也要能用。
          PATH: "/run/kw/bin:/opt/dsh/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
          // 交互式 shell 的提示符：显式给一个，别依赖发行版默认（busybox 的默认提示符
          // 在非登录 shell 里常常就是 "$"，看不出 cwd）。
          PS1: "\\w \\$ ",
        },
      });
    } catch (error) {
      fail(`failed to open a terminal: ${errorText(error)}`);
      return;
    }
    const terminal: RescueTerminal = { port, pty, writeTail: Promise.resolve(), closed: false };
    rescueTerminal = terminal;
    log(
      `[pty] rescue terminal opened: pid=${String(pty.pid)} pts=${String(pty.pts)} ` +
        `${String(cols)}x${String(rows)} / ${(performance.now() - started).toFixed(0)} ms`,
    );
    postTerminal(terminal, { type: "ready", pid: pty.pid, pts: pty.pts });
    port.onmessage = (event: MessageEvent<unknown>): void => {
      const frame = event.data as TerminalInput | null;
      if (frame === null || typeof frame !== "object" || terminal.closed) return;
      if (frame.type === "write") {
        const bytes = new TextEncoder().encode(frame.data);
        terminal.writeTail = terminal.writeTail
          .then(() => pty.write(bytes))
          .catch((error: unknown) => {
            log(`[pty] rescue terminal write failed: ${errorText(error)}`);
          });
        return;
      }
      if (frame.type === "resize") {
        try {
          pty.resize(frame.cols > 0 ? frame.cols : 80, frame.rows > 0 ? frame.rows : 24);
        } catch (error) {
          log(`[pty] rescue terminal resize failed: ${errorText(error)}`);
        }
        return;
      }
      if (frame.type === "close") closeRescueTerminal("page closed it");
    };
    // 输出必须一直读：不读 guest 的 pty 写端会阻塞（终端里的程序看起来"卡住"）。
    void (async () => {
      const reader = pty.output.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done || terminal.closed) return;
        postTerminal(terminal, { type: "data", data: value });
      }
    })().catch((error: unknown) => {
      if (!terminal.closed) log(`[pty] rescue terminal output failed: ${errorText(error)}`);
    });
    void pty.ended.then(
      (end) => {
        if (terminal.closed) return;
        const code = end.type === "exit" ? end.code : null;
        const signal = end.type === "signal" ? end.signal : null;
        log(`[pty] rescue terminal ended (code=${String(code)} signal=${String(signal)})`);
        closeRescueTerminal("the shell exited", code, signal);
      },
      (error: unknown) => {
        if (terminal.closed) return;
        terminal.closed = true;
        rescueTerminal = null;
        postTerminal(terminal, { type: "error", message: errorText(error) });
        try {
          port.close();
        } catch {
          // 已经关闭。
        }
      },
    );
  })();
}

/**
 * guest `node` 命令本体：解析 → （必要时收 stdin）→ 发 start 帧 → 等 exit/error/cancel。
 *
 * `ctx.signal` 是唯一的取消源（guest 进程死/Ctrl-C/管道关/内核退出）：abort 时 VM 只
 * 知道"进程没了"（kwcmd 不接信号，拿不到信号名），所以**先礼后兵**：发 SignalFrame
 * （signal=null）让 supervisor 对子运行时做优雅关停（`child.kill("SIGTERM")` + 宽限），
 * 宽限后由 runtime-host terminate（SIGKILL 语义）；本函数同时立刻 resolve handler 的
 * 返回值，不让它无限等一个永远不会来的 exit 帧。
 */
async function guestNodeCommand(ctx: HostCommandContext): Promise<HostCommandResult> {
  if (guestNodeProcs.size >= GUEST_NODE_MAX_PROCS) {
    throw new Error(
      `concurrent node process limit reached (${String(GUEST_NODE_MAX_PROCS)}, EAGAIN); wait for a process to exit and retry`,
    );
  }
  const parsed = parseNodeCli(ctx.args, ctx.cwd, ctx.isTTY);
  if (parsed.kind === "error") {
    await writeGuestStream(ctx.stderr, `${parsed.message}\n`);
    return parsed.code;
  }
  if (parsed.kind === "version") {
    // 快路径：不进子 Worker（子 Worker 冷启动 ~100 ms 起，`node -v` 必须即时）。
    if (nodeVersion === null) {
      await writeGuestStream(
        ctx.stderr,
        "node: runtime version not found: the page delivered no node-runtime/index.json and the fallback fetch also failed\n",
      );
      return 1;
    }
    await writeGuestStream(ctx.stdout, `v${nodeVersion}\n`);
    return 0;
  }

  if (parsed.kind === "stdin") {
    let exec: GuestCommandExec;
    try {
      const source = await readAllStdinSource(ctx);
      exec = { mode: "eval", source, print: false, inputType: "commonjs" };
    } catch (error) {
      await writeGuestStream(ctx.stderr, `node: ${errorText(error)}\n`);
      return 1;
    }
    return runGuestProcess(ctx, exec, ["/usr/bin/node"], ctx.name, false);
  }
  return runGuestProcess(ctx, parsed.exec, [...parsed.argv], ctx.name, false);
}

/** `node` 命令的 guest→DSH 启动与生命周期（超时/取消/stdin/信用一致）。 */
async function runGuestProcess(
  ctx: HostCommandContext,
  exec: GuestCommandExec,
  argv: string[],
  name: string,
  discardOutput: boolean,
): Promise<HostCommandResult> {
  if (guestNodeProcs.size >= GUEST_NODE_MAX_PROCS) {
    throw new Error(
      `concurrent node process limit reached (${String(GUEST_NODE_MAX_PROCS)}, EAGAIN); wait for a process to exit and retry`,
    );
  }
  if (commandChannel === null) {
    await writeGuestStream(
      ctx.stderr,
      `${name}: the page did not deliver the guest command port (VM↔DSH direct); this is not a guest problem\n`,
    );
    return 1;
  }

  const id = nextGuestProcId++;
  let resolveDone: (result: HostCommandResult) => void = () => {};
  const done = new Promise<HostCommandResult>((resolve) => {
    resolveDone = resolve;
  });
  // 进程身份：ppid/pgid 只能从 guest 的 `/proc/<pid>/stat` 读（capd `read` 一次往返，
  // 2 s 上限）；name 直接来自 ctx.name。读不到就缺省 —— 不伪造 0（0 是内核）。
  const guestIdentity = await readGuestProcIdentity(ctx.pid);
  if (guestIdentity.ppid !== undefined || guestIdentity.pgid !== undefined) {
    log(
      `[cmd] process identity pid=${String(ctx.pid)} ppid=${String(guestIdentity.ppid ?? "?")} ` +
        `pgid=${String(guestIdentity.pgid ?? "?")} name=${name}`,
    );
  } else {
    log(
      `[cmd] process identity pid=${String(ctx.pid)}: no ppid/pgid from /proc (left unset, not faked)`,
    );
  }
  const proc: GuestNodeProc = {
    id,
    ctx,
    outputTail: Promise.resolve(),
    settled: false,
    done: resolveDone,
    discardOutput,
    tail: "",
    stdin: { reader: null, reading: false, wants: 0, done: false },
  };
  guestNodeProcs.set(id, proc);
  startCommandHeartbeat();

  const frame: GuestCommandStartFrame = {
    v: 1,
    kind: "cmd",
    op: "start",
    id,
    exec,
    argv,
    cwd: ctx.cwd,
    env: { ...ctx.env },
    pid: ctx.pid,
    uid: ctx.uid,
    gid: ctx.gid,
    name,
    ...guestIdentity,
    isTTY: {
      stdin: ctx.isTTY.stdin,
      stdout: ctx.isTTY.stdout,
      stderr: ctx.isTTY.stderr,
    },
    cols: ctx.cols,
    rows: ctx.rows,
  };

  const onAbort = (): void => {
    if (proc.settled) return;
    // 先礼后兵：supervisor 收到 SignalFrame 后对子运行时发 SIGTERM（killGraceMs 宽限，
    // 让脚本清理），宽限后 terminate（SIGKILL 语义，日志里会说明"信号名未知"）。
    log(
      `[cmd] guest process (pid=${String(ctx.pid)}) is gone: sending a SignalFrame so the child runtime shuts down gracefully`,
    );
    postGuestCommand({
      v: 1,
      kind: "cmd",
      op: "signal",
      id,
      signal: null,
      reason:
        "guest process is gone (the VM cannot know the signal name: kwcmd does not take signals)",
    });
    finishGuestProc(proc, 0);
  };
  ctx.signal.addEventListener("abort", onAbort, { once: true });
  if (ctx.signal.aborted) {
    onAbort();
    return done;
  }
  proc.startTimer = setTimeout(() => {
    if (proc.settled) return;
    postGuestCommand({
      v: 1,
      kind: "cmd",
      op: "cancel",
      id,
      reason: "runtime-host start-ok timeout",
    });
    void writeGuestStream(
      ctx.stderr,
      `${name}: runtime-host did not reply start-ok within ${String(GUEST_COMMAND_START_TIMEOUT_MS)} ms` +
        " (DSH Worker may be gone); child process cancelled\n",
    ).then(() => finishGuestProc(proc, 1));
  }, GUEST_COMMAND_START_TIMEOUT_MS);
  postGuestCommand(frame);
  return done;
}

async function capabilityWireCall(frame: ArrayBuffer, timeoutMs = 25_000): Promise<Uint8Array> {
  if (capabilityPort <= 0) throw new Error("the capability server has not reported its port yet");
  const socket = await capabilityPool.connect(capabilityPort);
  try {
    await writeWireFrame(socket, new Uint8Array(frame));
    const response = await readWireFrame(socket, timeoutMs);
    socket.release?.();
    return response;
  } catch (error) {
    socket.discard?.();
    throw error;
  }
}

/**
 * 读 guest 里 `/proc/<pid>/stat`，取 ppid（第 4 字段）/pgid（第 5 字段）。
 *
 * 为什么从 VM 侧读：`HostCommandContext` 只有 pid/uid/gid；而 `process.ppid` 是脚本可
 * 观察值（"我是谁的孩子"）。用 capd 的 `read` op 一次往返（2 s 上限），读不到
 * 就返回 `{}` 让调用方缺省 —— 不伪造 0（0 在 POSIX 里表示内核）。
 *
 * 格式：`pid (comm) state ppid pgrp session ...`；comm 里可能有空格/括号，所以从
 * **最后一个** `)` 之后开始切分（与 Node/ps 的做法一致）。
 */
async function readGuestProcIdentity(pid: number): Promise<{ ppid?: number; pgid?: number }> {
  if (vm === null || capabilityPort <= 0) return {};
  try {
    const request = encodeWireRequest({
      id: 0,
      op: "read",
      params: { path: `/proc/${String(pid)}/stat` },
    });
    const frame = await capabilityWireCall(
      request.buffer as ArrayBuffer,
      GUEST_PROC_STAT_TIMEOUT_MS,
    );
    const bytes = new Uint8Array(frame);
    const header = decodeWireHeader(bytes.subarray(0, WIRE_HEADER_BYTES));
    const response = decodeWireResponse(header, bytes.subarray(WIRE_HEADER_BYTES));
    if (response.error || response.status < 200 || response.status >= 300) {
      log(
        `[cmd] reading /proc/${String(pid)}/stat failed: status ${String(response.status)} (ppid/pgid left unset)`,
      );
      return {};
    }
    const text = new TextDecoder().decode(response.body);
    const close = text.lastIndexOf(")");
    if (close < 0) {
      log(
        `[cmd] /proc/${String(pid)}/stat has an unrecognized shape (no closing paren); ppid/pgid left unset`,
      );
      return {};
    }
    // 切分结果 = [state, ppid, pgrp, session, ...]
    const rest = text
      .slice(close + 1)
      .trim()
      .split(/\s+/u);
    const ppid = Number(rest[1]);
    const pgid = Number(rest[2]);
    return {
      ...(Number.isInteger(ppid) && ppid >= 0 ? { ppid } : {}),
      ...(Number.isInteger(pgid) && pgid > 0 ? { pgid } : {}),
    };
  } catch (error) {
    log(
      `[cmd] reading /proc/${String(pid)}/stat failed (ppid/pgid left unset): ${errorText(error)}`,
    );
    return {};
  }
}

/**
 * 以 root 补 node 的绝对路径软链（`/usr/local/bin/node`、`/usr/bin/node`），并写
 * `/bin/bash` 兼容 wrapper。
 *
 * 为什么不在 boot.sh 里建：boot.sh 由 vm.spawn 以 uid 1000 启动，写 /usr/local/bin、
 * /usr/bin 会 EPERM（被 `2>/dev/null || true` 吞掉）；而 capd exec 的 PATH 是
 * `/opt/dsh/bin:/usr/local/bin:/usr/bin:/bin`，不含 addCommand 实际放程序的 /run/kw/bin。
 * 两个位置都建：`#!/usr/bin/env node` 走 PATH，`#!/usr/bin/node` 这类写死解释器的
 * 脚本也要能跑。允许目标先悬空：`kwbox cmd sync` 建好后立刻生效。
 *
 * `/bin/bash` wrapper：DSH 终端默认按 bash 启动（`--noprofile --norc -i`），AI 的 bash
 * tool 走 `bash -c '<cmd>'`，而 guest 发行版只有 busybox sh。语义：
 *   1. 镜像里有真 bash（`/opt/dsh/bin/bash`）→ 原样传参；
 *   2. 否则 `-c`（含 `-lc`/`-ic` 这类组合短选项）必须 `exec /bin/sh -c <cmd> "$@"`；
 *   3. 其它情况（终端）过滤 bash 专用参数（含 `--rcfile <file>` 的值）后进交互 shell ——
 *      不假装支持 bash 语法，也不会把 bashrc 当脚本执行。
 */
async function prepareNodeCommandLinks(): Promise<void> {
  await sh(
    "mkdir -p /usr/local/bin /usr/bin && " +
      "ln -sfn /run/kw/bin/node /usr/local/bin/node && " +
      "ln -sfn /run/kw/bin/node /usr/bin/node && " +
      // xdg-open 也是 host command（见 installOpenCommand）：DSH 的 execFile 继承
      // 进程 PATH（不含 /run/kw/bin），没有这两个链接时 execvp 直接 ENOENT
      // （`xdg-open: No such file or directory`）。
      "ln -sfn /run/kw/bin/xdg-open /usr/local/bin/xdg-open && " +
      "ln -sfn /run/kw/bin/xdg-open /usr/bin/xdg-open",
    { user: "root" },
  );
  // 单引号 heredoc 分隔符：里面的 `$@`/`$1`/`$#` 原样留给 guest 的 sh 展开，不被外层 shell 吃掉。
  await sh(
    [
      "# 自建发行版里 /bin/bash 已经是真 bash（含 BASH_VERSINFO）：不要覆盖它，",
      "# 否则每次冷启动都会把 distro 的 bash 换成兼容 wrapper。",
      "if grep -q BASH_VERSINFO /bin/bash 2>/dev/null; then",
      "  exit 0",
      "fi",
      "cat > /bin/bash <<'DSHWEB_BASH_WRAPPER'",
      "#!/bin/sh",
      "# DSH 终端 / AI bash tool 的 /bin/bash 兼容层。",
      "# 1) 镜像里装了真 bash（/opt/dsh/bin/bash）→ 原样传参；",
      "# 2) 否则 -c 必须执行命令（busybox sh 的 -c 语义）；",
      "# 3) 其它（终端）：过滤 bash 专用参数后进交互 shell，不假装支持 bash 语法。",
      "if [ -x /opt/dsh/bin/bash ]; then",
      '  exec /opt/dsh/bin/bash "$@"',
      "fi",
      "",
      'while [ "$#" -gt 0 ]; do',
      '  case "$1" in',
      "    -c)",
      "      shift",
      '      [ "$#" -gt 0 ] || exit 2',
      "      cmd=$1",
      "      shift",
      '      exec /bin/sh -c "$cmd" "$@"',
      "      ;;",
      "    -[a-zA-Z]*c*)",
      '      # 组合短选项里带 c（bash 常见的 -lc/-ic）：同样按 "-c 后面是命令" 处理。',
      "      shift",
      '      [ "$#" -gt 0 ] || exit 2',
      "      cmd=$1",
      "      shift",
      '      exec /bin/sh -c "$cmd" "$@"',
      "      ;;",
      "    --rcfile|--init-file)",
      "      # bash 启动文件：值是文件名，不能让 sh 把它当脚本执行（DSH 终端正是这样传 bashrc）。",
      "      shift",
      '      [ "$#" -gt 0 ] && shift',
      "      ;;",
      "    --noprofile|--norc|--login|-l)",
      "      shift",
      "      ;;",
      "    --)",
      "      shift",
      "      break",
      "      ;;",
      "    -*)",
      "      # 其它 bash 专用 flag：忽略（不假装支持）；交互 shell 仍能起来。",
      "      shift",
      "      ;;",
      "    *)",
      "      # 脚本参数：没有 bash 脚本语义，交给 sh（至少行为诚实）。",
      '      exec /bin/sh "$@"',
      "      ;;",
      "  esac",
      "done",
      "exec /bin/sh -i",
      "DSHWEB_BASH_WRAPPER",
      "chmod 0755 /bin/bash",
    ].join("\n"),
    { user: "root" },
  );
}

/**
 * 把镜像里的 `dsh` 分发器链接到两个常见 PATH 位置。
 *
 * 必须等 `/opt/dsh` 挂载之后再调用：`prepareNodeCommandLinks` 在挂载前跑（node 的软链
 * 允许目标后出现），而 `dsh` 的判据就是镜像里真的有 `bin/dsh`。capd exec 的 PATH 已含
 * `/opt/dsh/bin`；`vm.exec`、抢救终端和 DSH 终端则按 `/usr/local/bin` 找命令。
 * 旧镜像没有这个文件时保持安静：命令不存在本身就是诚实的失败，不该挡住启动。
 */
async function linkDshCommand(): Promise<void> {
  await sh(
    "if [ -x /opt/dsh/bin/dsh ]; then " +
      "ln -sfn /opt/dsh/bin/dsh /usr/local/bin/dsh && " +
      "ln -sfn /opt/dsh/bin/dsh /usr/bin/dsh; " +
      "fi",
    { user: "root" },
  );
}

/** fallback（页面没有投递资产）：`-v` 只需要 index.json，不 fetch 整包。 */
async function fetchNodeVersionFallback(): Promise<string | null> {
  try {
    const response = await fetch(new URL(RUNTIME_ASSETS.index.path, self.location.origin));
    if (!response.ok) return null;
    const index = (await response.json()) as { version?: unknown };
    return typeof index.version === "string" ? index.version : null;
  } catch {
    return null;
  }
}

/** coldBoot 之后调用：把 `node` 注册成 host command（`kwbox cmd sync` 会以 root 建 /run/kw/bin/node）。 */
async function installNodeCommand(): Promise<void> {
  if (vm === null) throw new Error("machine is not running; cannot register the node command");
  try {
    await vm.addCommand("node", guestNodeCommand, { timeout: 30_000 });
  } catch (error) {
    throw new Error(`failed to register host command "node": ${errorText(error)}`);
  }
}

/**
 * `xdg-open` 的参数 → 打开目标。
 *
 * 只接受一个路径或 URL：`xdg-open` 的其它 flag（`--help`/`--version`）不是这台
 * 机器需要的能力。相对路径按 guest 进程的 cwd 解析；`file://` 按 URL 解码。
 */
function openTargetOf(
  args: readonly string[],
  cwd: string,
): { kind: "path"; value: string } | { kind: "url"; value: string } | null {
  let target: string | null = null;
  for (const arg of args) {
    if (arg === "--") continue;
    if (arg.startsWith("-")) continue;
    target = arg;
    break;
  }
  if (target === null || target === "") return null;
  if (target.startsWith("file://")) {
    try {
      return { kind: "path", value: decodeURIComponent(new URL(target).pathname) };
    } catch {
      return null;
    }
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//u.test(target)) return { kind: "url", value: target };
  const base = target.startsWith("/") ? target : `${cwd.replace(/\/+$/u, "")}/${target}`;
  return { kind: "path", value: normalizeGuestPath(base) };
}

/**
 * guest `xdg-open` 命令：把「打开这个路径」转给页面里的 DSH 文件编辑器。
 *
 * 为什么做成 host command：guest 没有桌面，能显示内容的只有浏览器页面；
 * 而 unkernel 的 kwcmd 已经把 argv/退出码/stderr 的契约做完了（`/run/kw/bin/xdg-open`
 * → vsock:1020 → 本函数）。页面必须在 2 s 内回执，否则命令以退出码 4 失败 ——
 * 不能静默成功。
 */
async function guestOpenCommand(ctx: HostCommandContext): Promise<HostCommandResult> {
  const target = openTargetOf(ctx.args, ctx.cwd);
  if (target === null) {
    await writeGuestStream(ctx.stderr, "xdg-open: usage: xdg-open <file-or-directory>\n");
    return 1;
  }
  if (target.kind === "url") {
    await writeGuestStream(
      ctx.stderr,
      `xdg-open: no browser is available to open URLs in this environment: ${target.value}\n`,
    );
    return 4;
  }
  const id = nextOpenPathId++;
  const answer = await new Promise<{ ok: boolean; error?: string }>((resolve) => {
    const timer = setTimeout(() => {
      openPathWaiters.delete(id);
      resolve({ ok: false, error: `the page did not respond within 2 s (${target.value})` });
    }, 2000);
    openPathWaiters.set(id, (value) => {
      clearTimeout(timer);
      resolve(value);
    });
    post({ type: "guest-open-path", id, path: target.value });
  });
  if (!answer.ok) {
    await writeGuestStream(
      ctx.stderr,
      `xdg-open: the page did not open ${target.value}: ${answer.error ?? "unknown reason"}\n`,
    );
    return 4;
  }
  return 0;
}

/** coldBoot 之后调用：注册 `xdg-open`（失败只让这个命令不可用，不拖垮整台机器）。 */
async function installOpenCommand(): Promise<void> {
  if (vm === null) throw new Error("machine is not running; cannot register the xdg-open command");
  try {
    await vm.addCommand("xdg-open", guestOpenCommand, { timeout: 30_000 });
  } catch (error) {
    throw new Error(`failed to register host command "xdg-open": ${errorText(error)}`);
  }
}

/**
 * Guest 日志可能原样打印启动参数（将来可能含 token）。诊断需要保留结构，
 * 值不能跟着进页面错误卡片或控制台。
 */
function redactGuestLine(line: string): string {
  return line.replace(/([?&]token=)[^&\s]+/giu, "$1<redacted>");
}

/** 记一行 guest 输出：保留尾部，并转发给页面（诊断默认关闭，订阅者才看得到）。 */
function recordGuestLine(line: string): void {
  if (line === "") return;
  const redacted = redactGuestLine(line);
  guestTail.push(redacted);
  if (guestTail.length > GUEST_TAIL_LINES) guestTail.shift();
  log(`[guest] ${redacted}`);
  // 启动器只报告 capability server 的端口；就绪由它自己确认（监听成功才会打这一行）。
  const marker = "##dshweb ";
  if (!line.startsWith(marker)) return;
  const body = line.slice(marker.length);
  const space = body.indexOf(" ");
  if (space < 0) return;
  const kind = body.slice(0, space);
  if (kind !== "ready" && kind !== "fatal") return;
  let payload: unknown;
  try {
    payload = JSON.parse(body.slice(space + 1));
  } catch {
    bootReady?.reject(new Error(`launcher printed an unparsable ${kind} line: ${line}`));
    return;
  }
  if (kind === "fatal") {
    const message =
      typeof payload === "object" && payload !== null && "message" in payload
        ? String((payload as { message: unknown }).message)
        : line;
    bootReady?.reject(new Error(message));
    return;
  }
  if (typeof payload !== "object" || payload === null || !("capabilityPort" in payload)) {
    bootReady?.reject(new Error(`launcher ready line is missing capabilityPort: ${line}`));
    return;
  }
  const info = payload as { capabilityPort: unknown; muxPort?: unknown };
  if (
    typeof info.capabilityPort !== "number" ||
    !Number.isInteger(info.capabilityPort) ||
    info.capabilityPort <= 0
  ) {
    bootReady?.reject(new Error(`launcher ready line has an invalid capabilityPort: ${line}`));
    return;
  }
  capabilityPort = info.capabilityPort;
  // 唯一的数据面（capd `--mux-port`）：没有这个字段就保持 0，用它时给可读错误（不是静默失败）。
  muxPort =
    typeof info.muxPort === "number" &&
    Number.isInteger(info.muxPort) &&
    info.muxPort > 0 &&
    info.muxPort < 65536
      ? info.muxPort
      : 0;
  bootReady?.resolve({
    capabilityPort,
    ...(muxPort > 0 ? { muxPort } : {}),
  });
}

/** 启动/运行失败时的现场：退出码 + 输出尾部。 */
function guestFailure(): string {
  const code =
    guestExit === undefined
      ? "still running"
      : guestExit === null
        ? "terminated by signal"
        : `exit code ${String(guestExit)}`;
  const tail = guestTail.slice(-25).join("\n");
  return tail === "" ? `capability service ${code}` : `capability service ${code}:\n${tail}`;
}

/**
 * 盯住 guest 的 pty：逐行记日志，退出时记下退出码。
 *
 * pty **必须一直被读**：vsock 的信用跟着读走的，不读的话 guest 进程写满窗口就会阻塞。
 */
async function followGuest(pty: Pty): Promise<void> {
  void pty.ended.then(
    (end) => {
      if (stopping) return;
      guestExit = end.type === "exit" ? end.code : null;
      const detail =
        end.type === "exit"
          ? `exit code ${String(end.code)}`
          : end.type === "signal"
            ? `terminated by signal ${String(end.signal)}`
            : end.type === "closed"
              ? "terminal closed"
              : "terminal connection lost";
      log(`capability service ${detail}`);
      // 启动器还没报告 ready 就退出：等待端口的那一段必须立刻失败，不能等满超时。
      bootReady?.reject(new Error(guestFailure()));
      post({
        type: "guest-exit",
        code: guestExit,
        message: `capability service ${detail}`,
        tail: guestTail.slice(-GUEST_TAIL_LINES).join("\n"),
      });
    },
    (error: unknown) => {
      if (stopping) return;
      guestExit = null;
      log(`waiting for the capability service to exit failed: ${errorText(error)}`);
      bootReady?.reject(new Error(guestFailure()));
      post({
        type: "guest-exit",
        code: null,
        message: `waiting for the capability service to exit failed: ${errorText(error)}`,
        tail: guestTail.slice(-GUEST_TAIL_LINES).join("\n"),
      });
    },
  );

  const reader = pty.output.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      pending += decoder.decode(value, { stream: true });
      for (;;) {
        const index = pending.indexOf("\n");
        if (index < 0) break;
        recordGuestLine(pending.slice(0, index).replace(/\r$/u, ""));
        pending = pending.slice(index + 1);
      }
    }
    if (pending !== "") recordGuestLine(pending.replace(/\r$/u, ""));
  } catch (error) {
    if (!stopping) log(`reading guest output failed: ${errorText(error)}`);
  }
}

// 监控采样（设置页的「概览」）：`vm.stats()` 的宿主计数（块 I/O、网络、vsock、JIT）
// 加上一次 guest `/proc` 采样（CPU 繁忙度、内存、`/data` 用量；`df` 每 5 拍跑一次，
// 其余只用 sh 内建读文件）。
//
// 采样有代价（一次 guest 进程），所以同一时刻只允许一个在飞、1.5 s 内复用上一次结果；
// 失败不抛给页面，而是 `guest.sampled=false` + 真实 error —— 监控面板显示"未采样"，
// 不把 0 当成真实值。

/** `sh` 里只用内建：不启动 cat/grep，只有 df 是外部程序（每 5 拍一次）。 */
const GUEST_METRICS_SH = [
  "echo @stat",
  "while IFS= read -r l; do case $l in cpu\\ *|cpu[0-9]*) printf '%s\\n' \"$l\";; esac; done </proc/stat",
  "echo @mem",
  "while IFS= read -r l; do case $l in MemTotal:*|MemFree:*|MemAvailable:*) printf '%s\\n' \"$l\";; esac; done </proc/meminfo",
].join("\n");

const METRICS_MIN_INTERVAL_MS = 1500;
/** 每 5 次采样跑一次 df（默认 3 s 轮询 → 15 s 一次）。 */
const METRICS_DF_EVERY = 5;

let metricsCache: { at: number; value: VmMetrics } | null = null;
let metricsPending: Promise<VmMetrics> | null = null;
let metricsSamples = 0;
/** 上一次 /proc/stat 的 (busy, total) jiffies；算区间繁忙度用。 */
let lastCpuTicks: { busy: number; total: number } | null = null;
/** 上一次 df 的 /data 用量（df 不每拍跑时复用）。 */
let lastDf: { totalMiB: number; usedMiB: number } | null = null;

/** 把 `sh` 的输出按 `@marker` 分段；stderr 里没有 marker 的行不参与解析。 */
function metricsSections(text: string): Map<string, string[]> {
  const sections = new Map<string, string[]>();
  let current: string[] | null = null;
  for (const line of text.split("\n")) {
    if (line.startsWith("@")) {
      current = [];
      sections.set(line.slice(1), current);
    } else if (current !== null) {
      current.push(line);
    }
  }
  return sections;
}

/** 解析 /proc/stat 的 `cpu` 行：字段是 user nice system idle iowait irq softirq steal。 */
function parseCpuTicks(lines: readonly string[]): { busy: number; total: number } | null {
  for (const line of lines) {
    const match = /^cpu\s+(.*)$/u.exec(line.trim());
    if (match === null) continue;
    const fields = (match[1] ?? "")
      .split(/\s+/u)
      .map((value) => Number(value))
      .filter((value) => Number.isFinite(value));
    if (fields.length < 4) continue;
    let total = 0;
    for (let index = 0; index < Math.min(fields.length, 8); index += 1) total += fields[index] ?? 0;
    const idle = (fields[3] ?? 0) + (fields[4] ?? 0);
    return { busy: Math.max(0, total - idle), total };
  }
  return null;
}

/** 解析 /proc/meminfo 的 MiB 值。 */
function parseMemoryMiB(lines: readonly string[]): { totalMiB: number; usedMiB: number } | null {
  const values = new Map<string, number>();
  for (const line of lines) {
    const match = /^(\w+):\s+(\d+)(?:\s+kB)?/u.exec(line.trim());
    if (match === null) continue;
    values.set(match[1] ?? "", Number(match[2]));
  }
  const totalKb = values.get("MemTotal");
  if (totalKb === undefined || totalKb <= 0) return null;
  const availableKb = values.get("MemAvailable") ?? values.get("MemFree") ?? 0;
  const totalMiB = Math.round(totalKb / 1024);
  const usedMiB = Math.max(0, Math.round((totalKb - availableKb) / 1024));
  return { totalMiB, usedMiB };
}

/** 解析 `df -kP /data`：`/dev/wdb 4103904 164 4087356 0% /data`。 */
function parseDfMiB(lines: readonly string[]): { totalMiB: number; usedMiB: number } | null {
  for (const line of lines) {
    const fields = line.trim().split(/\s+/u);
    if (fields.length < 6 || fields[5] !== "/data") continue;
    const totalKb = Number(fields[1]);
    const usedKb = Number(fields[2]);
    if (!Number.isFinite(totalKb) || !Number.isFinite(usedKb) || totalKb <= 0) continue;
    return {
      totalMiB: Math.round(totalKb / 1024),
      usedMiB: Math.round(usedKb / 1024),
    };
  }
  return null;
}

async function sampleMetrics(): Promise<VmMetrics> {
  if (vm === null) throw new Error("machine is not running");
  const stats = vm.stats();
  const wantDf = lastDf === null || metricsSamples % METRICS_DF_EVERY === 0;
  metricsSamples += 1;

  let guest: VmMetrics["guest"] = {
    cpuBusyPct: null,
    memoryTotalMiB: null,
    memoryUsedMiB: null,
    diskTotalMiB: lastDf?.totalMiB ?? null,
    diskUsedMiB: lastDf?.usedMiB ?? null,
    sampled: false,
    error: null,
  };

  try {
    const command = wantDf
      ? `${GUEST_METRICS_SH}\necho @df\ndf -kP /data 2>/dev/null`
      : GUEST_METRICS_SH;
    const text = await sh(command, { timeoutMs: 5000, cwd: "/" });
    const sections = metricsSections(text);
    const ticks = parseCpuTicks(sections.get("stat") ?? []);
    const memory = parseMemoryMiB(sections.get("mem") ?? []);
    const df = wantDf ? parseDfMiB(sections.get("df") ?? []) : lastDf;

    let cpuBusyPct: number | null = null;
    if (ticks !== null) {
      if (lastCpuTicks === null) {
        // 第一拍没有区间：给"开机以来"的均值，比显示空更诚实（面板会标这是均值）。
        cpuBusyPct = ticks.total > 0 ? Math.round((ticks.busy / ticks.total) * 100) : null;
      } else {
        const deltaTotal = ticks.total - lastCpuTicks.total;
        const deltaBusy = ticks.busy - lastCpuTicks.busy;
        if (deltaTotal > 0 && deltaBusy >= 0) {
          cpuBusyPct = Math.max(0, Math.min(100, Math.round((deltaBusy / deltaTotal) * 100)));
        }
      }
      lastCpuTicks = ticks;
    }

    if (df !== null) lastDf = df;
    guest = {
      cpuBusyPct,
      memoryTotalMiB: memory?.totalMiB ?? null,
      memoryUsedMiB: memory?.usedMiB ?? null,
      diskTotalMiB: df?.totalMiB ?? null,
      diskUsedMiB: df?.usedMiB ?? null,
      sampled: true,
      error: null,
    };
  } catch (error) {
    // 采样失败是数据的一部分：保留 kernel 计数，guest 侧留 null 并说明原因。
    guest = { ...guest, sampled: false, error: errorText(error) };
  }

  const block = stats.block;
  const net = stats.net;
  return {
    timestamp: Date.now(),
    kernel: {
      uptimeMs: Math.round(stats.uptimeMs),
      cpus: stats.cpus,
      memoryMiB: vm.memoryMiB,
      switches: stats.switches,
      idles: stats.idles,
      yields: stats.yields,
    },
    guest,
    block: {
      reads: block.reads,
      writes: block.writes,
      readBytes: block.bytesRead,
      writeBytes: block.bytesWritten,
    },
    net:
      net === undefined ? null : { rx: net.rx, tx: net.tx, tcpOpened: net.tcpOpened, dns: net.dns },
    vsock:
      stats.vsock === undefined
        ? null
        : {
            open: stats.vsock.open,
            accepted: stats.vsock.accepted,
            connected: stats.vsock.connected,
          },
    dshPid,
  };
}

/** `metrics` 的入口：去重 + 1.5 s 缓存，避免多个面板同时轮询把 guest 打爆。 */
function requestMetrics(): Promise<VmMetrics> {
  if (metricsCache !== null && Date.now() - metricsCache.at < METRICS_MIN_INTERVAL_MS) {
    return Promise.resolve(metricsCache.value);
  }
  if (metricsPending !== null) return metricsPending;
  metricsPending = sampleMetrics()
    .then((value) => {
      metricsCache = { at: Date.now(), value };
      return value;
    })
    .finally(() => {
      metricsPending = null;
    });
  return metricsPending;
}

/** 新机器/停机的采样状态：上一轮的 jiffies 与 df 不能带过来。 */
function resetMetrics(): void {
  metricsCache = null;
  metricsPending = null;
  metricsSamples = 0;
  lastCpuTicks = null;
  lastDf = null;
}

async function coldBoot(memoryMiB: number, cpus: number): Promise<void> {
  progress("启动内核");
  // 老 IndexedDB 盘要在盘被挂载之前搬完；搬不动就让启动失败（没有 IndexedDB 回退）。
  await migrateDataDiskToOpfs();
  const options = await kernelOptions(memoryMiB, cpus);
  const startedAt = performance.now();
  // 内核跑在内层 Worker；`shared: true` 让 console/输入/帧/vsock 走 SAB
  // （页面已 COI，SharedArrayBuffer 可用；不可用时内核按 BootError("support") 如实失败）。
  const workerOptions: CreateKernelOptions & { worker: true; shared: true } = {
    ...options,
    worker: true,
    shared: true,
  };
  vm = await createKernel(workerOptions);
  if (vm === null) throw new Error("the kernel is not running yet");
  log(
    `[boot] kernel worker mode: transport=${String(vm.transport)} ` +
      `(${(performance.now() - startedAt).toFixed(0)} ms)`,
  );

  // 没有页面投递资产（探针/单测）时补一次 index.json：`node -v` 仍能如实回答。
  if (nodeVersion === null) nodeVersion = await fetchNodeVersionFallback();

  // root 阶段补 node 的绝对路径软链（boot.sh 以 uid 1000 建不了 /usr/bin、/usr/local/bin）。
  await prepareNodeCommandLinks();

  capabilityPort = 1017;
  muxPort = 0;
  bootReady = createBootReady();
  // `/opt/dsh` 必须先挂上：boot.sh 就在那块盘里，spawn 时 `/bin/sh` 要能打开它。
  progress("挂载 /opt/dsh");
  await mountOptDsh();
  // 镜像挂上之后 `bin/dsh` 才可见：补 PATH 上的两条软链（`vm.exec`/终端不经过 capd 的 PATH）。
  await linkDshCommand();
  // 数据盘挂载与 capd 启动**并行**：boot.sh/capd 只依赖 /opt/dsh，不碰 /data；
  // DSH 的 profile/HOME 在 machineReady 之后才被访问，不必挡在 capd 前面。
  progress("挂载数据盘");
  const dataReady = prepareDataHome();
  const bootT0 = performance.now();
  guest = await vm.spawn("/bin/sh", ["/opt/dsh/dshweb/boot.sh"], {
    // capd 以 root 跑：vsock 端口在 1024 以下（1017/1018），而且要能读写 guest 里 root
    // 建的文件（`sudo node …`）。会话本身仍是 uid 1000，pty 由页面按默认用户 spawn。
    user: "root",
    cwd: "/",
    env: {
      HOME: "/data/home",
      DSH_HOME: "/data/dshhome",
      PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
      TERM: "xterm-256color",
    },
  });
  guestExit = undefined;
  void followGuest(guest);

  const info = await Promise.race([
    bootReady.promise,
    new Promise<never>((_, reject) => {
      setTimeout(
        () =>
          reject(
            new Error(
              "timed out waiting for the launcher to report the capability port (2 minutes)",
            ),
          ),
        2 * 60_000,
      );
    }),
  ]);
  bootReady = null;
  capabilityPort = info.capabilityPort;
  log(`[boot] capd ready: ${(performance.now() - bootT0).toFixed(0)} ms`);
  // 数据盘必须真的挂上：失败就整体失败，不能带着未挂载的 /data 继续（错误说真话）。
  await dataReady;
  // 数据盘是否持久只能问内核（spec 由内层 Worker 建）；此时第一次 stats 快照早已到达。
  readWorkerDataDiskState();
  progress("等待操作服务就绪");
  log(
    muxPort > 0
      ? `[net] capd mux data plane is ready: vsock:${String(muxPort)} (control plane :${String(capabilityPort)})`
      : "[net] capd ready line has no muxPort: net.connect/listen and previews will report the data plane as unavailable (capd must start with --mux-port)",
  );
}

/**
 * 处理一条 capability 请求帧（能力面的**唯一**实现）。
 *
 * Broker 就在本 Worker 里（直接模式）：它直接调用这里 —— 同线程，没有消息往返，
 * 也就没有"等另一个 Worker 的事件循环"这一段延迟。
 * 成功返回 `cap-response`；失败直接 throw（调用方翻译成 `cap-error`）。
 */
async function handleCapabilityRequest(
  frame: CapabilityRequest,
): Promise<Extract<CapabilityResponse, { type: "cap-response" }>> {
  if (vm === null) throw new Error("machine is not running");
  if (capabilityPort <= 0) throw new Error("the capability server has not reported its port yet");
  const requestBytes = new Uint8Array(frame.frame);
  const op = peekWireRequestOp(requestBytes);
  // 进程能力：`/proc-*` 由 unkernel 的流式进程 API 直接服务，不转发 capd。
  if (op !== null && op.startsWith("proc-")) {
    // guest-process 只用 spawn/poll/wait（参数类型就是 `GuestProcessKernel`），不依赖 inline
    // 专有成员。
    const procResponse = await guestProcess.handleWire(vm, requestBytes);
    const bytes = new Uint8Array(procResponse);
    return { type: "cap-response", id: frame.id, frame: bytes.buffer };
  }
  const socket = await capabilityPool.connect(capabilityPort);
  let responseBytes: Uint8Array;
  try {
    await writeWireFrame(socket, requestBytes);
    responseBytes = await readWireFrame(socket, 25_000);
    socket.release?.();
  } catch (error) {
    socket.discard?.();
    throw error;
  }
  const out = responseBytes.slice();
  return { type: "cap-response", id: frame.id, frame: out.buffer };
}

// ---------------------------------------------------------------------------
// Broker 在本 Worker 内（直接模式）。
//
// 拓扑：lane（DSH 主客户端 / 子运行时 / 线程 / 页面）→ **本 Worker 的 Broker** → vsock → capd。
// lane 端口仍由 host-worker 创建（它建子 Worker 的 MessageChannel），经页面转交的中转端口
// 送进来；Broker 不把帧 postMessage 给"另一个 Worker"，也没有跨线程往返。
// ---------------------------------------------------------------------------

/** 本 Worker 里的 Broker；启动时无条件建立（见 `start`）。 */
let capabilityBroker: CapabilityBroker | null = null;
/** host-worker → 本 Worker 的 lane 中转端口。 */
let laneRelayPort: MessagePort | null = null;

/** 建 Broker（直接模式）+ lane 中转；重复调用无副作用。 */
function ensureCapabilityBroker(): CapabilityBroker {
  if (capabilityBroker !== null) return capabilityBroker;
  const broker = new CapabilityBroker({
    handle: handleCapabilityRequest,
    handleNetMux,
    onLog: (message) => log(message),
  });
  capabilityBroker = broker;
  log("[cap] capability broker running in the VM worker (direct mode; no cross-worker hop)");
  if (laneRelayPort !== null) attachLaneRelay(laneRelayPort);
  return broker;
}

/**
 * 接上 host-worker 的 lane 中转端口。
 *
 * 一条消息 = 一条 lane：`{op:"register", id, port}` 注册，`{op:"detach", id}` 注销。
 * 端口 transfer 之前排在它队列里的帧（子运行时的 `sync-init`）在注册后照常投递。
 */
function attachLaneRelay(port: MessagePort): void {
  laneRelayPort?.close();
  laneRelayPort = port;
  port.onmessage = (event: MessageEvent<{ op?: unknown; id?: unknown; port?: unknown }>): void => {
    const message = event.data;
    const id = message?.id;
    if (typeof id !== "string" || id === "") {
      log("[cap] lane relay: a message without a client id was ignored");
      return;
    }
    const broker = ensureCapabilityBroker();
    if (message.op === "detach") {
      broker.detachLane(id);
      return;
    }
    const lanePort = message.port;
    if (!(lanePort instanceof MessagePort)) {
      log(`[cap] lane relay: lane ${id} has no MessagePort; ignoring it`);
      return;
    }
    broker.registerLane(id, lanePort);
  };
  log("[cap] lane relay connected (host-worker ↔ VM worker; no frame relay through the page)");
}

/**
 * 每个端口最多同时保持几条 vsock 连接。
 *
 * 必须 ≥ 子运行时的 fs 异步并发（`fs/async-transport.ts` 的 `ASYNC_CONCURRENCY = 16`）：
 * 装插件/解包时是 16 路并发 fs。池只有 6 格时多出来的调用会在 `connect()` 里等 5 s 后抛
 * "connection pool exhausted"——其中一次落到 mux 的 ACCEPT 上就会让 server 永久停止接受
 * 连接（见 node-runtime 的 tcp-wrap）。多出来的连接在 guest 里只是多几个 capd 线程，
 * 空闲 15 s 自动回收。
 */
const CAPABILITY_POOL_MAX_PER_PORT = 16;
/** 空闲多久关掉（避免冷启动后一直挂着 16 个 guest 线程）。 */
const CAPABILITY_POOL_IDLE_MS = 15_000;

/**
 * `guestFetch` 的连接器：AF_VSOCK 直连 guest 里 capd 的监听端口（**原始建连**）。
 *
 * 只负责拉一条新连接；复用交给 `capabilityPool`。`closed` 透传出去，让池子能在空闲期
 * 发现"对端已经关了这条连接"。
 */
async function vsockConnect(port: number): Promise<GuestSocket> {
  if (vm === null) throw new Error("machine is not running");
  const host = vm.vsock;
  if (host === undefined) throw new Error("this machine has no vsock");
  const connection = await host.connect(port);
  return {
    readable: connection.readable,
    writable: connection.writable as unknown as WritableStream<Uint8Array>,
    closed: connection.closed,
    close: () => connection.close(),
  };
}

/**
 * capability 通道的 vsock 连接池（按端口；最多 16 条；空闲 15 s 关）。
 *
 * 请求是串行到达的，稳态下一条连接就够；上限与 fs 的异步并发对齐（16），把"装插件时的
 * 并发 fs"完全装下，而不是让一部分调用在池门口等 5 s 后失败。更多连接在 guest 里只是
 * 多几个线程排队。
 */
const capabilityPool = new GuestConnectionPool({
  connect: vsockConnect,
  maxPerPort: CAPABILITY_POOL_MAX_PER_PORT,
  idleMs: CAPABILITY_POOL_IDLE_MS,
});

// capd 的数据面：Broker 转交的 MessagePort ↔ capd 的 mux vsock 端口。
//
// 这里只搬字节、不解析帧：帧的编解码、流表、credit 全在 node 运行时（`net/mux.ts`）与
// 预览连接器（本文件的 `createPreviewStream` + `MuxConnection`）里。

/** 打开数据面的超时（vsock 建连本身是毫秒级；5 s 只兜"VM 卡住/端口没起"）。 */
const NET_OPEN_TIMEOUT_MS = 5_000;

/**
 * 处理 `net-mux`：把一条 MessagePort 接到 capd 的 mux vsock 上。
 *
 * 这一层只搬字节、不解析帧：帧的编解码、流表、credit 全在 node 运行时里
 * （`node-runtime/src/net/mux.ts`）。失败时在端口上回一帧 `stream=0` 的 ERROR 帧，
 * 客户端据此让整条链路立刻失败，而不是让每条流各自等 5 s 超时。
 */
function handleNetMux(port: MessagePort): void {
  const sendFrame = (bytes: Uint8Array): void => {
    try {
      port.postMessage(bytes, [bytes.buffer as ArrayBuffer]);
    } catch {
      /* 端口已经关了 */
    }
  };
  const fail = (code: string, message: string): void => {
    try {
      port.postMessage({ type: "mux-error", code, message });
    } catch {
      /* 端口已经关了 */
    }
    try {
      port.close();
    } catch {
      /* 已经关了 */
    }
  };
  if (vm === null) {
    fail("ENODEV", "VM is not running: the capd mux data plane is unavailable");
    return;
  }
  if (muxPort <= 0) {
    fail(
      "ENODEV",
      "the launcher reported no muxPort: capd needs --mux-port and must start before ready",
    );
    return;
  }
  const host = vm.vsock;
  if (host === undefined) {
    fail("ENODEV", "this machine has no vsock: the capd mux data plane only runs over AF_VSOCK");
    return;
  }
  void (async () => {
    let connection: Awaited<ReturnType<typeof host.connect>>;
    try {
      connection = await Promise.race([
        host.connect(muxPort),
        new Promise<never>((_resolve, reject) => {
          setTimeout(
            () =>
              reject(
                new Error(
                  `timed out connecting to the vsock mux plane :${String(muxPort)} (${String(NET_OPEN_TIMEOUT_MS)} ms)`,
                ),
              ),
            NET_OPEN_TIMEOUT_MS,
          );
        }),
      ]);
    } catch (error) {
      fail("ETIMEDOUT", `failed to open the capd mux data plane: ${errorText(error)}`);
      return;
    }
    const reader = connection.readable.getReader();
    const writer = connection.writable.getWriter();
    // 握手：客户端等到 mux-ready 才建帧解码器（见 node-runtime 的 waitForMuxReady）。
    try {
      port.postMessage({ type: "mux-ready" });
    } catch {
      try {
        connection.close();
      } catch {
        /* 已经关了 */
      }
      return;
    }
    let closed = false;
    /** 已经给客户端发过终止信号：只发一次（`mux-error` 之后端口就关了）。 */
    let notified = false;
    let writes: Promise<void> = Promise.resolve();
    /**
     * 对端（capd）断开 mux vsock 时通知客户端。
     *
     * 为什么必须有：capd 在"最后一个 LISTEN_CLOSE + 没有活动流"时会主动断开这条 vsock。
     * 只关端口的话 `MuxConnection` 收不到任何信号，pending 的 connect/listen 只能等 5 s
     * 超时；一条 `mux-error` 能让它立刻失败并把 `closed` 置位（下次会重新建连）。
     */
    const notifyClosed = (): void => {
      if (closed || notified) return;
      notified = true;
      try {
        port.postMessage({
          type: "mux-error",
          code: "ECONNRESET",
          message: "capd closed the mux data plane",
        });
      } catch {
        /* 端口已经关了：客户端自己会从网关/超时看到 */
      }
    };
    const shutdown = (): void => {
      if (closed) return;
      closed = true;
      port.onmessage = null;
      try {
        port.close();
      } catch {
        /* 已经关了 */
      }
      void writer.close().catch(() => {});
      void reader.cancel().catch(() => {});
      try {
        connection.close();
      } catch {
        /* 已经关了 */
      }
    };
    port.onmessage = (event: MessageEvent<unknown>): void => {
      const data = event.data;
      let bytes: Uint8Array | null = null;
      if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
      else if (data instanceof Uint8Array) bytes = data;
      if (bytes === null || bytes.byteLength === 0) return;
      writes = writes.then(async () => {
        if (closed) return;
        try {
          await writer.write(bytes);
        } catch {
          // vsock 写失败 = 整条 mux 链路断了：先告知客户端，再收端口。
          notifyClosed();
          shutdown();
        }
      });
    };
    void (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value !== undefined && value.byteLength > 0) sendFrame(value.slice());
        }
      } catch {
        /* reader 被 cancel */
      } finally {
        // capd 主动断开（EOF/错误）：客户端必须收到 mux-error，不能让它挂到超时。
        notifyClosed();
        shutdown();
      }
    })();
    log(`[net] mux data plane attached (vsock :${String(muxPort)})`);
  })();
}

// 预览路由的 guest 后端（`/proxy/<port>` 的唯一数据面）：capd 的 **mux 平面**。
//
// VM Worker 自己拥有一条 mux 连接（和 node 运行时各用一条互不影响）：在它上面 `OPEN`
// guest 的 `127.0.0.1:<port>`，拿到的流就是预览连接池要的 `GuestSocket`。
// 不再有 `/tcp-connect` + token 握手：那条旧数据面已经删除。

/** 预览连接池：每端口最多 12 条（成本已从"fork 进程"降到"两条 capd 线程"）。 */
const PREVIEW_POOL_MAX_PER_PORT = 12;
/** 预览连接的空闲回收时间；必须**小于** guest 的 keep-alive（DSH 回 `timeout=5`）。 */
const PREVIEW_POOL_IDLE_MS = 3_000;

/**
 * 把 mux 的 `MessageDuplexHandlers` 适配成 Web Streams。
 *
 * mux 客户端只要求 `push`/`destroy`/`readableFlowing`（`MuxStream`），这里额外把
 * `readable`/`writable`/`closed` 暴露出来 —— 预览连接池消费的是 `GuestSocket`，不是 Node 流。
 */
function createPreviewStream(handlers: MessageDuplexHandlers): MuxStream & {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
  readonly closed: Promise<void>;
  close(): void;
} {
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  let ended = false;
  /** 已经给 capd 发过 CLOSE（整条流作废）；与 `ended`（读端结束）是两件事。 */
  let torn = false;
  let resolveClosed = (): void => {};
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  const end = (): void => {
    if (ended) return;
    ended = true;
    try {
      controller?.close();
    } catch {
      /* 已经关了 */
    }
    resolveClosed();
  };
  /**
   * 整条流作废：先结束读端，再让 mux 侧发 `CLOSE`。
   *
   * **必须真的发 CLOSE**：`MuxConnection` 里"流关闭"只有 `handlers.destroy` 一条路
   * （`mux.ts` 的 `#createStreamDuplex`）。以前这里只 `end()`，于是池子回收一条预览连接
   * （空闲 3 s / 淘汰 / 失败）之后 capd 那边的流永远留着：guest fd 泄漏、`MAX_STREAMS`
   * 逐个被吃掉，而且 capd 的"没有活动流就断开 vsock"永远不会成立 —— 预览 mux 的连接
   * 生命周期跟文档里写的完全不一样。
   */
  const tear = (error: Error | null): void => {
    if (torn) return;
    torn = true;
    end();
    handlers.destroy(error, () => {
      /* mux 侧只把错误回给调用方；这里没有调用方需要它 */
    });
  };
  const readable = new ReadableStream<Uint8Array>({
    start: (c) => {
      controller = c;
    },
    pull: () => {
      handlers.read();
    },
    cancel: () => {
      end();
    },
  });
  const writable = new WritableStream<Uint8Array>({
    write: (chunk) =>
      new Promise<void>((resolve, reject) => {
        handlers.write(chunk, "buffer", (error?: Error | null) => {
          if (error === null || error === undefined) resolve();
          else reject(error);
        });
      }),
    close: () =>
      new Promise<void>((resolve) => {
        handlers.final(() => {
          resolve();
        });
      }),
    abort: (reason) => {
      tear(reason instanceof Error ? reason : null);
    },
  });
  return {
    readable,
    writable,
    closed,
    // 不要在这里声明"一直在 flowing"：`readableFlowing !== false` 会让 mux 一收到 DATA 就
    // 立刻回 credit，那边就会一直推——消费者不读时内存无上限。设成 false 后 credit 只在
    // `pull()`（消费者真的要数据）时补，背压才真正生效。
    readableFlowing: false,
    push(chunk: Uint8Array | null): boolean {
      if (chunk === null) {
        end();
        return false;
      }
      try {
        controller?.enqueue(chunk);
        return true;
      } catch {
        return false;
      }
    },
    destroy: (error?: Error) => {
      tear(error ?? null);
    },
    close: () => {
      tear(null);
    },
  };
}

/** 预览用的 mux 连接：一条 vsock，懒建；失败时如实报错（不退回任何旧路径）。 */
let previewMux: Promise<MuxConnection> | null = null;
/** 已建好的预览 mux（用来发现 capd 主动断开：断掉的连接不能复用）。 */
let previewMuxReady: MuxConnection | null = null;
function previewMuxConnection(): Promise<MuxConnection> {
  // capd 在"最后一个 LISTEN_CLOSE + 没有活动流"时会主动断开 vsock；`MuxConnection` 收到
  // `mux-error` 后会把 `closed` 置位。不重连的话之后每条预览请求都只会得到"连接已关闭"。
  if (previewMuxReady !== null && !previewMuxReady.closed) return Promise.resolve(previewMuxReady);
  if (previewMux !== null && previewMuxReady === null) return previewMux; // 首次建连还在进行
  previewMux = null;
  previewMuxReady = null;
  if (vm === null) {
    return Promise.reject(new Error("VM is not running: the preview data plane is unavailable"));
  }
  if (muxPort <= 0) {
    return Promise.reject(
      new Error(
        "the launcher reported no muxPort: capd needs --mux-port before preview requests can work",
      ),
    );
  }
  const channel = new MessageChannel();
  handleNetMux(channel.port1);
  previewMux = (async () => {
    await waitForMuxReady(channel.port2 as unknown as MessagePortLike, NET_OPEN_TIMEOUT_MS);
    const connection = new MuxConnection({
      port: channel.port2 as unknown as MessagePortLike,
      createStream: createPreviewStream,
    });
    previewMuxReady = connection;
    return connection;
  })().catch((error: unknown) => {
    previewMux = null;
    previewMuxReady = null;
    throw error;
  });
  return previewMux;
}

/** 预览连接器：在 mux 上 OPEN guest 的 `127.0.0.1:<port>`，池负责借还。 */
const connectPreview: GuestConnect = async (port) => {
  const open = async (): Promise<GuestSocket> => {
    const mux = await previewMuxConnection();
    return (await mux.connect("127.0.0.1", port)) as unknown as GuestSocket;
  };
  try {
    return await open();
  } catch (error) {
    if (!isPreviewConnectRetryable(error)) throw error;
    // 请求一个字节都没写出去（OPEN 都没成功），换一条新数据面重试是安全的。
    dropPreviewMux(`OPEN 127.0.0.1:${String(port)} failed: ${errorText(error)}`);
    return await open();
  }
};

/**
 * 这些建连失败说明"这条 mux 已经不可信，但请求肯定没到 guest"，可以重试一次。
 *
 * 典型来源：`MuxConnection.connect` 的 5 s 超时（`ETIMEDOUT`）与连接级失败
 * （`ERR_TRANSPORT_CLOSED`/`ECONNRESET`/`EPIPE`）。`ECONNREFUSED` 之类是 guest 真的拒绝，
 * 重试没有意义，原样上报。
 */
const PREVIEW_CONNECT_RETRY_CODES: ReadonlySet<string> = new Set([
  "ETIMEDOUT",
  "ERR_TRANSPORT_CLOSED",
  "ECONNRESET",
  "EPIPE",
]);

function isPreviewConnectRetryable(error: unknown): boolean {
  const code: unknown =
    error !== null && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" && PREVIEW_CONNECT_RETRY_CODES.has(code);
}

/**
 * 作废整条预览 mux 数据面（下次请求重新建 vsock + 重新握手）。
 *
 * 为什么必须整体作废：`MuxConnection.connect` 超时只清 `#pending`，连接对象**仍然是
 * "活的"**（`closed` 为 false）。capd 已经消失时（空闲拆除、guest 重启、页面冻结后对端
 * 没了），之后的每个 OPEN 帧都 post 进那条死管道 —— `MessagePort` 对已关闭端口是**静默
 * 丢弃**，于是每个请求都要干等 5 s 再 502，直到那条迟到的 `mux-error` 终于被处理。
 * 作废之后第一次失败仍然会付 5 s（那是唯一能发现对端消失的手段），但请求本身会重试成功。
 */
function dropPreviewMux(reason: string): void {
  const stale = previewMuxReady;
  // 在建连中的 promise 也一并丢掉：它的握手同样属于那条已经不可信的数据面。
  previewMux = null;
  previewMuxReady = null;
  if (stale === null) return;
  log(`[proxy] dropping the preview mux data plane: ${reason}`);
  try {
    stale.close();
  } catch {
    // 已经关了。
  }
}

const previewPool = new GuestConnectionPool({
  connect: connectPreview,
  maxPerPort: PREVIEW_POOL_MAX_PER_PORT,
  // 必须**小于** DSH HTTP server 的 keep-alive（它给 `keep-alive: timeout=5`）：空闲太久的
  // 连接会被 guest 端关掉，下一次借出去写请求会"响应头之前就关了（0 B）"。3 s 留 2 s 余量。
  // mux 流把对端 EOF 并进 `closed`，池子通常在这之前就已经把它回收了；这条定时器只是兜底
  // （另有借出前的墙钟复核，页面冻结时定时器不可信）。
  idleMs: PREVIEW_POOL_IDLE_MS,
});

/**
 * 预览请求不应透传给 guest 的请求头：hop-by-hop、由 guestFetch 自己写的
 * Host/Content-Length、以及会让响应变成不可解码字节的 Accept-Encoding。
 */
const PREVIEW_SKIP_REQUEST_HEADERS = new Set([
  "host",
  "connection",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "content-length",
  "accept-encoding",
]);

/** 一条预览响应最多允许多少块"已发未确认"（页面每消费一块回一个 `more`）。 */
const PREVIEW_CHUNK_WINDOW = 4;
/**
 * 页面 relay 的心跳超时：这么久收不到任何帧（`more` / `cancel` / `ping`）就按"消费者消失"处理。
 *
 * 为什么必须有：`MessagePort` 的对端关掉后 `postMessage` 是**静默丢弃**（不抛错），所以 VM
 * 无法从"发不出去"得知页面已经走了。少了这一层，一个被放弃的 SSE / 大响应会永久借走连接池
 * 的一格，累计 `maxPerPort` 次之后该端口的每条请求都只能等 5 s 然后报 pool exhausted —— 而且
 * 只有重建 Worker（硬刷新）才能恢复。
 *
 * **别把它当"SSE 心跳超时"用**：数据流安静多久都没关系（连接被借出时不在空闲计时器上，
 * 见 `GuestConnectionPool`），这里只数"页面还活着"的证据。
 *
 * 5 min 而不是原来的 30 min：页面在 `visibilitychange` 里显式发 `visibility(hidden)`，
 * VM 暂停看门狗，所以"切后台超过 5 min"不再误杀 DSH 的 `remote.mux`。页面 `pagehide` 又会
 * 显式 `dispose()` 所有在途连接（fetch 发 cancel、WebSocket 发 close），整页崩溃则连同 VM
 * Worker 一起消失；这条看门狗真正兜底的只是"单个预览端口被 SW/iframe 悄悄放弃"。
 * 即使 visibility 帧因极端调度丢失，页面回前台后的 probe 也会发现连接已断并触发恢复。
 */
const PREVIEW_PEER_TIMEOUT_MS = 5 * 60_000;
/**
 * 页面隐藏后看门狗最多暂停多久（兜底）。
 *
 * 正常隐藏期间不应因为页面被冻结而收掉连接；整页关闭/崩溃会连 VM Worker 一起消失，
 * 所以这里只防"页面永远不回来但 VM 还活着"的极端情况。
 */
const PREVIEW_HIDDEN_MAX_MS = 8 * 60 * 60_000;
/** 检查页面心跳的间隔。 */
const PREVIEW_PEER_CHECK_MS = 15_000;

/**
 * `preview-fetch`：把页面 relay 的一条请求翻译成 guest 的真实 HTTP/1.1 交换。
 *
 * 帧方向：VM → 页面 `head` / `chunk…` / `end` | `error`；页面 → VM `more` / `cancel` / `ping`。
 * 背压是**窗口式**：最多 {@link PREVIEW_CHUNK_WINDOW} 块未确认，页面每消费一块回 `more`，
 * 这样 SW 那边慢（长流/大文件）时整条链路一起慢，不在 Worker 里攒整个 body。
 *
 * 页面消失（标签页关掉、Worker 被回收、端口被 SW 弃用）时由心跳看门狗收尾：abort 之后
 * `guestFetch` 的响应体出错 → 连接被 `discard()`，池里的名额立刻归还。
 */
function handlePreviewFetch(message: Extract<MainToWorker, { type: "preview-fetch" }>): void {
  const { port, method, path, headers, body, channel } = message;
  const controller = new AbortController();
  let cancelled = false;
  let inFlight = 0;
  let wake: (() => void) | null = null;
  /** 最后一次收到页面帧的时间（心跳看门狗用）。 */
  let lastPeerFrameAt = Date.now();
  /** 页面已隐藏：暂停消费者看门狗（整页冻结时心跳发不出来）。 */
  let peerHidden = false;
  let hiddenSince = 0;
  const wakeUp = (): void => {
    const next = wake;
    wake = null;
    next?.();
  };
  /** 异常收尾（心跳超时 / 端口发不出去）：销毁连接，不能只是"不再发送"。 */
  const abortNow = (reason: string): void => {
    if (cancelled) return;
    cancelled = true;
    log(`[proxy] preview ${method} ${path} aborted: ${reason}`);
    controller.abort();
    wakeUp();
  };
  const send = (frame: PreviewFetchFrame, transfer?: Transferable[]): void => {
    try {
      channel.postMessage(frame, transfer ?? []);
    } catch (error) {
      // 页面已经关掉端口：立刻 abort，别让 reader 和池里的租约挂在这里。
      abortNow(`cannot post to the page (${errorText(error)})`);
    }
  };
  // 心跳是页面发起的请求/响应：页面 `ping`，这里回 `pong`。VM 不再自己起定时器。
  channel.onmessage = (event: MessageEvent<PreviewFetchReply>): void => {
    const reply = event.data;
    // 任何帧都算"页面还活着"（`ping` 的唯一作用就是它）。
    lastPeerFrameAt = Date.now();
    if (reply?.t === "visibility") {
      peerHidden = reply.hidden;
      hiddenSince = reply.hidden ? Date.now() : 0;
      return;
    }
    if (reply?.t === "ping") {
      // 页面 probe：立刻回一帧带"现在"的心跳，证明 VM 还活着（而不是队列里的旧拍子）。
      if (!cancelled) send({ t: "pong", at: Date.now() });
      return;
    }
    if (reply?.t === "more") {
      inFlight = Math.max(0, inFlight - 1);
      wakeUp();
      return;
    }
    if (reply?.t === "cancel") {
      cancelled = true;
      controller.abort();
      wakeUp();
    }
  };

  const peerWatchdog = setInterval(() => {
    if (cancelled) return;
    if (peerHidden) {
      if (Date.now() - hiddenSince > PREVIEW_HIDDEN_MAX_MS) {
        abortNow(
          `page stayed hidden for ${String(Math.round((Date.now() - hiddenSince) / 1000))} s`,
        );
      }
      return;
    }
    const silentMs = Date.now() - lastPeerFrameAt;
    if (silentMs <= PREVIEW_PEER_TIMEOUT_MS) return;
    abortNow(`no frame from the page for ${String(Math.round(silentMs))} ms (consumer is gone)`);
  }, PREVIEW_PEER_CHECK_MS);

  void (async () => {
    try {
      if (vm === null) throw new Error("machine is not running; cannot reach the guest port");
      const requestHeaders: Record<string, string> = {};
      for (const [name, value] of headers) {
        const normalized = name.toLowerCase();
        if (PREVIEW_SKIP_REQUEST_HEADERS.has(normalized) || normalized.startsWith("sec-")) continue;
        requestHeaders[name] = value;
      }
      const response = await guestFetch((p, options) => previewPool.connect(p, options), port, {
        method,
        path,
        headers: requestHeaders,
        ...(body === undefined || body.byteLength === 0 ? {} : { body: new Uint8Array(body) }),
        signal: controller.signal,
        timeoutMs: previewHeadTimeoutMs(method, path),
      });
      if (cancelled) return;
      // 原始响应头：浏览器 Response 会丢掉 Fetch 规范的禁止头（最关键是 `set-cookie`，
      // DSH 的 token 交换就靠它）。framing 头不再转发（body 已重新分帧）。
      const rawHeaders =
        rawResponseHeaders(response) ?? Object.fromEntries(response.headers.entries());
      const headerEntries: (readonly [string, string])[] = [];
      for (const [name, value] of Object.entries(rawHeaders)) {
        const normalized = name.toLowerCase();
        if (normalized === "transfer-encoding" || normalized === "content-length") continue;
        if (normalized === "connection" || normalized === "keep-alive") continue;
        headerEntries.push([name, value]);
      }
      send({
        t: "head",
        status: response.status,
        statusText: response.statusText,
        headers: headerEntries,
      });
      const reader = response.body?.getReader();
      if (reader !== undefined) {
        for (;;) {
          while (!cancelled && inFlight >= PREVIEW_CHUNK_WINDOW) {
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
          }
          if (cancelled) {
            void reader.cancel().catch(() => {});
            return;
          }
          const { done, value } = await reader.read();
          if (done === true) break;
          if (value === undefined || value.byteLength === 0) continue;
          // value 可能是宿主/复用的视图：复制成独立 buffer 再 transfer（Buffer 池的坑，见 mux.ts 的写端）。
          const copy = new Uint8Array(value.byteLength);
          copy.set(value);
          inFlight += 1;
          send({ t: "chunk", data: copy.buffer }, [copy.buffer]);
        }
      }
      if (!cancelled) send({ t: "end" });
    } catch (error) {
      if (!cancelled) send({ t: "error", message: errorText(error) });
    } finally {
      clearInterval(peerWatchdog);
      try {
        channel.close();
      } catch {
        // 已经关了。
      }
    }
  })();
}

/**
 * `preview-connect`：借一条到 guest 端口的原始 TCP 连接，双向字节直接过端口。
 *
 * 页面侧 `/proxy-ws.js` 在这条字节流上自己完成 RFC 6455 握手/帧编解码，VM 只借连接。
 *
 * 连接同样走 capd 的 TCP 数据面（见 `connectPreview`），与 HTTP 完全相同的一条字节管道：
 * 对端看到的就是一条普通 TCP 连接，"升级请求先写、101 后双向裸帧"这件事在字节层面没有
 * 任何特殊之处，capd 的 splice 两个方向各一个线程，也不需要知道这是 WebSocket。
 */
function handlePreviewConnect(message: Extract<MainToWorker, { type: "preview-connect" }>): void {
  const { port, channel } = message;
  void (async () => {
    let socket: GuestSocket;
    try {
      if (vm === null) throw new Error("machine is not running; cannot reach the guest port");
      socket = await connectPreview(port);
    } catch (error) {
      log(`[proxy] ws connect to guest port ${String(port)} failed: ${errorText(error)}`);
      try {
        channel.postMessage({
          t: "error",
          message: errorText(error),
        } satisfies PreviewSocketFrame);
      } catch {
        // 页面已放弃。
      }
      try {
        channel.close();
      } catch {
        // 已经关了。
      }
      return;
    }
    let closed = false;
    const writer = socket.writable.getWriter();
    const reader = socket.readable.getReader();
    const finish = (): void => {
      if (closed) return;
      closed = true;
      clearInterval(peerWatchdog);
      void writer.abort().catch(() => {});
      void reader.cancel().catch(() => {});
      try {
        socket.close();
      } catch {
        // 已经关了。
      }
      try {
        channel.close();
      } catch {
        // 已经关了。
      }
    };
    /**
     * 页面消失的兜底：它每 15 s 打一拍 `ping`（页面是唯一消费者，没有别的通道告诉我们它
     * 还在）。收不到就按"消费者已消失"收掉 —— 否则 guest 里那条 TCP 连接会跟着一个没人读
     * 的 WebSocket 一直挂着，capd 那边的 splice 线程也不会退出。阈值见
     * `PREVIEW_PEER_TIMEOUT_MS`；页面在 `visibilitychange` 里发 `visibility(hidden)` 时暂停。
     */
    let lastPeerFrameAt = Date.now();
    let peerHidden = false;
    let hiddenSince = 0;
    const peerWatchdog = setInterval(() => {
      if (closed) return;
      if (peerHidden) {
        if (Date.now() - hiddenSince > PREVIEW_HIDDEN_MAX_MS) {
          log(
            `[proxy] ws to guest port ${String(port)} closed: page stayed hidden for ` +
              `${String(Math.round((Date.now() - hiddenSince) / 1000))} s`,
          );
          finish();
        }
        return;
      }
      const silentMs = Date.now() - lastPeerFrameAt;
      if (silentMs <= PREVIEW_PEER_TIMEOUT_MS) return;
      log(
        `[proxy] ws to guest port ${String(port)} closed: no frame from the page for ` +
          `${String(Math.round(silentMs))} ms (consumer is gone)`,
      );
      finish();
    }, PREVIEW_PEER_CHECK_MS);
    // 心跳是页面发起的请求/响应：页面 `ping`，这里回 `pong`。VM 不再自己起定时器。
    const sendPong = (): void => {
      if (closed) return;
      try {
        channel.postMessage({ t: "pong", at: Date.now() } satisfies PreviewSocketFrame);
      } catch {
        finish();
      }
    };
    channel.onmessage = (event: MessageEvent<PreviewSocketFrame>): void => {
      const frame = event.data;
      // 任何帧都算"页面还活着"（`ping` 的唯一作用就是它）。
      lastPeerFrameAt = Date.now();
      if (frame?.t === "visibility") {
        peerHidden = frame.hidden;
        hiddenSince = frame.hidden ? Date.now() : 0;
        return;
      }
      if (frame?.t === "ping") {
        // 页面 probe：立刻回一帧带"现在"的心跳，证明 VM 还活着。
        sendPong();
        return;
      }
      if (frame?.t === "data") {
        void writer.write(new Uint8Array(frame.data)).catch(finish);
        return;
      }
      if (frame?.t === "close") finish();
    };
    // 读循环：guest → 页面。transfer 前复制成独立 buffer（readable 给出的 value 可能是
    // 复用视图，transfer 后原视图失效）。
    let downstreamSeq = 0;
    void (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done === true) break;
          if (value === undefined || value.byteLength === 0) continue;
          // value 可能是宿主/复用的视图：复制成独立 buffer 再 transfer（Buffer 池的坑，见 mux.ts 的写端）。
          const copy = new Uint8Array(value.byteLength);
          copy.set(value);
          channel.postMessage(
            {
              t: "data",
              data: copy.buffer,
              seq: downstreamSeq++,
            } satisfies PreviewSocketFrame,
            [copy.buffer],
          );
        }
      } catch (error) {
        log(`[proxy] ws stream from guest port ${String(port)} failed: ${errorText(error)}`);
        if (!closed) {
          try {
            channel.postMessage({
              t: "error",
              message: errorText(error),
            } satisfies PreviewSocketFrame);
          } catch {
            // 页面已放弃。
          }
        }
      } finally {
        finish();
      }
    })();
  })();
}

/**
 * 起机器：冷启动一条路，没有恢复。
 * @returns 只有 `boot`。
 */
async function start(message: Extract<MainToWorker, { type: "start" }>): Promise<"boot"> {
  stopping = false;
  guestExit = undefined;
  dshPid = null;
  workerDataDisk = null;
  resetMetrics();
  // 上一轮机器（stop → start）留下的空闲 vsock 连接已经随 VM 消失；清空池子再起。
  capabilityPool.reset();
  previewPool.reset();
  guestProcess.reset();
  dataDiskSizeMiB =
    message.dataDiskSizeMiB !== undefined &&
    Number.isInteger(message.dataDiskSizeMiB) &&
    message.dataDiskSizeMiB > 0
      ? message.dataDiskSizeMiB
      : 512;
  // 页面已经把 `network.path` / tailnet 组装成最终形状；这里只做浅拷贝（tags 深拷一份），
  // 缺省 = 不装网卡。
  const incomingNetwork = message.network;
  networkConfig =
    incomingNetwork === undefined
      ? undefined
      : {
          path: incomingNetwork.path,
          ...(incomingNetwork.wispServers === undefined
            ? {}
            : { wispServers: [...incomingNetwork.wispServers] }),
          ...(incomingNetwork.fallbackMode === undefined
            ? {}
            : { fallbackMode: incomingNetwork.fallbackMode }),
          ...(incomingNetwork.tailnetExitNode === undefined
            ? {}
            : { tailnetExitNode: incomingNetwork.tailnetExitNode }),
          ...(incomingNetwork.tailscale === undefined
            ? {}
            : {
                tailscale: {
                  ...incomingNetwork.tailscale,
                  ...(incomingNetwork.tailscale.tags === undefined
                    ? {}
                    : { tags: [...incomingNetwork.tailscale.tags] }),
                },
              }),
        };
  // 上一轮节点的状态快照/登录地址不属于新机器。
  tailscaleStatus = null;
  tailscaleAuthUrl = null;

  // 内核 module 只编译一次：数据盘模板在 module 的 unkernel.datadisk section 里，盘 spec 与
  // `createKernel` 必须来自同一份（见 `kernelOptions`）。
  await ensureKernelModule();
  // Broker 就在本 Worker 里：启动时无条件建立，lane 注册随后由 host-worker 的中转端口送来。
  ensureCapabilityBroker();

  await coldBoot(message.memoryMiB, message.cpus);
  // 把 guest 里的 `node` 接到 DSH Worker 的 runtime-host。注册失败只让 node 命令不可用
  // （boot.sh 的软链会悬空 → shell 报 not found/127），不能让整台机器跟着失败：
  // capability 链路与 DSH 主进程不依赖它。
  try {
    const registerStarted = performance.now();
    await installNodeCommand();
    log(
      `[cmd] node command registered (host command / run/kw/bin/node / ` +
        `${(performance.now() - registerStarted).toFixed(0)} ms)`,
    );
  } catch (error) {
    log(
      `[cmd] failed to register the node command (node is unavailable in the guest): ${errorText(error)}`,
    );
  }
  // `xdg-open`：把 guest 的「打开文件」转到页面里的编辑器。失败只影响这个命令。
  try {
    await installOpenCommand();
    log("[cmd] xdg-open command registered (host command / run/kw/bin/xdg-open)");
  } catch (error) {
    log(`[cmd] failed to register the xdg-open command: ${errorText(error)}`);
  }
  return "boot";
}

scope.onmessage = (event: MessageEvent<MainToWorker>): void => {
  const msg = event.data;
  if (msg.type === "cap-port") {
    // host-worker 的 lane 中转端口：Broker 就在本 Worker 里，lane 注册直接落在这里。
    attachLaneRelay(msg.port);
    return;
  }
  if (msg.type === "cmd-port") {
    attachCommandPort(msg.port);
    return;
  }
  if (msg.type === "open-path-result") {
    const waiter = openPathWaiters.get(msg.id);
    openPathWaiters.delete(msg.id);
    waiter?.(msg.ok ? { ok: true } : { ok: false, error: msg.error ?? "the page gave no reason" });
    return;
  }
  if (msg.type === "visibility") {
    setPageVisibility(msg.hidden);
    return;
  }
  if (msg.type === "start") {
    if (starting !== null) return;
    const t0 = performance.now();
    starting = start(msg)
      .then((path) =>
        post({
          type: "ready",
          ms: performance.now() - t0,
          path,
          capabilityPort,
          dataDiskPersistent: workerDataDisk?.persistent,
          dataDiskBackend: DATA_DISK_BACKEND,
          dataDiskIdentity: workerDataDisk?.identity,
          dataDiskSizeMiB:
            workerDataDisk?.size === undefined
              ? undefined
              : Math.round(workerDataDisk.size / 1048576),
          dataDiskNotice: workerDataDisk?.notice,
          // 实际值（可能因内存分配回退 / SMP 不可用而与请求不同）：设置页要如实显示。
          ...(vm === null ? {} : { memoryMiB: vm.memoryMiB, cpus: vm.stats().cpus }),
        }),
      )
      .catch((error: unknown) =>
        // `vmRunning`：内核已经起来时**不拆机器**（失败页还要靠 guest 里的 shell 抢救）。
        post({ type: "failed", message: errorText(error), vmRunning: vm !== null }),
      )
      .finally(() => {
        starting = null;
      });
    return;
  }
  if (msg.type === "sync") {
    const t0 = performance.now();
    void (async () => {
      try {
        if (vm === null) throw new Error("machine is not running; cannot sync");
        await vm.sync();
        post({ type: "synced", ms: performance.now() - t0 });
      } catch (error) {
        post({ type: "sync-error", message: errorText(error) });
      }
    })();
    return;
  }
  if (msg.type === "dsh-spawn") {
    const spawnId = msg.id;
    const spawnArgs = [...msg.args];
    void (async () => {
      try {
        if (vm === null) throw new Error("machine is not running; cannot start dsh");
        // guest 身份由 kernel 分配；DSH Worker 收到该进程的 start 帧后才 spawn runtime-host
        // 子运行时（pid 就是这里的 guest pid，ps 可见、可 kill）。
        // DSH 是普通 guest `node` 进程：页面把 `<tree>/…/bin.js` 作为脚本、`web …` 作为
        // 参数交给同一条 node host command；supervisor 按 exec.script 命中受管启动。
        const proc = await vm.spawn("/run/kw/bin/node", spawnArgs, {
          cwd: "/opt/dsh",
        });
        dshPid = proc.pid;
        post({
          type: "dsh-spawn-result",
          id: spawnId,
          ok: true,
          pid: proc.pid,
        });
      } catch (error) {
        post({
          type: "dsh-spawn-result",
          id: spawnId,
          ok: false,
          message: errorText(error),
        });
      }
    })();
    return;
  }
  if (msg.type === "exec") {
    const id = msg.id;
    void (async () => {
      try {
        if (vm === null) throw new Error("machine is not running");
        const result = await vm.exec("sh", ["-c", msg.command], {
          cwd: "/",
          maxBuffer: 1 << 20,
          signal: AbortSignal.timeout(60_000),
        });
        const text = (value: string | Uint8Array): string =>
          typeof value === "string" ? value : new TextDecoder().decode(value);
        post({
          type: "exec-result",
          id,
          stdout: text(result.stdout),
          stderr: text(result.stderr),
          code: result.exitCode,
        });
      } catch (error) {
        post({
          type: "exec-result",
          id,
          stdout: "",
          stderr: "",
          code: null,
          error: errorText(error),
        });
      }
    })();
    return;
  }
  if (msg.type === "metrics") {
    const id = msg.id;
    void (async () => {
      try {
        const metrics = await requestMetrics();
        post({ type: "metrics-result", id, metrics });
      } catch (error) {
        post({ type: "metrics-result", id, error: errorText(error) });
      }
    })();
    return;
  }
  // Tailscale 节点控制：节点在本线程，页面只能经这里问。私钥（state）不出本线程。
  if (msg.type === "tailscale") {
    const id = msg.id;
    void (async () => {
      try {
        const node = vm?.tailscale;
        if (msg.op === "forget") {
          await clearTailscaleState();
          // 正在跑的节点还登录着（清的是下次启动要用的身份）：快照照旧回，页面提示要重启。
          post({
            type: "tailscale-result",
            id,
            ok: true,
            snapshot: tailscaleStatus === null ? null : tailscaleSnapshot(tailscaleStatus),
          });
          return;
        }
        if (node === undefined) {
          throw new Error(
            networkConfig?.tailscale === undefined
              ? "this machine has no tailnet: enable Tailscale in the network settings and restart"
              : "the tailnet node is not running yet",
          );
        }
        if (msg.op === "set-exit-node") {
          node.setExitNode(msg.exitNode ?? null);
        }
        // `setExitNode` 是同步的：状态由后续的 "status" 事件刷新；这里先把现有快照回给页面，
        // 免得设置页要等下一次事件才更新。
        post({
          type: "tailscale-result",
          id,
          ok: true,
          snapshot: tailscaleStatus === null ? null : tailscaleSnapshot(tailscaleStatus),
        });
      } catch (error) {
        post({ type: "tailscale-result", id, ok: false, message: errorText(error) });
      }
    })();
    return;
  }
  // 数据盘维护：导出走内核 worker 里的盘（机器在跑也能导出），detach 把盘摘下来给导入让路。
  if (msg.type === "data-disk") {
    const id = msg.id;
    void (async () => {
      try {
        if (vm === null) {
          throw new Error("the kernel is not running: it has no data disk to export or detach");
        }
        if (msg.op === "detach") {
          await vm.detachDisk(0);
          log("[data] detached the data disk from the running kernel");
          post({ type: "data-disk-result", id, ok: true });
          return;
        }
        const result = await vm.exportDisk(0);
        post({
          type: "data-disk-result",
          id,
          ok: true,
          parts: result.parts,
          blocks: result.blocks,
          size: result.size,
        });
      } catch (error) {
        post({ type: "data-disk-result", id, ok: false, message: errorText(error) });
      }
    })();
    return;
  }
  // 预览路由的 guest 后端：HTTP 请求与原始 TCP 连接各一条 MessagePort，端口随请求生灭。
  if (msg.type === "preview-fetch") {
    handlePreviewFetch(msg);
    return;
  }
  if (msg.type === "preview-connect") {
    handlePreviewConnect(msg);
    return;
  }
  // 抢救终端：失败页在 DSH 之外，直接跟 VM Worker 要一条真 PTY。
  if (msg.type === "terminal-open") {
    handleTerminalOpen(msg);
    return;
  }
  if (msg.type === "stop") {
    stopping = true;
    dshPid = null;
    resetMetrics();
    stopCommandHeartbeat();
    // 空闲的 vsock 连接跟着 VM 一起没意义了：现在关掉，别让回调在 vm.stop() 之后跑。
    capabilityPool.reset();
    previewPool.reset();
    guestProcess.disposeAll();
    // 还在跑的 guest 进程：先让 DSH 收掉子 Worker，本地记录一并结束（不留 dangling promise）。
    for (const proc of [...guestNodeProcs.values()]) {
      postGuestCommand({
        v: 1,
        kind: "cmd",
        op: "cancel",
        id: proc.id,
        reason: "VM stopping",
      });
      finishGuestProc(proc, 0);
    }
    // 真 PTY 也一样：挂断连接（guest 侧收到 SIGHUP），否则 vm.stop() 后还会留半开终端。
    closeAllPtys("VM stopping");
    // 失败页的抢救终端同理：VM 都没了，端口上的输出不会有下文。
    closeRescueTerminal("VM stopping");
    try {
      commandChannel?.close();
    } catch {
      // 已经关闭。
    }
    commandChannel = null;
    void (async () => {
      try {
        await vm?.stop();
      } catch {
        // 已经停了
      }
      vm = null;
      guest = null;
      starting = null;
    })();
  }
};
