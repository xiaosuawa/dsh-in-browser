<p align="center">
  <h1 align="center">DSH in Browser</h1>
  <p align="center">
    <strong>把官方 <a href="https://github.com/deepseek-ai/deepseek-harness">DeepSeek Harness</a> 一行不改地塞进浏览器标签页里。</strong>
  </p>
  <p align="center">
    <a href="https://github.com/xiaosuawa/dsh-in-browser/blob/main/LICENSE"><img src="https://img.shields.io/badge/License-GPLv3-blue.svg" alt="License: GPL-3.0-or-later"></a>
    <a href="https://github.com/xiaosuawa/dsh-in-browser/actions/workflows/ci.yml"><img src="https://github.com/xiaosuawa/dsh-in-browser/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  </p>
  <p align="center">
  无需在本地安装 Node.js，也无需远端 DSH 后端
  <br>
  打开网页即可在浏览器本地沙盒中运行真实的 DSH、Linux 命令行环境与第三方插件。
  </p>
</p>

[English](README.md) | 中文

### 👉 [立刻体验](https://dsh-in-browser.xiaosu.icu/)

---

## ✨ 为什么做这个项目？

- **零安装开箱体验**：点开链接即可试用 DeepSeek Harness，不污染本机环境，适合尝鲜、受限设备或临时办公。
- **天然浏览器沙盒隔离**：Agent 拥有真实的 Linux 文件系统与命令行工具，即使在里面折腾文件或运行陌生脚本，也完全被限制在浏览器的沙盒中。
- **官方 DSH 一行源码未改**：所有平台适配均通过外围构建、浏览器壳、自研 WebWorker Node 24 运行时与内核能力桥接完成，原生还原官方前端与插件生态。
- **纯端侧隐私安全**：默认模式下没有任何作者后端服务器；你的对话、文件与 API Key 均留在本地浏览器中，直连模型官方接口。

## 🚀 在线使用指南

### 1. 浏览器要求

由于底层使用了较新的 Web 能力，请使用现代桌面端浏览器（推荐最新版 **Chrome / Edge**）：

- 支持 **WebAssembly JSPI**
- 支持 **ES Module Service Worker** 与 **`SharedArrayBuffer`**

### 2. 默认模式 vs. 完整联网模式（Wisp）

受限于浏览器安全沙盒，网页自身无法直接发起任意原始 TCP/UDP 连接，因此联网能力分为两种模式：

| 功能                                               | 默认模式                                      | 启用 Wisp 代理后 |
| :------------------------------------------------- | :-------------------------------------------- | :--------------- |
| **DeepSeek 官方 API Key 对话**                     | ✅ **可用**（官方 API 支持 CORS，浏览器直连） | ✅ 可用          |
| **VM 本地环境（`bash`/`python3`/`git` 本地操作）** | ✅ **可用**                                   | ✅ 可用          |
| **文件浏览编辑 / 本地端口网页预览**                | ✅ **可用**                                   | ✅ 可用          |
| **网页登录**                                       | ⚠️ 暂不可用（无 CORS）                        | ✅ **可用**      |
| **在线安装第三方 npm 插件**                        | ⚠️ 暂不可用（受 CORS 与网络限制）             | ✅ **可用**      |
| **VM 内访问外网（`curl` / `git clone` / `pip`）**  | ⚠️ 暂不可用                                   | ✅ **可用**      |

