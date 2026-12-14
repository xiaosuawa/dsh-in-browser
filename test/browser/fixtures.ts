/**
 * 浏览器端到端套件的夹具。
 *
 * 一个 worker 只起一次真浏览器、一份全新数据盘（IndexedDB 随 context 走），整套用例
 * 共用这一次冷启动：unkernel 起 VM + DSH 冷启动是分钟级，逐条用例重启既慢又会互相抢
 * Web Lock。需要"重启后仍然可用"的用例（profile patch 修复）走 `session.restart()`，
 * 数据盘保留。
 */
import {
  test as base,
  type Browser,
  type BrowserContext,
  type BrowserType,
  type Page,
} from "@playwright/test";

import { BASE_URL } from "./env.ts";

/**
 * 页面启动配置：4 GiB 数据盘（内核模板下限）、2 核、2 GiB 内存。
 * 网络刻意关掉 —— 套件验证的是启动链路，不需要 wisp；要测外网时单独开一台。
 */
const PAGE_CONFIG = {
  dataDiskSizeMiB: 4096,
  cpus: 2,
  memoryMiB: 2048,
  network: { mode: "off", servers: [], routes: {} },
} as const;

/** 页面 console 的一条记录（页面与各 Worker 的都收，失败时整段附到报告里）。 */
export type ConsoleLine = string;

/** DSH 进程的一条日志（页面把 `dshweb-dsh-log` 帧同时打进 console 与这个数组）。 */
export interface DshLogEntry {
  readonly stream: string;
  readonly level: string;
  readonly text: string;
}

/** `__dshwebControl("status")` 里套件关心的那部分（页面类型是完整的 MachineStatus）。 */
export interface MachineStatus {
  readonly phase: "boot" | "live" | "failed";
  readonly failure: string | null;
  readonly vm: { readonly state: string; readonly ready: boolean };
  readonly dsh: {
    readonly state: string;
    readonly port: number | null;
    readonly pid: number | null;
    readonly failure: string | null;
  };
  readonly page: {
    readonly crossOriginIsolated: boolean;
    readonly serviceWorker: boolean;
    readonly debug: boolean;
  };
  readonly boot: { readonly currentPhase: string | null; readonly liveMs: number | null };
  readonly dataDisk: {
    readonly mode: "persistent" | "snapshot" | null;
    readonly persistent: boolean;
    readonly sizeMiB: number;
    /** `opfs`（默认）或 `idb`（快照模式 / 环境不支持）；机器没起来时 null。 */
    readonly backend: "idb" | "opfs" | null;
    readonly notice: string | null;
  };
}

/** 一条 guest 命令的结果（`vm.exec` 的原样返回）。 */
export interface ExecResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number | null;
  readonly error?: string;
}

