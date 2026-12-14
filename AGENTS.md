# AGENTS.md

Architecture, boundaries and hard constraints for the agents and developers working on this repository.

---

## 1. Invariants

1. **Browser Workers execute DSH JS natively**: the VM only provides the filesystem, processes and kernel boundaries.
2. **Not a single line of official DSH is changed**: platform adaptation may only live in the build phase (`packages/image`), the guest (`capd`), the browser shell (`packages/app`) and the Node facade (`packages/node-runtime`).
3. **Do not fake capabilities**: unsupported features return a real error that spells out what is missing, never succeeding silently; errors and logs use formal English.
4. **The DSH webserver inside the Worker is not exposed to the outside network**: its only client is the page bridge; authentication state (launch token, browser-session secret) is read live from the cordis context inside the Worker only, never by parsing logs or reading snapshots.
5. **Every change must be verified** (see §9).

---

## 2. Repository structure

```text
packages/
  app/            Browser shell: startup UI, VM Worker, host-worker (RuntimeHost), Service Worker, iframe
  runtime/        Machine lifecycle, data disk lease, capability broker/client, vm-worker entry point
  node-runtime/   Node inside the browser: vendored Node 24 lib + bindings facade + module loader
  capd/           Rust guest daemon (aarch64-musl), fs capability + AF_VSOCK
  image/          Image directory (dist/image = /opt/dsh) + index/erofs + build/probe
  guest/          guest startup scripts boot.sh / xdg-user-dir.sh / dsh.sh
  page-config/    shared page startup config (draft/validation/settings form) used by plugin-status and the rescue panel
  tools/          development-time tooling
```

| Location                             | Nature                                                              | How to rebuild                                        |
| ------------------------------------ | ------------------------------------------------------------------- | ----------------------------------------------------- |
| `packages/image/dsh/node_modules`    | input tree (read-only)                                              | `pnpm image:tree`                                     |
| `packages/image/dist/image`          | final image directory (= guest `/opt/dsh`)                          | `pnpm image:build`                                    |
| `packages/image/.work/deps/capd`     | capd cross-compile output                                           | `pnpm image:capd`                                     |
| `packages/image/dist/dsh-index.json` | `/opt/dsh` metadata index (release artifact)                        | `pnpm image:index`                                    |
| `packages/image/dist/dsh.erofs`      | `/opt/dsh` read-only image (release artifact, mounted as wdc)       | `pnpm image:erofs`                                    |
| `packages/image/dist/alpine.erofs`   | guest distro image (`worker:assets` publishes it under a hash name) | `packages/image/distro/build-alpine.sh`               |
| `packages/node-runtime/vendor/`      | Node lib bundle (`index.json` + `node-lib.bundle`)                  | `pnpm --filter @dshweb/node-runtime build:lib`        |
| `packages/node-runtime/rustls-wasm/` | Rust source of `assets/rustls.wasm` (client TLS)                    | `pnpm --filter @dshweb/node-runtime build:tls-wasm`   |
| `packages/node-runtime/codec-wasm/`  | C source of `assets/codec.wasm` (zstd + brotli)                     | `pnpm --filter @dshweb/node-runtime build:codec-wasm` |
| `packages/app/public/node-runtime/`  | published copies of the three assets above                          | `pnpm worker:assets`                                  |

---

## 3. Startup chain and thread model

```text
main.ts (page main thread)
  ├─ installServiceWorker()
  ├─ claimDataDisk()            ← single-owner-tab Web Lock; without the lock it becomes a follower
  ├─ vm-worker (Worker)         ← unkernel SMP VM + capability Broker; /opt/dsh is an erofs disk (wdc), spawns capd
  ├─ host-worker (Worker)       ← the only host: RuntimeHost + thread/relay services (lane ports relayed to the VM)
  ├─ node-host-worker ×N        ← one NodeRuntime per process (the DSH main process and guest `node` commands)
  │                               (threads are node-thread-worker, created by the host-side ThreadHost)
  └─ iframe(/proxy/<port>)      ← official DSH front end (same-origin reverse proxy)
```

| Environment      | Responsibilities                                                                                 | Key constraints                                                                                                                                                    |
| ---------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Page main thread | UI, VM lifecycle, data disk lease, bridging and iframe                                           | running unkernel here is forbidden (`Atomics.wait` would freeze the UI)                                                                                            |
| VM Worker        | capability Broker, the `/opt/dsh` erofs disk (lazy HTTP Range reads), vsock proxy, `exec`/`sync` | the kernel runs in an inner Worker (the disk and network only receive specs); no 9p, no host-side file copies                                                      |
| host-worker      | supervisor, the only `RuntimeHost`, thread services, http/pty relay                              | **`Atomics.wait` is strictly forbidden** (forwarding happens on the same thread, so blocking is a global deadlock); `/data` and `/tmp` go through async capability |
| node-host-worker | a single `NodeRuntime` (DSH and guest `node` with the same parameters and capabilities)          | synchronous fs and pty open blocking are confined to this thread                                                                                                   |
| iframe           | official front end (`/proxy/<port>/`)                                                            | static assets go through the root path/SW cache, `/api`, SSE and WS go through the preview relay                                                                   |

### Request routing

| Traffic                                       | Route                                                                                     |
| --------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `/`, `/app-assets/**`, `/images/**`, `/sw.js` | page-owned artifacts, the SW does not intercept them                                      |
| `/assets/**`, manifest/icon                   | SW: cache → network (`dsh-frontend.mjs` generated to the root at build time)              |
| `/plugins/**`, plugin absolute paths          | SW → `clients.matchAll` (must be top-level) → page `MessageChannel` → `pageFetch` → guest |
| `/api/*`, SSE, `/plugins/events`              | SW `/proxy/<port>/` → page relay → real guest listener                                    |
| `ws://`                                       | `/proxy-ws.js` shim → `BroadcastChannel` → page relay → guest raw TCP                     |

### Network and tailnet

