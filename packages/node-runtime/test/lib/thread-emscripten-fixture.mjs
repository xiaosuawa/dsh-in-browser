/**
 * 模拟 Emscripten pthread worker 的启动顺序（sharp-wasm32 的 glue 就是这个形状）：
 * `parentPort.on("message", msg => globalThis.onmessage?.(…))` 先挂转发器，同一轮同步执行
 * 的**后面**才给 `self.onmessage` 赋值。
 *
 * 入口故意先等一拍（真环境里入口是约 9 MB 的 glue，加载/编译要上百毫秒），让宿主在监听
 * 挂上之前就把 pthread 引导消息发出来 —— 这正是靠"排队后补发"才能送达的窗口。
 */
import { parentPort } from "node:worker_threads";

import { createThreadRuntime } from "../../src/threads/runtime.ts";
import { ThreadExitSignal } from "../../src/threads/environment.ts";
import { createNodeMessagePort, nodeMessagePortEndpoint } from "../../src/threads/message-port.ts";

if (parentPort === null) throw new Error("thread-emscripten-fixture must run inside a worker");

const runtime = createThreadRuntime({
  endpoint: {
    postMessage: (message, transfer = []) => parentPort.postMessage(message, transfer),
    onMessage: (listener) => {
      parentPort.onmessage = (event) => listener(event.data, event.ports ?? []);
    },
    close: () => parentPort.close(),
  },
  wrapPort: (native) => createNodeMessagePort(nodeMessagePortEndpoint(native)),
  async main(context) {
    // 入口模块还没加载完（真环境里是 Emscripten glue 的编译与求值）。
    await new Promise((resolve) => setTimeout(resolve, 50));
    let handleMessage = null;
    // glue 第 1 步：先挂转发器，转发目标（globalThis.onmessage）此刻还不存在。
    context.parentPort.on("message", (value) => handleMessage?.({ data: value }));
    // glue 第 2 步：同一轮同步执行里才把真正的处理函数接上。
    handleMessage = (event) => {
      context.parentPort.postMessage({ got: event.data });
      if (event.data === "close") throw new ThreadExitSignal(0);
    };
  },
});

runtime.start();
