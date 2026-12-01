/**
 * `@dshweb/files` 的契约测试：用 Node `vm` 跑构建产物 `lib/client.js`（经典脚本）。
 *
 * 覆盖注册契约（`kind: "files"` + `priority: "extension"` 接管官方文件页，body/title 注册
 * 在我们的 id 下，父窗口的 `dshweb-open-path` 消息会打开文件页并派发路径）、纯函数
 * （路径/面包屑、排序、副本命名、时间/大小格式化、UTF-8 判定、行数），以及 i18n
 * （中英字典键集/占位一致、`locale` 服务注册与切语言、未知语言回退英文）。
 * 不渲染组件，DOM 只是让 CodeMirror 的模块初始化通过；真交互不在本仓库提交。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG = join(HERE, "..");
const SOURCE = readFileSync(join(PKG, "lib", "client.js"), "utf8");

const element = () => ({
  style: {},
  classList: { add() {}, remove() {}, contains: () => false },
  setAttribute() {},
  removeAttribute() {},
  appendChild() {},
  remove() {},
  addEventListener() {},
  removeEventListener() {},
  getBoundingClientRect: () => ({ top: 0, left: 0, width: 0, height: 0 }),
});

function loadBundle() {
  const loaded = {};
  const windowListeners = new Map();
  const parentWindow = { name: "parent" };
  const windowObject = {
    __ModuleLoader__: {
      load(definition) {
        loaded[definition.id] = definition.factory(() => ({
          createElement: () => null,
          Fragment: Symbol("Fragment"),
        }));
      },
    },
    parent: parentWindow,
    addEventListener(type, handler) {
      windowListeners.set(type, handler);
    },
    removeEventListener(type) {
      windowListeners.delete(type);
    },
    devicePixelRatio: 1,
    innerWidth: 800,
    innerHeight: 600,
    matchMedia: () => ({ matches: false, addEventListener() {}, addListener() {} }),
    getComputedStyle: () => ({ getPropertyValue: () => "" }),
  };
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    TextDecoder,
    TextEncoder,
    URL,
    Blob,
    Promise,
    Math,
    Date,
    JSON,
    window: windowObject,
    document: {
      documentElement: element(),
      head: element(),
      body: element(),
      createElement: element,
      createTextNode: () => ({}),
      addEventListener() {},
      removeEventListener() {},
      querySelector: () => null,
    },
    navigator: { userAgent: "node", platform: "linux", language: "zh-CN", languages: ["zh-CN"] },
    localStorage: { getItem: () => null, setItem() {} },
    requestAnimationFrame: (callback) => setTimeout(callback, 0),
    cancelAnimationFrame: clearTimeout,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(SOURCE, sandbox);
  return { module: loaded["@dshweb/files"], parentWindow, windowListeners };
}

const { module: files, parentWindow, windowListeners } = loadBundle();

test("client bundle exposes the plugin surface", () => {
  assert.equal(typeof files.apply, "function");
  // 只声明真实的静态依赖：`locale` 是可选服务，不能进 inject（否则没有它的组合直接不激活）。
  assert.deepEqual([...files.inject], ["slots", "sidebarRightTabs", "sidebarRight"]);
  assert.equal(files.__internals.PLUGIN_ID, "@dshweb/files");
  assert.equal(files.__internals.FILES_KIND, "files");
  assert.equal(typeof files.__internals.FilesPanel, "function");
  // i18n 测试面：翻译入口、命名空间、语言桥与两份字典。
  assert.equal(files.__internals.NS, "dshweb.files");
  assert.equal(typeof files.__internals.t, "function");
  assert.equal(typeof files.__internals.locale.attach, "function");
  assert.deepEqual(Object.keys(files.__internals.dictionaries).sort(), ["en", "zh"]);
});

test("apply takes over the builtin files kind instead of adding a second tab", () => {
  const tabDefinitions = [];
  const slotRegistrations = [];
  const injected = [];
  const ctx = {
    slots: {
      inject(key, run) {
        injected.push(key);
        run();
      },
      register(options) {
        slotRegistrations.push(options);
        return () => {};
      },
    },
    sidebarRightTabs: {
      register(definition) {
        tabDefinitions.push(definition);
        return () => {};
      },
    },
    sidebarRight: { openTab() {} },
    effect(run) {
      return run();
    },
  };
  files.apply(ctx);

  assert.equal(tabDefinitions.length, 1);
  const definition = tabDefinitions[0];
  assert.equal(definition.id, "@dshweb/files");
  assert.equal(definition.kind, "files", "必须接管官方 files kind");
  assert.equal(definition.priority, "extension", "extension band 才能遮蔽 builtin");
  assert.equal(definition.guide[0].commandId, "workspace.files");
  // tab 标题与 guide 文案走字典：默认（浏览器 zh-CN）是中文。
  assert.equal(definition.title(), "文件");
  assert.equal(definition.guide[0].title(), "文件");
  assert.equal(definition.guide[0].description(), "浏览与编辑 guest 里的文件");
  assert.ok(!("patterns" in definition), "页面类型按 kind 打开，不声明资源地址");

  assert.deepEqual(slotRegistrations.map((entry) => entry.name).sort(), [
    "sidebar.right.pane.tab",
    "sidebar.right.pane.tab.title",
  ]);
  for (const entry of slotRegistrations) assert.equal(entry.key, "@dshweb/files");
  assert.deepEqual(injected.sort(), ["sidebar.right.pane.tab", "sidebar.right.pane.tab.title"]);
  assert.equal(typeof windowListeners.get("message"), "function");
});

test("a parent dshweb-open-path message opens the files tab and queues the path", () => {
  const opened = [];
  const seen = [];
  files.apply({
    slots: {
      inject(key, run) {
        run();
      },
      register() {
        return () => {};
      },
    },
    sidebarRightTabs: {
      register() {
        return () => {};
      },
    },
    sidebarRight: {
      openTab(kind) {
        opened.push(kind);
      },
    },
    effect(run) {
      return run();
    },
  });
  const unsubscribe = files.__internals.subscribeOpenPath((path) => seen.push(path));
  const handler = windowListeners.get("message");
  assert.equal(typeof handler, "function");

  // 非父窗口来源：忽略。
  handler({ source: { name: "other" }, data: { type: "dshweb-open-path", path: "/etc/passwd" } });
  assert.deepEqual(seen, []);
  // 父窗口：打开文件页并派发。
  handler({ source: parentWindow, data: { type: "dshweb-open-path", path: "/data/a.txt" } });
  assert.deepEqual(opened, ["files"]);
  assert.deepEqual(seen, ["/data/a.txt"]);
  // 坏消息：忽略。
  handler({ source: parentWindow, data: { type: "dshweb-open-path", path: 42 } });
  assert.deepEqual(seen, ["/data/a.txt"]);
  unsubscribe();
});

test("path helpers normalize without touching the filesystem", () => {
  const m = files.__internals.model;
  assert.equal(m.normalizePath("/a//b/./c/../d"), "/a/b/d");
  assert.equal(m.normalizePath("relative/x"), "/relative/x");
  assert.equal(m.parentPath("/a/b.txt"), "/a");
  assert.equal(m.parentPath("/a"), "/");
  assert.equal(m.parentPath("/"), "/");
  assert.equal(m.joinPath("/", "x"), "/x");
  assert.equal(m.joinPath("/a", "b.txt"), "/a/b.txt");
  assert.equal(m.baseName("/a/b/c.md"), "c.md");
  assert.equal(m.baseName("/"), "");
  assert.equal(m.extensionOf("/a/B.TSX"), "tsx");
  assert.equal(m.extensionOf("/a/.env"), "");
});

test("breadcrumbs are one per level and each carries its absolute path", () => {
  const m = files.__internals.model;
  // 用字符串比较：`crumbsOf` 的数组来自 vm sandbox，跨 realm 的 Array 原型不同。
  assert.deepEqual(
    Array.from(m.crumbsOf("/data/dshhome/x"), (crumb) => `${crumb.name}|${crumb.path}`),
    ["/|/", "data|/data", "dshhome|/data/dshhome", "x|/data/dshhome/x"],
  );
  assert.deepEqual(
    Array.from(m.crumbsOf("/"), (crumb) => crumb.path),
    ["/"],
  );
  // 归一化后再切级：`..` 不会产生"往上跳"的假层级。
  assert.deepEqual(
    Array.from(m.crumbsOf("/a/../b"), (crumb) => crumb.path),
    ["/", "/b"],
  );
});

test("copy names keep the extension and never collide twice", () => {
  const m = files.__internals.model;
  assert.equal(m.copyName("a.txt", 1), "a 副本.txt");
  assert.equal(m.copyName("a.txt", 2), "a 副本 2.txt");
  assert.equal(m.copyName("archive.tar.gz", 1), "archive.tar 副本.gz");
  // 点开头的隐藏文件没有扩展名（与 extensionOf 同口径）。
  assert.equal(m.copyName(".env", 1), ".env 副本");
  assert.equal(m.copyName("LICENSE", 3), "LICENSE 副本 3");
});

test("mtime formatting is compact and year-aware", () => {
  const m = files.__internals.model;
  const now = Date.UTC(2026, 10, 27, 5, 0, 0);
  const sameYear = Date.UTC(2026, 10, 27, 5, 20, 0);
  const otherYear = Date.UTC(2025, 0, 3, 5, 20, 0);
  // 依赖本地时区：这里只断言"不含年份/含年份"这种稳定性质。
  assert.ok(!m.formatMtime(sameYear, now).includes("2026"));
  assert.ok(m.formatMtime(otherYear, now).includes("2025"));
  assert.equal(m.formatMtime(null, now), "");
  assert.equal(m.formatMtime(0, now), "");
});

test("language and binary classification follow the extension", () => {
  const m = files.__internals.model;
  assert.equal(m.languageOf("/x/a.ts"), "javascript");
  assert.equal(m.languageOf("/x/a.json"), "json");
  assert.equal(m.languageOf("/x/a.yaml"), "yaml");
  assert.equal(m.languageOf("/x/a.md"), "markdown");
  assert.equal(m.languageOf("/x/LICENSE"), "text");
  assert.equal(m.isImagePath("/x/a.PNG"), true);
  assert.equal(m.isImagePath("/x/a.txt"), false);
  assert.equal(m.isBinaryPath("/x/a.wasm"), true);
  assert.equal(m.isBinaryPath("/x/a.ts"), false);
});

test("utf8 decoding distinguishes text, binary and BOM", () => {
  const m = files.__internals.model;
  const encoder = new TextEncoder();
  const text = m.decodeUtf8(encoder.encode("hello\nworld"));
  assert.equal(text.text, "hello\nworld");
  assert.equal(text.binary, false);
  const bom = m.decodeUtf8(Uint8Array.from([0xef, 0xbb, 0xbf, 0x61]));
  assert.equal(bom.text, "a");
  assert.equal(bom.binary, false);
  assert.equal(m.decodeUtf8(Uint8Array.from([0xff, 0xfe, 0x61])).binary, true);
  assert.equal(m.decodeUtf8(Uint8Array.from([0x61, 0x00, 0x62])).binary, true);
  assert.deepEqual([...m.encodeUtf8("你好")], [...encoder.encode("你好")]);
});

test("line counting ignores the trailing newline", () => {
  const m = files.__internals.model;
  assert.equal(m.countLines(""), 1);
  assert.equal(m.countLines("a"), 1);
  assert.equal(m.countLines("a\n"), 1);
  assert.equal(m.countLines("a\nb"), 2);
  assert.equal(m.countLines("a\nb\n"), 2);
});

test("entries sort directories first and keep the rest by name", () => {
  const m = files.__internals.model;
  const entry = (name, kind) => ({ name, kind, link: false, size: 0, mtimeMs: 0 });
  const sorted = m.sortEntries([
    entry("zeta.txt", "file"),
    entry("Alpha", "directory"),
    entry("beta", "directory"),
    entry("alpha.txt", "file"),
  ]);
  assert.deepEqual(
    Array.from(sorted, (item) => item.name),
    ["Alpha", "beta", "alpha.txt", "zeta.txt"],
  );
  assert.equal(m.formatBytes(1536), "1.5 KiB");
  assert.equal(m.formatBytes(null), "—");
});

/* i18n */

