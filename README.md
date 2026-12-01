<p align="center">
  <h1 align="center">DSH in Browser</h1>
  <p align="center">
    <strong>Packs the official <a href="https://github.com/deepseek-ai/deepseek-harness">DeepSeek Harness</a> into a browser tab without changing a single line of it.</strong>
  </p>
  <p align="center">
    <a href="https://github.com/xiaosuawa/dsh-in-browser/blob/main/LICENSE"><img src="https://img.shields.io/badge/License-GPLv3-blue.svg" alt="License: GPL-3.0-or-later"></a>
    <a href="https://github.com/xiaosuawa/dsh-in-browser/actions/workflows/ci.yml"><img src="https://github.com/xiaosuawa/dsh-in-browser/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  </p>
  <p align="center">
  No local Node.js install, and no remote DSH backend
  <br>
  Open the web page and you can run the real DSH, a Linux command-line environment and third-party plugins in a local browser sandbox.
  </p>
</p>

English | [中文](README.zh.md)

### 👉 [Try it now](https://dsh-in-browser.xiaosu.icu/)

---

## ✨ Why build this project?

- **Zero-install, out-of-the-box experience**: click a link and DeepSeek Harness is ready to use, with no pollution of your own machine; good for trying things out, for restricted devices, or for temporary work.
- **Isolation comes naturally from the browser sandbox**: the agent has a real Linux filesystem and command-line tools, yet even if it messes with files or runs unfamiliar scripts in there, everything stays confined to the browser sandbox.
- **Not a single line of official DSH source is changed**: all platform adaptation is done through the peripheral build, the browser shell, the in-house WebWorker Node 24 runtime and kernel capability bridging, natively reproducing the official front end and plugin ecosystem.
- **Purely client-side privacy and security**: in the default mode there is no author-run backend server at all; your conversations, files and API Key all stay in the local browser and connect directly to the official model API.

## 🚀 Online usage guide

### 1. Browser requirements

Because the underlying layers use fairly recent web capabilities, please use a modern desktop browser (the latest **Chrome / Edge** is recommended):

- Supports **WebAssembly JSPI**
- Supports **ES Module Service Worker** and **`SharedArrayBuffer`**

### 2. Default mode vs. full-network mode (Wisp)

Limited by the browser security sandbox, a web page cannot itself initiate arbitrary raw TCP/UDP connections, so network access is split into two modes:

| Feature                                                               | Default mode                                                                        | With Wisp proxy enabled |
| :-------------------------------------------------------------------- | :---------------------------------------------------------------------------------- | :---------------------- |
| **Chatting with a DeepSeek official API Key**                         | ✅ **Available** (the official API supports CORS, so the browser connects directly) | ✅ Available            |
| **Local VM environment (`bash`/`python3`/`git` local operations)**    | ✅ **Available**                                                                    | ✅ Available            |
| **File browsing and editing / local-port web preview**                | ✅ **Available**                                                                    | ✅ Available            |
| **Signing in through a web page**                                     | ⚠️ Not available yet (no CORS)                                                      | ✅ **Available**        |
| **Installing third-party npm plugins online**                         | ⚠️ Not available yet (CORS and network restrictions apply)                          | ✅ **Available**        |
| **Internet access from inside the VM (`curl` / `git clone` / `pip`)** | ⚠️ Not available yet                                                                | ✅ **Available**        |

