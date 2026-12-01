# AGENTS.md

面向本仓库的 agent 与开发者的架构、边界与硬约束说明。

---

## 1. 不变量

1. **浏览器 Worker 原生执行 DSH JS**：VM 只提供文件系统、进程与内核边界。
2. **官方 DSH 一行不改**：平台适配只能落在构建期（`packages/image`）、guest（`capd`）、浏览器壳（`packages/app`）与 Node 假面（`packages/node-runtime`）。
3. **不伪造能力**：不支持的功能直接返回真实错误并写清缺项，不静默成功；错误与日志使用正式英文。
4. **Worker 内 DSH webserver 不对外网暴露**：唯一客户端是页面桥；认证状态（launch token、browser-session secret）只在 Worker 内从 cordis 上下文实时读取，不解析日志、不读快照。
5. **每次改动都需验证**（见 §9）。

---

## 2. 仓库结构

```text
packages/
  app/            浏览器壳：启动 UI、VM Worker、host-worker（RuntimeHost）、Service Worker、iframe
  runtime/        机器生命周期、数据盘租约、capability broker/client、vm-worker 入口
  node-runtime/   浏览器内 Node：vendored Node 24 lib + bindings 假面 + 模块加载器
  capd/           Rust guest 守护进程（aarch64-musl），fs 能力 + AF_VSOCK
  image/          镜像目录（dist/image = /opt/dsh）+ 索引/erofs + 构建/探针
  guest/          guest 启动脚本 boot.sh / xdg-user-dir.sh
  tools/          开发期工具
```

| 位置                                 | 性质                                                | 重建方式                                            |
| ------------------------------------ | --------------------------------------------------- | --------------------------------------------------- |
| `packages/image/dsh/node_modules`    | 输入树（只读）                                      | `pnpm image:tree`                                   |
| `packages/image/dist/image`          | 最终镜像目录（= guest `/opt/dsh`）                  | `pnpm image:build`                                  |
| `packages/image/.work/deps/capd`     | capd 交叉编译产物                                   | `pnpm image:capd`                                   |
| `packages/image/dist/dsh-index.json` | `/opt/dsh` 元数据索引（发布物）                     | `pnpm image:index`                                  |
| `packages/image/dist/dsh.erofs`      | `/opt/dsh` 只读镜像（发布物，挂为 wdc）             | `pnpm image:erofs`                                  |
| `packages/image/dist/alpine.erofs`   | guest 发行版镜像（`worker:assets` 发布为 hash 名）  | `packages/image/distro/build-alpine.sh`             |
| `packages/node-runtime/vendor/`      | Node lib bundle（`index.json` + `node-lib.bundle`） | `pnpm --filter @dshweb/node-runtime build:lib`      |
| `packages/node-runtime/rustls-wasm/` | `assets/rustls.wasm` Rust 源码（客户端 TLS）        | `pnpm --filter @dshweb/node-runtime build:tls-wasm` |
| `packages/app/public/node-runtime/`  | 上述两份资产的发布拷贝                              | `pnpm worker:assets`                                |

---

## 3. 启动链路与线程模型

```text
main.ts（页面主线程）
  ├─ installServiceWorker()
  ├─ claimDataDisk()            ← 单主标签 Web Lock；未获锁走 follower
  ├─ vm-worker (Worker)         ← unkernel SMP VM + capability Broker；/opt/dsh 为 erofs 盘（wdc），拉起 capd
  ├─ host-worker (Worker)       ← 唯一 host：RuntimeHost + 线程/relay 服务（lane 端口中转给 VM）
  ├─ node-host-worker ×N        ← 单进程 NodeRuntime（DSH 主进程及 guest `node` 命令）
  │                               （线程为 node-thread-worker，由 host 侧 ThreadHost 创建）
  └─ iframe(/proxy/<port>)      ← 官方 DSH 前端（同源反向代理）
```

| 环境             | 职责                                                                                 | 关键约束                                                                                   |
| ---------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| 页面主线程       | UI、VM 生命周期、数据盘租约、桥接与 iframe                                           | 禁止跑 unkernel（`Atomics.wait` 会冻死 UI）                                                |
| VM Worker        | capability Broker、`/opt/dsh` erofs 盘（HTTP Range 懒读）、vsock 代理、`exec`/`sync` | 内核在内层 Worker（盘/网只收 spec）；无 9p、无宿主侧文件副本                               |
| host-worker      | supervisor、唯一 `RuntimeHost`、线程服务、http/pty relay                             | **严禁 `Atomics.wait`**（同线程转发，阻塞即全局死锁）；`/data`、`/tmp` 走 async capability |
| node-host-worker | 单个 `NodeRuntime`（DSH 与 guest `node` 同参数同能力）                               | 同步 fs 与 pty open 阻塞仅限此线程                                                         |
| iframe           | 官方前端（`/proxy/<port>/`）                                                         | 静态资源走根路径/SW 缓存，`/api`、SSE、WS 走预览 relay                                     |

### 请求路由