- **One egress path per start**: the saved page configuration (`network`) picks exactly one of `wisp` / `tailnet` / `fallback` (`packages/runtime/src/guest-network.ts` turns it into the unkernel `NetSpec`). `wisp` and `tailnet` are `allGuest`: **all** public traffic (including DNS) leaves through the guest kernel — via the wisp backend, or via the tailnet exit node. `fallback` has two sub-modes: `node` (the guest really has no public network; only the host Node's HTTP(S) goes through the browser) and `none` (nothing has public egress).
- **A NIC is installed** unless the path is `fallback` without Tailscale; `status.network.applied` reflects exactly that, and `status.network.path` / `fallbackMode` / `exitNode` tell which path was booted (the settings card must read those, never the saved draft). A `fallback` path with Tailscale still routes `100.64.0.0/10` to the guest, so tailnet peers stay reachable while public traffic has no kernel route.
- **tailnet**: unkernel's Tailscale node runs on the **VM Worker** side (even with `worker: true`, both `onTailscale` and `vm.tailscale` stay on the owner thread), relaying WireGuard over DERP, so UDP is not needed. The guest receives a 100.x address and `tailscale0`. With an exit node selected, non-tailnet IPv4 and DNS are routed through it; when it is unusable the kernel refuses that traffic and says so — never falling back silently.
- **The page fetch fallback is a configured option, not a safety net**: `pageFetchFallback` is true only for `fallback` + `node`. On `wisp` / `tailnet` the browser must never become an egress by accident (that would bypass the tailnet and hide the real failure); `net/fallback-policy.ts` is the single runtime switch both `fetch` and `http(s).request` consult.
- **Node identity** (`ControlState`: the three machine/node/disco private keys) is handed to the VM Worker only through the `"state"` event, and `tailscale-state.ts` writes it to the IndexedDB `dshweb-tailscale`; **it never returns to the page main thread, never enters logs and never enters localStorage**. The page only receives a trimmed `TailscaleSnapshot` (state/name/addresses/exitNode/homeDERP/error/health), and the interactive login URL comes through the `authurl` event.
- **Control plane**: `tailscale.status` / `tailscale.exitNode` (device name or 100.x, null = do not use) / `tailscale.forget` (deletes the identity the next start will use; a node that is already running stays logged in and the change needs a restart). `setExitNode` is synchronous, and the state is refreshed by subsequent `"status"` events.
- When the exit node is unusable (offline / not approved / not found), non-tailnet traffic is rejected by the kernel, with `snapshot.exitNode.usable = false` + `reason`; the status panel must show "unavailable" rather than "connected".
- **Configuration entry point**: the `Tailscale` card on the settings page (`packages/plugin-status`, `dataGroup="tailnet"` in `client/app.tsx`) writes `network.tailscale`: the switch, pre-auth key, node name, exit node, accept subnet routes and control address; it validates in place (`tskey-` prefix, DNS label, http(s) URL) and prompts for a restart after saving. The login URL (`status.network.tailscale.status.authURL`) is shown on the same card.
- **Exposure surface**: after joining a tailnet, devices in that tailnet can reach services listening on `0.0.0.0` inside the guest directly (the DSH webserver only listens on `127.0.0.1` and is not exposed over the tailnet). This is inherent in the option itself, not a bug; the configuration page must state it clearly.

### Startup failure page (rescue panel)

- Implemented in `packages/app/src/rescue/` (lazily loaded chunk; `showRescue()` in `main.ts` mounts it into `#rescue` with `import()`).
- **VM running, DSH not up**: interactive terminal + configure VM + export + clear. The terminal goes through `machine.openTerminal()` → `terminal-open` frame → `vm.spawn(..., { pty: true })` for a real PTY, independent of DSH's `GuestPtyFrame`.
- **VM not up**: configure VM + export + clear; `exportDataDisk` has the data disk maintenance worker open the OPFS disk exclusively (no kernel worker holds it at this point) and does not depend on the VM.
- **Configure VM** opens the settings form from `@dshweb/page-config` (the same component, fields and validation the `@dshweb/status` settings page renders). It writes `localStorage` through `control("config.get")` / `control("config.set")`; saving only writes the configuration and asks for a restart, so a malformed startup parameter can be fixed without a terminal.
- **Clear data disk** also removes the saved page configuration (`dshweb-config:v2` and the legacy v1 key): a bad network/Tailscale value would otherwise make the next start fail the same way. The clear is scheduled only after the control-plane call succeeds.
- The terminal opens in a full-screen dark-theme modal (closing only hides it, and the shell keeps running); the content lives on the xterm canvas, so e2e/troubleshooting reads `__dshwebRescueText()` instead of the DOM.
- No automatic repair; `control("restart")` must first run `sync` in the guest and then reload, so that dirty pages are not lost.

### Preview/API timeouts and the preview data plane

- **Response header deadline**: `previewHeadTimeoutMs` is kept consistent across the three layers: SW, page relay and VM. `180 s` for a normal preview; `30 min` for `/api/**` POST (DSH RPC).
- **Preview data plane = the same path the Node runtime uses** (no kwtty, no shared mux): `connectPreview(port)` is `openGuestConnection(vm.vsock, netPort, "127.0.0.1", port)` plus a no-half-close writable (`runtime/src/guest-net.ts`). **One socket = one AF_VSOCK connection, and its lifetime is that TCP connection**: no pool, no idle timeout, no reconnect timer. The kernel does the multiplexing; per-connection cost is ~2 ms (p50).
- **One HTTP client, one WebSocket client, and they live in different places on purpose.** HTTP is upstream's `guest-http/vendor/http.ts` (`fetchOver`, a verbatim copy) plus the `raw.ts` byte shim, both in `vm-worker.ts`. WebSocket is **ours**: `app/src/preview-relay.ts`'s `GuestPreviewWebSocket` does the upgrade handshake and RFC 6455, framed with `@dshweb/node-runtime`'s `codec/ws.ts` (the same codec the Node barrel exports), while `runtime/src/preview-connect.ts` only pumps bytes. `vendor/ws.ts` (`websocketOver`) was **deleted as dead code** — nothing imported it. Do not add a second implementation of either: the WS client is not in the VM worker because a byte pump is all that stage can usefully do, and `node:http` is not importable outside a `NodeRuntime` (it needs `internalBinding` + the Node event loop), so "reuse the Node client" for previews is not an option without moving the relay into the host worker.
- **The server half of every preview goes through capd's accept side.** DSH's `http.Server` runs in the **browser** `NodeRuntime`; its listening socket is created in the guest by the `/tcp-listen` control plane, the port is registered with the data plane, and each accepted connection is **pushed** to the browser on its own vsock connection. So a preview request is: page → SW → page relay → VM worker → capd (vsock `1019`) → guest kernel `127.0.0.1:<port>` → **capd accept → host vsock `1011` → browser `NodeRuntime` (DSH)** and back the same way. Consequence: both directions share one implementation, and capd is not optional for previews.
- **Three wire rules the guest forces on us** (all in `runtime/src/guest-http/raw.ts`; the vendored files are never edited):
  1. `Cookie` / `Origin` out and `Set-Cookie` in go through a byte-level shim, because a browser's `new Request()` / `new Response()` silently drop Fetch-forbidden headers. DSH's session cookie name is bound to `Host`, so this is not optional.
  2. `fetchOver` hardcodes `Connection: close`, and this stack **loses the tail of the response body** when the guest server closes right after the response. Measured on the per-socket vsock data plane (2026-12-13, e2e, each shim removed in isolation): **keep-alive removed → `GET /` fails with `fetchOver: the connection closed before the end of the response body`**; keep-alive present → the response is complete. An older measurement on the mux plane gave `close` → `41874 B` twice / `166 B` (head only) four times, never the chunked terminator, `keep-alive` → `41907 B` **6/6**. So `dropRequestHeaders: ["connection"]` strips that line from the byte head and `Connection: keep-alive` is written instead; the socket is still closed by the request's `finally`. **This is required, not a leftover**: it is not an RST artefact (the new chain sends FIN, and removing `close` is what fixes it).
  3. The request writer must **not** be half-closed (`withoutHalfClose`). Measured the same way: with `Connection: keep-alive` present but the request FIN left in place, `POST /api/settings/describe` fails with `502` — the guest's DSH stops answering once it sees EOF after the request body. Request framing stays `content-length` / chunked, and the whole connection is closed by the caller's `finally`.
- **Regression for the shim's head rewriting**: `packages/runtime/test/guest-http-raw.test.mjs` — a missing CRLF in `injectIntoHead` shifts a POST body by two bytes and every `/api/**` call becomes a 502.
- **capd's data plane (`--net-port`, vsock `1019`) is the browser-side Node runtime's whole TCP plane** — outbound connects and accepted connections alike: **one TCP socket = one AF_VSOCK connection**, so there is no frame format, no stream table and no credit window; the kernel multiplexes.
  - Outbound: the host connects to `1019` and writes `u16be port | 4-byte IPv4`; capd dials it (10 s `connect_timeout`) and answers **one status byte** (`0` OK, `1` ECONNREFUSED, `2` unreachable), then both sides are raw bytes.
  - Inbound: on every accept capd connects to host `CID 2 : 1011` and writes `u16be localPort | u16be peerPort | 4-byte peer IPv4`; the VM worker routes by `localPort` to the runtime that registered it, then both sides are raw bytes.
  - **Port choice is not free**: unkernel itself listens on host vsock `1018` (VK), `1019` (GL), `1020` (CMD), `1021` (WASI exec), `1022` (TTY) and `1024` (VA), so the accept port is `1011` and `vsock.listen` on any of those throws `vsock port N is already listening`. Guest-side `1019` does not collide with host-side `1019`: they are different endpoints.
  - The per-connection channel is **pull driven** (`pull` → one `data` chunk, one in flight; `write` → `written` ack; `end` = half close; `close` = teardown), so neither end needs a credit window. The wire types live in exactly one place: `node-runtime/src/net/guest-wire.ts` (imported by both the runtime and the VM worker). The pieces: `packages/runtime/src/guest-net.ts` (VM-worker side), `node-runtime/src/net/capd-transport.ts` (runtime side), `capd/src/netproxy.rs` (guest side), and `tcp-wrap`'s `accept()` is a pure push wait — there is no accept polling or backoff any more.
  - The ready line must carry `netPort`, and there is no fallback. `GuestConnectionPool` is the **capability** pool (12 per port, idle `3 s`) and is unrelated to this data plane.
- **Transfer safety**: a Buffer must be copied independently before `transfer` (`slice()` is only a subarray).
- **Keepalive and reaping**:
  - the page sends a `ping` every `15 s` in `PreviewFetchReply` / `PreviewSocketFrame`, and the VM immediately replies with `pong {at}` (the VM does not create request-free timers). On the VM side, a session without page frames for `5 min` is reaped (`pagehide` calls `dispose()` explicitly); `visibilitychange` sends `visibility(hidden)` to pause the watchdog, with an `8 h` cap.
  - the page judges liveness by `pong.at` (the moment the VM sent it): with no pong for `30 s` it sends one probe `ping`, and if no new pong arrives within `10 s` it closes the local stream/WS; if what was closed is `/api/remote.mux`, it reloads the DSH iframe with the current token-less URL.
  - **a guest-side close must be delivered as a frame**: the HTTP path sends `end`, and `preview-connect` sends `{t:"close"}` when the guest readable ends (`pumpPreviewConnect`). A bare `MessagePort.close()` is unobservable to the page, so it would only learn about it from the 40–50 s watchdog — and that path reloads the whole DSH frontend, turning every normal mux close into a visible reconnect. Only the watchdog path may call `onForcedDshReconnect`.
  - WebSocket upgrade timeout `WS_HANDSHAKE_TIMEOUT_MS` = `10 s`.
- **Targeted SW delivery**: if `dshweb-preview-ready` (owner) is registered, the SW asks only the owner first (`PREVIEW_OWNER_ACCEPT_MS`), and on timeout broadcasts to all top-level pages, so that losing pages do not leak guest connections.

### Service Worker updates

- `install` in `sw.ts` must `event.waitUntil(scope.skipWaiting())`, and `activate` must `event.waitUntil(clients.claim())`.
- After registering with `{ updateViaCache: "none" }`, the page actively calls `registration.update()`; when both `installing`/`waiting` are empty it returns immediately, without blocking startup.
- When a new SW activates before the VM starts, the page reloads once (`sessionStorage` `10 s` anti-loop); once the VM is live, a replaced SW does not trigger a reload, it only logs a warning.
- The `/proxy-ws.js?v=<BUILD_ID>` injected into the iframe must carry the version parameter to avoid cache pinning.
- SW update logic must be verified on a production build (`vite preview`); in dev, Vite HMR reloads the page directly.

### Multiple tabs (owner + follower)

- The owner holds the `claimDataDisk()` Web Lock; a follower does not create a VM.
- `multi-tab-broker.js` (SharedWorker) only acts as a port switch and probes for the owner closing/freezing with ping/pong.
- A follower borrows the `WorkerMachine` port from the owner over `RemoteOwner` RPC, after which the HTTP/WS data plane connects to the VM directly; on `owner-bye` it enters a failure state and does not grab the lock to take over.
- The `BroadcastChannel` of `/proxy-ws.js` is shared by all tabs: before setting the iframe `src`, the top-level page must write the unique `tab` ID into `sessionStorage` (do not write `contentWindow.name`; assigning it after a cross-origin navigation throws), and every `ws-*` message carries `tab`.
- A follower's preview WS borrows the session cookie from the owner through the `preview-cookie` RPC; when the guest returns `401` it clears the local cache and borrows once more.

---

## 4. capability protocol (page / child runtimes ↔ capd)

- **Path**: child runtime SAB sync lane (`Atomics.wait`, `30 s` cap per call) → Broker (inside the VM Worker, handling capability frames directly, **`Atomics.wait` is strictly forbidden**) → `AF_VSOCK` → capd. The page only uses async `cap-call`.
- **Lane registration**: lanes are registered only by the host's `CapabilityBroker.registerLane(id, port)` / `detachLane(id)` and transferred with the boot frame; there is no `MAIN_CLIENT_ID` and no self-registration interface for child runtimes.
- **Runtime identity**: capd runs as **root** (`boot.sh` is spawned by the VM Worker with `user: "root"`). There are two reasons: the vsock ports **1017** (capability) and **1019** (data plane) are both below 1024 (`CAP_NET_BIND_SERVICE` holds naturally for root, which also avoids the high ports of the host/page); the guest may execute `sudo node …`, and files created by root have to be read and written by a root capd. The session itself (pty, `vm.exec`) is still uid 1000. Newly created entries have capd **inherit the parent directory's uid/gid** (`adopt_parent_owner`/`create_dirs_owned`), otherwise the user cannot modify files created by root. With `--root /`, path resolution **skips per-component symlink expansion** (escape is impossible, so it is left to the kernel to resolve per syscall); only when `--root` points at another directory (probes/unit tests) does the containment approach apply.
- **Binary frames** (`capability/wire.ts` / `capd/src/wire.rs`): a 24-byte header (magic/version 3/type/flags/id/`opcode u16`/reserved/realm/`paramLen`/`bodyLen`) + scalar params JSON + binary body (bulk data and the `statv`/`readv` JSON go into the body). Ops are opcode numbers (the table is in `capd/src/ops.rs`, the TS mirror in `capability/ops.ts`, compared by a parity test); **there is no status code and no content-type**: `FLAG_ERROR` is the only error signal, `FLAG_JSON` says the body is JSON, and the error body is always `{code,message,path?,syscall?}`.
- **SAB sync control words**: word `0` state, `1` request frame byte count, `3` response frame byte count, `6` requestId; both request and response frames are stored contiguously from offset `0`.
- **Process model**: only `proc-spawn` is provided (streaming `proc-poll`, short synchronous slices `proc-wait`, no `proc-run`), with JSON parameters (`{op, params, body}`, `args` an array, `env` an object).
  - `proc-spawn/poll/wait/stdin/kill` are served directly by the VM Worker (`runtime/src/guest-process.ts`) and do not go into capd; the host adapter is in `node-runtime/src/process/vm.ts`.
  - The `30 s` deadline belongs to the transport layer only; a command-level `timeout` is enforced by the client adapter layer sending `proc-kill` on expiry (`ETIMEDOUT`). The Broker must give up requests that are already overdue when `generation` changes, so that lanes do not block.
- **FS and network semantics**:
  - capd's root is `/`; a symlink replaces only a single path component (`/a/link/b/c` → `target/b/c`); `/access` checks the mode as `libc::access` does.
  - addresses are not rewritten (`0.0.0.0`/`localhost`/IPv4 pass through verbatim); the host side rejects non-loopback and reports IPv6 errors honestly; errors map to Node errno names.
  - the page calls async `cap-call` over the `page` lane and only does argument validation, path protection (rejecting `/proc|/sys|/dev`, with `/opt/dsh` read-only) and errno translation; implementing another file protocol in the VM Worker is forbidden.

---

## 5. Node runtime (`packages/node-runtime`)

**Principles**: reuse the vendored Node 24 `lib/**`, do not implement a second standard library, only fill in `internalBinding` and the host differences.

### Directories

```text
src/
  index.ts                 the single public entry (barrel)
  bindings.ts              internalBinding facade (the only binding table)
  bytes.ts errno.ts        Node encoding / error code primitives
  activity.ts als.ts       event loop liveness counters / ALS frame slots
  cli-options.generated.ts output of `tools/generate-cli-options.mjs`
  fs/                      semantics, path pipeline, dual-lane transport, hosts (capd / index / overlay / proc)
  loader/                  CJS built-in loader, user module loader, AST and transform, lib bundle
  shims/                   platform facades and global installation (crypto/tls/zlib/vm/pty/module/addon/v8/web/fetch)
  process/                 ProcessShim, capd and vm child process hosts, generic spawn primitives
  threads/                 ThreadHost, worker_threads, message ports, remote threads
  net/                     NetworkRouter, capd vsock transport, wisp transport, HTTP fetch fallback
  codec/                   pure codecs: HTTP parser, WS frames, codec.wasm driver (zstd/brotli)
  runtime/                 runtime-host (frame protocol + host), assembly, extension points
```

### Shared layer

- `src/bytes.ts`: aligns with Node encoding semantics (`ascii` encoding is equivalent to latin1, decoding strips the highest bit; hex/base64 decode leniently; `concatBytes` always returns an independent copy).
- `src/errno.ts`: the only error code table. `UV_*` are negative Linux errnos (`UV_ENOENT = -2`, `EOF = -4095`, `UNKNOWN = -4094`); fs errors use negative errnos (fallback `EIO = -5`, `0` is forbidden); `os.constants.errno` is the positive POSIX table; `uv.getErrorMap()` registers both domains (85 entries); `READV_ERRORS` must match `capd/src/fs.rs` (checked by `test/errno.test.mjs`).
- `src/loader/ast.ts`: shared AST utilities (`walkAst`/`applyEdits`/`declaredNames`/`hashbangEdit`/`stripHashBang`).
- `src/fs/`:
  - `semantics.ts`: the error shapes, payloads (`stat`/`statv`/`readv`/`PrefetchedFile`) and statistics shared by both lanes; change semantics only here.
  - `path-resolve.ts`: the path pipeline (normalize → cwd → `/proc/self` → tree aliases → backing). The async transport calls it directly; the sync lane is done by the composition layer (`fs-cwd.ts` / `mapFsPaths` / `createOverlayFsHost` / `createIndexFsHost`), and rewriting it again is forbidden.
  - `sync-transport.ts` / `async-transport.ts`: responsible only for transport scheduling (SAB sync / batched `statv`+`readv`, concurrency gate, prefetch).
  - `fd-table.ts`: exactly one `FdTable` per runtime.
  - `dsh-index.ts`: the only codec for the `/opt/dsh` index. Do not hand-write branches that "only check the `/opt/dsh` prefix", or `fs.promises` will fall back to capd.
  - `binding.ts` / `host.ts` / `index-host.ts` / `overlay-host.ts` / `local-route.ts` / `capd.ts` / `procfs.ts` / `paths.ts`: the fs binding facade, host composition and path utilities.

### Key contracts

- `primordials` is injected as a compile parameter; `internalBinding`, `getInternalBinding` and `Buffer` must be global.
- `internalBinding('options')` is generated by `tools/generate-cli-options.mjs` (219 entries); missing keys silently fall back to the defaults; unsupported options are switched off explicitly in `DOWNGRADES`. Re-run `build:cli-options` after upgrading Node.
- `internal/bootstrap/realm` is exported through `requireBuiltin(selfId)`.
- fs binding: sync has no `req`, async takes `FSReqCallback` as the last argument, promise mode uses `kUsePromises`; the stat buffer has 18 fields (10 numbers + 4 `(sec, nsec)` pairs); `mkdir` supports `recursive`; `access` really checks the mode; `FileHandleHandle(fd, ops)` requires `ops`.
- `node:buffer` runtime methods are tracked by the `binding-coverage` gate; global timers return Node handles (`unref`/`ref`/`hasRef`/`refresh`).
- `process.env` is a Proxy (assignment converts with `String()`, only `delete` deletes). `shims/process.ts` (`combinedEnv`) and `process/capd.ts` (`execParams`) must convert env values to strings; before entering `postMessage`/`structuredClone` (such as a thread's `environment.env`) they must be copied into plain objects.
- `process.exit()`:
  - inside a thread: `ProcessHost.exit` throws `ThreadExitSignal` (the thread entry maps it to `thread-exit`, and async unhandled rejections are consumed by `installThreadExitGuard(self, thread)`), without touching the shared guest `kwcmd` process.
  - inside a child process: run `onProcessExit` first (emit `exit` + send the exit frame), then throw `ERR_PROCESS_EXIT` to abort the current synchronous stack (`self.close()` does not abort the synchronous stack), and the exit code is handed back to `kwcmd`.
- `loader/module-loader.ts`: acorn decides ESM; supports `import.meta.*`, export getters and package `exports`; a static import with TLA throws `ERR_REQUIRE_ASYNC_MODULE`, a dynamic `import()` supports TLA (`loadAsync()` + `asyncCache`, cycles throw `ERR_TLA_CYCLE`); source is only range-edited, never reprinted; a plain CJS `await` must also be wrapped in `__als.aw`, and ALS goes through `--async-context-frame`; `require.resolve.paths` gives the Node search chain; HMR requires `node-addon-require-builtin` to carry `loadCache` (`Map<url, {module: job}>`) and an enumerable/deletable `require.cache` (`cascaded.import` must call `loader.invalidate()` when it hits an eviction). **Cache soundness**: resolution / manifest / realpath results may only be cached across loads for paths inside the immutable `/opt/dsh` image (content-addressed, read-only); paths outside it (`/data`, `/tmp`, profile plugins, anything a pnpm/DSH/user write can touch) are re-read on every load, because there is no reliable change notification — never build a cache whose correctness assumes one. Every synchronous load opens a **prefetch frame**: after reading a module's source, its literal dependencies (`deps.ts`, regex scan — not a parser) are resolved and read in one batched `readv` (only when the batch covers at least two files), together with the `package.json` candidates of its bare specifiers; the frame also memoizes the resolutions and manifests of that load, and is destroyed when that `loadTargetSync()` returns (on the async edge a TLA module keeps it for one microtask longer, i.e. until its body's synchronous prefix — where the lowered static imports run — has finished). Prefetch is best-effort: a miss or a failed batch is exactly "no prefetch", never a semantic change.
- `crypto`: hash/hmac use `@noble/hashes` (asymmetric/certificates/TLS server are stubs).
- `zlib`: fflate (gzip/deflate) + `assets/codec.wasm` (zstd 1.5.7 and brotli 1.1.0 C reference implementations; the JS driver is `src/codec/wasm-codec.ts`, the source is `codec-wasm/`). **All decompression streams are incremental** (`createGunzip`/`createInflate`/`createInflateRaw`/`createUnzip`/`createBrotliDecompress`/`createZstdDecompress` emit per input chunk; `test/zlib.test.mjs` and `test/codec-wasm.test.mjs` pin it): undici pipes every `content-encoding` response body through `zlib.createGunzip()` (`pipeline(this.body, ...decoders)`), so a "buffer until EOF" decompressor silently turns a compressed SSE stream into one burst at the end (TTFT = the whole generation, tok/s inflated by orders of magnitude). `createX()` must return an instance of the matching class (`createInflateRaw() instanceof zlib.InflateRaw`; `on-finished` uses the same contract), and invalid arguments must throw Node's `ERR_INVALID_ARG_TYPE` with the exact `buffer` message. gzip/deflate compression stays whole-buffer (DSH's persisted files are small); zstd/brotli have real streaming encoders, zstd honours `ZSTD_c_checksumFlag` and `finishFlush: ZSTD_e_flush` (a truncated tail returns the decoded prefix, for DSH session recovery). The wasm reaches the runtime as `codecWasm` (page asset → boot frame → `createNodeRuntime`); **without it** zstd/brotli throw `ERR_FEATURE_UNAVAILABLE_ON_PLATFORM` instead of silently degrading.
- `http` / `node:vm`: `http.listen` inside a child process really binds through capd; `node:vm` supports `Script`/`compileFunction`/`SourceTextModule`/`SyntheticModule`, and lacks `{type:'default'}`, `registerHooks` and `import.meta.resolve`.