/** 最小 locale 服务：注册字典、按当前语言查表、可切语言（复刻 DSH `locale` 的查找语义）。 */
function createLocaleService(active = "zh") {
  const namespaces = new Map();
  const listeners = new Set();
  let snapshot = { active, revision: 0 };
  return {
    getSnapshot: () => snapshot,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    register(namespace, locale, dictionary) {
      const locales = namespaces.get(namespace) ?? new Map();
      locales.set(locale, dictionary);
      namespaces.set(namespace, locales);
      return () => locales.delete(locale);
    },
    bind(namespace) {
      return (key, params) => {
        for (const locale of [snapshot.active, "en"]) {
          const template = namespaces.get(namespace)?.get(locale)?.[key];
          if (template === undefined) continue;
          if (params === undefined) return template;
          return template.replace(/\{(\w+)\}/gu, (match, name) =>
            name in params ? String(params[name]) : match,
          );
        }
        return key;
      };
    },
    setActive(locale) {
      snapshot = { active: locale, revision: snapshot.revision + 1 };
      for (const fn of listeners) fn();
    },
    namespaces,
  };
}

/** 给 apply() 用的最小 ctx：locale 只经 `ctx.get("locale")` 注入，其它服务是空壳。 */
function localeCtx(service) {
  return {
    get: (name) => (name === "locale" ? service : undefined),
    effect: (run) => run(),
    slots: { inject: (key, run) => run(), register: () => () => {} },
    sidebarRightTabs: { register: () => () => {} },
    sidebarRight: { openTab() {} },
  };
}

