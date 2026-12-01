/**
 * 写者锁的启动清理：一次被打断的保存不应让之后的设置保存永久失败。
 *
 * 背景（回归的正是这条）：DSH 的原子写用 `<文件>.lock`（内容是持有者的 guest pid）串行化
 * 写者，正常路径由 `finally` 删除；页面刷新/停止若落在保存中间，锁会跟持久数据盘留到下一次
 * 启动。DSH 只在 `process.kill(pid, 0)` 给出 ESRCH 时接管，而本平台每次引导的 guest pid 几乎
 * 相同（引导顺序固定）：旧锁要么被当成"自己持的锁"，要么命中了复用了该 pid 的活进程 ——
 * 两种情况下 DSH 都永不接管，之后每次设置保存都要等满 2 s，再以
 * `atomic-write: timed out waiting for the writer lock at <path>` 失败并回滚。
 *
 * `prepareProfile` 在 DSH 起来之前删掉这些锁（数据盘只有一个写者，此刻它们不可能是活的）。
 * 用例故意把锁写成 **pid 1**（init 一定活着、且不是 DSH 自己）：DSH 的接管逻辑对它必然放弃，
 * 所以锁只能由启动清理删掉。
 *
 * 断言看**盘上的状态**：引导期日志量大，逐行断言日志会被合批器丢行干扰；逐路径的日志文案由
 * `packages/app/test/dsh-launcher.test.mjs` 的单测盯住。
 */
import { expect, test } from "../fixtures.ts";

const PROFILE_LOCK = "/data/dshhome/profiles/web/package.json.lock";
const CREDENTIALS_LOCK = "/data/dshhome/.credentials.yaml.lock";

test("启动时清掉上次被打断的写留下的锁", async ({ session }) => {
  await session.writeFile(PROFILE_LOCK, "1\n");
  await session.writeFile(CREDENTIALS_LOCK, "1\n");
  const planted = await session.exec(`ls -l ${PROFILE_LOCK} ${CREDENTIALS_LOCK}`);
  expect(planted.code).toBe(0);

  await session.restart();
  await session.waitLive();
  await session.page.waitForTimeout(1000);

  const after = await session.exec(
    `for f in ${PROFILE_LOCK} ${CREDENTIALS_LOCK}; do if [ -e "$f" ]; then echo "present $f"; else echo "absent $f"; fi; done`,
  );
  console.log("[writer-lock] after restart:\n" + after.stdout);
  expect(after.stdout).not.toContain("present");
  expect(after.stdout.trim().split("\n")).toHaveLength(2);

  // 页面侧留档（`__dshwebDshLogs`）与控制台捕获都搜一遍：只要有一处留下清理记录即可。
  const recorded = await session.page.evaluate(() => {
    const logs = (globalThis as { __dshwebDshLogs?: { text: string }[] }).__dshwebDshLogs ?? [];
    return logs.map((entry) => entry.text).filter((text) => text.includes("writer lock"));
  });
  const launcher = [
    ...new Set(
      [...session.logs, ...recorded].filter((line) => line.includes("removed a stale writer lock")),
    ),
  ];
  console.log("[writer-lock] launcher:", JSON.stringify(launcher, null, 1));
  expect(launcher.length).toBeGreaterThanOrEqual(1);
});
