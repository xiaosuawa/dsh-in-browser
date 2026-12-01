/**
 * 插件侧 i18n 原语：字典、翻译函数、语言探测，以及与 DSH `locale` 服务对接的桥。
 *
 * 为什么不用 React context 传 `t`：本仓库三个插件的组件树都很大，逐个透传 `t` 只会把
 * 每个组件签名都改写一遍；而 `locale` 服务的 `bind()` 返回值本身是"每次调用时读当前
 * 语言"的稳定引用，所以插件可以在**模块级**持有一个翻译入口，组件直接调用即可。
 * 语言切换时的刷新由 DSH 的 slot 重渲染负责（renderer 在每个 outlet 上订阅 locale
 * revision，任何一次语言切换都会重渲染整棵子树）。
 *
 * 字典约定：
 *   - `zh` 是键集来源（先写中文，英文镜像它的键）；
 *   - `en` 是兜底（DSH 的 locale 服务对未知语言同样落到英文）；
 *   - 模板里的 `{name}` 由调用方用 `params` 填，未提供的占位原样保留。
 */

/** 界面语言 id（BCP 47 风格；与 DSH `locale` 服务同一套标签）。 */
export type LocaleId = string;

/** 一份语言的字典：扁平键 → 模板字符串。 */
export type Dictionary = Readonly<Record<string, string>>;

/** 一组语言的字典：`zh` 是键集来源，`en` 是兜底，其余语言可选。 */
export interface Dictionaries {
  readonly zh: Dictionary;
  readonly en: Dictionary;
  readonly [locale: string]: Dictionary;
}

/** 翻译函数：`{name}` 占位由 `params` 填充；缺失的键原样返回键名。 */
export type Translate = (key: string, params?: Record<string, unknown>) => string;

/** 兜底语言：DSH 对未知语言也落到它，这里保持一致。 */
export const FALLBACK_LOCALE: LocaleId = "en";

/** 取 BCP 47 标签的主语言子标签（`zh-CN` → `zh`、`EN` → `en`）。 */
export function primaryLocale(locale: LocaleId): LocaleId {
  const primary = locale.trim().toLowerCase().split(/[-_]/u)[0];
  return primary === undefined || primary === "" ? FALLBACK_LOCALE : primary;
}

/** 当前环境的语言候选（`navigator.languages`，再补 `navigator.language`）。 */
function navigatorLanguages(): readonly string[] {
  const navigator = (globalThis as { navigator?: { languages?: unknown; language?: unknown } })
    .navigator;
  if (navigator === undefined) return [];
  const languages = Array.isArray(navigator.languages)
    ? navigator.languages.filter((value): value is string => typeof value === "string")
    : [];
  const single = typeof navigator.language === "string" ? [navigator.language] : [];
  return [...languages, ...single];
}

/**
 * 探测界面语言：取第一个语言标签的主子标签，探不到时英文。
 * @param languages 覆盖 `navigator` 的语言列表（测试或原生壳注入）。
 * @returns 主语言子标签（`zh`/`en`/…）。
 */
export function detectLocale(languages?: readonly string[]): LocaleId {
  for (const tag of languages ?? navigatorLanguages()) {
    const primary = primaryLocale(tag);
    if (primary !== "") return primary;
  }
  return FALLBACK_LOCALE;
}

/**
 * 字典查找链：当前语言 → 英文兜底（只保留字典里真的存在的语言）。
 * @param dictionaries 候选字典。
 * @param locale 当前语言。
 * @returns 去重后的查找链。
 */
function dictionaryChain(dictionaries: Dictionaries, locale: LocaleId): readonly LocaleId[] {
  const chain: LocaleId[] = [];
  for (const candidate of [primaryLocale(locale), FALLBACK_LOCALE, "zh"]) {
    if (!(candidate in dictionaries) || chain.includes(candidate)) continue;
    chain.push(candidate);
  }
  return chain;
}

/**
 * 按语言链构造翻译函数：命中即返回，`{name}` 用 `params` 填充。
 * @param dictionaries 字典组。
 * @param locale 当前语言。
 * @returns 翻译函数（纯函数，不读全局状态）。
 */