/** 套件里的"一台机器"：一个活着的页面 + 数据盘，以及页面控制面的薄包装。 */
export interface Session {
  readonly page: Page;
  readonly context: BrowserContext;
  /** 页面与 Worker 的 console（含 `[dsh]` 前缀的 DSH 输出），按到达顺序。 */
  readonly logs: ConsoleLine[];
  /** 未捕获异常（`pageerror`）；启动成功的套件里它必须是空的。 */
  readonly errors: string[];
  /**
   * DSH iframe（`/proxy/<port>/`）自己发出的请求：总数与失败（HTTP ≥ 400 或网络错误）。
   */
  readonly frameAudit: { requests: number; failures: string[] };
  status(): Promise<MachineStatus>;
  control<T = unknown>(op: string, payload?: unknown): Promise<T>;
  exec(command: string): Promise<ExecResult>;
  dshLogs(): Promise<DshLogEntry[]>;
  readFile(path: string): Promise<string>;
  writeFile(path: string, text: string): Promise<void>;
  listDir(path: string): Promise<{ name: string; kind: string }[]>;
  /** `control("restart")`：保留数据盘重载页面（VM/DSH 都会重起）。 */
  restart(): Promise<void>;
  /** 点失败页的"重新启动"：和 `restart()` 同一条控制面路径，但走真实 UI。 */
  retryFromRescue(): Promise<void>;
  /** 等 `body.live`；进入 `failed` 时抛出页面给出的真实原因。 */
  waitLive(timeoutMs?: number): Promise<void>;
  /** 等 `body.failed`，返回失败页展示的原因（页面已经 live 时抛错）。 */
  waitFailed(timeoutMs?: number): Promise<string>;
  /**
   * 在失败页的抢救终端里跑一条命令，等它跑完并返回屏幕文本与退出码。
   *
   * 终端是 xterm（画在 canvas 上，DOM 里没有文字），所以"跑完"用页面暴露的
   * `__dshwebRescueText()` 判定：命令后面拼一个唯一的 echo 标记 + `$?`。
   */
  runRescueCommand(command: string): Promise<{ screen: string; code: number }>;
  /** 等 DSH 前端 iframe（`/proxy/<port>/`）出现并返回它。 */
  dshFrame(timeoutMs?: number): Promise<import("@playwright/test").Frame>;
  /**
   * 在 DSH iframe 里发一条真实请求（带浏览器的会话 cookie），返回状态 + 响应体。
   *
   * 用来验证"web 服务 + 会话认证 + RPC 网关"这条链真的通：静态 HTML 能出来不代表它活着。
   */
  dshRequest(
    path: string,
    init?: { method?: string; body?: string },
  ): Promise<{ status: number; contentType: string; body: string }>;
}

/** 冷启动预算：真 VM + DSH 冷启动在无头 Chromium 里是分钟级。 */
const BOOT_TIMEOUT_MS = 240_000;

/** 等页面进入 live（或 failed，此时抛出失败原因）。 */
export async function waitLive(page: Page, timeoutMs = BOOT_TIMEOUT_MS): Promise<void> {
  await page.waitForFunction(
    () => document.body.classList.contains("live") || document.body.classList.contains("failed"),
    undefined,
    { timeout: timeoutMs },
  );
  const failure = await page.evaluate(() => {
    if (!document.body.classList.contains("failed")) return "";
    return (
      document.getElementById("error")?.textContent ?? "page entered the failed state"
    ).trim();
  });
  if (failure !== "") throw new Error(`page failed to boot:\n${failure.slice(0, 8000)}`);
}

/** 等页面进入 failed 并返回展示的原因；已经 live 时立刻抛错（用例等错了状态）。 */
export async function waitFailed(page: Page, timeoutMs = 60_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const state = await page.evaluate(() => ({
      failed: document.body.classList.contains("failed"),
      live: document.body.classList.contains("live"),
      error: (document.getElementById("error")?.textContent ?? "").trim(),
    }));
    if (state.failed) return state.error;
    if (state.live) throw new Error("page is live; expected a boot failure");
    if (Date.now() > deadline) {
      throw new Error(`page did not reach the failed state in ${timeoutMs} ms`);
    }
    await page.waitForTimeout(250);
  }
}

/** 等主框架导航一次（`restart` 与失败页的"重新启动"都要等它）。 */
function waitForReload(page: Page): Promise<unknown> {
  return page.waitForEvent("framenavigated", {
    predicate: (frame) => frame === page.mainFrame(),
    timeout: 60_000,
  });
}

/** 把页面/Worker 的 console 接到一个数组上；返回的数组随页面生命周期增长。 */
function captureConsole(page: Page, logs: ConsoleLine[]): void {
  page.on("console", (message) => {
    logs.push(`[${message.type()}] ${message.text()}`);
  });
  page.on("worker", (worker) => {
    const name = worker.url().split("/").pop() ?? "worker";
    worker.on("console", (message) => {
      logs.push(`[${message.type()} ${name}] ${message.text()}`);
    });
  });
}

