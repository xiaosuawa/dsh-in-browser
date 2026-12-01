import React, { useEffect, useRef, useState, type ReactNode } from "react";
import {
  AddressInput,
  Banner,
  BASE_CSS,
  IconButton,
  IconChevronLeft,
  IconChevronRight,
  IconExternal,
  IconGlobe,
  IconRefresh,
} from "@dshweb/plugin-kit";
import {
  displayUrlForLocal,
  initialUrlFromParams,
  resolvePreviewAddress,
  type PreviewFailure,
  type PreviewTarget,
} from "./address.ts";
import { t } from "./i18n.ts";
import previewCss from "./styles.css";

export const STYLE_TEXT = `${BASE_CSS}\n${previewCss}`;

interface TabInfoLike {
  readonly tab: {
    readonly id: string;
    readonly navigation?: { readonly params?: unknown };
  };
}

export interface PreviewBodyProps {
  readonly useTabInfo?: () => TabInfoLike;
}

/**
 * 侧边栏预览面板：工具条（后退/前进/刷新/地址/前往/外部打开）+ iframe 或空态。
 * 用户只输入 URL，本机地址在 `address.ts` 里映射成同源 `/proxy/<port>`。
 */
export function PreviewBody(props: PreviewBodyProps): ReactNode {
  const tabInfo = props.useTabInfo?.();
  const initialUrl = initialUrlFromParams(tabInfo?.tab.navigation?.params);
  const initialHandled = useRef(false);

  const [target, setTarget] = useState<PreviewTarget | null>(null);
  const [history, setHistory] = useState<readonly PreviewTarget[]>([]);
  const [index, setIndex] = useState(-1);
  const [draft, setDraft] = useState("");
  const [failure, setFailure] = useState<PreviewFailure | null>(null);
  const [loading, setLoading] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [externalUnknown, setExternalUnknown] = useState(false);

  const hostRef = useRef<HTMLDivElement | null>(null);
  const frameRef = useRef<HTMLIFrameElement | null>(null);

  const navigate = (input: string): void => {
    const result = resolvePreviewAddress(input, window.location.origin);
    if (!result.ok) {
      setFailure(result.failure);
      return;
    }
    setFailure(null);
    setExternalUnknown(false);
    setTarget(result.target);
    setDraft(result.target.url);
    setLoading(true);
    setHistory((previous) => [...previous.slice(0, index + 1), result.target]);
    setIndex((previous) => previous + 1);
  };

  const go = (delta: number): void => {
    const next = index + delta;
    const entry = history[next];
    if (entry === undefined) return;
    setIndex(next);
    setTarget(entry);
    setDraft(entry.url);
    setFailure(null);
    setExternalUnknown(false);
    setLoading(true);
  };

  const reload = (): void => {
    if (target === null) return;
    setFailure(null);
    setLoading(true);
    setReloadKey((value) => value + 1);
  };

  const submit = (): void => {
    if (target !== null && draft.trim() === target.url) {
      reload();
      return;
    }
    navigate(draft);
  };

  const openExternal = (): void => {
    if (target === null) return;
    if (target.kind === "local") return;
    window.open(target.url, "_blank", "noopener,noreferrer");
  };

  useEffect(() => {
    if (initialHandled.current) return;
    initialHandled.current = true;
    if (initialUrl === undefined) return;
    setDraft(initialUrl);
    navigate(initialUrl);
    // 只在首次挂载消费一次 params；navigate 是本次渲染的闭包。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const host = hostRef.current;
    if (host === null || target === null) return;

    const frame = document.createElement("iframe");
    frame.className = "dshweb-preview__frame";
    frame.title = target.url;
    frame.setAttribute("data-dshweb-preview-frame", target.kind);
    frame.setAttribute("data-dshweb-preview-src", target.src);
    frame.referrerPolicy = "no-referrer";
    if (target.kind === "external") {
      // COEP: require-corp 页面里嵌跨源文档时，credentialless 能让没有 CORP 的站点
      // 也有机会加载；站点自己的 X-Frame-Options/CSP 仍然可能拒绝，失败由 onError 说真话。
      frame.setAttribute("credentialless", "");
    }

    const onLoad = (): void => {
      setLoading(false);
      if (target.kind !== "local") {
        setExternalUnknown(true);
        return;
      }
      try {
        const location = frame.contentWindow?.location;
        if (location === undefined || !location.pathname.startsWith("/proxy/")) return;
        const observed = displayUrlForLocal(
          target,
          location.pathname,
          location.search,
          location.hash,
        );
        setDraft(observed);
        setHistory((previous) => {
          const entry = previous[index];
          if (entry === undefined) return previous;
          const next = previous.slice();
          next[index] = { ...entry, url: observed };
          return next;
        });
      } catch {
        // 同源理论上可读；读不到就保持用户输入的地址，不猜。
        setExternalUnknown(true);
      }
    };

    const onError = (): void => {
      setLoading(false);
      setFailure({ key: "error.load" });
    };

    frame.addEventListener("load", onLoad);
    frame.addEventListener("error", onError);
    frame.src = target.src;
    host.replaceChildren(frame);
    frameRef.current = frame;

    return () => {
      frame.removeEventListener("load", onLoad);
      frame.removeEventListener("error", onError);
      frame.remove();
      if (frameRef.current === frame) frameRef.current = null;
    };
    // target 的 src 或 reloadKey 变化时重建 iframe；历史由本插件维护，不要碰 iframe 的
    // history：`history.back()` 会沿顶层联合 session history 把整个 DSHWeb 页导航走。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target?.src, reloadKey]);

  const canBack = index > 0;
  const canForward = index >= 0 && index < history.length - 1;
  const externalDisabled = target === null || target.kind === "local";

  return (
    <section className="dshweb-preview" data-dshweb-preview="" aria-label={t("pane.aria")}>
      <style data-plugin-css="@dshweb/preview/PreviewPane.module.css">{STYLE_TEXT}</style>
      <form
        className="dshweb-preview__toolbar"
        aria-label={t("toolbar.aria")}
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <IconButton
          label={t("toolbar.back")}
          dataAction="back"
          disabled={!canBack}
          onClick={() => go(-1)}
        >
          <IconChevronLeft />
        </IconButton>
        <IconButton
          label={t("toolbar.forward")}
          dataAction="forward"
          disabled={!canForward}
          onClick={() => go(1)}
        >
          <IconChevronRight />
        </IconButton>
        <IconButton
          label={t("toolbar.reload")}
          dataAction="reload"
          disabled={target === null}
          onClick={reload}
        >
          <IconRefresh />
        </IconButton>
        <AddressInput
          value={draft}
          placeholder={t("toolbar.addressPlaceholder")}
          ariaLabel={t("toolbar.addressAria")}
          goLabel={t("toolbar.go")}
          dataField="address"
          onChange={setDraft}
          onSubmit={submit}
        />
        <IconButton
          label={externalDisabled ? t("toolbar.externalLocal") : t("toolbar.external")}
          dataAction="external"
          disabled={externalDisabled}
          onClick={openExternal}
        >
          <IconExternal />
        </IconButton>
      </form>

      {failure === null ? null : <Banner kind="bad">{t(failure.key, failure.params)}</Banner>}

      <div className="dshweb-preview__content" aria-busy={loading}>
        <div ref={hostRef} className="dshweb-preview__host" aria-label={t("frame.contentAria")} />
        {target === null ? (
          <div className="dshweb-preview__placeholder" data-dshweb-preview-start="">
            <p className="dshweb-preview__start">{t("empty.start")}</p>
          </div>
        ) : null}
        {target !== null && loading ? (
          <div className="dshweb-preview__placeholder" data-dshweb-preview-loading="">
            <p className="dshweb-preview__start">{t("empty.loading")}</p>
          </div>
        ) : null}
      </div>

      {target?.kind === "external" && !loading && externalUnknown ? (
        <p className="dshweb-preview__limit">{t("limit.externalJump")}</p>
      ) : null}
    </section>
  );
}

/** 侧边栏 tab 标题：不显示端口/代理，避免把内部实现暴露给用户。 */
export function PreviewTitle(): ReactNode {
  return (
    <span className="dshweb-preview__tabTitle" data-dshweb-preview-title="">
      <IconGlobe />
      {t("tab.title")}
    </span>
  );
}
