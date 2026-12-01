/**
 * DSH 子运行时的平台扩展：网络 / node-addon-system / worker_threads / pty。
 *
 * 每个扩展只声明"我要哪个通道、哪份宿主能力"，由 `installRuntimeExtensions` 统一安装；
 * 入口文件（node-host-worker.ts）不再散装 `loader.registerVirtual(...)`。
 */
import {
  browserMessagePortEndpoint,
  createCapdCapabilityControl,
  createCapdTransport,
  createMessageDataOpen,
  createNetworkRouter,
  createNodeMessagePort,
  createNodePtyBackend,
  createNodePtyShim,
  createRemoteWorkerClass,
  createWispTransport,
  createWorkerThreadsModule,
  createFakeIpResolver,
  installNetworkRouter,
  type BrowserMessagePortLike,
  type MessageDuplex,
  type MessagePortLike,
  type NodeRuntime,
  type RuntimeExtension,
  type RuntimeMessagePort,
  type WorkerThreadSpawner,
} from "@dshweb/node-runtime";
import type { DshCapabilityClient } from "@dshweb/runtime/capability/dsh-client";
import { createPtyOpenSync, PTY_OPEN_TIMEOUT_MS, waitPtyOpenSync } from "@dshweb/runtime/protocol";

/** `flock(2)` 的 Linux 常量：LOCK_EX=2，LOCK_NB=4（非阻塞）。 */
const LOCK_EX = 2;
const LOCK_NB = 4;

/**
 * 把 capd TCP 桥接成这个子运行时的真 `node:net` / `node:dns`。
 *
 * 控制面走 `createCapdCapabilityControl`（fetch + 同步 SAB lane）；数据面每条连接一条
 * MessagePort，由 Broker 转交 VM Worker，在 capd 第二 vsock 端口上做原始字节管道。
 * loopback/localhost 走 guest，外网地址在没配置 wisp 时诚实报
 * `ERR_FEATURE_UNAVAILABLE_ON_PLATFORM`。日志故意不打：普通 `node` 命令的 stdout 是
 * 脚本输出，多一行 noise 会破坏脚本结果。
 */
