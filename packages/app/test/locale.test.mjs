/**
 * 页面壳 i18n 的单元测试（纯 Node，不碰 DOM）。
 *
 * `locale.ts` 只在**模块加载时**解析一次语言，所以每个场景都用一个不同的查询串动态
 * `import()` 出新的模块实例（Node 的 ESM 缓存按完整 URL 计）；环境（`navigator` /
 * `localStorage` / `location`）在 import 之前用 `Object.defineProperty` 装到 `globalThis`
 * 上。全程不 import 页面壳的 DOM 代码。
 *
 * 配置校验（`mergePageConfig` 等）在 `main.ts` 里是模块私有的（没有 export，且 main.ts
 * 顶层会启动整个页面），所以 `config.warn.*` 用**静态比对**覆盖：读 main.ts 源码，把
 * 每个 `t("config.warn.…")` 调用点与字典键对齐，再逐键代入样例值检查中英文案。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

let sequence = 0;

/** 拿一份新的 `locale.ts` 实例（用于"加载时解析语言"的场景）。 */
async function loadLocale() {
  sequence += 1;
  const url = new URL("../src/locale.ts", import.meta.url);
  url.searchParams.set("case", String(sequence));
  return import(url.href);
}

/** 把三个全局换成场景需要的假面；`undefined` 表示"这个环境里根本没有它"。 */
function installGlobals({ navigator, localStorage, location }) {
  Object.defineProperty(globalThis, "navigator", {
    value: navigator,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "localStorage", {
    value: localStorage,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "location", {
    value: location,
    configurable: true,
    writable: true,
  });
}

/** 内存版 localStorage：记录每一次写入，用来断言 `?lang=` 的持久化。 */
function memoryStorage(entries = {}) {
  const data = new Map(Object.entries(entries));
  const writes = [];
  return {
    data,
    writes,
    api: {
      getItem(key) {
        return data.has(key) ? data.get(key) : null;
      },
      setItem(key, value) {
        writes.push([key, String(value)]);
        data.set(key, String(value));
      },
      removeItem(key) {
        data.delete(key);
      },
    },
  };
}

/** 隐私窗口/被策略禁用时的 localStorage：读写都抛。 */
const THROWING_STORAGE = {
  getItem() {
    throw new Error("SecurityError: storage is disabled");
  },
  setItem() {
    throw new Error("SecurityError: storage is disabled");
  },
};

/** 字典里所有 `{placeholder}` 名字（排序后比较，顺序不重要）。 */
function placeholders(template) {
  return [...template.matchAll(/\{(\w+)\}/gu)].map((match) => match[1]).sort();
}

test("zh 与 en 的键集、占位名完全镜像，且没有空文案", async () => {
  installGlobals({ navigator: undefined, localStorage: undefined, location: undefined });
  const locale = await loadLocale();
  const zhKeys = Object.keys(locale.SHELL_ZH).sort();
  const enKeys = Object.keys(locale.SHELL_EN).sort();

  assert.ok(zhKeys.length > 30, `字典键太少（${String(zhKeys.length)}），疑似被截断`);
  assert.deepEqual(enKeys, zhKeys, "en 必须逐键镜像 zh");

  for (const key of zhKeys) {
    const zh = locale.SHELL_ZH[key];
    const en = locale.SHELL_EN[key];
    assert.equal(typeof zh, "string", `${key} 缺少中文文案`);
    assert.equal(typeof en, "string", `${key} 缺少英文文案`);
    assert.notEqual(zh.trim(), "", `${key} 的中文文案为空`);
    assert.notEqual(en.trim(), "", `${key} 的英文文案为空`);
    assert.deepEqual(placeholders(en), placeholders(zh), `${key} 的占位名不一致`);
  }
});

test("{name} 占位按当前语言替换，未提供时原样保留", async () => {
  installGlobals({ navigator: undefined, localStorage: undefined, location: undefined });
  const locale = await loadLocale();

  locale.setShellLocale("zh");
  assert.equal(locale.t("boot.detail.port", { port: 8080 }), "端口 8080");
  assert.equal(locale.t("rescue.export.failed", { error: "boom" }), "导出失败：boom");
  // 没有提供占位值：保留 `{name}`，不吞掉、也不填成 "undefined"。
  assert.equal(locale.t("boot.detail.port", {}), "端口 {port}");

  locale.setShellLocale("en");
  assert.equal(locale.t("boot.detail.port", { port: 8080 }), "Port 8080");
  assert.equal(locale.t("rescue.export.failed", { error: "boom" }), "Export failed: boom");
});

test("缺键返回键名本身", async () => {
  installGlobals({ navigator: undefined, localStorage: undefined, location: undefined });
  const locale = await loadLocale();
  for (const language of ["zh", "en"]) {
    locale.setShellLocale(language);
    assert.equal(locale.t("rescue.no.such.key"), "rescue.no.such.key");
  }
});

test("未知语言整体落到英文", async () => {
  installGlobals({ navigator: undefined, localStorage: undefined, location: undefined });
  const locale = await loadLocale();
  locale.setShellLocale("fr-FR");
  assert.equal(locale.shellLocale(), "en");
  assert.equal(locale.t("rescue.terminal.open"), "Open terminal");
});

test("?lang= 优先于 localStorage 与 navigator，并写回 localStorage", async () => {
  const store = memoryStorage({ "dshweb-locale": "en" });
  installGlobals({
    navigator: { languages: ["en-US"] },
    localStorage: store.api,
    location: { search: "?lang=zh-CN" },
  });
  const locale = await loadLocale();
  assert.equal(locale.shellLocale(), "zh");
  assert.deepEqual(store.writes, [["dshweb-locale", "zh"]]);
  assert.equal(store.data.get("dshweb-locale"), "zh");
});

test("?lang= 大小写不敏感，主语言子标签决定（EN-us → en）", async () => {
  const store = memoryStorage({ "dshweb-locale": "zh" });
  installGlobals({
    navigator: { languages: ["zh-CN"] },
    localStorage: store.api,
    location: { search: "?lang=EN-us" },
  });
  const locale = await loadLocale();
  assert.equal(locale.shellLocale(), "en");
});

test("?lang= 不认识时继续走 localStorage", async () => {
  const store = memoryStorage({ "dshweb-locale": "zh" });
  installGlobals({
    navigator: { languages: ["en-US"] },
    localStorage: store.api,
    location: { search: "?lang=fr-CA" },
  });
  const locale = await loadLocale();
  assert.equal(locale.shellLocale(), "zh");
  // 不认识的显式值不落盘，避免把错误语言钉死。
  assert.deepEqual(store.writes, []);
});

test("localStorage 优先于 navigator", async () => {
  installGlobals({
    navigator: { languages: ["en-US"], language: "en-US" },
    localStorage: memoryStorage({ "dshweb-locale": "zh" }).api,
    location: { search: "" },
  });
  const locale = await loadLocale();
  assert.equal(locale.shellLocale(), "zh");
});

test("navigator.languages 取第一个有字典的语言", async () => {
  installGlobals({
    navigator: { languages: ["fr-FR", "zh-CN", "en-US"] },
    localStorage: memoryStorage().api,
    location: { search: "?foo=1" },
  });
  const locale = await loadLocale();
  assert.equal(locale.shellLocale(), "zh");
});

test("只有 navigator.language 时也能解析", async () => {
  installGlobals({
    navigator: { language: "en-GB" },
    localStorage: memoryStorage().api,
    location: { search: "" },
  });
  const locale = await loadLocale();
  assert.equal(locale.shellLocale(), "en");
});

test("什么都没有（没有 navigator/localStorage/location）时落到英文", async () => {
  installGlobals({ navigator: undefined, localStorage: undefined, location: undefined });
  const locale = await loadLocale();
  assert.equal(locale.shellLocale(), "en");
  assert.equal(locale.t("boot.failure.title"), "Startup failed");
});

test("localStorage 抛错时不影响语言解析与翻译", async () => {
  installGlobals({
    navigator: { languages: ["zh-CN"], language: "zh-CN" },
    localStorage: THROWING_STORAGE,
    location: { search: "" },
  });
  const locale = await loadLocale();
  assert.equal(locale.shellLocale(), "zh");
  assert.equal(locale.t("rescue.terminal.open"), "打开终端");
  // 再解析一次同样不能抛（显式 `?lang=` 的写盘失败只影响持久化）。
  assert.equal(locale.resolveShellLocale(), "zh");
});

test("?lang= 命中但 localStorage 写不进去时仍然按显式语言渲染", async () => {
  installGlobals({
    navigator: { languages: ["en-US"] },
    localStorage: THROWING_STORAGE,
    location: { search: "?lang=zh" },
  });
  const locale = await loadLocale();
  assert.equal(locale.shellLocale(), "zh");
  assert.equal(locale.setShellLocale("en"), "en");
  assert.equal(locale.t("rescue.restart.action"), "Restart");
});

test("navigator 的属性读取抛错时落到英文，不把异常抛给启动流程", async () => {
  installGlobals({ navigator: undefined, localStorage: undefined, location: undefined });
  Object.defineProperty(globalThis, "navigator", {
    get() {
      throw new Error("SecurityError: navigator is blocked");
    },
    configurable: true,
  });
  const locale = await loadLocale();
  assert.equal(locale.shellLocale(), "en");
  assert.equal(locale.t("boot.failure.title"), "Startup failed");
});

/** `config.warn.*` 里每个占位名的样例值：必须能一眼认出来自占位，而不是正文。 */
const CONFIG_WARN_SAMPLES = {
  key: "bogusKey",
  min: "4096",
  max: "65536",
  value: "1024",
  url: "http://bad.example/",
  count: "3",
  hostname: "bad host name",
  size: "2048",
  error: "boom",
};

test("config.warn.* 与 main.ts 的调用点一一对应，且两份字典都有", async () => {
  installGlobals({ navigator: undefined, localStorage: undefined, location: undefined });
  const locale = await loadLocale();
  const source = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
  const used = [
    ...new Set(
      [...source.matchAll(/t\("(config\.warn\.[A-Za-z0-9.]+)"/gu)].map((match) => match[1]),
    ),
  ].sort();
  const defined = Object.keys(locale.SHELL_ZH)
    .filter((key) => key.startsWith("config.warn."))
    .sort();

  assert.ok(defined.length >= 30, `config.warn 键太少（${String(defined.length)}），疑似被截断`);
  assert.deepEqual(used, defined, "main.ts 的调用点与字典键必须一一对应（无漏译、无死键）");
  for (const key of defined) {
    assert.equal(typeof locale.SHELL_EN[key], "string", `${key} 缺少英文文案`);
  }
});

test("config.warn.* 的中英文案都会代入原值，且各自是目标语言", async () => {
  installGlobals({ navigator: undefined, localStorage: undefined, location: undefined });
  const locale = await loadLocale();
  const keys = Object.keys(locale.SHELL_ZH).filter((key) => key.startsWith("config.warn."));

  for (const key of keys) {
    const names = [
      ...new Set([...locale.SHELL_ZH[key].matchAll(/\{(\w+)\}/gu)].map((match) => match[1])),
    ];
    const params = Object.fromEntries(
      names.map((name) => [name, CONFIG_WARN_SAMPLES[name] ?? `sample-${name}`]),
    );
    locale.setShellLocale("zh");
    const zh = locale.t(key, params);
    locale.setShellLocale("en");
    const en = locale.t(key, params);

    // 占位全部填上（`{ host: baseURL }` 这类说明性大括号不算占位，不匹配 \w+）。
    assert.doesNotMatch(zh, /\{\w+\}/u, `${key} 的中文文案还有未填的占位符`);
    assert.doesNotMatch(en, /\{\w+\}/u, `${key} 的英文文案还有未填的占位符`);
    // 用户要按收到的值去改配置：原值必须出现在句子里。
    for (const [name, value] of Object.entries(params)) {
      assert.ok(zh.includes(value), `${key} 的中文文案丢了 ${name}=${value}`);
      assert.ok(en.includes(value), `${key} 的英文文案丢了 ${name}=${value}`);
    }
    // 两种语言真的不同，且各自是目标语言（英文里不能漏中文）。
    assert.match(zh, /[\u4e00-\u9fff]/u, `${key} 的中文文案不含中文`);
    assert.doesNotMatch(en, /[\u4e00-\u9fff]/u, `${key} 的英文文案含中文`);
    assert.notEqual(zh, en, `${key} 的两种语言文案相同`);
  }
});
