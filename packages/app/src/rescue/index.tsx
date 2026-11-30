/**
 * 抢救面板的入口（**懒加载分包**）。
 *
 * `main.ts` 只在启动失败时 `import("./rescue/index.tsx")`，所以 React、xterm 与它们的
 * 样式都不在首屏 bundle 里：正常启动的用户一个字节都不下载。
 *
 * 挂载点就是 `index.html` 里的 `#rescue`（默认 `hidden`）。`show()` 可以重复调用：
 * 每次都会重新判定阶段（VM 可能已经停了）。
 */
import { createRoot } from "react-dom/client";

import "@xterm/xterm/css/xterm.css";
import "./rescue.css";

import { RescuePanel, type RescueHost } from "./panel.tsx";

export type { RescueHost } from "./panel.tsx";

export interface RescuePanelHandle {
  /** 显示面板（幂等；重复调用会重新判定阶段）。 */
  show(): void;
}

export function mountRescue(host: RescueHost): RescuePanelHandle {
  const section = document.getElementById("rescue");
  if (!(section instanceof HTMLElement)) {
    // index.html 被改坏/页面被嵌进别的文档：没有面板比整页崩掉好。
    return { show: () => {} };
  }
  const root = createRoot(section);
  let revision = 0;
  const render = (): void => {
    root.render(<RescuePanel host={host} revision={revision} />);
  };
  render();
  return {
    show: () => {
      section.hidden = false;
      revision += 1;
      render();
    },
  };
}
