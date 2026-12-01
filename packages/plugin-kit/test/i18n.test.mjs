/**
 * plugin-kit 的 i18n 原语验证：字典查找链、`{name}` 占位、语言探测，以及插件语言桥
 * （注册字典 → 绑定翻译 → 切换语言 → 卸载注销）。
 *
 * 用 pinned Node 24 直接跑 TS 源码（Node 24 原生剥类型），不经过构建产物：
 *   node_modules/.bin/node --test "packages/plugin-kit/test/*.test.mjs"
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createPluginLocale,
  createTranslator,
  detectLocale,
  KIT_EN,
  KIT_ZH,
  localeTag,
  primaryLocale,
} from "../src/i18n.ts";

const dictionaries = {
  zh: { ...KIT_ZH, hello: "你好，{name}", "only.zh": "只有中文" },
  en: { ...KIT_EN, hello: "Hello, {name}", "only.zh": "Chinese only" },
};

test("primaryLocale：取 BCP 47 主语言子标签", () => {
  assert.equal(primaryLocale("zh-CN"), "zh");
  assert.equal(primaryLocale("EN-us"), "en");
  assert.equal(primaryLocale("  pt_BR "), "pt");
  assert.equal(primaryLocale(""), "en", "空标签落到兜底语言");
});

test("localeTag：zh 统一用 zh-CN，其余语言取主语言子标签", () => {
  assert.equal(localeTag("zh"), "zh-CN");
  assert.equal(localeTag("zh-TW"), "zh-CN");
  assert.equal(localeTag("en"), "en");
  assert.equal(localeTag("pt-BR"), "pt");
});

test("detectLocale：按顺序取第一个语言标签的主子标签", () => {
  assert.equal(detectLocale(["ja-JP", "zh-CN"]), "ja");
  assert.equal(detectLocale(["zh-Hans-CN"]), "zh");
  assert.equal(detectLocale([]), "en", "没有可选标签时英文");
});

test("createTranslator：按语言取值，缺失键回退英文再回退键名", () => {
  const zh = createTranslator(dictionaries, "zh");
  const en = createTranslator(dictionaries, "en");
  const ja = createTranslator(dictionaries, "ja");
  assert.equal(zh("hello", { name: "小明" }), "你好，小明");
  assert.equal(en("hello", { name: "Ada" }), "Hello, Ada");
  assert.equal(ja("hello", { name: "Sora" }), "Hello, Sora", "没有日文时落到英文");
  assert.equal(en("kit.tabs.panel"), "Panels");
  assert.equal(en("no.such.key"), "no.such.key", "缺失键原样返回");
  assert.equal(en("hello"), "Hello, {name}", "没给占位值时占位原样保留");
  assert.equal(en("hello", { other: 1 }), "Hello, {name}", "未知占位保持原样");
});

test("createTranslator：数字与布尔占位按 String() 填入", () => {
  const en = createTranslator(dictionaries, "en");
  assert.equal(en("kit.uptime.days", { days: 2, hours: 3 }), "2d 3h");
  assert.equal(en("kit.uptime.seconds", { seconds: 0 }), "0s");
});

/** 最小 locale 服务：复刻 DSH `locale` 的注册/绑定/快照语义。 */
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
      if (locales.has(locale)) throw new Error(`duplicate ${namespace}/${locale}`);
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

test("createPluginLocale：没有 locale 服务时按浏览器语言兜底", () => {
  const plugin = createPluginLocale("test.none", dictionaries);
  plugin.attach({});
  assert.equal(plugin.t("kit.tabs.panel"), detectLocale() === "zh" ? "面板" : "Panels");
  assert.equal(plugin.t("no.such.key"), "no.such.key");
});

test("createPluginLocale：注册字典、绑定翻译，切语言后文案跟着变", () => {
  const service = createLocaleService("zh");
  const effects = [];
  const plugin = createPluginLocale("test.bridge", dictionaries);
  plugin.attach({
    get: (name) => (name === "locale" ? service : undefined),
    effect: (run, label) => {
      effects.push(label);
      return run();
    },
  });
  assert.deepEqual(effects, ["test.bridge: dictionaries"], "字典注册挂到 ctx.effect 上");
  assert.equal(plugin.t("hello", { name: "小明" }), "你好，小明");
  assert.equal(plugin.locale(), "zh");
  service.setActive("en");
  assert.equal(plugin.t("hello", { name: "Ada" }), "Hello, Ada");
  assert.equal(plugin.locale(), "en");
  assert.equal(service.namespaces.get("test.bridge").size, 2, "中英两份都注册了");
});

test("createPluginLocale：ctx.effect 的注销函数会移除字典", () => {
  const service = createLocaleService("zh");
  let dispose;
  const plugin = createPluginLocale("test.dispose", dictionaries);
  plugin.attach({
    get: () => service,
    effect: (run) => {
      dispose = run();
      return dispose;
    },
  });
  assert.equal(service.namespaces.get("test.dispose").size, 2);
  dispose();
  assert.equal(service.namespaces.get("test.dispose").size, 0);
});

test("createPluginLocale：服务缺席时 attach 不抛错，之后也不会重复注册", () => {
  const plugin = createPluginLocale("test.late", dictionaries);
  plugin.attach({ get: () => undefined });
  plugin.attach({ get: () => "not a service" });
  assert.equal(
    plugin.t("kit.spark.empty"),
    detectLocale() === "zh" ? "还没有样本" : "No samples yet",
  );
});

test("createPluginLocale.use：强制兜底语言；已绑服务时服务优先", () => {
  const standalone = createPluginLocale("test.use", dictionaries);
  standalone.use("zh");
  assert.equal(standalone.t("hello", { name: "小明" }), "你好，小明");
  standalone.use("en");
  assert.equal(standalone.t("hello", { name: "Ada" }), "Hello, Ada");
  assert.equal(standalone.locale(), "en");

  const service = createLocaleService("zh");
  const bound = createPluginLocale("test.use.bound", dictionaries);
  bound.attach({ get: () => service, effect: (run) => run() });
  bound.use("en");
  assert.equal(bound.t("hello", { name: "小明" }), "你好，小明", "服务已绑定时不改服务语言");
  assert.equal(bound.locale(), "zh");
});
