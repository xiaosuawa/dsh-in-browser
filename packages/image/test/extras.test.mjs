/**
 * 启动层装配：`dsh` CLI 分发器必须进镜像的 `bin/`，并且可执行。
 *
 * 分发器本身是 `packages/guest/dsh.sh`；这里验证的是**装配结果**（路径、权限、入口），
 * 不是脚本里的每一行 —— 脚本行为由浏览器 e2e 的 `10-guest.spec.ts` 用真 guest 验证。
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { installGuestExtras } from "../src/build/extras.ts";

test("installGuestExtras 把 dsh 分发器装进 bin/ 并置为可执行", async () => {
  const root = mkdtempSync(join(tmpdir(), "dshweb-extras-"));
  try {
    const result = await installGuestExtras(root);
    assert.ok(result.copied.includes("bin/dsh"), "bin/dsh is missing from the startup layer");

    const file = join(root, "bin", "dsh");
    const text = readFileSync(file, "utf8");
    assert.match(text, /^#!\/bin\/sh/u, "the dispatcher must start with a POSIX sh shebang");
    assert.match(
      text,
      /node_modules\/@deepseek-ai\/dsh\/lib\/bin\.js/u,
      "the dispatcher must execute the official CLI entry",
    );
    assert.match(text, /runCli\(\)/u, "the dispatcher must call the official runCli() export");
    assert.match(text, /DSH_HOME/u, "the dispatcher must default the data-disk home");
    // Windows 的 stat 只有 666，没有执行位；Linux 构建（erofs 的来源）必须是 755。
    if (process.platform !== "win32") {
      assert.equal(statSync(file).mode & 0o777, 0o755);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
