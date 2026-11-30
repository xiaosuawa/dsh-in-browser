/**
 * 启动失败页的抢救面板。
 *
 * 用真数据盘复现最常见的一类失败：profile 的 `cordis.patch.yml` 被写坏（空文件/映射），
 * DSH 在 boot 最外层就抛 `overlay ... must be a top-level YAML array`。此时 VM 是好的，
 * 所以面板给出交互式终端（真 PTY）—— 用户在终端里把文件改回来，再点"重新启动"就恢复。
 *
 * 这里刻意**不**做任何自动修复：坏文件怎么处理由用户决定，面板只给工具。
 */
import { expect, test } from "../fixtures.ts";

test.describe.configure({ mode: "serial" });

const PATCH_PATH = "/data/dshhome/profiles/web/cordis.patch.yml";

test("a broken profile patch leaves a usable rescue screen", async ({ session }) => {
  await session.writeFile(PATCH_PATH, "id: llm-deepseek\nconfig:\n  baseURL: http://127.0.0.1:1\n");
  await session.restart();

  const failure = await session.waitFailed();
  expect(failure).toContain("must be a top-level YAML array");

  // VM 在跑 → 终端（真 PTY）、导出、清除都在。
  await expect(session.page.locator("#rescue")).toBeVisible();
  await expect(session.page.locator("#rescue .boot__rescue-stage")).toContainText("VM 正在运行");
  await expect(session.page.getByRole("button", { name: "打开终端" })).toBeVisible();
  await expect(session.page.getByRole("button", { name: "导出数据盘" })).toBeEnabled();
  await expect(session.page.getByRole("button", { name: "清除数据盘" })).toBeEnabled();

  // 终端开在弹窗里（不跟错误日志抢滚动条）；关掉只是隐藏，shell 继续活着。
  await session.page.getByRole("button", { name: "打开终端" }).click();
  await expect(session.page.locator("#rescue .boot__rescue-modal .xterm")).toBeVisible();
  await session.page.getByRole("button", { name: "关闭终端" }).click();
  await expect(session.page.locator("#rescue .boot__rescue-modal")).toBeHidden();

  // 用户自己动手：在 guest 里把文件写回一个空数组。
  //
  // 只断言退出码与文件内容，不比对屏幕文本：终端是真实回显，`fit()` 引起的 SIGWINCH
  // 会让 shell 重画提示符，屏幕上的可见前缀可能被重画覆盖（输入本身没丢）。
  const { code } = await session.runRescueCommand(`echo '[]' > ${PATCH_PATH}`);
  expect(code).toBe(0);
  expect((await session.readFile(PATCH_PATH)).trim()).toBe("[]");

  // 重新启动 → 回到 live，文件就是用户写的那份（弹窗要关掉才能点到卡片上的按钮）。
  await session.page.getByRole("button", { name: "关闭终端" }).click();
  await session.retryFromRescue();
  await session.waitLive();
  expect((await session.readFile(PATCH_PATH)).trim()).toBe("[]");
});

test("the rescue terminal reports real errors and exit codes", async ({ session }) => {
  // 再弄坏一次，才有面板可点；这次只验证终端把真实错误与退出码交回来。
  await session.writeFile(PATCH_PATH, "");
  await session.restart();
  await session.waitFailed();

  const missing = await session.runRescueCommand("cat /data/dshhome/profiles/web/missing.yml");
  expect(missing.code).toBe(1);
  expect(missing.screen).toContain("No such file or directory");

  // 交互式 shell 的行编辑也是真的：↑ 取回上一条命令，再回车会重跑一次。
  const occurrences = missing.screen.split("No such file or directory").length - 1;
  await session.page.keyboard.press("ArrowUp");
  await session.page.keyboard.press("Enter");
  await expect
    .poll(
      async () =>
        (
          await session.page.evaluate(
            () =>
              (globalThis as { __dshwebRescueText?: () => string }).__dshwebRescueText?.() ?? "",
          )
        ).split("No such file or directory").length - 1,
    )
    .toBeGreaterThan(occurrences);
});
