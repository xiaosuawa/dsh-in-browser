# @dshweb/status

DSH 设置页里的 **dshweb** 面板：一台跑在浏览器里的 Linux 后端的**资源设置 + 运行监控 +
数据盘管理**。

- **概览**：CPU / 内存 / 数据盘 / 网络四张实时卡片（每 2 s 采样），页面/虚拟机/DSH 状态、
  启动耗时，以及可折叠的启动进度与块 I/O 计数；
- **设置**：vCPU、内存、数据盘容量、wisp 网络（服务器）。保存后按页面返回的
  `warnings` / `restartRequired` 原样提示，并可从面板重启页面让设置生效；
- **数据盘**：持久盘信息 + 导出 / 导入 / 清空（两段式确认）。

样式直接使用 DSH 自己的设置页语言：`--dsw-alias-*` 颜色、`--dsw-radius-*` 圆角、
官方 settings-plugins 的 tabs（13px、22px 间距、2px 下划线）、settings-models 的
rowCard / 32px 输入框 / 32px 按钮。不引入 Tailwind、外部字体或 ui-primitives。

源码是 **TypeScript/TSX**（`src/client/`），与 `@dshweb/preview` 共用
`packages/plugin-kit` 的控件与 token 样式；`lib/client.js` 是 rolldown 打出来的
单文件经典脚本（`pnpm client:build`，`image:build` 会自动先跑）。

## 数据从哪来

DSH 前端跑在 iframe（`/proxy/<port>/`）里，拿不到页面的 IndexedDB / Web Lock / unkernel
数据盘。页面把控制面挂在 `parent.__dshwebBridge.control(op, payload)` 上（见
`packages/app/src/main.ts` 的 `installBridge`），插件沿同源父链找它：

| op               | payload                               | 返回                                                                    |
| ---------------- | ------------------------------------- | ----------------------------------------------------------------------- |
| `status`         | —                                     | `MachineStatus` 快照（phase/vm/dataDisk/dsh/network/boot/page…）        |
| `metrics`        | —                                     | `VmMetrics`：内核计数 + guest `/proc` 采样（CPU 繁忙度、内存、`/data`） |
| `config.get`     | —                                     | `{config, defaults, persisted, restartRequired, warnings}`              |
| `config.set`     | 部分 `PageConfig`                     | 同上 + `changed`；非法值逐条 warning 后忽略                             |
| `restart`        | —                                     | `{scheduled:true, url}`：500 ms 后重载页面（保留数据盘）                |
| `network.probe`  | `{servers?: string[]}`                | `{results:[{server,ok,ms,error}]}`：页面侧真实 WebSocket 握手           |
| `exportDataDisk` | `{download?: true}`                   | `{bytes,sizeBytes,filename}`；`download:true` 时页面触发下载            |
| `importDataDisk` | `File` / `Uint8Array` / `ArrayBuffer` | `{blocks,sizeBytes}`；成功后页面自动重启                                |
| `clearData`      | —                                     | `{scheduled:true,url}`；页面记下清理标记，下一次启动前执行删除          |

错误一律**原样显示真实 message**（非持久盘不能导出、另一个标签页持有盘时不能覆盖、
导入文件为空……由页面产生，插件不翻译、不吞掉）。监控采样失败时显示“未采样：原因”，
不把 0 当成真实值。

## 设置语义（都是“下次启动生效”）

`PageConfig`（localStorage `dshweb-config:v2`；`v1` 读取时迁移一次）：

