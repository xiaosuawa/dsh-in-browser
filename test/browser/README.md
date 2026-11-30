# 浏览器端到端套件

真 Chromium + unkernel VM + 真 DSH。跑的是 `pnpm build` 的产物，经 `vite preview` 提供 ——
不是 dev server：SW 更新、Worker 拆分、`.erofs` 的 Range 语义都只在生产形态下成立。

## 跑

```bash
pnpm exec playwright install chromium   # 首次：下载 pinned 版本的 Chromium
pnpm test:browser                       # 先构建再跑（CI 用这条）
pnpm test:browser:only                  # 复用现有 dist（global-setup 会拒绝过期构建）
```

| 环境变量           | 作用                                                                         |
| ------------------ | ---------------------------------------------------------------------------- |
| `DSHWEB_E2E_PORT`  | 预览端口（默认 **4180**，刻意避开 Vite 默认的 4173：本机常同时开着别的预览） |
| `DSHWEB_E2E_REUSE` | `1` 表示复用已在跑的预览服务器（默认不复用：端口被占就直接失败）             |
| `CI`               | 打开 HTML 报告、禁止 `test.only`                                             |

失败时用例会把最近 400 行 console（含 `[dsh]` 前缀的 DSH 输出）与截图挂到报告里；
`test-results/` 与 `playwright-report/` 都在 `.gitignore` 里。

## 结构

```text
test/browser/
  playwright.config.ts   一 worker、串行、分钟级超时
  env.ts                 端口/baseURL
  global-setup.ts        构建产物存在且不旧于源码
  fixtures.ts            session 夹具（一次冷启动）+ 失败取证
  specs/00-boot.spec.ts          页面 live、VM running、DSH ready、无未捕获异常
  specs/10-guest.spec.ts         guest 命令、guest node、process.exit 退出码
  specs/20-dsh.spec.ts           DSH iframe 挂载、`/proxy/<port>/` 经 SW 的往返
  specs/30-rescue.spec.ts        失败页抢救面板：真 PTY 终端、错误/退出码、重启恢复
```

## 失败页的抢救面板

`packages/app/src/rescue/` 是一个**懒加载分包**（React + xterm）：只有启动失败时才
`import()`，正常路径不下载。版式上卡片里只有说明 + 按钮，终端开在**全屏弹窗**（深色，固定
配色）里，失败页的滚动条只留给错误日志；关掉弹窗只是隐藏，guest 里的 shell 继续跑。

用例里的 `session.runRescueCommand(cmd)` 会：

1. 弹窗没开就先点「打开终端」；
2. 点 `#rescue .xterm` 拿焦点，等提示符出现（guest 里的 shell 比面板晚几十毫秒）；
3. 用真实键盘事件输入 `cmd; echo <标记>$?`，回车；
4. 等 `__dshwebRescueText()`（xterm 的屏幕缓冲；canvas 渲染读不到 DOM）出现 `<标记><退出码>`。

**不要比对屏幕文本**：`fit()` 触发的 SIGWINCH 会让 shell 重画提示符，可见前缀可能被重画
覆盖，但输入本身没有丢 —— 断言退出码与文件内容。终端内容只在 xterm 的 canvas 上，所以
排障时用页面里的 `__dshwebRescueText()`，不要 `textContent`。

## 为什么是一个 worker、一次冷启动

一台机器只有一份数据盘（Web Lock `dshweb-data-disk-owner`），并发跑多个页面只会互相抢锁；
冷启动是分钟级（VM + DSH），逐条用例重启既慢又容易把失败混在一起。所以 `session` 是
worker 级夹具：整套用例共享一次启动，需要"重启后仍可用"的用例走 `session.restart()`
（保留数据盘，VM/DSH 重起）。

## 加用例

- 用 `import { expect, test } from "../fixtures.ts"`，拿 `session`。
- 页面控制面是 `session.control(op, payload)`（`status`/`fs.*`/`restart`/`config.*`…），
  guest 命令是 `session.exec(cmd)`。
- 真 VM 上每一步都要给预算：单条用例 420 s、`expect` 60 s；等待用
  `session.waitLive()` / `session.dshFrame()`，不要 `waitForTimeout`。
- 断言失败原因要能被一条日志解释清楚：宁可多断言 `status.dsh.state` / 文件内容，也不要只
  断言"页面没崩"。