| 流量                                          | 路由                                                                                   |
| --------------------------------------------- | -------------------------------------------------------------------------------------- |
| `/`、`/app-assets/**`、`/images/**`、`/sw.js` | 页面自有产物，SW 不拦截                                                                |
| `/assets/**`、manifest/icon                   | SW：cache → 网络（`dsh-frontend.mjs` 构建期生成到根）                                  |
| `/plugins/**`、插件绝对路径                   | SW → `clients.matchAll`（必须 top-level）→ 页面 `MessageChannel` → `pageFetch` → guest |
| `/api/*`、SSE、`/plugins/events`              | SW `/proxy/<port>/` → 页面 relay → guest 真 listener                                   |
| `ws://`                                       | `/proxy-ws.js` shim → `BroadcastChannel` → 页面 relay → guest 原始 TCP                 |

### 网络与 tailnet

- **来源**：只有保存的页面配置（`network`）能让 guest 装网卡；`wisp 服务器`、`routes`（明文 HTTP:80）与 `tailscale.enabled` 三者任一成立就装，都不成立时 `status.network.applied = false`。
- **tailnet**：unkernel 的 Tailscale 节点跑在 **VM Worker** 这侧（即使 `worker: true`，`onTailscale` 与 `vm.tailscale` 都留在 owner 线程），经 DERP 中继 WireGuard，不需要 UDP。guest 拿到 100.x 地址与 `tailscale0`；tailnet 之外的流量仍走 `wisp` 后端，没有 wisp 服务器时那部分如实失败（`wisp server unavailable`），绝不静默回退。
- **节点身份**（`ControlState`：machine/node/disco 三把私钥）只经 `"state"` 事件交给 VM Worker，由 `tailscale-state.ts` 写 IndexedDB `dshweb-tailscale`；**不回页面主线程、不进日志、不进 localStorage**。页面只拿裁剪后的 `TailscaleSnapshot`（state/name/addresses/exitNode/homeDERP/error/health），交互登录 URL 走 `authurl` 事件。
- **控制面**：`tailscale.status` / `tailscale.exitNode`（设备名或 100.x，null = 不用）/ `tailscale.forget`（删下次启动要用的身份，正在跑的节点仍登录，需重启生效）。`setExitNode` 是同步的，状态由后续 `"status"` 事件刷新。
- 出口节点不可用（离线/未批准/找不到）时非 tailnet 流量被内核拒绝，`snapshot.exitNode.usable = false` + `reason`；状态面板必须显示"不可用"而不是"已连接"。
- **配置入口**：设置页的 `Tailscale` 卡片（`packages/plugin-status`，`client/app.tsx` 的 `dataGroup="tailnet"`）写 `network.tailscale`：开关、pre-auth key、节点名、出口节点、接受子网路由、control 地址；就地校验（`tskey-` 前缀、DNS 标签、http(s) URL），保存后提示重启生效。登录 URL（`status.network.tailscale.status.authURL`）也显示在同一张卡片上。
- **暴露面**：加入 tailnet 后，tailnet 里的设备能直连 guest 中监听 `0.0.0.0` 的服务（DSH webserver 只听 `127.0.0.1`，不经 tailnet 暴露）。这是这个选项本身带来的，不是 bug；配置页要写清。

### 启动失败页（抢救面板）

- 实现在 `packages/app/src/rescue/`（懒加载分包，`main.ts` 的 `showRescue()` 用 `import()` 挂载到 `#rescue`）。
- **VM 在跑、DSH 未起**：交互式终端 + 导出 + 清除。终端走 `machine.openTerminal()` → `terminal-open` 帧 → `vm.spawn(..., { pty: true })` 真 PTY，独立于 DSH 的 `GuestPtyFrame`。
- **VM 未起**：仅导出 + 清除；`exportDataDisk` 由数据盘维护 worker 独占打开 OPFS 盘（此时没有内核 worker 持有它），不依赖 VM。
- 终端开在深色主题全屏弹窗（关闭仅隐藏，shell 继续运行）；内容在 xterm canvas 上，e2e/排障读 `__dshwebRescueText()`，不读 DOM。
- 不做自动修复；`control("restart")` 须先在 guest 执行 `sync` 再重载，防止脏页丢失。

### 预览/API 超时与连接池

- **响应头期限**：`previewHeadTimeoutMs` 在 SW、页面 relay、VM 三层保持一致。普通预览 `180 s`；`/api/**` POST（DSH RPC）`30 min`。
- **数据面**：预览走 capd TCP（`/tcp-connect` → token → 第二 vsock 端口 `token\n`/`OK\n` 握手 + 信用窗口；`OK\n` 同批多读字节属于载荷）。协议在 `node-runtime/src/net/capd-tcp.ts`，VM 侧连接器在 `runtime/src/capd-connect.ts`。
- **连接池（`GuestConnectionPool`）**：每端口 12 条、idle `3 s`（须小于 guest keep-alive 的 `5 s`）。`GuestSocket.closed` 须同时 race `data.closed` 与 `streamFrom` 预读 EOF 的 `markPeerClosed()`，避免半关闭连接滞留池中；借出前核对 `since` 墙钟驱逐冻结期间超期连接（`stats.staleIdle`）；`reset()` 递增 generation 作废旧租约。桥接层不按方法特判、不自动重试。
- **Transfer 安全**：Buffer `transfer` 前必须独立复制（`slice()` 只是 subarray）。
- **保活与回收**：
  - 页面每 `15 s` 在 `PreviewFetchReply` / `PreviewSocketFrame` 发 `ping`，VM 立即回 `pong {at}`（VM 不自建无请求定时器）。VM 侧 `5 min` 无页面帧回收（`pagehide` 显式 `dispose()`）；`visibilitychange` 发 `visibility(hidden)` 暂停看门狗，上限 `8 h`。
  - 页面侧以 `pong.at`（VM 发送时刻）判活：`30 s` 无 pong 发一次 probe `ping`，`10 s` 内仍无新 pong 则关闭本地流/WS；若被关闭的是 `/api/remote.mux`，用当前无 token URL 重载 DSH iframe。
  - WebSocket 升级超时 `WS_HANDSHAKE_TIMEOUT_MS` = `10 s`。
