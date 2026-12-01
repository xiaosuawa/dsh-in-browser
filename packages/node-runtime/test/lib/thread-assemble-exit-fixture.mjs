/**
 * 线程里的 `process.exit()`：只结束**线程**（抛 ThreadExitSignal），不能是子进程那条
 * `ERR_PROCESS_EXIT` 哨兵 —— 线程入口只认前者的退出码，后者会被当成崩溃。
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parentPort } from "node:worker_threads";

import { assembleThreadRuntime } from "../../src/runtime/assemble.ts";
import { ThreadExitSignal } from "../../src/threads/environment.ts";
import { createHostTransport } from "./host-transport.ts";

const vendor = join(import.meta.dirname, "..", "..", "vendor");
const index = JSON.parse(readFileSync(join(vendor, "index.json"), "utf8"));
const bytes = new Uint8Array(readFileSync(join(vendor, "node-lib.bundle")));

const dir = mkdtempSync(join(tmpdir(), "dshweb-thread-exit-"));
const script = join(dir, "exit.cjs");
writeFileSync(script, "process.exit(7);\n");

const exitCalls = [];
const boot = assembleThreadRuntime({
  transport: createHostTransport(),
  assets: { index, bytes },
  cwd: dir,
  env: {},
  proc: false,
  threadId: 2,
  // 装配方（node-thread-worker）用这个 hook 真正结束线程；哨兵只负责让栈停下。
  onProcessExit: (code) => exitCalls.push(code),
});
try {
  await boot.loader.loadEntry(script);
  parentPort.postMessage({ ok: false, reason: "loadEntry resolved after process.exit" });
} catch (error) {
  parentPort.postMessage({
    ok: true,
    name: error instanceof Error ? error.name : typeof error,
    exitCode: error instanceof ThreadExitSignal ? error.code : undefined,
    sentinel: error instanceof Error && error.code === "ERR_PROCESS_EXIT",
    onProcessExit: exitCalls,
  });
}