| 键                               | 默认                           | 范围         | 说明                                                                       |
| -------------------------------- | ------------------------------ | ------------ | -------------------------------------------------------------------------- |
| `cpus`                           | 建议值（宿主线程一半，最多 4） | 1–8          | guest vCPU；SMP 不可用时内核会退回 1                                       |
| `memoryMiB`                      | 2048                           | 512–8192     | guest 内存；分配失败时内核按回退表换更小的，实际值看 `status.vm.memoryMiB` |
| `dataDiskSizeMiB`                | 4096                           | 4096–65536   | 内核数据盘模板本身就是 4 GiB（稀疏 kwsparse），**盘只增不减**              |
| `network.mode`                   | `off`                          | `off`/`wisp` | 只有 wisp + 至少一个服务器才真的装网卡                                     |
| `network.servers`                | `[]`                           | 最多 8 个    | 必须是 `ws://` / `wss://` 绝对 URL；启动时交给 unkernel 的 wisp 后端竞速   |
| `network.tailscale.enabled`      | `false`                        | 布尔         | 加入 tailnet；关掉时其余字段保留但不生效                                   |
| `network.tailscale.authKey`      | `""`                           | `tskey-`     | pre-auth key（凭据，落 localStorage）；留空 = 首次启动交互登录             |
| `network.tailscale.hostname`     | `""`                           | DNS 标签     | tailnet 里的节点名；留空由 unkernel 决定                                   |
| `network.tailscale.exitNode`     | `""`                           | 设备名/100.x | 出口节点；不可用时非 tailnet 流量会被内核如实拒绝                          |
| `network.tailscale.acceptRoutes` | `false`                        | 布尔         | 接受 peer 通告的子网路由（`--accept-routes`）                              |
| `network.tailscale.controlURL`   | `""`                           | http(s) URL  | headscale 的 control 地址；留空用 Tailscale 官方                           |

> `network.servers` 的校验跟运行时一致：`ws:/host` 这种少一条斜杠的写法**不会**被
> `new URL()` 的自动修正掩盖（URL 解析器会把它补成 `ws://host/`，但运行时按
> `^wss?://` 拒绝）。这种值一旦落盘，下次启动会直接让 DSH 子运行时起不来，所以保存
> 与读盘时都会丢弃并给出 warning。

保存后 `changed` 里的键都会出现在 `restartRequired`（页面启动参数在创建 VM 时固定），
面板显示“已保存的设置需要重启页面后生效：vCPU、内存…”，点「立即重启」才应用。重启只重载
页面、保留数据盘；DSH 进程会在下一次启动时重新 spawn。

## 插件契约（与官方 client 插件同一套）

```jsonc
{
  "name": "@dshweb/status",
  "type": "module",
  "main": "lib/index.js",
  "exports": {
    ".": "./lib/index.js",
    "./client": "./lib/client.js",
    "./package.json": "./package.json",
  },
  "dsh": {
    "client": { "platform": "web" },
    "bundle": { "patch": "cordis.patch.yml" }, // 可选：按普通 bundle 安装/启用的入口
  },
}
```

- `lib/client.js` 必须是**经典脚本**：浏览器以
  `<script src="plugins/@dshweb/status/client.js?rev=…">` 直接加载，唯一入口是
  `window.__ModuleLoader__.load({ id: '@dshweb/status', factory })`；写成 ESM 会语法错，
  `image:blob` 也会显式跳过对它的降级。
- **只 `require('react')`**，不引入官方 UI primitives（版本耦合会让整个 slot entry 崩溃）。
- **factory 无副作用**；样式是组件内的 `<style data-plugin-css=…>`，随面板卸载移除，
  重复 materialize 不叠加。
- 注册槽位：`settings.section`，`{ id: 'dshweb', order: 25, label: 'dshweb' }`，排在
  「Agent 预设」(20) 之后。
- 可访问性：tabs 用 `role=tablist/tab/tabpanel` + 方向键；开关用 `role=switch` +
  `aria-checked`；错误用 `role=alert`；不用原生 `confirm()`。

## 文案与 i18n

与 `@dshweb/preview` 同一套做法（详见 `packages/plugin-kit/src/i18n.ts` 与那份 README）：

- `src/client/locales.ts` 是设置页自己的文案表（`zh` 键集来源、`en` 逐键镜像，`kit.*`
  从 plugin-kit 展开）；`apply()` 里用 `ctx.inject(['locale'], (sub) => locale.attach(sub))`
  把字典挂到 DSH 的 `locale` 服务上，静态 `inject` 不含 `locale`。