- **SW 定向投递**：若已登记 `dshweb-preview-ready`（owner），SW 仅先问 owner（`PREVIEW_OWNER_ACCEPT_MS`），超时再广播给所有顶层页面，避免落选页泄漏 guest 连接。

### Service Worker 更新

- `sw.ts` 的 `install` 必须 `event.waitUntil(scope.skipWaiting())`，`activate` 必须 `event.waitUntil(clients.claim())`。
- 页面以 `{ updateViaCache: "none" }` 注册后主动调 `registration.update()`；`installing`/`waiting` 均为空时立即返回，不阻塞启动。
- 新 SW 在 VM 启动前激活时重载页面一次（`sessionStorage` `10 s` 防环）；VM 已 live 后 SW 被替换不重载，仅记 warning。
- 注入 iframe 的 `/proxy-ws.js?v=<BUILD_ID>` 须带版本参数防缓存钉死。
- SW 更新逻辑须在生产构建（`vite preview`）下验证，dev 下 Vite HMR 会直接重载页面。

### 多标签（owner + follower）

- owner 持有 `claimDataDisk()` Web Lock；follower 不建 VM。
- `multi-tab-broker.js`（SharedWorker）仅作端口交换机并用 ping/pong 探测 owner 关闭/冻结。
- follower 经 `RemoteOwner` RPC 借 `WorkerMachine` 端口，之后 HTTP/WS 数据面直连 VM；收到 `owner-bye` 进失败态，不自动抢锁接管。
- `/proxy-ws.js` 的 `BroadcastChannel` 全标签共享：顶层页面在设置 iframe `src` 前须将唯一 `tab` ID 写入 `sessionStorage`（禁止写 `contentWindow.name`，跨源导航后赋值会抛异常），所有 `ws-*` 消息携带 `tab`。
- follower 的预览 WS 经 `preview-cookie` RPC 向 owner 借用会话 cookie；guest 返回 `401` 时清除本地缓存并重借一次。

---

## 4. capability 协议（页面 / 子运行时 ↔ capd）

- **通路**：子运行时 SAB 同步 lane（`Atomics.wait`，单次上限 `30 s`）→ Broker（VM Worker 内，直接处理能力帧，**严禁 `Atomics.wait`**）→ `AF_VSOCK` → capd。页面仅使用异步 `cap-call`。
- **Lane 注册**：仅由宿主 `CapabilityBroker.registerLane(id, port)` / `detachLane(id)` 注册并随 boot 帧 transfer；无 `MAIN_CLIENT_ID` 或子运行时自注册接口。
- **运行身份**：capd 以 **root** 跑（`boot.sh` 由 VM Worker 用 `user: "root"` spawn）。原因有二：两个 vsock 端口 **1017/1018** 都小于 1024（`CAP_NET_BIND_SERVICE` 对 root 天然成立，也避开宿主/页面的高位端口）；guest 里可能执行 `sudo node …`，root 建的文件得由 root 的 capd 读写。会话本身（pty、`vm.exec`）仍是 uid 1000。新建条目由 capd **继承父目录的 uid/gid**（`adopt_parent_owner`/`create_dirs_owned`），否则用户改不了 root 建的文件。`--root /` 时路径解析**跳过逐段软链展开**（逃逸不可能发生，交给内核按系统调用解析）；只有 `--root` 指到别的目录（探针/单测）才走 containment 那套。
- **二进制帧**（`capability/wire.ts` / `capd/src/wire.rs`）：24 字节头（magic/version 3/type/flags/id/`opcode u16`/reserved/realm/`paramLen`/`bodyLen`）+ 标量 params JSON + 二进制 body（大块数据与 `statv`/`readv` JSON 放 body）。op 是码位（表在 `capd/src/ops.rs`，TS 镜像在 `capability/ops.ts`，parity 测试比对）；**没有状态码与 content-type**：`FLAG_ERROR` 是唯一错误信号，`FLAG_JSON` 说明 body 是 JSON，错误体固定是 `{code,message,path?,syscall?}`。
- **SAB 同步控制字**：word `0` state、`1` 请求帧字节数、`3` 响应帧字节数、`6` requestId；请求与响应帧均从偏移 `0` 连续存放。
- **进程模型**：仅提供 `proc-spawn`（流式 `proc-poll`、同步短切片 `proc-wait`，无 `proc-run`），参数为 JSON（`{op, params, body}`，`args` 为数组、`env` 为对象）。
  - `proc-spawn/poll/wait/stdin/kill` 由 VM Worker（`runtime/src/guest-process.ts`）直接服务，不进 capd；宿主适配在 `node-runtime/src/process/vm.ts`。
  - `30 s` 期限只属传输层；命令级 `timeout` 由客户端适配层到期发 `proc-kill`（`ETIMEDOUT`）。Broker 须在 `generation` 变化时放弃已超期请求，防止阻塞 lane。