### fetch and the egress fallback

- The global `fetch` uses the in-tree undici (`internal/deps/undici/undici`) through `node:net`/`node:tls` → `NetworkRouter` → the route the address classifies to, assembled in `shims/fetch-globals.ts` (do not execute `internal/bootstrap/web/exposed-window-or-worker`). `guest` is the capd mux bridge into the guest kernel; `external` is a wisp transport and only exists in the shapes that still need one.
- **Decide by route, not by "is there a wisp"**: `fetch-globals.ts` and `net/http-fetch.ts` ask `router.classify(host)` and then check that channel (`nodeCarries` / `shouldUseNative`). With `allGuest` every address classifies as `guest`, so all of it must go through undici → capd; treating `router.external === undefined` as "the node has no egress" sends every request to the browser and silently bypasses the tailnet (this is exactly the bug class to guard against).
- The browser fallback is a **configured option**: it may only be used when the route cannot carry the address _and_ `net/fallback-policy.ts` allows it (`path === "fallback"` with sub-mode `node`). Otherwise the transport error is thrown as-is (`ERR_FEATURE_UNAVAILABLE_ON_PLATFORM`), never retried through the page. A fallback request has no TCP handle, so it must occupy an `activity` (`http-fetch`/`host-fetch`) while in flight, otherwise runtime-host exits before the response comes back.
- `fetch` installation **must come after all `setOverride` calls**: `installHttpFetchFallback` loads and caches `node:https` → `node:tls`.
- `installNodeWebStreams` must replace the Web Streams globals as a set (`ReadableStream`/`WritableStream`/`TransformStream`, QueuingStrategy, `TextDecoderStream`/`TextEncoderStream`, `CompressionStream`/`DecompressionStream`).
- Host responses must be pumped with `hostResponse` into a Node `Readable` + undici `Response` (`Response[Symbol.hasInstance]` accepts undici instances); the `Response`/`Request` shims in `shims/web-globals.ts` must bridge Node streams into host streams with `toNativeBody`.
- `tls.connect` starts the handshake immediately on TCP connect; `TLSSocket._write` chunks at `16 KiB` and queues pre-handshake writes, releasing them before `secureConnect` (rustls has a `64 KiB` per-write limit).
- `tcp-wrap` must rethrow the internet route's `TransportError` as-is so that the fallback logic can recognize it.
- When the route cannot carry the address _and_ the browser fallback is enabled, `http.request`/`https.request` go through `net/http-fetch.ts` (an HTTP/1.1 subset, no upgrade/WS/h2, subject to CORS, loopback still goes to the guest, failure code `ERR_FETCH_FALLBACK`); a fallback request has no TCP handle, so it must occupy an `activity` (`http-fetch`/`host-fetch`) while in flight, otherwise runtime-host exits before the response comes back.