> 💡 **快速上手建议**：直接点开体验链接，在 DSH 设置中填入你自己的 **DeepSeek API Key** 即可立刻开始使用全部核心功能（本仓库不附带任何凭据）。如需使用 OAuth 登录、安装第三方插件或让虚拟机内访问外网，可参考下方 [配置本地 Wisp](#本地-wisp完整联网)。

## 🧰 浏览器里到底跑了什么？

本项目基于 [**unkernel**](https://github.com/pithings/unkernel)（Wasm aarch64 Linux VM）与自研的 **WebWorker Node 运行时**构建，内置了完整的开发与交互体验：

- **完整的 DSH 环境**：官方前端、会话管理、Cordis 插件体系与工作区持久化（`ext4` 数据盘存放在 **OPFS**，默认 `4096 MiB`；老的 IndexedDB 盘首次启动时自动迁移）。
- **内置浏览器增强插件**：
  - `plugin-files`：接管官方文件页，支持目录浏览与代码编辑。
  - `plugin-preview`：右侧栏网页预览，自动将虚拟机内本机服务端口反代至同源 `/proxy/<port>`。
  - `plugin-status`：资源监控、数据盘管理与网络（Wisp）配置入口。
- **中英双语界面**：状态、预览、文件三个插件把字典注册到 DSH 的 `locale` 服务，跟随 DSH 自己的语言设置；页面壳（加载页、失败页、抢救面板）跟随浏览器语言，可用 `?lang=en` / `?lang=zh` 显式指定。
- **开箱即用的 Linux 工具链**（自建 Alpine 发行版）：
  - DSH 依赖：`bash`、`readline`、`ncurses`、`bubblewrap`、`libcap2`
  - 常用开发工具：`python3`、`py3-pip`、`git`、`curl`、`jq`、`htop`、`tree`、`file`、`less`、`unzip` / `zip`、`ncdu`、`ca-certificates`
- **抢救面板**：若未能正常启动，可直接在浏览器内打开终端排障、用与 DSH 设置页相同的表单重新配置 VM，或导出/清空数据盘与保存的页面配置。

## 🏗️ 架构概览

为了避免纯 CPU 模拟运行 Node.js 和 470 MB / 4.2 万个文件的 DSH 过于缓慢，本项目采用了**混合架构**：**JS 逻辑直接在浏览器原生 WebWorker 中高速执行，Linux 系统调用与文件系统边界则通过 capability 通道交由 `unkernel` Wasm 虚拟机处理**：

```text
页面主线程（packages/app/src/main.ts）
├── vm-worker（@dshweb/runtime）       unkernel Wasm aarch64 Linux VM
│     ├── /            alpine.erofs（8 MiB 分片，HTTP Range 懒读）
│     ├── /opt/dsh     dsh.erofs → 只读块盘（DSH 本体，元数据走 dsh-index.json）
│     ├── /data        ext4 数据盘（OPFS extent，默认 4096 MiB）
│     └── guest: capd（Rust 守护进程，AF_VSOCK）
├── host-worker（packages/app/src/host-worker.ts）
│                                     Broker（SAB 同步/异步帧）+ 唯一的 RuntimeHost
│     ├── node-host-worker ×N         每个子进程一个 NodeRuntime（DSH CLI / node 命令）
│     ├── node-thread-worker ×M       真 Worker 线程（worker_threads / sharp-wasm32）
│     ├── /opt/dsh 走本地只读树
│     ├── /data、/tmp 走 capability 通道
│     └── HTTP/PTY 帧 relay → 页面
└── iframe(/proxy/<port>/)            官方 DSH 前端
      ├── fetch / SSE / WebSocket → Service Worker → 页面 relay → guest 真 listener
      └── /plugins/** → SW → 页面 → guest
```

> 命名说明：仓库名为 **DSH in Browser**（避免与官方 `dsh web` CLI 混淆）；代码内部 `@dshweb/*` 包名为历史标识。

<details>
<summary>📦 <strong>点击展开：仓库包结构说明</strong></summary>

| 路径                      | 作用                                                                                |
| ------------------------- | ----------------------------------------------------------------------------------- |
| `packages/app`            | 浏览器壳：启动 UI、VM Worker、Broker、DSH Worker、Service Worker、iframe 代理       |
| `packages/runtime`        | 机器生命周期、数据盘租约、capability broker/client、vm-worker 入口                  |
| `packages/node-runtime`   | 浏览器里的 Node 运行时（loader / bindings / fs / http / crypto / zlib / vm 等假面） |
| `packages/capd`           | Rust guest 守护进程：path → fd 语义的 fs 能力 + AF_VSOCK                            |
| `packages/image`          | 镜像目录（`dist/image` = `/opt/dsh`）+ 索引/erofs + 构建/探针                       |
| `packages/guest`          | guest 侧启动脚本（`boot.sh`、`xdg-user-dir`）                                       |
| `packages/plugin-status`  | `DSH in Browser` 设置 section：资源设置、监控、数据盘、关于                         |
| `packages/plugin-preview` | DSH 右侧栏预览 tab：本机地址走 `/proxy`，外部 URL 直连                              |
| `packages/plugin-files`   | DSH 右侧栏文件页：路径栏 + 目录列表 + 编辑器，接管官方 `files` tab                  |
| `packages/plugin-kit`     | 插件共享的 TSX 控件与 DSH token 样式                                                |
| `packages/page-config`    | 页面启动配置（草稿/校验/设置表单）：状态插件与抢救面板共用                          |
| `packages/tools`          | 开发期工具（本地 wisp 服务器）                                                      |

</details>

## 🛠️ 本地部署与开发

### 本地 Wisp（完整联网）

如果你需要体验 **OAuth 登录、安装第三方插件或 VM 内联网**，可以在本地启动仓库自带的 Wisp v1 服务器（只监听本地回环地址，不消耗远端代理）：

```bash
git clone https://github.com/xiaosuawa/dsh-in-browser.git
cd dsh-in-browser
pnpm install

pnpm wisp                    # 默认监听 ws://127.0.0.1:6001
# 可选参数：
pnpm wisp --port 7000 --allow example.com --verbose
```

启动后，在网页内打开 **设置 → `DSH in Browser` → 设置 → 网络**，选择 `wisp` 并填入 `ws://127.0.0.1:6001`，保存并重启即可。  
_(安全提示：默认绑定 `127.0.0.1`、出站不限制；切勿将 `--host 0.0.0.0` 的实例暴露到不可信网络。)_

<details>
<summary>🔧 <strong>点击展开：完整从零构建镜像与运行开发服务器步骤</strong></summary>

#### 环境要求

- **Node.js >= 22**（`pnpm install` 会安装仓库内 Node 24；镜像/探针命令需要带 JSPI 的 Node 24）
- **pnpm**
- 页面必须处于 **cross-origin isolation**（`COOP: same-origin` + `COEP: require-corp`），`vite dev` / `preview` 已自动配置。

#### 构建与启动

```bash
pnpm install

# 1) 准备 DSH 输入树（一次性，约 470 MB / 42k 文件）
pnpm image:tree

# 2) 交叉编译 capd（Rust aarch64-musl），产出 packages/image/.work/deps/capd
pnpm image:capd

# 3) 装配镜像目录（dist/image = guest 的 /opt/dsh）
#    先由 rolldown 把插件的 TS/TSX 重打成 lib/client.js，再装配镜像
pnpm image:build
# 若只重建插件产物或校验产物新鲜度：
pnpm client:build
pnpm client:check

# 4) 降级 + 索引 + 只读镜像（dist/dsh-index.json + dist/dsh.erofs）
pnpm image:lower
pnpm image:index
pnpm image:erofs

# 5) 发布带 hash 的 erofs/内核资产，并重新生成虚拟资产清单
pnpm worker:assets

# 6) 启动开发服务器（必须在 worker:assets 之后：页面把已发布的资产清单内联进构建）
pnpm dev     # http://localhost:5173/
```

- `packages/image/dsh` 是只读输入（npm 原样的树），`image:build` 会将结果装配进 `dist/image`（即 guest 的 `/opt/dsh`）。
- **改插件源码后必须走完整条 erofs 链才会生效。** guest 的 `/opt/dsh` 是从 `dsh.erofs` 挂进来的，所以改 `packages/plugin-*/src`（或重建 `lib/client.js`）之后要跑 `image:build → image:lower → image:index → image:erofs → worker:assets`；只跑 `pnpm client:build` 不够，而且 `pnpm dev` / `pnpm build` 必须在 `worker:assets` **之后**（页面会把已发布的资产清单内联进构建）。`pnpm image:publish` 按这个顺序跑完整条链。
- `packages/node-runtime/assets/rustls.wasm`（`node:tls` 的客户端 TLS）为入库发布物，源码在 `packages/node-runtime/rustls-wasm/`（Rust + rustls），修改后可单独重建：
  ```bash
  pnpm --filter @dshweb/node-runtime build:tls-wasm
  ```
- Alpine rootfs（`alpine.erofs`）的构建与装配方式详见 `packages/image/distro/README.md`。

#### 验证与测试

```bash
pnpm typecheck

# Node 运行时单测（含 Node 24 上游用例）
cd packages/node-runtime && pnpm test
pnpm test:upstream
pnpm audit:bindings

# 插件：产物新鲜度 + mock 页面单测
pnpm client:check
node --test "packages/plugin-status/test/*.test.mjs"
node --test "packages/plugin-preview/test/*.test.mjs"
node --test "packages/plugin-files/test/*.test.mjs"
```

</details>

## ⚠️ 已知限制与开发说明

1. **Node 运行时局部裁剪**：
   - `crypto` 的非对称部分（证书、签名、TLS 服务端）暂不可用；`zlib` 的 brotli 仅支持解压，zstd 编码输出为合法的 store 帧（不压缩）。
   - TLS 客户端可用（基于 `rustls.wasm`），TLS 服务端与 HTTP/2 不可用。
   - `AsyncLocalStorage` 为近似实现（跨微任务可能存在上下文串扰）；`child_process.fork` 暂未实现真实 IPC。
2. **网络与存储**：
   - 暂不支持 IPv6、UDP、Unix Socket；无 Wisp 服务器时外网访问受浏览器 CORS 限制。
   - 其余可能存在的 Node Runtime 模拟细节差异，欢迎提 Issue 反馈。
3. **关于 AI 辅助开发（Dogfooding）**：
   - 本项目在开发过程中重度使用了 **DSH 与 DeepSeek** 协作完成（用 DSH 来构建浏览器里的 DSH）。虽然并非每一行代码都经过逐行人工审阅，但作者投入了大量时间打磨架构不变量、边界协议与自动化验证测试（详见 [`AGENTS.md`](AGENTS.md)）。
   - 项目仍处于早期阶段，非常欢迎各位大佬提 Issue、修 Bug 或参与共建！

## 📄 许可证

Copyright (C) 2026 xiaosu.

本项目以 **GNU General Public License v3.0 or later**（`GPL-3.0-or-later`）开源，完整文本见 [LICENSE](LICENSE)。  
构建产物（`dsh.erofs`、`dsh-index.json`、`alpine.erofs`、`unkernel.wasm`、`rustls.wasm`）包含的第三方组件许可证文本与源码获取方式见 [THIRD-PARTY.md](THIRD-PARTY.md)。

> 本项目为独立非官方社区项目，与 DeepSeek 官方没有隶属关系。DeepSeek Harness 本身以 MIT 协议发布。