- **FS 与网络语义**：
  - capd 根为 `/`；符号链接只替换单个路径分量（`/a/link/b/c` → `target/b/c`）；`/access` 按 `libc::access` 校验 mode。
  - 地址不做改写（`0.0.0.0`/`localhost`/IPv4 原样透传）；host 侧拒绝非 loopback 并对 IPv6 诚实报错；错误映射为 Node errno 名。
  - 页面经 `page` lane 调异步 `cap-call`，页面仅做参数校验、路径保护（拒绝 `/proc|/sys|/dev`，`/opt/dsh` 只读）与 errno 翻译；禁止在 VM Worker 另实现文件协议。

---

## 5. Node 运行时（`packages/node-runtime`）

**原则**：复用 vendored Node 24 `lib/**`，不实现第二套标准库，仅补 `internalBinding` 与宿主差异。

### 目录

```text
src/
  index.ts                 唯一公共入口（barrel）
  bindings.ts              internalBinding 假面（唯一 binding 表）
  bytes.ts errno.ts        Node 编码 / 错误码原语
  activity.ts als.ts       事件循环存活计数 / ALS 帧槽
  cli-options.generated.ts `tools/generate-cli-options.mjs` 的产物
  fs/                      语义、路径流水线、双 lane 传输、宿主（capd / 索引 / overlay / proc）
  loader/                  CJS 内建加载器、用户模块 loader、AST 与 transform、lib bundle
  shims/                   平台假面与全局安装（crypto/tls/zlib/vm/pty/module/addon/v8/web/fetch）
  process/                 ProcessShim、capd 与 vm 子进程宿主、通用启动原语
  threads/                 ThreadHost、worker_threads、消息端口、远端线程
  net/                     NetworkRouter、wisp、capd TCP/控制面、HTTP fetch 回退
  codec/                   纯编解码：HTTP parser、WS 帧、zstd、brotli
  runtime/                 runtime-host（帧协议 + 宿主）、装配、扩展点
```

### 公共层

- `src/bytes.ts`：对齐 Node 编码语义（`ascii` 编码等价 latin1、解码抹最高位；hex/base64 宽松解码；`concatBytes` 总是返回独立副本）。
- `src/errno.ts`：唯一错误码表。`UV_*` 为负数 Linux errno（`UV_ENOENT = -2`，`EOF = -4095`，`UNKNOWN = -4094`）；fs 错误用负数 errno（兜底 `EIO = -5`，禁止用 `0`）；`os.constants.errno` 为正 POSIX 表；`uv.getErrorMap()` 同时登记两域（85 项）；`READV_ERRORS` 须与 `capd/src/fs.rs` 一致（`test/errno.test.mjs` 校验）。
- `src/loader/ast.ts`：共用 AST 工具（`walkAst`/`applyEdits`/`declaredNames`/`hashbangEdit`/`stripHashBang`）。
- `src/fs/`：
  - `semantics.ts`：双 lane 共用的错误形状、载荷（`stat`/`statv`/`readv`/`PrefetchedFile`）与统计，改语义只改此处。
  - `path-resolve.ts`：路径流水线（normalize → cwd → `/proc/self` → tree aliases → backing）。异步 transport 直接调用；同步 lane 由组合层（`fs-cwd.ts` / `mapFsPaths` / `createOverlayFsHost` / `createIndexFsHost`）完成，禁止重复改写。
  - `sync-transport.ts` / `async-transport.ts`：仅负责传输调度（SAB 同步 / 批量 `statv`+`readv`、并发闸门、预取）。
  - `fd-table.ts`：每个运行时唯一一张 `FdTable`。
  - `dsh-index.ts`：`/opt/dsh` 索引唯一编解码。禁止手写“只判 `/opt/dsh` 前缀”分支，否则 `fs.promises` 会绕回 capd。
  - `binding.ts` / `host.ts` / `index-host.ts` / `overlay-host.ts` / `local-route.ts` / `capd.ts` / `procfs.ts` / `paths.ts`：fs binding 假面、宿主组合与路径工具。

### 关键契约

