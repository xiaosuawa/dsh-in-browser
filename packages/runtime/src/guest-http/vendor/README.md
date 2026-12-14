# `vendor/`：上游 unkernel 的逐字副本

这个文件**不是我们写的**，也**不许改**。原文来自
[`unkernel`](https://github.com/pithings/unkernel) 的 MIT 部分（`js/`）。

| 文件      | 上游路径          | 版本                    | 谁在用                                     |
| --------- | ----------------- | ----------------------- | ------------------------------------------ |
| `http.ts` | `js/core/http.ts` | `0.3.0-261211-8c60aa6` | `vm-worker.ts` 的预览 HTTP（`fetchOver`） |

许可证：MIT，`Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>`，文件首行的 SPDX 标记原样保留。
本仓库整体是 GPL-3.0-or-later，MIT 可以并入；分发产物时的义务见根目录
[`THIRD-PARTY.md`](../../../../../THIRD-PARTY.md)。

**这个文件必须入库**：它是手抄的上游源码，不是能再生成的构建产物（和
`packages/node-runtime/vendor/` 那种"从 Node 二进制导出的 vendor"不是一回事）。
`.gitignore` 里有一条显式否定 `!packages/runtime/src/guest-http/vendor/` 兜住这件事。

## 为什么抄，而不是 import

- `fetchOver` **是** `unkernel/web` 的公开导出，但**没有** subpath export，只能抄。
- 上游的 `ws.ts`（`websocketOver`）**已经删掉**：预览的 WebSocket 不在这里做。它是
  `packages/app/src/preview-relay.ts` 的 `GuestPreviewWebSocket`（握手 + RFC 6455），
  帧编解码复用 `@dshweb/node-runtime` 的 `codec/ws.ts`；`vm-worker.ts` 只负责把字节泵到
  guest 的 TCP（`preview-connect.ts`）。抄一份没人用的 15 KB 上游实现才是真的重复。

## 逐字，所以升级是"重新复制"

不要在这里做任何修改（包括格式化）。`vendor/` 已在 `.prettierignore` 与
`.oxlintrc.json` 的 `ignorePatterns` 里，避免被 prettier/oxlint 改写。

升级 `pnpm-workspace.yaml` 里的 unkernel 版本后：

```powershell
# 用同一版本的源码覆盖（ref/unkernel 是上游 checkout）
git -C ref unkernel log --since=<旧版本日期> -- js/core/http.ts   # 空 = 没变，不用动
Copy-Item ref\unkernel\js\core\http.ts packages\runtime\src\guest-http\vendor\http.ts -Force
```

抄完用 `Get-FileHash` 与 `ref/` 的来源逐字节比对，确认 `same=True`。

## 我们的适配在哪

浏览器把 `Cookie` / `Origin` / `Host` 当作**禁止请求头**、把 `Set-Cookie` 当作**禁止响应头**，
而 `fetchOver` 走的是 `new Request()` / `new Response()`：那些头会在构造器里被静默丢掉
（真实 Chromium 探针确认，见 `packages/runtime/test/guest-http-raw.test.mjs` 的用例）。
DSH 的会话 cookie 名字绑在 `Host` 上，所以这条路必须从字节层绕。

绕道**不在这个目录里**，在 [`../raw.ts`](../raw.ts)：它包在 `connect` 外面，往请求 head 里
补原始行（并删掉上游硬写的 `Connection: close`）、从响应 head 里截一份原始头。上游文件保持
逐字，代价只是"我们贴着 `fetchOver` 写 head 的形状"——那里有断言和测试，上游改了会立刻炸，
不会悄悄坏。
