/**
 * 数据盘维护客户端：一次操作一个 worker、请求/回执、超时、错误码透传。
 *
 * worker 本体（`data-disk-worker.ts`）依赖 OPFS 与 unkernel，没法在 Node 里跑；这里用假
 * worker 验证**契约**：谁在什么时候被 terminate、`sizeBytes` 是不是盘大小、`code` 有没有
 * 透传、超时会不会把 Promise 挂住。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { createDataDiskMaintenance } from "../src/data-disk-maintenance.ts";

class FakeWorker {
  constructor(handler) {
    this.handler = handler;
    this.listeners = new Map();
    this.sent = [];
    this.terminated = false;
  }

  addEventListener(type, listener) {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  postMessage(message, transfer) {
    this.sent.push({ message, transfer });
    this.handler?.(message, this);
  }

  terminate() {
    this.terminated = true;
  }

  reply(message) {
    for (const listener of this.listeners.get("message") ?? []) listener({ data: message });
  }

  fail(message) {
    for (const listener of this.listeners.get("error") ?? []) listener({ message });
  }
}

function setup(handler) {
  const workers = [];
  const maintenance = createDataDiskMaintenance({
    name: "dshweb-data",
    version: "v1",
    createWorker: () => {
      const worker = new FakeWorker(handler);
      workers.push(worker);
      return worker;
    },
  });
  return { maintenance, workers };
}

test("export：回执字节原样返回，worker 用完就 terminate", async () => {
  const { maintenance, workers } = setup((message, worker) => {
    const bytes = new Uint8Array([1, 2, 3]).buffer;
    worker.reply({ id: message.id, ok: true, bytes, sizeBytes: 3 });
  });
  const bytes = await maintenance.exportImage();
  assert.deepEqual([...bytes], [1, 2, 3]);
  assert.equal(workers.length, 1);
  assert.equal(workers[0].terminated, true);
  assert.equal(workers[0].sent[0].message.op, "export");
  assert.equal(workers[0].sent[0].message.name, "dshweb-data");
});

test("import：sizeBytes 是盘大小（不是镜像大小），且传的是独立副本", async () => {
  const { maintenance, workers } = setup((message, worker) => {
    worker.reply({ id: message.id, ok: true, blocks: 7, sizeBytes: message.sizeBytes });
  });
  const image = new Uint8Array([9, 9, 9, 9]);
  const result = await maintenance.importImage(image, 4 * 1024 * 1024);
  assert.deepEqual(result, { blocks: 7, sizeBytes: 4 * 1024 * 1024 });

  const sent = workers[0].sent[0];
  assert.equal(sent.message.sizeBytes, 4 * 1024 * 1024);
  assert.equal(sent.transfer.length, 1);
  assert.notEqual(sent.transfer[0], image.buffer, "必须复制：transfer 之后调用方的 buffer 就空了");
  assert.deepEqual([...new Uint8Array(sent.transfer[0])], [9, 9, 9, 9]);
});

test("失败回执：错误消息与 code 都透传（DiskInUseError 要能被认出来）", async () => {
  const { maintenance, workers } = setup((message, worker) => {
    worker.reply({
      id: message.id,
      ok: false,
      error: "the data disk is open elsewhere",
      code: "DiskInUseError",
    });
  });
  await assert.rejects(maintenance.exportImage(), (error) => {
    assert.equal(error.name, "DiskInUseError");
    assert.match(error.message, /open elsewhere/);
    return true;
  });
  assert.equal(workers[0].terminated, true);
});

test("worker 崩了：Promise 以真实错误 reject，不悬挂", async () => {
  const { maintenance } = setup((_message, worker) => {
    worker.fail("boom");
  });
  await assert.rejects(maintenance.exportImage(), /boom/);
});

test("超时：按时 reject，worker 也被 terminate", async () => {
  const workers = [];
  const maintenance = createDataDiskMaintenance({
    name: "dshweb-data",
    version: "v1",
    timeoutMs: 20,
    createWorker: () => {
      const worker = new FakeWorker(() => {
        // 故意不回执。
      });
      workers.push(worker);
      return worker;
    },
  });
  await assert.rejects(maintenance.reset(), /timed out/);
  assert.equal(workers[0].terminated, true);
});