/** 打开页面并等到 live；失败时把已捕获的 console 一并抛出（诊断只看这一处就够）。 */
async function boot(page: Page, logs: ConsoleLine[]): Promise<void> {
  const startedAt = Date.now();
  // 这几行会出现在 reporter 输出里：冷启动是分钟级，卡住时要能分清卡在哪一步。
  console.log(`[e2e] opening ${BASE_URL}/`);
  await page.goto(`${BASE_URL}/`, { waitUntil: "domcontentloaded", timeout: 120_000 });
  console.log("[e2e] document loaded; waiting for body.live");
  try {
    await waitLive(page);
  } catch (error) {
    const tail = logs.slice(-200).join("\n");
    throw new Error(`${String(error)}\n\n--- console tail ---\n${tail}`);
  }
  console.log(`[e2e] live after ${((Date.now() - startedAt) / 1000).toFixed(1)} s`);
}

/**
 * 等 **VM 就绪**（`status.vm.ready`），不等 DSH。
 *
 * 平台面（VM、capd、exec、能力面 fs）在 DSH 起来之前就已经可用：DSH 只是跑在平台上的
 * 第一个应用。用它做的用例因此不受 DSH 冷启动（十几秒、还会抢 CPU）影响。
 */
export async function waitVm(page: Page, timeoutMs = 120_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const status = (await page.evaluate(
      () =>
        (globalThis as { __dshwebControl?: (op?: string) => Promise<unknown> }).__dshwebControl?.(
          "status",
        ) as Promise<MachineStatus> | undefined,
    )) as MachineStatus | undefined;
    if (status?.vm.ready === true) return;
    if (status?.phase === "failed") {
      throw new Error(`page failed to boot: ${(status.failure ?? "").slice(0, 4000)}`);
    }
    if (Date.now() > deadline) {
      throw new Error(`the VM was not ready in ${timeoutMs} ms`);
    }
    await page.waitForTimeout(100);
  }
}

/** 打开页面并等到 VM 就绪（不启动/等待 DSH），返回用掉的时间。 */
async function bootVm(page: Page, logs: ConsoleLine[]): Promise<void> {
  const startedAt = Date.now();
  // `app=none` = 平台模式：页面只启动机器，DSH 根本不会被拉起。
  await page.goto(`${BASE_URL}/?app=none`, { waitUntil: "domcontentloaded", timeout: 120_000 });
  try {
    await waitVm(page);
  } catch (error) {
    const tail = logs.slice(-200).join("\n");
    throw new Error(`${String(error)}\n\n--- console tail ---\n${tail}`);
  }
  console.log(`[e2e] vm ready after ${((Date.now() - startedAt) / 1000).toFixed(1)} s`);
}

/**
 * 起一个真浏览器 + 页面。
 *
 * `mode` 决定等到哪一步：`live` 是完整链路（VM + DSH），`vm` 只等 VM 就绪 ——
 * 平台面的用例（exec、能力面 fs、capd 数据面）不需要 DSH。
 */