test("字典：中英键集一致、占位一致、没有空文案", () => {
  const { dictionaries } = files.__internals;
  const zhKeys = Object.keys(dictionaries.zh).sort();
  const enKeys = Object.keys(dictionaries.en).sort();
  assert.deepEqual(enKeys, zhKeys, "英文必须是中文键集的完整镜像");
  const placeholders = (text) => [...text.matchAll(/\{(\w+)\}/gu)].map((match) => match[1]).sort();
  for (const key of zhKeys) {
    assert.notEqual(dictionaries.zh[key].trim(), "", `中文文案为空：${key}`);
    assert.notEqual(dictionaries.en[key].trim(), "", `英文文案为空：${key}`);
    assert.deepEqual(
      placeholders(dictionaries.en[key]),
      placeholders(dictionaries.zh[key]),
      `占位符不一致：${key}`,
    );
  }
  // plugin-kit 控件的默认文案也并了进来（控件与插件共用一个翻译入口）。
  assert.equal(dictionaries.zh["kit.tabs.panel"], "面板");
  assert.equal(dictionaries.en["kit.tabs.panel"], "Panels");
});

test("locale 服务：ctx.inject 就绪后注册字典，切到英文后文案跟着变", () => {
  const service = createLocaleService("zh");
  const injected = [];
  files.apply({
    get() {
      throw new Error("有 ctx.inject 时不应直接读 ctx.get");
    },
    effect: (run) => run(),
    slots: { inject: (key, run) => run(), register: () => () => {} },
    sidebarRightTabs: { register: () => () => {} },
    inject(deps, run) {
      injected.push([...deps]);
      run({ get: (name) => (name === "locale" ? service : undefined), effect: (fn) => fn() });
    },
  });
  assert.deepEqual(injected, [["locale"]], "locale 走 ctx.inject 的就绪回调");
  const { t } = files.__internals;
  assert.equal(files.__internals.locale.locale(), "zh");
  assert.equal(t("tab.title"), "文件");
  assert.equal(t("menu.pasteInto"), "粘贴到这里");
  assert.equal(t("notice.pathMissing", { path: "/nope" }), "路径不存在：/nope");
  assert.equal(service.namespaces.get(files.__internals.NS).size, 2, "中英两份都注册了");
  service.setActive("en");
  assert.equal(files.__internals.locale.locale(), "en");
  assert.equal(t("tab.title"), "Files");
  assert.equal(t("menu.pasteInto"), "Paste into this folder");
  assert.equal(
    t("status.dirClipboard", { count: 2, names: "a, b" }),
    "2 items · Clipboard: a, b",
    "占位符必须按当前语言替换",
  );
});

