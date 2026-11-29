// host-task 的三个调度原语在源码注释里写死了"失败不断链、溢出丢最旧、不静默丢日志"，
// 这些不变量只能靠测试钉住（host-worker 的每个 lane 都依赖它们）。
import assert from "node:assert/strict";
import test from "node:test";

import {
  createLogBatcher,
  createSerialQueue,
  hostTaskStats,
  measureTask,
} from "../src/host-task.ts";

/** 让出事件循环，等 promise 链上的记账（microtask）走完。 */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** 忙等一段真实时间（`performance.now` 是真实的，不用假时钟骗自己）。 */
const busyWait = (ms) => {
  const deadline = performance.now() + ms;
  while (performance.now() < deadline) {
    // 空转
  }
};

test("measureTask 原样返回结果并记账", () => {
  const before = hostTaskStats();
  const value = measureTask("test:return", () => 42);
  const after = hostTaskStats();
  assert.equal(value, 42);
  assert.equal(after.count - before.count, 1);
});

test("measureTask 抛错时原样抛出，仍然记账", () => {
  const before = hostTaskStats();
  const boom = new Error("boom");
  assert.throws(
    () =>
      measureTask("test:throw", () => {
        throw boom;
      }),
    (error) => error === boom,
  );
  assert.equal(hostTaskStats().count - before.count, 1);
});

test("measureTask 把超过 50 ms 的任务记进慢任务列表并告警", () => {
  const before = hostTaskStats();
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => {
    warnings.push(args.join(" "));
  };
  try {
    measureTask("test:slow", () => busyWait(55));
  } finally {
    console.warn = originalWarn;
  }
  const after = hostTaskStats();
  assert.equal(after.overBudget - before.overBudget, 1);
  assert.equal(after.slow.at(-1).label, "test:slow");
  assert.ok(after.slow.at(-1).ms >= 50);
  assert.ok(after.maxMs >= 50);
  assert.equal(after.maxLabel, "test:slow");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /sync task "test:slow" took/);
});

test("measureTask 的慢任务列表有界：超出丢最旧的", () => {
  for (let index = 0; index < 55; index += 1) {
    measureTask(`test:bounded-${index}`, () => busyWait(6));
  }
  const stats = hostTaskStats();
  assert.equal(stats.slow.length, 50);
  // 前面已有慢任务，55 条新记录会把最旧的 5 条全部挤掉。
  assert.equal(stats.slow[0].label, "test:bounded-5");
  assert.equal(stats.slow.at(-1).label, "test:bounded-54");
});

test("createSerialQueue 严格串行，保持入队顺序", async () => {
  const queue = createSerialQueue("test-serial");
  const events = [];
  let running = 0;
  let maxRunning = 0;
  const task = (name, delay) => async () => {
    running += 1;
    maxRunning = Math.max(maxRunning, running);
    events.push(`start:${name}`);
    await new Promise((resolve) => setTimeout(resolve, delay));
    events.push(`end:${name}`);
    running -= 1;
    return name;
  };
  const first = queue.run("a", task("a", 5));
  const second = queue.run("b", task("b", 0));
  assert.equal(queue.stats.pending, 2);
  assert.deepEqual(await Promise.all([first, second]), ["a", "b"]);
  await settle();
  assert.equal(maxRunning, 1);
  assert.deepEqual(events, ["start:a", "end:a", "start:b", "end:b"]);
  assert.equal(queue.stats.pending, 0);
  assert.equal(queue.stats.completed, 2);
  assert.equal(queue.stats.failed, 0);
  assert.ok(queue.stats.maxWaitMs >= queue.stats.lastWaitMs);
});

test("createSerialQueue 前一个任务失败不会卡住后续任务", async () => {
  const queue = createSerialQueue("test-failure");
  const boom = new Error("task-failed");
  const failed = queue.run("bad", () => {
    throw boom;
  });
  const ok = queue.run("good", async () => "ok");
  await assert.rejects(failed, (error) => error === boom);
  assert.equal(await ok, "ok");
  await settle();
  assert.equal(queue.stats.completed, 1);
  assert.equal(queue.stats.failed, 1);
  assert.equal(queue.stats.pending, 0);
});

test("createSerialQueue 的原样返回同步值与异步值", async () => {
  const queue = createSerialQueue("test-values");
  assert.equal(await queue.run("sync", () => 7), 7);
  assert.equal(await queue.run("async", async () => 8), 8);
});

test("createLogBatcher 达到 batchLimit 立即同步发出", () => {
  const sent = [];
  const batcher = createLogBatcher({
    send: (entry) => sent.push(entry),
    batchLimit: 2,
  });
  batcher.enqueue("a");
  assert.deepEqual(sent, []);
  assert.equal(batcher.pending, 1);
  batcher.enqueue("b");
  assert.deepEqual(sent, ["a", "b"]);
  assert.equal(batcher.pending, 0);
  assert.equal(batcher.stats.batches, 1);
  assert.equal(batcher.stats.sent, 2);
  // 空队列的 flush 是幂等的，不产生新批次。
  batcher.flush("test");
  assert.equal(batcher.stats.batches, 1);
});

test("createLogBatcher 在下一个 tick 发出不足一批的日志", async () => {
  const sent = [];
  const batcher = createLogBatcher({
    send: (entry) => sent.push(entry),
    batchLimit: 10,
  });
  batcher.enqueue("x");
  batcher.enqueue("y");
  assert.deepEqual(sent, []);
  await settle();
  assert.deepEqual(sent, ["x", "y"]);
  assert.equal(batcher.stats.batches, 1);
  assert.equal(batcher.stats.sent, 2);
});

test("createLogBatcher 发送失败记入 dropped 并补一条有界摘要", () => {
  const sent = [];
  const errors = [];
  let failOnce = true;
  const batcher = createLogBatcher({
    send: (entry) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("send failed");
      }
      sent.push(entry);
    },
    summary: (dropped) => `dropped:${dropped}`,
    onError: (error) => errors.push(error),
  });
  batcher.enqueue("entry-1");
  batcher.flush("test");
  assert.equal(errors.length, 1);
  assert.match(String(errors[0]), /send failed/);
  // 摘要本身也走 send，成功后 dropped 归零（摘要不计入 sent）。
  assert.deepEqual(sent, ["dropped:1"]);
  assert.equal(batcher.stats.dropped, 0);
  assert.equal(batcher.stats.sent, 0);
  assert.equal(batcher.pending, 0);
});