- `primordials` 作为编译参数注入；`internalBinding`、`getInternalBinding`、`Buffer` 须为全局。
- `internalBinding('options')` 由 `tools/generate-cli-options.mjs` 生成（219 项）；缺失键会静默回退默认值；不支持选项在 `DOWNGRADES` 显式关闭。升级 Node 后重跑 `build:cli-options`。
- `internal/bootstrap/realm` 通过 `requireBuiltin(selfId)` 导出。
- fs binding：同步无 `req`、异步末参 `FSReqCallback`、promise 模式 `kUsePromises`；stat 缓冲 18 字段（10 数值 + 4 对 `(sec, nsec)`）；`mkdir` 支持 `recursive`；`access` 真校验 mode；`FileHandleHandle(fd, ops)` 必传 `ops`。
- `node:buffer` 运行时方法由 `binding-coverage` 门禁跟踪；全局定时器返回 Node 句柄（`unref`/`ref`/`hasRef`/`refresh`）。
- `process.env` 是 Proxy（赋值转 `String()`、仅 `delete` 删除）。`shims/process.ts`（`combinedEnv`）与 `process/capd.ts`（`execParams`）须将 env 值转字符串；进入 `postMessage`/`structuredClone`（如线程 `environment.env`）前必须拷贝为普通对象。
- `process.exit()`：
  - 线程内：`ProcessHost.exit` 抛 `ThreadExitSignal`（线程入口映射为 `thread-exit`，异步未处理拒绝由 `installThreadExitGuard(self, thread)` 消费），不动共享 guest `kwcmd` 进程。
  - 子进程内：先执行 `onProcessExit`（emit `exit` + 发 exit 帧）再抛 `ERR_PROCESS_EXIT` 中止当前同步栈（`self.close()` 不中止同步栈），退出码交回 `kwcmd`。
- `loader/module-loader.ts`：acorn 判 ESM；支持 `import.meta.*`、export getter、package `exports`；静态 import TLA 抛 `ERR_REQUIRE_ASYNC_MODULE`，动态 `import()` 支持 TLA（`loadAsync()` + `asyncCache`，环抛 `ERR_TLA_CYCLE`）；源码仅做区间编辑不重打印；纯 CJS `await` 也须包 `__als.aw`，ALS 走 `--async-context-frame`；`require.resolve.paths` 给 Node 搜索链；HMR 要求 `node-addon-require-builtin` 带 `loadCache`（`Map<url, {module: job}>`）与可枚举/删除的 `require.cache`（`cascaded.import` 遇逐出须调 `loader.invalidate()`）。
- `crypto`：hash/hmac 用 `@noble/hashes`（非对称/证书/TLS 服务端为桩）。
- `zlib`：fflate（gzip/deflate）、fzstd（zstd 解码）、brotli 仅解压、zstd 编码输出 store 帧。
- `http` / `node:vm`：子进程内 `http.listen` 经 capd 真 bind；`node:vm` 支持 `Script`/`compileFunction`/`SourceTextModule`/`SyntheticModule`，缺 `{type:'default'}`、`registerHooks`、`import.meta.resolve`。

### fetch 与无 wisp 回退

- 全局 `fetch` 使用树内 undici（`internal/deps/undici/undici`）经 `node:net`/`node:tls` → `NetworkRouter` → wisp，装配在 `shims/fetch-globals.ts`（勿执行 `internal/bootstrap/web/exposed-window-or-worker`）。
- 仅在 transport 不可用（`ERR_FEATURE_UNAVAILABLE_ON_PLATFORM`、wisp 握手超时、无可用 wisp/退避）时按 host 回退到 `fetch.bind(globalThis)`；目标拒绝（`wisp: connection refused`）必须原样抛出。
- `fetch` 安装**必须在所有 `setOverride` 之后**：`installHttpFetchFallback` 会加载并缓存 `node:https` → `node:tls`。
- `installNodeWebStreams` 须成套替换 Web Streams 全局（`ReadableStream`/`WritableStream`/`TransformStream`、QueuingStrategy、`TextDecoderStream`/`TextEncoderStream`、`CompressionStream`/`DecompressionStream`）。
- 宿主响应须用 `hostResponse` 泵成 Node `Readable` + undici `Response`（`Response[Symbol.hasInstance]` 兼容 undici 实例）；`shims/web-globals.ts` 的 `Response`/`Request` 垫片须用 `toNativeBody` 将 Node 流桥接为宿主流。
- `tls.connect` 在 TCP connect 时立即启动握手；`TLSSocket._write` 按 `16 KiB` 分片并排队握手前写入，在 `secureConnect` 前放行（rustls 单次写入上限 `64 KiB`）。
- `tcp-wrap` 须原样上抛外网路由的 `TransportError` 供回退逻辑识别。
- 无 wisp 时 `http.request`/`https.request` 走 `net/http-fetch.ts`（HTTP/1.1 子集、无 upgrade/WS/h2、受 CORS 限制、loopback 仍走 guest，失败码 `ERR_FETCH_FALLBACK`）；guest 侧走 unkernel `fetchRoutes`（`network.routes`，仅 HTTP:80，`vm-worker.ts` `wantsNetwork` 有 routes 即装网卡）。

### 装配与 DSH 集成