> 💡 **Quick start tip**: just open the live link and enter your own **DeepSeek API Key** in the DSH settings to start using all the core features right away (this repository ships no credentials). If you need OAuth sign-in, installing third-party plugins, or internet access from inside the VM, see [Configuring a local Wisp](#local-wisp-full-network-access) below.

## 🧰 What actually runs in the browser?

This project is built on [**unkernel**](https://github.com/pithings/unkernel) (a Wasm aarch64 Linux VM) and an in-house **WebWorker Node runtime**, and ships a complete development and interactive experience:

- **A complete DSH environment**: the official front end, session management, the Cordis plugin system and workspace persistence (an `ext4` data disk stored in **OPFS**, `4096 MiB` by default; old IndexedDB disks are migrated automatically on first start).
- **Built-in browser enhancement plugins**:
  - `plugin-files`: takes over the official files page, with directory browsing and code editing.
  - `plugin-preview`: web preview in the right sidebar, automatically reverse-proxying local service ports inside the VM to the same-origin `/proxy/<port>`.
  - `plugin-status`: resource monitoring, data disk management and the entry point for network (Wisp) configuration.
- **Bilingual UI (Simplified Chinese / English)**: the status, preview and files plugins register their dictionaries with DSH's `locale` service, so they follow DSH's own language setting; the page shell (boot page, failure page, rescue panel) follows the browser language, and `?lang=en` / `?lang=zh` overrides it explicitly.
- **An out-of-the-box Linux toolchain** (a self-built Alpine distribution):
  - DSH dependencies: `bash`, `readline`, `ncurses`, `bubblewrap`, `libcap2`
  - Common development tools: `python3`, `py3-pip`, `git`, `curl`, `jq`, `htop`, `tree`, `file`, `less`, `unzip` / `zip`, `ncdu`, `ca-certificates`
- **Rescue panel**: if it fails to start normally, you can open a terminal in the browser to troubleshoot, reconfigure the VM with the same form as the DSH settings page, or export/clear the data disk and the saved page configuration.

## 🏗️ Architecture overview

To avoid running Node.js and a DSH of 470 MB / 42k files under pure CPU emulation, which would be far too slow, this project uses a **hybrid architecture**: **JS logic executes natively at high speed in browser WebWorkers, while Linux system calls and the filesystem boundary are handed to the `unkernel` Wasm virtual machine through a capability channel**:

```text
Page main thread (packages/app/src/main.ts)
├── vm-worker (@dshweb/runtime)         unkernel Wasm aarch64 Linux VM
│     ├── /            alpine.erofs (8 MiB parts, lazily read over HTTP Range)
│     ├── /opt/dsh     dsh.erofs → read-only block disk (DSH itself, metadata via dsh-index.json)
│     ├── /data        ext4 data disk (OPFS extents, 4096 MiB by default)
│     └── guest: capd (Rust daemon, AF_VSOCK)
├── host-worker (packages/app/src/host-worker.ts)
│                                     Broker (SAB sync/async frames) + the single RuntimeHost
│     ├── node-host-worker ×N         one NodeRuntime per child process (DSH CLI / node command)
│     ├── node-thread-worker ×M       real Worker threads (worker_threads / sharp-wasm32)
│     ├── /opt/dsh goes through the local read-only tree
│     ├── /data, /tmp go through the capability channel
│     └── HTTP/PTY frame relay → page
└── iframe(/proxy/<port>/)            official DSH front end
      ├── fetch / SSE / WebSocket → Service Worker → page relay → real guest listener
      └── /plugins/** → SW → page → guest
```

> Naming note: the repository is named **DSH in Browser** (to avoid confusion with the official `dsh web` CLI); the `@dshweb/*` package names inside the code are historical identifiers.

<details>
<summary>📦 <strong>Click to expand: repository package layout</strong></summary>

| Path                      | Purpose                                                                                                    |
| ------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `packages/app`            | Browser shell: startup UI, VM Worker, Broker, DSH Worker, Service Worker, iframe proxy                     |
| `packages/runtime`        | Machine lifecycle, data disk lease, capability broker/client, vm-worker entry point                        |
| `packages/node-runtime`   | The Node runtime inside the browser (loader / bindings / fs / http / crypto / zlib / vm and other facades) |
| `packages/capd`           | Rust guest daemon: fs capability with path → fd semantics + AF_VSOCK                                       |
| `packages/image`          | Image directory (`dist/image` = `/opt/dsh`) + index/erofs + build/probe                                    |
| `packages/guest`          | Guest-side startup scripts (`boot.sh`, `xdg-user-dir`)                                                     |
| `packages/plugin-status`  | The `DSH in Browser` settings section: resource settings, monitoring, data disk, about                     |
| `packages/plugin-preview` | DSH right-sidebar preview tab: local addresses go through `/proxy`, external URLs connect directly         |
| `packages/plugin-files`   | DSH right-sidebar files page: path bar + directory listing + editor, takes over the official `files` tab   |
| `packages/plugin-kit`     | TSX controls and DSH token styles shared by the plugins                                                    |
| `packages/page-config`    | Page startup config (draft/validation/settings form) shared by the status plugin and the rescue panel      |
| `packages/tools`          | Development-time tooling (local wisp server)                                                               |

</details>

## 🛠️ Local deployment and development

### Local Wisp (full network access)

If you want **OAuth sign-in, third-party plugin installation or internet access inside the VM**, you can start the Wisp v1 server that ships with the repository locally (it only listens on the local loopback address and uses no remote proxy):

```bash
git clone https://github.com/xiaosuawa/dsh-in-browser.git
cd dsh-in-browser
pnpm install

pnpm wisp                    # listens on ws://127.0.0.1:6001 by default
# optional arguments:
pnpm wisp --port 7000 --allow example.com --verbose
```

Once it is running, open **Settings → `DSH in Browser` → Settings → Network** in the web page, choose `wisp` and fill in `ws://127.0.0.1:6001`, then save and restart.  
_(Security note: it binds `127.0.0.1` by default and does not restrict outbound traffic; never expose an instance started with `--host 0.0.0.0` to an untrusted network.)_

<details>
<summary>🔧 <strong>Click to expand: full from-scratch image build and dev server steps</strong></summary>

#### Requirements

- **Node.js >= 22** (`pnpm install` installs the Node 24 in the repository; the image/probe commands need Node 24 with JSPI)
- **pnpm**
- The page must be in **cross-origin isolation** (`COOP: same-origin` + `COEP: require-corp`); `vite dev` / `preview` configure this automatically.

#### Build and start

```bash
pnpm install

# 1) Prepare the DSH input tree (one-off, about 470 MB / 42k files)
pnpm image:tree

# 2) Cross-compile capd (Rust aarch64-musl), producing packages/image/.work/deps/capd
pnpm image:capd

# 3) Assemble the image directory (dist/image = the guest's /opt/dsh)
#    rolldown first re-bundles the plugins' TS/TSX into lib/client.js, then the image is assembled
pnpm image:build
# If you only rebuild plugin artifacts or check artifact freshness:
pnpm client:build
pnpm client:check

# 4) Lower + index + read-only image (dist/dsh-index.json + dist/dsh.erofs)
pnpm image:lower
pnpm image:index
pnpm image:erofs

# 5) Publish the hashed erofs/kernel assets and regenerate the virtual asset manifest
pnpm worker:assets

# 6) Start the dev server (run it after worker:assets: the app inlines the published manifest)
pnpm dev     # http://localhost:5173/
```

- `packages/image/dsh` is read-only input (the tree exactly as npm produces it); `image:build` assembles the result into `dist/image` (that is, the guest's `/opt/dsh`).
- **A plugin source change only reaches the running DSH through the erofs chain.** The guest mounts `/opt/dsh` from `dsh.erofs`, so editing `packages/plugin-*/src` (or rebuilding `lib/client.js`) needs `image:build → image:lower → image:index → image:erofs → worker:assets`; `pnpm client:build` alone is not enough, and `pnpm dev` / `pnpm build` must run _after_ `worker:assets` because the app inlines the published asset manifest. `pnpm image:publish` runs the whole chain in that order.
- `packages/node-runtime/assets/rustls.wasm` (the client-side TLS for `node:tls`) is a checked-in release artifact, and its source is in `packages/node-runtime/rustls-wasm/` (Rust + rustls); it can be rebuilt separately after changes:
  ```bash
  pnpm --filter @dshweb/node-runtime build:tls-wasm
  ```
- The build and assembly of the Alpine rootfs (`alpine.erofs`) are described in `packages/image/distro/README.md`.

#### Verification and tests

```bash
pnpm typecheck

# Node runtime unit tests (including the upstream Node 24 cases)
cd packages/node-runtime && pnpm test
pnpm test:upstream
pnpm audit:bindings

# Plugins: artifact freshness + mock-page unit tests
pnpm client:check
node --test "packages/plugin-status/test/*.test.mjs"
node --test "packages/plugin-preview/test/*.test.mjs"
node --test "packages/plugin-files/test/*.test.mjs"
```

</details>

## ⚠️ Known limitations and development notes

1. **Partial pruning of the Node runtime**:
   - the asymmetric part of `crypto` (certificates, signing, TLS server) is not available yet; `zlib` brotli only supports decompression, and zstd encoding emits valid store frames (no compression).
   - the TLS client works (based on `rustls.wasm`); the TLS server and HTTP/2 are not available.
   - `AsyncLocalStorage` is an approximation (context may bleed across microtasks); `child_process.fork` does not implement real IPC yet.
2. **Networking and storage**:
   - IPv6, UDP and Unix Socket are not supported yet; without a Wisp server, external network access is subject to browser CORS restrictions.
   - for any other Node Runtime emulation differences that may exist, feedback via Issues is welcome.
3. **On AI-assisted development (Dogfooding)**:
   - this project made heavy use of **DSH and DeepSeek** working together during development (using DSH to build the DSH in the browser). Although not every line of code was reviewed line by line by a human, the author put a lot of time into polishing the architecture invariants, boundary protocols and automated verification tests (see [`AGENTS.md`](AGENTS.md) for details).
   - the project is still at an early stage, and Issues, bug fixes or participation in building it together are all very welcome!

## 📄 License

Copyright (C) 2026 xiaosu.

This project is open-sourced under the **GNU General Public License v3.0 or later** (`GPL-3.0-or-later`); the full text is in [LICENSE](LICENSE).  
The license texts of the third-party components contained in the build artifacts (`dsh.erofs`, `dsh-index.json`, `alpine.erofs`, `unkernel.wasm`, `rustls.wasm`) and how to obtain their sources are in [THIRD-PARTY.md](THIRD-PARTY.md).

> This project is an independent, unofficial community project and has no affiliation with the official DeepSeek team. DeepSeek Harness itself is released under the MIT license.