export function createTranslator(dictionaries: Dictionaries, locale: LocaleId): Translate {
  const chain = dictionaryChain(dictionaries, locale);
  return (key, params) => {
    let template: string | undefined;
    for (const candidate of chain) {
      const hit = dictionaries[candidate]?.[key];
      if (hit !== undefined) {
        template = hit;
        break;
      }
    }
    if (template === undefined) return key;
    if (params === undefined) return template;
    return template.replace(/\{(\w+)\}/gu, (match, name: string) =>
      name in params ? String(params[name]) : match,
    );
  };
}

/** `Intl` 用的语言标签：`zh` 是 `zh-CN`，其余原样（`toLocale*` 自己按区域回退）。 */
export function localeTag(locale: LocaleId): string {
  const primary = primaryLocale(locale);
  return primary === "zh" ? "zh-CN" : primary;
}

/** 本插件（plugin-kit）自己那份文案：控件默认值，插件可以覆盖。 */
export const KIT_ZH: Dictionary = {
  "kit.tabs.panel": "面板",
  "kit.spark.empty": "还没有样本",
  "kit.uptime.days": "{days} 天 {hours} 小时",
  "kit.uptime.hours": "{hours} 小时 {minutes} 分",
  "kit.uptime.minutes": "{minutes} 分 {seconds} 秒",
  "kit.uptime.seconds": "{seconds} 秒",
  "kit.duration.milliseconds": "{value} 毫秒",
  "kit.duration.seconds": "{value} 秒",
  "kit.duration.secondsTenths": "{value} 秒",
};

/** `KIT_ZH` 的英文镜像（键必须一一对应）。 */
export const KIT_EN: Dictionary = {
  "kit.tabs.panel": "Panels",
  "kit.spark.empty": "No samples yet",
  "kit.uptime.days": "{days}d {hours}h",
  "kit.uptime.hours": "{hours}h {minutes}m",
  "kit.uptime.minutes": "{minutes}m {seconds}s",
  "kit.uptime.seconds": "{seconds}s",
  "kit.duration.milliseconds": "{value} ms",
  "kit.duration.seconds": "{value} s",
  "kit.duration.secondsTenths": "{value} s",
};

/** 控件的默认文案：没有插件字典可查时按浏览器语言回退。 */
const kitTranslator = createTranslator({ zh: KIT_ZH, en: KIT_EN }, detectLocale());

/**
 * 读 plugin-kit 自己的默认文案（控件未显式传文案时使用）。
 * @param key `kit.*` 键。
 * @param params `{name}` 占位值。
 * @returns 当前语言下的文案。
 */
export function kitText(key: string, params?: Record<string, unknown>): string {
  return kitTranslator(key, params);
}

// 插件侧语言桥：一个插件一个实例，模块级持有"当前翻译函数"。

/** DSH `locale` 服务里本模块用到的面（服务实现在 `@deepseek-ai/dsh-client-locale`）。 */
export interface LocaleServiceLike {
  /** 注册一份字典；返回幂等的注销函数。 */
  register(namespace: string, locale: LocaleId, dictionary: Dictionary): () => void;
  /** 绑定一个命名空间，得到"调用时读当前语言"的翻译函数。 */
  bind(namespace: string): Translate;
  /** 当前语言快照（服务缺席时本模块自己探测）。 */
  getSnapshot?(): { readonly active: LocaleId };
}

/** `apply(ctx)` 里能用到的宿主面：`get` 读服务、`effect` 挂注销、`on` 听 cordis 事件。 */
export interface LocaleHostContext {
  get?(name: string): unknown;
  effect?(run: () => unknown, label?: string): unknown;
  /**
   * cordis 的事件订阅（`internal/service` 是服务上线的信号）。
   *
   * 插件在 `apply` 里拿到的 ctx 一定有它；单测里的假 ctx 可以没有。
   */
  on?(event: string, listener: (...args: unknown[]) => void): unknown;
}

/** 一个插件的语言入口。 */
export interface PluginLocale {
  /** 组件与纯函数直接调用的翻译入口（语言切换后随重渲染刷新文案）。 */
  readonly t: Translate;
  /** 当前界面语言 id（给 `toLocale*` 这类格式化用）。 */
  readonly locale: () => LocaleId;
  /**
   * 接线：有 `locale` 服务就注册字典并绑定，没有就保留浏览器语言兜底。
   *
   * 幂等。`apply` 里调用一次即可；服务比插件晚就绪时，后续的 `t()` 会再试一次。
   */
  readonly attach: (ctx: LocaleHostContext) => void;
  /**
   * 强制"没有 locale 服务时"用的语言（页面壳这类自有语言偏好的宿主调用）。
   *
   * 已绑定服务时不影响服务（DSH 的语言选择优先）；未绑定时替换兜底翻译函数。
   * @param locale 语言 id（主语言子标签即可）。
   */
  readonly use: (locale: LocaleId) => void;
}