async function launchSession(
  playwright: { readonly chromium: BrowserType },
  mode: "live" | "vm",
): Promise<{ session: Session; browser: Browser }> {
  const browser: Browser = await playwright.chromium.launch({
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  // 配置必须在页面脚本之前落进 localStorage（读配置发生在启动第一帧）。
  await context.addInitScript((config) => {
    localStorage.setItem("dshweb-config:v2", JSON.stringify(config));
  }, PAGE_CONFIG);
  const page = await context.newPage();
  const logs: ConsoleLine[] = [];
  const errors: string[] = [];
  captureConsole(page, logs);
  page.on("pageerror", (error) => {
    errors.push(error.message);
    logs.push(`[pageerror] ${error.message}`);
  });

  // DSH iframe 自己的请求（不是页面主框架的）：前端启动会拉十几个资源 + RPC 调用，
  // 有失败就说明它没正常起来。这比"console 里有没有 error"可靠得多。
  const frameAudit: { requests: number; failures: string[] } = { requests: 0, failures: [] };
  page.on("response", (response) => {
    const request = response.request();
    if (request.frame() === page.mainFrame()) return;
    frameAudit.requests += 1;
    if (response.status() >= 400) {
      const path = new URL(response.url()).pathname;
      frameAudit.failures.push(`${String(response.status())} ${request.method()} ${path}`);
    }
  });
  page.on("requestfailed", (request) => {
    if (request.frame() === page.mainFrame()) return;
    frameAudit.failures.push(
      `FAILED ${new URL(request.url()).pathname} ${request.failure()?.errorText ?? ""}`.trim(),
    );
  });

  const session: Session = {
    page,
    context,
    logs,
    errors,
    frameAudit,
    status: () =>
      page.evaluate(() => (globalThis as any).__dshwebControl("status") as MachineStatus),
    control: <T>(op: string, payload?: unknown) =>
      page.evaluate(([name, body]) => (globalThis as any).__dshwebControl(name, body) as T, [
        op,
        payload,
      ] as const),
    exec: (command: string) =>
      page.evaluate((text) => (globalThis as any).__dshweb.exec(text) as ExecResult, command),
    dshLogs: () =>
      page.evaluate(() => {
        const entries = (globalThis as any).__dshwebDshLogs as DshLogEntry[] | undefined;
        return entries === undefined ? [] : [...entries];
      }),
    readFile: (path: string) =>
      page.evaluate(async (target) => {
        // `fs.read` 返回 { path, stat, offset, data }：内容是 `data`，不是整个结果。
        const result = (await (globalThis as any).__dshwebControl("fs.read", {
          path: target,
        })) as { data: Uint8Array };
        return new TextDecoder().decode(result.data);
      }, path),
    writeFile: (path: string, text: string) =>
      page.evaluate(
        async ({ target, body }) => {
          await (globalThis as any).__dshwebControl("fs.write", {
            path: target,
            data: new TextEncoder().encode(body),
          });
        },
        { target: path, body: text },
      ),
    listDir: async (path: string) => {
      const listing = (await page.evaluate(
        (target) => (globalThis as any).__dshwebControl("fs.list", { path: target }),
        path,
      )) as { entries: { name: string; kind: string }[] };
      return listing.entries.map((entry) => ({ name: entry.name, kind: entry.kind }));
    },
    restart: async () => {
      const navigated = waitForReload(page);
      await page.evaluate(() => (globalThis as any).__dshwebControl("restart"));
      await navigated;
      await page.waitForLoadState("domcontentloaded", { timeout: 60_000 });
    },
    retryFromRescue: async () => {
      const navigated = waitForReload(page);
      await page.getByRole("button", { name: "重新启动" }).click();
      await navigated;
      await page.waitForLoadState("domcontentloaded", { timeout: 60_000 });
    },
    waitLive: (timeoutMs?: number) => waitLive(page, timeoutMs),
    waitFailed: (timeoutMs?: number) => waitFailed(page, timeoutMs),
    runRescueCommand: async (command: string) => {
      const marker = `__rescue_${Math.random().toString(36).slice(2, 8)}__`;
      // 终端在弹窗里：没开就先点"打开终端"（打开后才会有 xterm 与 PTY）。
      if (!(await page.locator("#rescue .boot__rescue-modal").isVisible())) {
        await page.getByRole("button", { name: "打开终端" }).click();
      }
      // xterm 的键盘输入走它自己的隐藏 textarea：先点一下拿到焦点，再按真实按键输入。
      await page.locator("#rescue .xterm").click();
      // 等 shell 的提示符出现再打字：终端容器一挂上就能点，但 guest 里的 shell 还要
      // 几十毫秒才起来，早打的字符会落在 pty 起来之前。
      await page.waitForFunction(
        () => {
          const text =
            (globalThis as { __dshwebRescueText?: () => string }).__dshwebRescueText?.() ?? "";
          return text.trim() !== "";
        },
        undefined,
        { timeout: 30_000 },
      );
      await page.keyboard.type(`${command}; echo ${marker}$?`, { delay: 15 });
      await page.keyboard.press("Enter");
      // 输入回显里是字面量 `$?`，只有真的执行完才会出现 `标记+数字`。
      await page.waitForFunction(
        (name) => {
          const text =
            (globalThis as { __dshwebRescueText?: () => string }).__dshwebRescueText?.() ?? "";
          return new RegExp(`${name}\\d`).test(text);
        },
        marker,
        { timeout: 60_000 },
      );
      const screen = (await page.evaluate(
        () => (globalThis as { __dshwebRescueText?: () => string }).__dshwebRescueText?.() ?? "",
      )) as string;
      const match = new RegExp(`${marker}(\\d+)`).exec(screen);
      return { screen, code: match === null ? Number.NaN : Number(match[1]) };
    },
    dshRequest: async (path: string, init) => {
      const frame = page.frames().find((candidate) => /\/proxy\/\d+\//u.test(candidate.url()));
      if (frame === undefined) throw new Error("the DSH iframe is not mounted yet");
      return frame.evaluate(
        async ({ target, options }) => {
          const headers: Record<string, string> = { accept: "application/json" };
          if (options.body !== undefined) headers["content-type"] = "application/json";
          const response = await fetch(target, {
            method: options.method ?? "GET",
            headers,
            ...(options.body === undefined ? {} : { body: options.body }),
          });
          return {
            status: response.status,
            contentType: response.headers.get("content-type") ?? "",
            body: await response.text(),
          };
        },
        {
          target: path,
          options: {
            method: init?.method ?? "GET",
            ...(init?.body === undefined ? {} : { body: init.body }),
          },
        },
      );
    },
    dshFrame: async (timeoutMs = BOOT_TIMEOUT_MS) => {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const frame = page.frames().find((candidate) => /\/proxy\/\d+\//u.test(candidate.url()));
        if (frame !== undefined) return frame;
        if (Date.now() > deadline) {
          throw new Error(
            `no DSH iframe; frames: ${page
              .frames()
              .map((f) => f.url())
              .join(", ")}`,
          );
        }
        await page.waitForTimeout(500);
      }
    },
  };

  await (mode === "live" ? boot(page, logs) : bootVm(page, logs));
  return { session, browser };
}

export const test = base.extend<{ vmSession: Session }, { session: Session }>({
  session: [
    async ({ playwright }, use) => {
      const launched = await launchSession(playwright, "live");
      try {
        await use(launched.session);
      } finally {
        await launched.browser.close();
      }
    },
    { scope: "worker" },
  ],
  /** 只等 VM：不依赖 DSH 的平台面用例用它（快、不受 DSH 冷启动影响）。 */
  vmSession: [
    async ({ playwright }, use) => {
      const launched = await launchSession(playwright, "vm");
      try {
        await use(launched.session);
      } finally {
        await launched.browser.close();
      }
    },
    // 按用例起停：平台面用例很少，不该让第二个 VM 在整个 worker 期间和主会话抢 CPU。
    { scope: "test" },
  ],
});

/**
 * 失败时把 console 尾部与截图挂到报告里：套件跑的是真 VM，失败现场只有这一份。
 */
test.afterEach(async ({ session }, testInfo) => {
  if (testInfo.status === testInfo.expectedStatus) return;
  // 夹具本身没起来时（冷启动就失败），`session` 不存在：那时的错误已经带 console 尾部，
  // 这里再抛只会盖住它。
  if (session === undefined) return;
  await testInfo.attach("console.log", {
    body: session.logs.slice(-400).join("\n"),
    contentType: "text/plain",
  });
  try {
    await testInfo.attach("screenshot", {
      body: await session.page.screenshot({ fullPage: false, timeout: 15_000 }),
      contentType: "image/png",
    });
  } catch {
    // 页面已经没了（浏览器崩溃/被关）：截图不是这条用例的必要产物。
  }
});

export { expect } from "@playwright/test";
