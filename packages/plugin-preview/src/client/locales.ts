/**
 * `@dshweb/preview` 的文案字典。
 *
 * `zh` 是键集来源（先写中文），`en` 是英文镜像（键必须一一对应，`locales.test.mjs`
 * 会逐键校验）。plugin-kit 控件的默认文案（`kit.*`）从 `KIT_ZH`/`KIT_EN` 合并进来，
 * 这样控件与插件共用同一个翻译入口。
 */
import { KIT_EN, KIT_ZH, type Dictionary } from "@dshweb/plugin-kit";

/** 字典命名空间：与其它 `@dshweb/*` 插件区分。 */
export const NS = "dshweb.preview";

/** 简体中文字典（键集来源）。 */
export const zh: Dictionary = {
  ...KIT_ZH,
  "tab.title": "预览",
  "guide.title": "预览",
  "guide.description": "在侧边栏打开网页或本机服务",
  "pane.aria": "预览",
  "toolbar.aria": "浏览工具条",
  "toolbar.back": "后退",
  "toolbar.forward": "前进",
  "toolbar.reload": "刷新",
  "toolbar.go": "前往",
  "toolbar.addressAria": "输入 HTTP(S) 地址",
  "toolbar.addressPlaceholder": "输入网址，例如 https://example.com 或 localhost:3000",
  "toolbar.external": "在系统浏览器中打开",
  "toolbar.externalLocal": "本机地址只能在侧边栏内预览",
  "frame.contentAria": "预览内容",
  "empty.start": "输入 HTTP(S) 地址开始浏览",
  "empty.loading": "正在打开…",
  "limit.externalJump": "外部页面内的跳转不会同步到地址栏。",
  "error.load": "页面加载失败；目标站点可能禁止被嵌入，或地址不可达。",
  "address.empty": "请输入地址。",
  "address.tooLong": "这个地址无效或过长。",
  "address.invalid": "这个地址无效。",
  "address.credentials": "地址不能包含用户名或密码。",
  "address.scheme": "只支持 HTTP 和 HTTPS 地址。",
  "address.self": "不能在预览里打开 DSH 应用自身。",
  "address.localScheme": "本机地址只支持 http://（预览通道是明文端口转发）。",
  "address.localPort": "本机地址需要显式端口，例如 http://localhost:3000/。",
  "address.portInvalid": "端口无效：{port}",
};

/** 英文字典（键与 {@link zh} 一一对应）。 */
export const en: Dictionary = {
  ...KIT_EN,
  "tab.title": "Preview",
  "guide.title": "Preview",
  "guide.description": "Open a web page or a local service in the sidebar",
  "pane.aria": "Preview",
  "toolbar.aria": "Browse toolbar",
  "toolbar.back": "Back",
  "toolbar.forward": "Forward",
  "toolbar.reload": "Reload",
  "toolbar.go": "Go",
  "toolbar.addressAria": "Enter an HTTP(S) address",
  "toolbar.addressPlaceholder": "Enter a URL, e.g. https://example.com or localhost:3000",
  "toolbar.external": "Open in the system browser",
  "toolbar.externalLocal": "Local addresses can only be previewed in the sidebar",
  "frame.contentAria": "Preview content",
  "empty.start": "Enter an HTTP(S) address to start browsing",
  "empty.loading": "Opening…",
  "limit.externalJump": "Navigation inside an external page is not mirrored in the address bar.",
  "error.load":
    "The page failed to load; the target may refuse to be embedded, or the address is unreachable.",
  "address.empty": "Enter an address.",
  "address.tooLong": "This address is invalid or too long.",
  "address.invalid": "This address is invalid.",
  "address.credentials": "The address must not contain a user name or password.",
  "address.scheme": "Only HTTP and HTTPS addresses are supported.",
  "address.self": "The DSH app itself cannot be opened in the preview.",
  "address.localScheme":
    "Local addresses must use http:// (the preview channel forwards plain-text ports).",
  "address.localPort": "Local addresses need an explicit port, e.g. http://localhost:3000/.",
  "address.portInvalid": "Invalid port: {port}",
};
