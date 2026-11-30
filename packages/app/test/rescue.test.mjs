/**
 * 抢救面板的阶段判定：VM 没起来时没有终端（命令没有地方跑），只留导出与清除。
 *
 * DOM 绑定在 `installRescuePanel()` 里，模块顶层不碰 `document`，所以这里能直接跑在 Node 上。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { rescueStage } from "../src/rescue/stage.ts";

test("a running VM gets the terminal", () => {
  const stage = rescueStage(true);
  assert.equal(stage.terminal, true);
  assert.match(stage.summary, /终端/u);
  assert.match(stage.summary, /guest/u);
});

test("a failed VM keeps export and clear but drops the terminal", () => {
  const stage = rescueStage(false);
  assert.equal(stage.terminal, false);
  assert.match(stage.summary, /导出/u);
  assert.match(stage.summary, /清除/u);
  assert.match(stage.summary, /终端不可用/u);
});
