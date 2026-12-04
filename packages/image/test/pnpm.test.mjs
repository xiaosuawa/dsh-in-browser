/**
 * pnpm 装进**自建 Alpine 发行版 rootfs**的装配测试（不跑 pnpm 安装，那需要网络）。
 *
 * 布局契约（Linux/npm 全局约定）：
 *   usr/local/lib/node_modules/pnpm/{pnpm.js,bin,dist,package.json,LICENSE}
 *   usr/local/bin/pnpm -> ../lib/node_modules/pnpm/pnpm.js
 *   usr/local/bin/pnpx -> ../lib/node_modules/pnpm/pnpx.js
 *
 * `npm`/`npx` 不在这里：它们是真 npm，由 `npm.test.mjs` 覆盖。
 *
 * Windows 上能否建 symlink 取决于开发者模式 / 组策略，所以按实际能力断言（见
 * `lib/symlink-probe.mjs`）：能建就校验目标，不能建就要求两条都记进 skipped 且不留链接。
 */
import assert from "node:assert/strict";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { stagePnpmRootfs } from "../src/build/pnpm.ts";
import { canCreateSymlinks } from "./lib/symlink-probe.mjs";

const makeRoot = () => mkdtempSync(join(tmpdir(), "dshweb-pnpm-rootfs-"));

test("pnpm 10 写进 rootfs：npm 全局布局 + 包装脚本", () => {
  const root = makeRoot();
  try {
    const canLink = canCreateSymlinks();
    const result = stagePnpmRootfs(root, () => {});
    assert.equal(
      result.skipped.length,
      canLink ? 0 : 2,
      `staging skipped: ${result.skipped.join(", ")}`,
    );
    for (const relative of [
      "usr/local/lib/node_modules/pnpm/pnpm.js",
      "usr/local/lib/node_modules/pnpm/pnpx.js",
      "usr/local/lib/node_modules/pnpm/bin/pnpm.cjs",
      "usr/local/lib/node_modules/pnpm/dist/pnpm.cjs",
      "usr/local/lib/node_modules/pnpm/dist/worker.js",
      "usr/local/lib/node_modules/pnpm/package.json",
      "usr/local/lib/node_modules/pnpm/LICENSE",
      "usr/local/share/doc/pnpm/NOTICE.md",
      "usr/local/share/doc/pnpm/pnpm.json",
    ]) {
      assert.ok(existsSync(join(root, relative)), `missing ${relative}`);
    }
    const manifest = JSON.parse(
      readFileSync(join(root, "usr/local/lib/node_modules/pnpm/package.json"), "utf8"),
    );
    assert.match(manifest.version, /^10\./u);
    const meta = JSON.parse(readFileSync(join(root, "usr/local/share/doc/pnpm/pnpm.json"), "utf8"));
    assert.equal(meta.entry, "/usr/local/lib/node_modules/pnpm/pnpm.js");
    // 只带运行 pnpm 需要的 dist 主体，不带 node-gyp 的依赖。
    assert.equal(
      existsSync(join(root, "usr/local/lib/node_modules/pnpm/dist/node_modules")),
      false,
    );
    // 稳定入口固定版本切换关闭（否则 packageManager 字段会拉 pnpm 11）。
    assert.match(
      readFileSync(join(root, "usr/local/lib/node_modules/pnpm/pnpm.js"), "utf8"),
      /manage_package_manager_versions/u,
    );

    // bin 入口：链接目标必须指向包装脚本（Windows 的 readlink 返回反斜杠形式，用
    // join() 拼出平台相符的期望值）。
    const links = [
      ["pnpm", join("..", "lib", "node_modules", "pnpm", "pnpm.js")],
      ["pnpx", join("..", "lib", "node_modules", "pnpm", "pnpx.js")],
    ];
    for (const [name, target] of links) {
      const path = join(root, "usr/local/bin", name);
      if (canLink) {
        assert.equal(lstatSync(path).isSymbolicLink(), true, `${name} should be a symlink`);
        assert.equal(readlinkSync(path), target, `${name} should point into node_modules`);
      } else {
        assert.equal(existsSync(path), false, `${name} must not exist without symlink support`);
      }
    }
    if (!canLink) {
      assert.equal(process.platform, "win32", "Linux builds must create the bin symlinks");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("重复 staging 先清残留文件（pnpm 版本升级不残留）", () => {
  const root = makeRoot();
  try {
    stagePnpmRootfs(root, () => {});
    const stale = join(root, "usr/local/lib/node_modules/pnpm/stale.txt");
    writeFileSync(stale, "old");
    stagePnpmRootfs(root, () => {});
    assert.equal(existsSync(stale), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