- `assembleRuntime()` 与 `createChildRuntime()` 共用同一套 fs 栈；异步 lane 走 `fs/local-route.ts`。显式传递 `asyncFs`（`createNodeRuntime({ asyncFs })` / `BindingHost.asyncFs`），勿在 `FsHost` 上挂隐藏属性。路径改写用 `mapFsPaths(base, mapPath, { mapTarget })`。
- `node-runtime` 不得包含 DSH 逻辑（`packages/node-runtime/src` 禁止出现 `@deepseek-ai`）。
- `host-worker.ts` 与 `dsh-launcher.ts`：
  - 单一 `createRuntimeHost`（`channels: ["pty", "threads"]`）；supervisor 按 `exec.script` 查受管启动注册表，无 `name === "dsh"` 特判；DSH 与普通 guest `node` 走同一 `spawnChild()`（仅 DSH 额外带 `features.treeAliases`）。
  - 子运行时 `process.pid` 锚定 guest pid。
  - DSH 启动前准备 `$DSH_HOME/profiles/web`、软链 `node_modules/<scope>`、清理坏 manifest、写 LLM provider patch、算 tree aliases、存在时注入 `dshweb/status.patch.yml`。
  - `createChannel("threads")` 为每个子进程建独立 `ThreadHost`；`new Worker(...)` 启动真浏览器线程并分配独立 capability lane 与 boot 资产；worker 默认 `ref`。
  - `loadEntry()` 返回后须等 `activity`（ref 的 timer/immediate、listen 中的 server、子进程、ref 线程）归零再多等两拍才 `sendExit`。
  - 心跳：VM cmd 端口每 `5 s` 发 `ping`；`30 s` 沉默补发一针探测并给 `15 s` 宽限，失联才 cancel（SIGKILL）。页面 `visibilitychange` 发 `visibility(hidden)` 暂停心跳，恢复时重启并立即 ping。
  - 调度纪律：日志按 tick 合批（`createLogBatcher`，退出/出错显式 flush，溢出丢最旧并补摘要）；spawn/terminate 走容量 1 的 `createSerialQueue`；同步段用 `measureTask` 计时（`>5 ms` 进 `__dshwebHostStats().tasks.slow`，`>50 ms` 告警）；`/opt/dsh` 树只在各子运行时 boot 时从 SAB 解析，不在 `host-worker` 解析。
  - fd 虚拟化：capd `/fd-open` 从 3 起按 realm 发号；宿主每运行时一张 `FdTable`（`fd = (ownerTag << 24) | index`）；本地 backing（树/proc/stdio）的 `close` 须先由 backing 处理再删表项。
  - 收尾与 cookie：从 stdout 提取 `http://127.0.0.1:<port>/?token=…`；由首跳 303 + `Set-Cookie` 建会话；禁止为修 forbidden headers（`Host`、`Set-Cookie`）给 DSH 打补丁，修复留在 `shims/web-globals.ts`。
  - `/usr/bin/node` 为 kwbox 包装器；`process.versions` 的 `nbytes`/`merve` 对齐 pinned Node `24.22.3`（刻意省略 `amaro`/`sqlite`）。

---

## 6. 插件（`packages/plugin-*`）

共用 `packages/plugin-kit`，经 rolldown 打成单文件 `lib/client.js`（经典脚本、CJS 包壳、classic JSX、仅 `require('react')`）。单独重建 `pnpm client:build`（`pnpm image:build` 亦会触发），校验 `pnpm client:check`。

- **status**：设置页 `dshweb` section（含 `Tailscale` 卡片：`network.tailscale` 的开关/凭据/节点名/出口节点/control 地址，就地校验，保存后提示重启）。`PageConfig` v2 均为启动参数，落盘 `localStorage`，UI 须标注“重启后生效”；数据盘下限 `4 GiB` 且只增不减；仅在 `wisp + ≥1 服务器`、`≥1 network.routes` 或 `network.tailscale.enabled` 时装网卡；`metrics` 合并 `vm.stats()` 与单飞 `/proc` 采样（`1.5 s` 缓存，失败返回 `{ sampled: false, error }`，不伪造 `0`）。
- **preview**：右栏 `kind: 'preview'` tab。本机 URL 必须带端口并映射同源 `/proxy/<port><path>`，其余 `http(s)` 直连且 iframe 加 `credentialless`；地址栏/标题/错误文案不暴露 `/proxy`。后退/前进用插件自有栈切换 `src`，禁止调用 iframe `history`。
- **files**：以 `priority: "extension"` 接管官方 `kind: 'files'` tab。单层目录 + 路径栏，写操作放右键菜单；`fs.*` 走页面控制面 → Broker `page` lane → capd。`fs.list` = `readdir` + 批量 `statv`；`fs.write` = 临时文件 + `/rename`（`expectedVersion` 冲突返回 `{status: "conflict"}`）；copy/move 在页面侧实现（`rename` 遇 `EXDEV` 再降级）。限制：可编辑 `≤ 2 MiB`、下载 `≤ 512 MiB`、二进制只下载不预览、符号链接按内容复制；`xdg-open` 为 host command（`vm.addCommand`），`2 s` 无回执返回退出码 `4`。

---

## 7. 持久化