### Assembly and DSH integration

- **One wasm-asset schema, two transports**: `runtime/assets.ts` (`RuntimeWasmAssets<Bytes>`) is the single list of optional wasm bytes (`tlsWasm`, `codecWasm`). `RuntimeHostAssets` (child boot frame), `ThreadBootAssets` (ThreadHost init frame), `AssembleRuntimeOptions` and `DshThreadServiceAssets` all extend it, so adding a wasm touches one interface; the two boot channels only carry it. A thread gets the same `codecWasm`/`tlsWasm` as a child, so `node:zlib` zstd/brotli and `node:tls` behave identically inside `worker_threads` (the payload accepts SAB/ArrayBuffer/TypedArray).
- `assembleRuntime()` and `createChildRuntime()` share the same fs stack; the async lane goes through `fs/local-route.ts`. Pass `asyncFs` explicitly (`createNodeRuntime({ asyncFs })` / `BindingHost.asyncFs`), do not hang hidden properties on `FsHost`. Use `mapFsPaths(base, mapPath, { mapTarget })` for path rewriting.
- `node-runtime` must not contain DSH logic (`@deepseek-ai` must not appear in `packages/node-runtime/src`).
- `host-worker.ts` and `dsh-launcher.ts`:
  - a single `createRuntimeHost` (`channels: ["pty", "threads"]`); the supervisor looks up the managed launch registry by `exec.script` and has no `name === "dsh"` special case; DSH and an ordinary guest `node` go through the same `spawnChild()` (only DSH additionally carries `features.treeAliases`).
  - a child runtime's `process.pid` is anchored to the guest pid.
  - before DSH starts: prepare `$DSH_HOME/profiles/web`, symlink `node_modules/<scope>`, clean up bad manifests, **delete stale `@deepseek-ai/dsh-atomic-write` writer locks** (`package.json.lock`, `compatibility.json.lock`, `.credentials.yaml.lock`), write the LLM provider patch, compute tree aliases and inject `dshweb/status.patch.yml` if it exists.
    A save interrupted by a page reload leaves `<file>.lock` (content: the holder's guest pid) on the persistent data disk. DSH takes over such a lock only when `process.kill(pid, 0)` answers `ESRCH`; because this platform's boot is deterministic, the recorded pid is either DSH's own (it never takes over its own lock) or belongs to whatever reused it, so the leftover lock otherwise blocks every settings save forever (2 s, then `atomic-write: timed out waiting for the writer lock at <path>` and a rollback).
  - `createChannel("threads")` creates a separate `ThreadHost` for each child process; `new Worker(...)` starts a real browser thread and assigns it its own capability lane and boot assets; workers default to `ref`.
  - after `loadEntry()` returns, wait for `activity` (ref'd timers/immediates, listening servers, **connecting/connected TCP sockets**, TLS streams, in-flight http/host fetch fallbacks, child processes, ref'd threads) to reach zero, wait two more ticks, and only then `sendExit`. Miss one kind of in-flight I/O and a short-lived CLI (`pnpm view` → npm) only prints `Exit handler never called!`.
  - heartbeat: the VM cmd port sends a `ping` every `5 s`; after `30 s` of silence it sends one probe ping and allows `15 s` of grace, cancelling (SIGKILL) only on loss of contact. A page `visibilitychange` sends `visibility(hidden)` to pause the heartbeat, and on resume restarts it with an immediate ping.
  - scheduling discipline: logs are batched per tick (`createLogBatcher`, explicitly flushed on exit/error, dropping the oldest and appending a summary on overflow); spawn/terminate go through a capacity-1 `createSerialQueue`; synchronous sections are timed with `measureTask` (`>5 ms` goes into `__dshwebHostStats().tasks.slow`, `>50 ms` warns); the `/opt/dsh` tree is parsed from the SAB only at each child runtime's boot, never in `host-worker`.
  - fd virtualization: capd `/fd-open` allocates numbers per realm starting at 3; the host has one `FdTable` per runtime (`fd = (ownerTag << 24) | index`); `close` on a local backing (tree/proc/stdio) must first be handled by the backing and only then delete the table entry.
  - finishing and cookies: extract `http://127.0.0.1:<port>/?token=…` from stdout; establish the session from the first hop's 303 + `Set-Cookie`; patching DSH to fix forbidden headers (`Host`, `Set-Cookie`) is forbidden, and the fix stays in `shims/web-globals.ts`.
  - `/usr/bin/node` is the kwbox wrapper; `process.versions`' `nbytes`/`merve` match the pinned Node `24.22.3` (`amaro`/`sqlite` are deliberately omitted).
  - **the guest `dsh` command** is a dispatcher in the image (`packages/guest/dsh.sh` → `/opt/dsh/bin/dsh`), not a second launcher: it writes a tiny `/tmp/.dshweb-dsh-cli.<uid>.mjs` that imports the official `bin.js` by absolute path and calls its exported `runCli()`, then execs `/usr/bin/node` on it with `DSH_HOME=/data/dshhome` and the launcher PATH; `linkDshCommand` (after `/opt/dsh` is mounted) also links it into `/usr/local/bin` and `/usr/bin`. The indirection exists because the official `bin.js` self-run (`import.meta.main` + relative dynamic import of `.dsh-chunks`) does not settle when the entry itself is the read-only-tree path; `runCli()` keeps the official argv/exit semantics. The web shell still boots DSH through the managed child runtime; the dispatcher exists so terminal/bash-tool commands (`dsh --version`, `dsh plugin --profile web …`, `dsh --dump-config`, `dsh headless …`) read the same tree, home and profile as the running instance. Do not route the launcher through it: the managed launch registry is keyed by `exec.script` = `bin.js`.

---

## 6. Plugins (`packages/plugin-*`)

They share `packages/plugin-kit` and are bundled by rolldown into a single-file `lib/client.js` (classic script, CJS wrapper, classic JSX, only `require('react')`). Rebuild separately with `pnpm client:build` (also triggered by `pnpm image:build`), verify with `pnpm client:check`. These artifacts reach the guest only through the image chain: `/opt/dsh` is mounted from `dsh.erofs`, so `pnpm client:build` alone changes nothing at runtime — run `pnpm image:publish` (or `image:build → image:lower → image:index → image:erofs → worker:assets`, then `pnpm dev`/`pnpm build` after `worker:assets`).

- **status**: the `dshweb` section of the settings page (including the `Tailscale` card: switch/credentials/node name/exit node/control address for `network.tailscale`, validated in place, prompting for a restart after saving). `PageConfig` v2 is entirely startup parameters, persisted to `localStorage`, and the UI must label them "takes effect after restart"; the data disk has a `4 GiB` floor and only grows, never shrinks; a NIC is installed for the `wisp` / `tailnet` paths and for `fallback` + Tailscale only (so `fallback` + `none` really has no public egress); `metrics` merges `vm.stats()` with single-flight `/proc` sampling (`1.5 s` cache, failures return `{ sampled: false, error }` instead of faking `0`).
- **preview**: the right-column `kind: 'preview'` tab. Local URLs must carry a port and map to the same-origin `/proxy/<port><path>`, while other `http(s)` URLs connect directly and the iframe gets `credentialless`; the address bar/title/error copy never exposes `/proxy`. Back/forward switch `src` through the plugin's own stack, and calling the iframe's `history` is forbidden.
- **files**: takes over the official `kind: 'files'` tab with `priority: "extension"`. A single directory level + path bar, with write operations in the context menu; `fs.*` goes through the page control plane → Broker `page` lane → capd. `fs.list` = `readdir` + batched `statv`; `fs.write` = temp file + `/rename` (`expectedVersion` conflicts return `{status: "conflict"}`); copy/move are implemented on the page side (downgrading when `rename` hits `EXDEV`). Limits: editable `≤ 2 MiB`, download `≤ 512 MiB`, binaries are download-only with no preview, symlinks are copied by content; `xdg-open` is a host command (`vm.addCommand`), returning exit code `4` after `2 s` without an ack.

### Localization (i18n)

Our own UI is bilingual: `zh` is the key-set source of truth and `en` is its exact mirror (same keys, same `{placeholder}` names, no empty values). DSH already ships this model, so we follow it instead of adding a framework.

- **Plugins** (`plugin-status`, `plugin-preview`, `plugin-files`): `createPluginLocale(NS, { zh, en })` from `packages/plugin-kit/src/i18n.ts` gives one module-level `t`. `apply()` wires it through three paths that all call the same idempotent `attach`: `ctx.inject(["locale"], (sub) => locale.attach(sub))` (service present or replaced), the `ctx.on("internal/service", …)` signal (service arrives later), and a lazy retry on the first `t()` (trimmed contexts). The static `inject` array must **not** contain `"locale"`: a composition without `dsh-client-locale` must still activate, with the browser language as the fallback. Dictionaries live in `src/client/locales.ts`; `t()` is called at render or call time, and pure helpers return `{ key, params }` for the render site to translate, so a DSH language switch (the renderer re-renders every slot outlet on a locale revision) refreshes every string. `test/browser/specs/40-i18n.spec.ts` boots DSH with `locale.preference = en` and asserts our settings section renders English.
- **Shared settings form** (`packages/page-config`): its own namespace and language entry. The settings page (inside DSH) calls `attachPageConfigLocale(ctx)` on the same `locale` service; the rescue panel (page shell) calls `usePageConfigLocale(shellLocale())`. Model helpers (`describeStatus`, `validateDraft`, `phaseLabel`, `restartLabel`, `tabs`, `tailscaleStateLabel`) translate at call time; exported `*_KEYS` maps hold dictionary keys, never text.
- **Page shell** (`packages/app`): not a Cordis plugin, so `src/locale.ts` is a dependency-free runtime with the same dictionary conventions. Language precedence: explicit `?lang=` (persisted to `localStorage["dshweb-locale"]`) → that stored value → `navigator` languages → `en`. `main()` localizes the boot/failure chrome before anything else renders, and `index.html` carries English defaults.
- **Package metadata is separate from UI copy**: `locale/en.json` + `locale/zh.json` (`meta.title`/`meta.description`) plus the `"./locale/*.json"` export are what the DSH plugin manager reads; `package.json` `description` is English.
- **Adding copy means adding it to both dictionaries.** Each package's dictionary-parity test rejects a missing key, an empty value, or a mismatched `{placeholder}` set, and the locale-service tests switch languages and assert the rendered text changes.
- **Not localized, on purpose**: real errors from capd, the control plane, the VM or DSH, log lines, `data-*` attributes (tests and e2e selectors depend on them), and identifiers inside messages (keys, addresses, errno names) — only the sentence around them is ours.

---

## 7. Persistence

- **Data disk**: unkernel `OpfsDisk` mounted at `/data`, `$DSH_HOME = /data/dshhome`. The only backend is **OPFS** (extent files in `kwdisk/<name>-<version>` directories, with block I/O going through the worker's synchronous file handles); there is no IndexedDB fallback: when OPFS is unavailable (private windows, non-secure contexts, quota denied) startup fails honestly and explains why, and never quietly swaps in a disk that "looks like it works". There is only one writer at a time: Web Locks decides which tab runs the VM, and OPFS's meta file lock adds another layer (a second tab cannot open the disk).
- **Automatic migration of old disks**: at startup, if `dataDiskInfo({backend:"opfs"})` has no disk but IndexedDB has an old one, the VM Worker runs `migrateDataDisk()` once **before** `createKernel` (migration requires the disk to be unmounted). Once moved, the old disk is fenced into a `… moved=opfs` tombstone, and its blocks are deleted in batches by the background `clearMovedDataDisk()` (interruptible, resuming on the next run). A failed migration is a failed startup; it does not fall back to IndexedDB.
- **Export**: while the machine is running it goes through the kernel worker's `WorkerKernel.exportDisk(0)` — the kernel holds both the memory pages and the OPFS files, so **the machine does not need to be stopped**; it just has to `sync()` first to get what the guest has confirmed as persisted; chunks are `Blob`s, and the page compresses them into a `.kwsparse.gz` download with `gzipBlob()`. Only when the machine is not up (failure page) does it fall back to a one-shot dedicated worker (`runtime/src/data-disk-worker.ts`) that opens the disk exclusively and exports it by scanning the whole disk in 1 MiB steps.
- **Import/reset**: before importing, `WorkerKernel.detachDisk(0)` must detach the disk from the running kernel (the guest's subsequent I/O will fail), then the maintenance worker writes it with `importDataDisk({backend:"opfs"})` and the page reloads right afterwards — again without stopping the machine. `resetDataDisk({backend:"opfs"})` only runs when the machine is not up (before boot, `clearData`) and clears the OPFS directory; old IndexedDB disks are deleted together by `resetPersistentData()` under the `kwdisk:*` prefix.
- **Single owner tab**: `claimDataDisk()` uses the Web Lock `dshweb-data-disk-owner`; without the lock it becomes a follower (SharedWorker, no VM). Browsers without Web Locks still use a persistent disk: OPFS's meta file lock guarantees a single writer, and the second tab cannot open the disk and reports that honestly.
- **Lifecycle**: the localStorage `dshweb-data:lifecycle` marker (IDB transactions during `pagehide` are not guaranteed to be persisted, so the write must be synchronous); startup marks `unclean`, `pagehide` writes `clean` first and then calls `machine.sync()`; a `reload` navigation does not report an abnormal close.
- **Tailscale node identity**: IndexedDB `dshweb-tailscale` (`kv/node`: the three machine/node/disco private keys + registration info). It is read and written only inside the VM Worker, and the page can never obtain it; losing the node identity is the same as switching to another device (the old node stays in the tailnet).
- **Reset**: `control("clearData")` writes `sessionStorage`; on the next startup, before any Worker is created, `resetPersistentData()` deletes `dshweb-*` (including `dshweb-data`, `dshweb-tailscale`) and all `kwdisk:*`.

---

## 8. `/opt/dsh` index and erofs (`packages/image`)

```bash
pnpm image:tree    # install and verify the input tree
pnpm image:capd    # cross-compile capd (aarch64-musl)
pnpm image:build   # keep set → rolldown dependency graph → assemble dist/image (includes auditDiff + verifyInstallation)
pnpm image:lower   # dist/image → .work/lowered (ESM replaced with lowerModule() output)
pnpm image:index   # .work/lowered → dist/dsh-index.json
pnpm image:erofs   # .work/lowered → dist/dsh.erofs (mkfs.erofs -zzstd,15)
```

| Step         | File                | Responsibility                                                                                |
| ------------ | ------------------- | --------------------------------------------------------------------------------------------- |
| keep set     | `build/keep.ts`     | profile dump ∪ official bundle and its patch references ∪ `ALWAYS_KEEP`                       |
| packing plan | `build/plan.ts`     | a single rolldown reverse dependency walk; position-sensitive packages are externalized whole |
| assembly     | `build/assemble.ts` | the input tree is read-only; hard-link whole packages + write inline outputs → `dist/image`   |

Constraints:

1. **Use `lib/*.js` as the entry points** (importing `src/*.ts` directly causes duplicate module instances and breaks `instanceof`).
2. Classic scripts, `.cjs`, wildcard exports and all `exports` conditional targets must not be re-bundled; `./client` and the whole `client.*.js` set in the same directory of `dsh.client` are copied verbatim.
3. Keep the whole `docs/`/`doc/` directories referenced by `meta.detail` in `locale/*.json` (images included).
4. The keep set must cover every official bundle that the official plugin manager can list.
5. Native packages are kept per `os`/`cpu`/`libc` (`sharp`/`koffi`/`node-addon-system`); wasm stand-ins (`sharp → @img/sharp-wasm32`) are listed explicitly in `WASM_TWINS`, and `wasm32` must not be added to `supportedArchitectures`.
6. `auditDiff` and `verifyInstallation` must both pass.
7. The index format is defined in exactly one place, `node-runtime/src/fs/dsh-index.ts` (`encodeDshIndex`/`parseDshIndex`); the index stores metadata only, `dist/image` is the full `/opt/dsh` content; hand-editing artifacts, `dsh.erofs` or the index is forbidden.
8. Lowering is written to disk by `image:lower`, and `image:index` writes `lv = TRANSFORM_VERSION`; the index and erofs must read the same lowered tree so that `size` stays consistent.

**Splitting and Range**: `worker:assets` splits assets larger than `25 MiB` (`alpine.erofs`, `dsh.erofs`) into `<base>.<hash>.part-NN.bin` at `8 MiB` boundaries, exposing only the logical URL `<base>.<hash>.erofs` to the outside. The SW's `serveSplitAsset` (`app/sw.ts` + `runtime/src/range-parts.ts`) maps `Range: bytes=a-b` onto the corresponding part and returns **`206` + `Content-Range: bytes a-b/total`** (unkernel's `HttpBase.open` strictly validates this header); both depend on the SW already controlling the page. The VM Worker mounts this disk with the spec `{ kind: "http", readOnly: true, chunkSize: 1 MiB }`, and unkernel uses `HttpBase.open(…, { strict: true })` + `BaseDisk` (no overlay, writes land on EROFS) inside the kernel Worker to read it lazily in `1 MiB` blocks, probing Range once at open time, so if the SW has not taken over it errors before `createKernel` instead of letting the kernel return only EIO.

**guest distribution**: `dist/alpine.erofs` is built by `distro/build-alpine.sh` (pins in `distro/alpine-extra-apks.txt`) by exporting the source with `git archive` on a Linux/WSL2 ext4 filesystem and building in `/tmp/dshweb-alpine-build`. The rootfs ships bash/bwrap, pnpm 10 and npm (`build/{pnpm,npm}.ts` + `distro/stage-node-tools.mjs`); after changing the rootfs you must rebuild `alpine.erofs`.

---

## 9. Tests and conventions

- **Type checking and unit tests**: `pnpm typecheck` covers 9 packages. `node-runtime` unit tests **must use the repo-pinned `node_modules/.bin/node` (`v24.22.3`)** and must not use an older Node from the system PATH. The suite includes `http-parser` parity and the `audit:bindings` gate.
- **`test:upstream`** (adapted 24 + vendored 100, offline, host-mode only; CI runs it as `Node vendored tests`): the runner gives each file a clean runtime with posix virtual roots `/upstream`, `/work`, `/tmp` and passes the real `assets/codec.wasm`, so brotli/zstd conformance runs against the same implementation as the browser. The mapped transport must rewrite `statv`/`readv` paths **inside the JSON body** (`{paths}`) as well as in params — `src/fs/sync-transport.ts` puts them there, and missing that makes every vendored file die loading `common-vendored-adapter.js` with ENOENT. Only _unexpected_ failures exit non-zero; `xfail` entries live in `test/upstream/expected-failures.json` and an `XPASS` must be deleted from it in the same change. The suite runs on the **host** filesystem, so results are platform-dependent (POSIX mode bits, timer granularity): an entry may carry `"platform": "win32"` and is then ignored on other hosts, so whichever host runs it must still be green. `test/lib/host-transport.ts` stands in for capd — a missing fd op there (`fd-chmod` was) only surfaces on a POSIX host, because the Windows branch never reaches it. Baselines (2026-12-14): **Windows host** 124 files · pass 100 / xfail 21 / skip 3 / fail 0; **Linux host (CI)** 124 · pass 105 / xfail 16 / skip 3 / fail 0. The suite runs in Node-host mode, so it cannot see the browser path (undici/TLS/mux/capd) — those semantics need `node-runtime/test/*.test.mjs`.
- **E2E**: the Playwright suite is in `test/browser/` (`pnpm test:browser` builds and runs, `pnpm test:browser:only` reuses the existing `dist`), runs against the `vite preview` production build, and each worker shares one cold-booted VM and data disk. Two Playwright projects: **`platform`** (`05-platform.spec.ts`, the `vmSession` fixture) boots the page with **`?app=none`** — the shell starts the machine and **never launches DSH** (`status.dsh.state === "disabled"`, `phase === "live"`), so the VM, the command channel, the capability filesystem and the preview relay are all exercised with DSH absent (`~2-9 s` instead of a full `~13-30 s` boot); **`dsh`** holds everything else (`session`, full boot). The split exists because DSH is an application on top of the platform: `/proxy/<port>` works in platform mode because the relay is installed right after the machine is ready, not after DSH reports in.
- **Capability latency budget** (measured 2026-12-14 with `05-platform.spec.ts`, 2 vCPU): one sync round trip `p50 ≈ 0.3 ms` on an idle machine and `≈ 0.9-1.4 ms` while DSH boots, of which the data disk (`/data`, OPFS) adds only `~0.2 ms` and `/opt/dsh` adds nothing (in-memory index, `~0.02 ms`). `statSync` / `readdirSync` / `readFileSync(path, "utf8")` are **one** round trip each (the utf8 fast path goes through `/readv`); only `readFileSync` without an encoding costs 3-4, because that is Node's Buffer path. The cost is the hop chain — runtime → Broker in the VM Worker → unkernel vsock → kernel Worker → capd — not capd's syscall work, so there is nothing left to win inside capd; the lever is how many synchronous fs calls the caller makes.
- **Code style and lint**: Chinese comments, English identifiers, formal English logs/errors; `pnpm format` / `format:check`; for Rust use `cargo fmt --manifest-path packages/capd/Cargo.toml` and `packages/node-runtime/rustls-wasm/Cargo.toml`. `pnpm lint` / `lint:fix` use the narrowed `.oxlintrc.json` (do not turn on `categories.recommended` directly, since some `unicorn` rules there break semantics such as deleting while iterating).
- **Test fixtures**: put them in `packages/node-runtime/test/lib/` (e.g. `host-transport.ts`), and do not add files to `src/` that are not part of typecheck.
- **Blocking discipline**: no blocking waits without a timeout in Worker message hot paths or vsock read loops; synchronous capabilities must set a timeout.
- **Coupled rebuilds**:
  - changing `boot.sh` / `capd`: `pnpm image:build && pnpm image:lower && pnpm image:index && pnpm image:erofs && pnpm worker:assets`.
  - changing `packages/node-runtime/rustls-wasm/`: `pnpm --filter @dshweb/node-runtime build:tls-wasm` → `node_modules/.bin/node --test packages/node-runtime/test/tls-*.test.mjs` → verify HTTPS with a real wisp (`pnpm wisp` / `pnpm test:wisp`).
  - changing `packages/node-runtime/codec-wasm/` (or bumping the vendored zstd/brotli): `pnpm --filter @dshweb/node-runtime build:codec-wasm` → `node_modules/.bin/node --test packages/node-runtime/test/codec-wasm.test.mjs` → `pnpm worker:assets` (the wasm is published under its content hash).
- **Misc**: the local wisp default port is `ws://127.0.0.1:6001`; guest pnpm 10's `view`/`search` pass through to real npm; `GUEST_COMMAND_MAX_PROCS = 16`.

---

## 10. Known limitations

1. `child_process.fork` has no real IPC implementation; `import.meta.resolve` is missing several components; the image cannot be upgraded to pnpm 11 (it depends on `node:sqlite` and `crypto.getCurves`).
2. `http2` loads, but real frames/nghttp2 report unavailable.
3. `crypto` asymmetric and TLS server are stubs. The TLS client supports the three `tls.connect` call forms and `new TLSSocket(stream)`; without a server name it does not handshake and errors on use.
4. WebSocket supports only single frames (continuation frames are dropped); AsyncLocalStorage is an approximate context.
5. `packages/guest` contains only `boot.sh`, `xdg-user-dir.sh` and `dsh.sh`.
6. `worker_threads` supports file paths and `{eval: true}` (`__filename` is `[worker eval]`, and `execArgv` containing `--input-type=module` executes as ESM); it does not support spawning threads inside a thread (`ERR_THREAD_SPAWN_UNSUPPORTED`), `data:` URLs, `postMessageToThread`, `receiveMessageOnPort` or `BroadcastChannel`.
7. The network stack does not support IPv6, UDP, unix sockets, TLS server or HTTP/2 yet.