function installGuestNetwork(
  runtime: NodeRuntime,
  client: DshCapabilityClient,
  network?: { readonly servers: readonly string[] },
): void {
  const stream = runtime.require("node:stream") as {
    Duplex: new (options: Record<string, unknown>) => unknown;
  };
  const control = createCapdCapabilityControl(client);
  const openData = createMessageDataOpen({
    // DOM MessagePort 的 onmessage 是属性类型（参数是 MessageEvent），与 node-runtime 的
    // 结构化最小面（`{data}`）在 strictFunctionTypes 下不互相赋值；运行时形状一致，
    // 在边界做一次壳层收窄（与 capabilityFromPort 的 port 收窄同理）。
    open: (token) => client.openData(token) as unknown as MessagePortLike,
    createDuplex: (handlers) =>
      new stream.Duplex({
        read: handlers.read,
        write: handlers.write,
        final: handlers.final,
        destroy: handlers.destroy,
        // Duplex 自身缓冲 64 KiB；信用窗口 256 KiB（见 capd-message-channel.ts）。
        readableHighWaterMark: 64 * 1024,
        writableHighWaterMark: 64 * 1024,
      }) as unknown as MessageDuplex,
  });
  const transport = createCapdTransport({ control, openData });
  let external: ReturnType<typeof createWispTransport> | undefined;
  if (network !== undefined && network.servers.length > 0) {
    // 网络配置是**启动参数**：一个坏 URL 不能让整个 DSH 子运行时起不来。页面侧已经在
    // 保存/读盘时逐项校验；这里再兜一层，失败只记日志并退回"没有外网出口"，host 侧随后
    // 的 connect 会如实报 `ERR_FEATURE_UNAVAILABLE_ON_PLATFORM`。
    try {
      // 只有假 IP 解析：Wisp 的 CONNECT 把主机名交给服务端，客户端只需要一个地址让 dns/net
      // 两边对得上（详见 `net/wisp-transport.ts`）。
      external = createWispTransport({
        servers: network.servers,
        Duplex: stream.Duplex as unknown as Parameters<typeof createWispTransport>[0]["Duplex"],
        resolver: createFakeIpResolver(),
      });
    } catch (error) {
      console.warn(
        `[net] wisp transport is unavailable; external connections will fail honestly: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  installNetworkRouter(
    createNetworkRouter({ guest: transport, ...(external === undefined ? {} : { external }) }),
  );
}

export interface DshRuntimeExtensionsOptions {
  readonly runtime: NodeRuntime;
  readonly channels: Readonly<Record<string, RuntimeMessagePort>>;
  /** 子进程的 capability 客户端（boot 帧 `capPort` 接上后才有）。 */
  readonly capabilityClient?: DshCapabilityClient;
  readonly network?: { readonly servers: readonly string[] };
  /** DSH 安装树挂载点（`node-addon-system` 的两个包路径从这里拼）。 */
  readonly treeMount: string;
  readonly dshScope: string;
  readonly log?: (message: string) => void;
}

/** 把宿主能力组装成扩展列表（顺序即安装顺序）。 */
export function createDshRuntimeExtensions(
  options: DshRuntimeExtensionsOptions,
): readonly RuntimeExtension[] {
  const log = options.log ?? (() => {});
  let networkInstalled = false;

  /** 网络：capd TCP + wisp；一个运行时只装一次。 */
  const guestNetwork: RuntimeExtension = {
    id: "guest-network",
    install() {
      if (networkInstalled) return;
      networkInstalled = true;
      if (options.capabilityClient === undefined) return;
      installGuestNetwork(options.runtime, options.capabilityClient, options.network);
    },
  };

  /**
   * `node-addon-system` 的 native 面替身：`tryLock` 走 capability 的 `/fd-flock`（真 flock(2)）。
   * 失败把 libuv 域负数 errno 原样交给回调；宿主不支持 flock 时诚实 ENOTSUP。
   */
  const addonSystem: RuntimeExtension = {
    id: "node-addon-system",
    install(context) {
      const flock = context.fs.flock;
      const shim = {
        tryLock(fd: number, callback: (errno: number) => void): void {
          if (flock === undefined) {
            callback(-95); // ENOTSUP
            return;
          }
          try {
            flock(fd, LOCK_EX | LOCK_NB);
            callback(0);
          } catch (error) {
            const errno = (error as { errno?: unknown }).errno;
            callback(typeof errno === "number" ? errno : -5); // EIO
          }
        },
      };
      // glibc/musl 两个包路径都注册（flock.js 按 report.glibcVersionRuntime 选；我们没有
      // 该字段 → musl，两个都注册以免退回二进制编译）。
      const addonBase = `${options.treeMount}/node_modules/${options.dshScope}/node-addon-system-linux-arm64/bin`;
      for (const specifier of [`${addonBase}/musl/system.node`, `${addonBase}/glibc/system.node`]) {
        context.registerVirtual(specifier, shim);
      }
    },
  };

  /**
   * `node:worker_threads`：真线程。子运行时通过 "threads" 控制通道让宿主建线程（能力
   * lane/boot 资产都在宿主侧）；没有控制通道时 Worker 构造诚实报
   * `ERR_THREAD_SPAWN_UNSUPPORTED`，不退回同线程虚拟执行。
   */
  const workerThreads: RuntimeExtension = {
    id: "worker-threads",
    install(context) {
      const threadChannel = context.channels["threads"] as RuntimeMessagePort | undefined;
      const wrapPort = (native: unknown) =>
        createNodeMessagePort(browserMessagePortEndpoint(native as BrowserMessagePortLike));
      let spawnWorker: WorkerThreadSpawner | undefined;
      if (threadChannel !== undefined) {
        const RemoteWorkerCtor = createRemoteWorkerClass({
          channel: {
            postToParent: (message, transfer = []) =>
              threadChannel.postMessage(message, transfer as never),
            onMessage: (listener) => {
              threadChannel.onmessage = (event) => {
                const ports = (event as { readonly ports?: readonly unknown[] }).ports ?? [];
                listener(event.data, ports);
              };
              threadChannel.start?.();
            },
          },
          wrapPort,
          environment: {
            cwd: context.process.cwd(),
            env: context.process.env,
            execArgv: [...context.process.execArgv],
            pid: context.process.pid,
            hostId: "node-host-worker",
          },
          // ref 的 Worker 要顶住进程退出（Node 语义）；unref 之后进程可以正常结束。
          activity: context.activity,
        });
        spawnWorker = {
          spawn: (input) => {
            const worker = new RemoteWorkerCtor(input.filename, {
              workerData: input.workerData,
              ...(input.name === undefined ? {} : { name: input.name }),
              ...(input.eval === true ? { eval: true } : {}),
            });
            const exited = worker.exited.then((code) => ({
              threadId: worker.threadId,
              code,
              terminated: false,
            }));
            return {
              get threadId() {
                return worker.threadId;
              },
              filename: input.filename,
              state: "running",
              ready: Promise.resolve(),
              exited,
              postMessage: (data, transfer = []) => worker.postMessage(data, transfer),
              onMessage: (listener: (data: unknown, ports?: readonly unknown[]) => void) => {
                const handler = (value: unknown): void => listener(value, []);
                worker.on("message", handler);
                return () => worker.off("message", handler);
              },
              onExit: (
                listener: (exit: { threadId: number; code: number; terminated: boolean }) => void,
              ) => {
                const handler = (code: unknown): void =>
                  listener({
                    threadId: worker.threadId,
                    code: typeof code === "number" ? code : 1,
                    terminated: false,
                  });
                worker.on("exit", handler);
                return () => worker.off("exit", handler);
              },
              onError: (listener: (error: Error) => void) => {
                const handler = (error: unknown): void =>
                  listener(error instanceof Error ? error : new Error(String(error)));
                worker.on("error", handler);
                return () => worker.off("error", handler);
              },
              terminate: () => {
                void worker.terminate();
              },
              ref: () => {
                worker.ref();
              },
              unref: () => {
                worker.unref();
              },
            };
          },
        };
      }
      const workerThreadsModule = createWorkerThreadsModule({
        isMainThread: true,
        threadId: 0,
        threadName: "MainThread",
        workerData: null,
        parentPort: null,
        ...(spawnWorker === undefined ? {} : { spawnWorker }),
        createMessageChannel: () => {
          const channel = new MessageChannel();
          return { port1: wrapPort(channel.port1), port2: wrapPort(channel.port2) };
        },
        wrapPort,
      });
      context.registerVirtual("node:worker_threads", workerThreadsModule);
      context.registerVirtual("worker_threads", workerThreadsModule);
    },
  };

  /**
   * pty：子运行时的 node-pty → 父侧 pty 通道（帧协议见 runtime/protocol 的 pty 族）。
   * 同步 pid 走 4 KiB SAB：父侧只把 SAB 原样透传给 VM，VM 写回真实 pid 后子侧醒来。
   * open 的发送与等待在这里做（不是 backend.send），因为 node-pty 的 spawn 是同步 API，
   * 必须拿回真实 pid 才能返回终端对象。
   */
  const pty: RuntimeExtension = {
    id: "pty",
    install(context) {
      const ptyChannel = context.channels["pty"] as RuntimeMessagePort | undefined;
      if (ptyChannel === undefined) return;
      const backend = createNodePtyBackend({
        send: (frame) => ptyChannel.postMessage({ t: "pty-out", frame }),
        open: (id, request) => {
          const sync = createPtyOpenSync();
          ptyChannel.postMessage({ t: "pty-open", id, request, sync });
          return waitPtyOpenSync(sync, PTY_OPEN_TIMEOUT_MS);
        },
        onLog: (message) => log(message),
      });
      context.registerVirtual("node-pty", createNodePtyShim({ backend }));
      ptyChannel.onmessage = (event) => {
        const data = event.data as {
          t?: string;
          frame?: Parameters<typeof backend.dispatch>[0];
        };
        if (data?.t === "pty-in" && data.frame !== undefined) backend.dispatch(data.frame);
      };
      ptyChannel.start?.();
    },
  };

  return [guestNetwork, addonSystem, workerThreads, pty];
}