- **数据盘**：unkernel `OpfsDisk` 挂 `/data`，`$DSH_HOME = /data/dshhome`。后端只有 **OPFS**（`kwdisk/<name>-<version>` 目录里的 extent 文件，块 I/O 走 worker 的同步文件句柄）；没有 IndexedDB 回退：OPFS 不可用（隐私窗口、非安全上下文、配额被拒）时启动如实失败并说清原因，不会悄悄换一块"看起来能用"的盘。同一时刻只有一个写者：Web Locks 决定哪个标签页跑 VM，OPFS 的 meta 文件锁再兜一层（第二个标签页打不开盘）。
- **老盘自动迁移**：启动时若 `dataDiskInfo({backend:"opfs"})` 没有盘而 IndexedDB 有老盘，VM Worker 在 `createKernel` **之前**跑一次 `migrateDataDisk()`（迁移要求盘没被挂载）。搬完老盘被 fence 成 `… moved=opfs` 墓碑，块由后台 `clearMovedDataDisk()` 分批删除（可中断、下次接着删）。迁移失败就是启动失败，不退回 IndexedDB。
- **导出**：机器在跑时走内核 worker 的 `WorkerKernel.exportDisk(0)` —— 内核同时握着内存页与 OPFS 文件，**不需要停机器**，只是要先 `sync()` 才能拿到 guest 已确认落盘的内容；分片是 `Blob`，页面用 `gzipBlob()` 压成 `.kwsparse.gz` 下载。机器没起来（失败页）时才退回一次性 dedicated worker（`runtime/src/data-disk-worker.ts`）独占打开盘、按 1 MiB 扫全盘导出。
- **导入/重置**：导入前必须先 `WorkerKernel.detachDisk(0)` 把盘从运行中的内核摘下来（guest 之后的 I/O 会失败），再由维护 worker 用 `importDataDisk({backend:"opfs"})` 写入，页面紧接着重载 —— 同样不需要停机器。`resetDataDisk({backend:"opfs"})` 只在机器没起来时跑（开机前、`clearData`），清掉 OPFS 目录；老的 IndexedDB 盘由 `resetPersistentData()` 按 `kwdisk:*` 前缀一起删。
- **单主标签**：`claimDataDisk()` 使用 Web Lock `dshweb-data-disk-owner`；未获锁走 follower（SharedWorker，不建 VM）。没有 Web Locks 的浏览器仍用持久盘：OPFS 的 meta 文件锁保证只有一个写者，第二个标签页会打不开盘并如实报错。
- **生命周期**：localStorage 的 `dshweb-data:lifecycle` 标记（`pagehide` 阶段 IDB 事务不保证落盘，所以必须是同步写入）；启动标 `unclean`，`pagehide` 先写 `clean` 再 `machine.sync()`；`reload` 导航不提示异常关闭。
- **Tailscale 节点身份**：IndexedDB `dshweb-tailscale`（`kv/node`：machine/node/disco 三把私钥 + 注册信息）。只在 VM Worker 里读写，页面永远拿不到；节点身份丢了就等于换了一台设备（旧节点会留在 tailnet 里）。
- **重置**：`control("clearData")` 写 `sessionStorage`，下次启动在创建 Worker 前由 `resetPersistentData()` 删除 `dshweb-*`（含 `dshweb-data`、`dshweb-tailscale`）与全部 `kwdisk:*`。

---

## 8. `/opt/dsh` 索引与 erofs（`packages/image`）

```bash
pnpm image:tree    # 安装并校验输入树
pnpm image:capd    # 交叉编译 capd（aarch64-musl）
pnpm image:build   # 保留集合 → rolldown 依赖图 → 装配 dist/image（含 auditDiff + verifyInstallation）
pnpm image:lower   # dist/image → .work/lowered（ESM 替换为 lowerModule() 输出）
pnpm image:index   # .work/lowered → dist/dsh-index.json
pnpm image:erofs   # .work/lowered → dist/dsh.erofs（mkfs.erofs -zzstd,15）
```

| 步骤     | 文件                | 职责                                                       |
| -------- | ------------------- | ---------------------------------------------------------- |
| 保留集合 | `build/keep.ts`     | profile dump ∪ 官方 bundle 及其 patch 引用 ∪ `ALWAYS_KEEP` |
| 打包计划 | `build/plan.ts`     | 单次 rolldown 反向追依赖；位置敏感包整包 external          |
| 装配     | `build/assemble.ts` | 输入树只读；硬链接整包 + 写内联产物 → `dist/image`         |

约束：

1. **以 `lib/*.js` 为入口**（直接引 `src/*.ts` 会导致双份模块实例与 `instanceof` 失效）。
2. 经典脚本、`.cjs`、通配出口及所有 `exports` 条件目标均不得重打；`dsh.client` 的 `./client` 与同目录 `client.*.js` 整套照抄。
3. 保留 `locale/*.json` 中 `meta.detail` 引用的整个 `docs/`/`doc/` 目录（含图片）。
4. 保留集合须覆盖官方插件管理器可列出的全部官方 bundle。
5. 原生包按 `os`/`cpu`/`libc` 保留（`sharp`/`koffi`/`node-addon-system`）；wasm 替身（`sharp → @img/sharp-wasm32`）显式列于 `WASM_TWINS`，不要给 `supportedArchitectures` 加 `wasm32`。
6. `auditDiff` 与 `verifyInstallation` 必须同时通过。
7. 索引格式唯一定义在 `node-runtime/src/fs/dsh-index.ts`（`encodeDshIndex`/`parseDshIndex`）；索引只存元数据，`dist/image` 即 `/opt/dsh` 全量内容；禁止手改产物、`dsh.erofs` 或索引。
8. 降级在 `image:lower` 落盘，`image:index` 写 `lv = TRANSFORM_VERSION`；索引与 erofs 须读同一份降级树以保持 `size` 一致。

