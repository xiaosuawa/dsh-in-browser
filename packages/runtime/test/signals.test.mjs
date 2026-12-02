/**
 * guest 信号编号 → Node 语义的信号名。
 *
 * unkernel 的 `PtyEnd` 给的是编号（`{ type: "signal", signal: 15 }`），而
 * `ChildProcess.signalCode` / `'exit'` 事件必须是 `'SIGTERM'` 这种名字：调用方（execa、
 * human-signals 等）会直接拿它查表，数字字符串会变成 `undefined.description`。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { SIGNAL_NAMES, signalNameOf } from "../src/signals.ts";

test("编号映射成名字", () => {
  assert.equal(signalNameOf(1), "SIGHUP");
  assert.equal(signalNameOf(9), "SIGKILL");
  assert.equal(signalNameOf(15), "SIGTERM");
  assert.equal(signalNameOf(31), "SIGSYS");
  assert.equal(Object.keys(SIGNAL_NAMES).length, 31);
});

test("字符串写法也归一（不把数字字符串原样交出去）", () => {
  assert.equal(signalNameOf("15"), "SIGTERM");
  assert.equal(signalNameOf("9"), "SIGKILL");
  assert.equal(signalNameOf("TERM"), "SIGTERM");
  assert.equal(signalNameOf("SIGINT"), "SIGINT");
  assert.equal(signalNameOf(" sigquit "), "SIGQUIT");
});

test("表外的编号保留 SIG<n>，不退化成裸数字字符串", () => {
  assert.equal(signalNameOf(64), "SIG64");
  assert.match(signalNameOf(64), /^SIG\d+$/u);
});