test("locale 服务：没有 ctx.inject 时直接 attach（ctx.get）", () => {
  const service = createLocaleService("zh");
  files.apply(localeCtx(service));
  const { t } = files.__internals;
  assert.equal(t("path.save"), "保存");
  service.setActive("en");
  assert.equal(t("path.save"), "Save");
});

test("没有该语言的字典时回退英文，缺失的键原样返回", () => {
  const service = createLocaleService("ja");
  files.apply(localeCtx(service));
  const { t } = files.__internals;
  assert.equal(files.__internals.locale.locale(), "ja");
  assert.equal(t("tab.title"), "Files", "ja 没有字典时落到英文");
  assert.equal(t("no.such.key"), "no.such.key");
});

test("包元数据：locale/en.json 与 locale/zh.json 存在且 exports 能解析", () => {
  const manifest = JSON.parse(readFileSync(join(PKG, "package.json"), "utf8"));
  assert.equal(manifest.exports["./locale/*.json"], "./locale/*.json");
  assert.ok(manifest.files.includes("locale"), "locale/ 必须随包发布");
  // 插件清单直接展示 package.json 的 description，按仓库约定用英文。
  assert.match(manifest.description, /^[ -~]+$/u, "description 必须是英文");
  for (const language of ["en", "zh"]) {
    const meta = JSON.parse(readFileSync(join(PKG, "locale", `${language}.json`), "utf8")).meta;
    assert.deepEqual(Object.keys(meta).sort(), ["description", "title"]);
    assert.notEqual(meta.title.trim(), "");
    assert.notEqual(meta.description.trim(), "");
  }
  const en = JSON.parse(readFileSync(join(PKG, "locale", "en.json"), "utf8")).meta;
  const zh = JSON.parse(readFileSync(join(PKG, "locale", "zh.json"), "utf8")).meta;
  assert.equal(en.title, "Files");
  assert.equal(zh.title, "文件");
});