/** 判断宿主给的值是不是 DSH 的 `locale` 服务（缺方法就不是）。 */
function isLocaleService(value: unknown): value is LocaleServiceLike {
  if (value === null || typeof value !== "object") return false;
  const candidate = value as Partial<LocaleServiceLike>;
  return typeof candidate.register === "function" && typeof candidate.bind === "function";
}

/**
 * 建一个插件的语言入口：字典在这里注册，翻译函数在模块级持有。
 *
 * 为什么是模块级而不是 React context：见文件头。插件的 `apply` 只调用一次 `attach`，
 * 之后所有组件、纯函数、注册选项里的文案都走同一个 `t`。
 *
 * 接线为什么有三条路（缺一条就会"语言设置没接上"）：
 *   1. `apply` 里 `ctx.inject(["locale"], …)`：服务已就绪或被替换时触发（首选）；
 *   2. `apply` 里 `ctx.on("internal/service", …)`：服务**晚于**插件上线时触发；
 *   3. `t()` 首次调用时再探一次：前两条都没赶上（例如裁剪过的 ctx 没有 `on`/`inject`，
 *      或服务在首帧之后才上线）时的兜底。
 * 三条都调用同一个幂等的 `attach`，谁先到算谁的。
 * @param namespace 字典命名空间（每个插件一个，避免与他人撞车）。
 * @param dictionaries 该插件的字典组（`zh` 为键集来源、`en` 为兜底）。
 * @returns 该插件的语言入口。
 */
export function createPluginLocale(namespace: string, dictionaries: Dictionaries): PluginLocale {
  let service: LocaleServiceLike | null = null;
  let host: LocaleHostContext | null = null;
  let boundCtx: LocaleHostContext | null = null;
  let fallbackLocale = detectLocale();
  let current: Translate = createTranslator(dictionaries, fallbackLocale);

  /**
   * 幂等接线：同一个 ctx + 同一个服务实例只注册一次。
   *
   * cordis 的 `ctx.inject(["locale"], …)` 在服务被替换时会先卸载旧 fiber 再重跑，
   * 那时 ctx 变了、旧注册已被注销，所以重新注册是正确行为。
   */
  const attach = (ctx: LocaleHostContext): void => {
    host = ctx;
    const candidate = typeof ctx.get === "function" ? ctx.get("locale") : undefined;
    if (!isLocaleService(candidate)) return;
    if (boundCtx === ctx && service === candidate) return;
    service = candidate;
    const register = (): (() => void) => {
      const disposers = Object.entries(dictionaries).map(([locale, dictionary]) =>
        candidate.register(namespace, locale, dictionary),
      );
      return () => {
        for (const dispose of disposers) dispose();
      };
    };
    // 字典是插件自己的资源：随 fiber 卸载一起注销（HMR 卸载后能重新注册）。
    if (typeof ctx.effect === "function") ctx.effect(register, `${namespace}: dictionaries`);
    else register();
    const bound = candidate.bind(namespace);
    current = (key, params) => bound(key, params);
    boundCtx = ctx;
  };

  /** 服务可能比插件晚就绪：`t()` 里顺手补一次（已接线时只是一次判空）。 */
  const ensure = (): void => {
    if (service === null && host !== null) attach(host);
  };

  return {
    t: (key, params) => {
      ensure();
      return current(key, params);
    },
    locale: () => service?.getSnapshot?.().active ?? fallbackLocale,
    attach: (ctx) => {
      attach(ctx);
      // 服务晚于插件上线：cordis 提供 `internal/service` 事件，收到就补接线。
      if (typeof ctx.on === "function" && typeof ctx.effect === "function") {
        ctx.effect(
          () =>
            ctx.on?.("internal/service", (name) => {
              if (name === "locale") attach(ctx);
            }),
          `${namespace}: locale service`,
        );
      }
    },
    use: (locale) => {
      fallbackLocale = locale;
      if (service === null) current = createTranslator(dictionaries, locale);
    },
  };
}