**分片与 Range**：`worker:assets` 将大于 `25 MiB` 的资产（`alpine.erofs`、`dsh.erofs`）按 `8 MiB` 切为 `<base>.<hash>.part-NN.bin`，对外只暴露逻辑 URL `<base>.<hash>.erofs`。SW 的 `serveSplitAsset`（`app/sw.ts` + `runtime/src/range-parts.ts`）将 `Range: bytes=a-b` 映射到对应分片并返回 **`206` + `Content-Range: bytes a-b/total`**（unkernel `HttpBase.open` 强校验此头）；两者均依赖 SW 已控制页面。VM Worker 以 spec `{ kind: "http", readOnly: true, chunkSize: 1 MiB }` 挂这块盘，unkernel 在内核 Worker 里用 `HttpBase.open(…, { strict: true })` + `BaseDisk`（无 overlay，写落到 EROFS）按 `1 MiB` 块懒读，打开时就做一次 Range 探测，SW 没接手会在 `createKernel` 之前报错，而不是让内核只回 EIO。

**guest 发行版**：`dist/alpine.erofs` 由 `distro/build-alpine.sh`（pins 见 `distro/alpine-extra-apks.txt`）在 Linux/WSL2 ext4 上用 `git archive` 导出源码、于 `/tmp/dshweb-alpine-build` 构建。rootfs 自带 bash/bwrap、pnpm 10 与 npm（`build/{pnpm,npm}.ts` + `distro/stage-node-tools.mjs`）；改动 rootfs 后必须重建 `alpine.erofs`。

---

## 9. 测试与约定

- **类型检查与单测**：`pnpm typecheck` 覆盖 8 个包。`node-runtime` 单测**必须使用仓库 pinned `node_modules/.bin/node`（`v24.22.3`）**，不可用系统 PATH 里的旧版本 Node。套件包含 `http-parser` parity 与 `audit:bindings` 门禁。`test:upstream` 当前因环境解析 `./vendored/test/common/index.js` 会报错。
- **E2E**：Playwright 套件在 `test/browser/`（`pnpm test:browser` 构建并运行，`pnpm test:browser:only` 复用现有 `dist`），运行于 `vite preview` 生产构建，每个 worker 共享一次冷启动 VM 与数据盘。
- **代码风格与 Lint**：中文注释、英文标识符、正式英文日志/报错；`pnpm format` / `format:check`；Rust 用 `cargo fmt --manifest-path packages/capd/Cargo.toml` 与 `packages/node-runtime/rustls-wasm/Cargo.toml`。`pnpm lint` / `lint:fix` 使用收窄后的 `.oxlintrc.json`（禁止直接开启 `categories.recommended`，其中部分 `unicorn` 规则会破坏诸如边迭代边删除的语义）。
- **测试夹具**：放在 `packages/node-runtime/test/lib/`（如 `host-transport.ts`），不要向 `src/` 添加不参与 typecheck 的文件。
- **阻塞纪律**：禁止在 Worker 消息热点或 vsock 读循环做无超时阻塞等待；同步 capability 必须设超时。
- **联动重建**：
  - 改 `boot.sh` / `capd`：`pnpm image:build && pnpm image:lower && pnpm image:index && pnpm image:erofs && pnpm worker:assets`。
  - 改 `packages/node-runtime/rustls-wasm/`：`pnpm --filter @dshweb/node-runtime build:tls-wasm` → `node_modules/.bin/node --test packages/node-runtime/test/tls-*.test.mjs` → 用真实 wisp（`pnpm wisp` / `pnpm test:wisp`）验证 HTTPS。
- **其他**：本地 wisp 默认端口 `ws://127.0.0.1:6001`；guest pnpm 10 的 `view`/`search` pass-through 给真 npm；`GUEST_COMMAND_MAX_PROCS = 16`。

---

## 10. 已知限制

1. `child_process.fork` 无真实 IPC 实现；`import.meta.resolve` 缺数组件；不可升级镜像到 pnpm 11（依赖 `node:sqlite` 与 `crypto.getCurves`）。
2. `http2` 可加载，真帧/nghttp2 报不可用。
3. `crypto` 非对称与 TLS 服务端为桩；`zlib` 的 zstd 编码为 store 帧、brotli 仅解压。TLS 客户端支持 `tls.connect` 三种调用形态及 `new TLSSocket(stream)`；无 server name 不握手，使用时报错。
4. WebSocket 仅支持单帧（continuation 帧丢弃）；AsyncLocalStorage 为近似上下文。
5. `packages/guest` 仅包含 `boot.sh` 与 `xdg-user-dir.sh`。
6. `worker_threads` 支持文件路径与 `{eval: true}`（`__filename` 为 `[worker eval]`，`execArgv` 含 `--input-type=module` 按 ESM 执行）；不支持线程内再起线程（`ERR_THREAD_SPAWN_UNSUPPORTED`）、`data:` URL、`postMessageToThread`、`receiveMessageOnPort`、`BroadcastChannel`。
7. 网络栈暂不支持 IPv6、UDP、unix socket、TLS 服务端与 HTTP/2。
