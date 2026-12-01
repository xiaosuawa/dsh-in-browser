/**
 * 抢救面板的阶段判定：内核没起来时没有终端（命令没有地方跑），只留导出与清除。
 *
 * 判据是"内核还活着"（`failed.vmRunning`），不是"整机就绪"：挂盘 / capd / DSH 阶段的失败
 * 不拆 VM，那正是最需要终端去排障的时候。
 *
 * DOM 绑定在 `installRescuePanel()` 里，模块顶层不碰 `document`，所以这里能直接跑在 Node 上。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { rescueStage } from "../src/rescue/stage.ts";

test("a running VM gets the terminal", () => {
  const stage = rescueStage(true);
  assert.equal(stage.terminal, true);
  assert.match(stage.summary, /VM 正在运行/u);
  assert.match(stage.summary, /打开终端/u);
});

test("a failed VM keeps export and clear but drops the terminal", () => {
  const stage = rescueStage(false);
  assert.equal(stage.terminal, false);
  assert.match(stage.summary, /导出/u);
  assert.match(stage.summary, /清除数据/u);
  assert.match(stage.summary, /终端不可用/u);
});