- 设置表单与状态投影来自共享包 `@dshweb/page-config`，有**自己的命名空间**：`apply()`
  同时调 `attachPageConfigLocale(sub)`，所以设置项、校验消息、概览行跟随同一个语言服务。
- section 的 `label` 是 thunk（`() => t('nav.label')`），切语言时由 slot 投影重新读取；
  文案表在渲染/调用时翻译，`describeStatus`/`validateDraft` 之类的纯函数也是调用时取值。
- 包元数据是另一件事：`locale/en.json` / `locale/zh.json` 的 `meta.title`/`meta.description`
  给插件管理器读，`package.json` 必须导出 `./locale/*.json`。

## e2e 选择器

| 选择器                                                                                                            | 含义                 |
| ----------------------------------------------------------------------------------------------------------------- | -------------------- |
| `[data-dshweb-status]`                                                                                            | 面板根节点           |
| `[data-dshweb-tab="overview\|settings\|data"]`                                                                    | 三个 tab（共享 kit） |
| `[data-dshweb-metric="cpu\|memory\|disk\|network"]`                                                               | 监控卡               |
| `[data-dshweb-row="…"]`                                                                                           | 状态/数据盘行        |
| `[data-dshweb-field="cpus\|memory\|disk\|network\|servers"]`                                                      | 表单分组             |
| `[data-dshweb-input="disk-size"]`                                                                                 | 原生 input/select    |
| `[data-dshweb-choice="cpus\|memory"]`                                                                             | 离散选项             |
| `[data-dshweb-action="save\|reset\|restart\|probe\|refresh\|export\|import\|clear\|clear-confirm\|clear-cancel"]` | 按钮                 |
| `[data-dshweb-banner="bad\|warn\|ok\|info"]`                                                                      | 横幅                 |
| `[data-dshweb-status-file]`                                                                                       | 隐藏 file input      |

## 镜像装配

`packages/image/src/build/extras.ts` 把整个包拷进镜像（**不进输入树、不走硬链接**）：

```text
dist/image/
  node_modules/@dshweb/status/{package.json,lib/index.js,lib/client.js,cordis.patch.yml,README.md}
  dshweb/status.patch.yml        ← 启动 overlay patch（绝对路径插入 Loader 行）
```

页面真正加载的是 `dsh-tree.bin`，所以插件改动要重新构建：

```bash
pnpm client:build     # 从 src/client/ 重建插件的 lib/client.js（rolldown）
pnpm client:check     # 校验产物与源码一致（CI/提交前）
pnpm image:build && pnpm image:blob && pnpm --filter @dshweb/app worker:assets
```

`pnpm image:build` 内部会先跑 `client:build`，所以日常不需要手动两步。

## 验证

```bash
node --test "packages/plugin-status/test/*.test.mjs"
pnpm typecheck
pnpm client:check                                        # lib/client.js 与 src 一致
```

真浏览器验证用临时 Playwright 脚本（仓库不提交 e2e）：进设置页 dshweb，改 vCPU、保存、
重启，断言 `status.vm.cpus` 生效；数据盘页导出触发下载。

## 已知限制

- 监控是**每 2 s 一次 guest `sh` 采样**（`/proc/stat`、`/proc/meminfo`、每 5 拍一次 `df`），
  设置页关闭后停止；采样失败显示原因，不持续重试。
- 网络“测试连接”只验证 `ws://`/`wss://` 握手可达，**不代表**内核一定能经该 wisp 出网
  （还需要 DNS/TCP 转发）。
- 导出的是已提交块（unkernel 语义），运行中最新写入可能不在文件里。
- 数据盘模板 4 GiB；配置小于 4 GiB 会被页面拒绝（`v1` 的 512 MiB 会按 4 GiB 迁移）。
