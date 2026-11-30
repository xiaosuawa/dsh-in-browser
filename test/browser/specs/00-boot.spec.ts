/**
 * 冷启动：页面壳 + VM + DSH 一条链走完，且没有未捕获异常。
 *
 * 这是套件的基线 —— 它失败时后面的用例都不用看。
 */
import { expect, test } from "../fixtures.ts";

test.describe.configure({ mode: "serial" });

test("boots to a live DSH with a running VM", async ({ session }) => {
  const status = await session.status();

  expect(status.phase).toBe("live");
  expect(status.failure).toBeNull();
  expect(status.vm.state).toBe("running");
  expect(status.dsh.state).toBe("ready");
  expect(status.dsh.port).toBeGreaterThan(0);
  // guest 里的真实 pid：DSH 是 kwcmd 起的一个真进程。
  expect(status.dsh.pid).toBeGreaterThan(0);

  // cross-origin isolation 是 unkernel 的硬要求；服务端头丢了这里会先炸。
  expect(status.page.crossOriginIsolated).toBe(true);

  const classes = await session.page.evaluate(() => [...document.body.classList]);
  expect(classes).toContain("live");
  expect(classes).not.toContain("failed");
});

test("boots without uncaught page errors", async ({ session }) => {
  expect(session.errors).toEqual([]);
  // 线程里的 process.exit 曾以 "Uncaught (in promise) Error: process.exit(...)" 的形式漏到
  // 控制台；这条断言防止它悄悄回来。
  const leaked = session.logs.filter((line) => /Uncaught .*process\.exit\(/u.test(line));
  expect(leaked).toEqual([]);
});
