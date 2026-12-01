/**
 * `/opt/dsh` 的**索引宿主**：索引（JSON）解析、Node `fs` 语义、与 capd 宿主的叠加。
 *
 * `/opt/dsh` 的字节在 guest 的 erofs 里，宿主只拿路径/stat/模块提示；内容由 `content`
 * （生产里是 capd）提供。断言分两类：
 *   - 元数据（stat/readdir/realpath/access/模块提示）必须**不碰**内容宿主；
 *   - 内容（open/read/readv）必须**只**走内容宿主。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { dshModuleHint, encodeDshIndex, parseDshIndex } from "../src/fs/dsh-index.ts";
import { createIndexFsHost } from "../src/fs/index-host.ts";
import { createOverlayFsHost } from "../src/fs/overlay-host.ts";
import { mountAncestors, normalizeAbsolute, relativeToMount } from "../src/fs/paths.ts";
import { TRANSFORM_VERSION } from "../src/loader/transform.ts";
import { createIndexContent } from "./lib/index-content.mjs";
import { createNodeRuntime } from "../src/index.ts";

const vendor = join(import.meta.dirname, "..", "vendor");
const index = JSON.parse(readFileSync(join(vendor, "index.json"), "utf8"));
const libBytes = new Uint8Array(readFileSync(join(vendor, "node-lib.bundle")));

const encoder = new TextEncoder();
const sizeOf = (text) => encoder.encode(text).byteLength;

const CLI = "#!/bin/sh";
const INDEX_JS = "export default 'pkg';\n// end";

/** 与镜像打包器同构的最小索引：包、可执行文件、空文件、符号链接。 */
const records = [
  { path: "bin", type: "d", mode: 0o755, size: 0, mtimeMs: 1_700_000_000_000 },
  {
    path: "bin/cli",
    type: "f",
    mode: 0o755,
    size: sizeOf(CLI),
    mtimeMs: 1_700_000_000_001,
    format: "cjs",
  },
  { path: "pkg", type: "d", mode: 0o755, size: 0, mtimeMs: 1_700_000_000_002 },
  {
    path: "pkg/package.json",
    type: "f",
    mode: 0o644,
    size: sizeOf('{"name":"pkg"}'),
    mtimeMs: 1_700_000_000_003,
    format: "json",
  },
  {
    path: "pkg/index.js",
    type: "f",
    mode: 0o644,
    size: sizeOf(INDEX_JS),
    mtimeMs: 1_700_000_000_004,
    format: "esm",
    lowered: TRANSFORM_VERSION,
  },
  {
    path: "pkg/empty.js",
    type: "f",
    mode: 0o644,
    size: 0,
    mtimeMs: 1_700_000_000_005,
    format: "cjs",
  },
  {
    path: "link.js",
    type: "l",
    mode: 0o777,
    size: 0,
    mtimeMs: 1_700_000_000_006,
    target: "pkg/index.js",
  },
];

/** 镜像里的内容（生产里由 capd 从 guest 的 erofs 读）。 */
const contents = {
  "/opt/dsh/bin/cli": CLI,
  "/opt/dsh/pkg/package.json": '{"name":"pkg"}',
  "/opt/dsh/pkg/index.js": INDEX_JS,
  "/opt/dsh/pkg/empty.js": "",
  // 软链路径：真实链路里由 guest 内核跟随（capd 拿到的是没解析的路径），这里直接给内容。
  "/opt/dsh/link.js": INDEX_JS,
};

const dshIndex = parseDshIndex(encodeDshIndex(records));
const content = createIndexContent(contents, ["/opt/dsh/pkg", "/opt/dsh/bin"]);
const tree = createIndexFsHost(dshIndex, "/opt/dsh", content.host);

const DIR_STATS = {
  dev: 0,
  mode: 0o040755,
  nlink: 2,
  uid: 0,
  gid: 0,
  rdev: 0,
  blksize: 4096,
  ino: 100,
  size: 4096,
  blocks: 8,
  atimeMs: 0,
  mtimeMs: 0,
  ctimeMs: 0,
  birthtimeMs: 0,
};

/** capd 侧的最小替身：`/opt`、`/data` 这些前缀在真实链路里由 guest 回答。 */
const base = {
  stat(path) {
    if (["/", "/opt", "/data", "/data/dshhome"].includes(path)) return { ...DIR_STATS };
    throw Object.assign(new Error(`ENOENT: stat '${path}'`), { code: "ENOENT", errno: -2 });
  },
  readdir(path) {
    return path === "/opt" ? [{ name: "dsh", type: 2 }] : [];
  },
  realpath(path) {
    return path;
  },
  readlink() {
    throw Object.assign(new Error("EINVAL"), { code: "EINVAL", errno: -22 });
  },
  access() {},
  open() {
    throw Object.assign(new Error("ENOENT"), { code: "ENOENT", errno: -2 });
  },
  close() {},
  read() {
    return 0;
  },
  write() {
    return 0;
  },
  fstat() {
    return { ...DIR_STATS };
  },
  fchmod() {},
  fchown() {},
  ftruncate() {},
  fsync() {},
  fdatasync() {},
  mkdir() {},
  rmdir() {},
  unlink() {},
  rename() {},
  symlink() {},
  link() {},
  chmod() {},
  chown() {},
  utimes() {},
  futimes() {},
  truncate() {},
  copyFile() {},
  mkdtemp: () => "/tmp/x",
  statfs: () => ({ ...DIR_STATS }),
  statv(paths) {
    return paths.map((path) => {
      try {
        return { stats: base.stat(path) };
      } catch (error) {
        return { code: error.code };
      }
    });
  },
};

const overlay = createOverlayFsHost("/opt/dsh", tree, base);

test("索引解析：条目、目录树、模块提示（只有索引，没有内容区）", () => {
  assert.equal(dshIndex.files, 4, "四个普通文件");
  assert.equal(dshIndex.entries.size, records.length);
  assert.deepEqual((dshIndex.entries.get("pkg").children ?? []).map((entry) => entry.path).sort(), [
    "pkg/empty.js",
    "pkg/index.js",
    "pkg/package.json",
  ]);
  assert.deepEqual(dshModuleHint(dshIndex, "/opt/dsh", "/opt/dsh/pkg/index.js"), {
    format: "esm",
    lowered: TRANSFORM_VERSION,
  });
});

test("readFileSync：普通文件、符号链接、空文件（内容来自内容宿主）", () => {
  const runtime = createNodeRuntime({
    parts: { index, bytes: libBytes },
    process: { version: index.version, platform: process.platform, cwd: () => "/opt/dsh" },
    fs: tree,
  });
  const fs = runtime.require("node:fs");
  assert.equal(fs.readFileSync("/opt/dsh/pkg/index.js", "utf8"), INDEX_JS);
  assert.equal(fs.readFileSync("/opt/dsh/link.js", "utf8"), INDEX_JS);
  assert.equal(fs.readFileSync("/opt/dsh/pkg/empty.js", "utf8"), "");
  assert.ok(content.calls.readv >= 3, "读内容走内容宿主（一次 readv 一个文件）");
  assert.equal(content.calls.open, 0, "readFileSync 走 readv，不再 open/read/close");
});

test("stat / lstat / realpath / readlink", () => {
  assert.equal(tree.stat("/opt/dsh/pkg/index.js", true).size, sizeOf(INDEX_JS));
  assert.equal(tree.stat("/opt/dsh/link.js", false).mode & 0o170000, 0o120000, "lstat 不跟随");
  assert.equal(tree.stat("/opt/dsh/link.js", true).size, sizeOf(INDEX_JS), "stat 跟随");
  assert.equal(tree.realpath("/opt/dsh/link.js"), "/opt/dsh/pkg/index.js");
  assert.equal(tree.readlink("/opt/dsh/link.js"), "pkg/index.js");
  assert.throws(
    () => tree.readlink("/opt/dsh/pkg/index.js"),
    (error) => error.code === "EINVAL",
  );
  assert.throws(
    () => tree.stat("/opt/dsh/missing.js", true),
    (error) => error.code === "ENOENT",
  );
});

test("readdir：名字与 dirent 类型", () => {
  const byName = new Map(tree.readdir("/opt/dsh").map((entry) => [entry.name, entry.type]));
  assert.equal(byName.get("bin"), 2, "目录");
  assert.equal(byName.get("pkg"), 2);
  assert.equal(byName.get("link.js"), 3, "符号链接");
  assert.throws(
    () => tree.readdir("/opt/dsh/pkg/index.js"),
    (error) => error.code === "ENOTDIR",
  );
});

test("access：X_OK 只看权限位，W_OK 一律拒绝", () => {
  assert.doesNotThrow(() => tree.access("/opt/dsh/bin/cli", 1));
  assert.throws(
    () => tree.access("/opt/dsh/pkg/index.js", 1),
    (error) => error.code === "EACCES",
  );
  assert.throws(
    () => tree.access("/opt/dsh/pkg/index.js", 2),
    (error) => error.code === "EACCES",
  );
});

test("只读：写操作返回 EROFS，且不碰内容宿主", () => {
  const before = content.calls.open;
  assert.throws(
    () => tree.open("/opt/dsh/pkg/index.js", 1, 0o644),
    (error) => error.code === "EROFS",
  );
  assert.throws(
    () => tree.unlink("/opt/dsh/pkg/index.js"),
    (error) => error.code === "EROFS",
  );
  assert.throws(
    () => tree.rename("/opt/dsh/pkg", "/opt/dsh/x"),
    (error) => error.code === "EROFS",
  );
  assert.throws(
    () => tree.mkdir("/opt/dsh/new"),
    (error) => error.code === "EROFS",
  );
  assert.equal(content.calls.open, before, "写 open 不该转给内容宿主");
});

test("open/read/close 与 promises", async () => {
  const fd = tree.open("/opt/dsh/pkg/index.js", 0, 0o644);
  const buffer = new Uint8Array(sizeOf(INDEX_JS));
  assert.equal(tree.read(fd, buffer, 0, buffer.length, 0), buffer.length);
  assert.equal(new TextDecoder().decode(buffer), INDEX_JS);
  tree.close(fd);
  const runtime = createNodeRuntime({
    parts: { index, bytes: libBytes },
    process: { version: index.version, platform: process.platform, cwd: () => "/opt/dsh" },
    fs: tree,
  });
  const text = await runtime.require("node:fs").promises.readFile("/opt/dsh/pkg/index.js", "utf8");
  assert.equal(text, INDEX_JS);
});

test("叠加宿主：/opt/dsh 走索引，其余走 capd", () => {
  assert.equal(overlay.stat("/opt/dsh/pkg/index.js", true).size, sizeOf(INDEX_JS));
  assert.equal(overlay.stat("/data/dshhome", true).mode & 0o170000, 0o040000);
  assert.equal(overlay.realpath("/opt/dsh/link.js"), "/opt/dsh/pkg/index.js");
});

test("只读打开目录：POSIX 语义（fsync 目录 fd 由内容宿主执行）", () => {
  const fd = overlay.open("/opt/dsh/pkg", 0, 0o755);
  assert.doesNotThrow(() => overlay.fsync(fd));
  overlay.close(fd);
});

test("路径归一化与挂载判断", () => {
  assert.equal(normalizeAbsolute("/opt/dsh//pkg/./x"), "/opt/dsh/pkg/x");
  assert.equal(relativeToMount("/opt/dsh", "/opt/dsh/pkg/index.js"), "pkg/index.js");
  assert.equal(relativeToMount("/opt/dsh", "/opt/dsh2/x"), null);
  assert.deepEqual(mountAncestors("/opt/dsh"), ["/", "/opt"]);
});

test("别名：profile 软链路径直接落进索引", () => {
  const aliased = createOverlayFsHost("/opt/dsh", tree, base, [
    { from: "/data/dshhome/profiles/web/node_modules/@deepseek-ai", to: "/opt/dsh/pkg" },
  ]);
  const aliasPath = "/data/dshhome/profiles/web/node_modules/@deepseek-ai/index.js";
  assert.equal(aliased.stat(aliasPath, true).size, sizeOf(INDEX_JS));
  assert.equal(
    aliased.readlink("/data/dshhome/profiles/web/node_modules/@deepseek-ai"),
    "/opt/dsh/pkg",
  );
});

test("别名：目标不在挂载点下时忽略（避免把请求发给读不到它的宿主）", () => {
  const aliased = createOverlayFsHost("/opt/dsh", tree, base, [
    { from: "/data/link", to: "/usr/lib/x" },
  ]);
  assert.throws(
    () => aliased.stat("/data/link/a", true),
    (error) => error.code === "ENOENT",
  );
});

test("SAB 视图：索引可以从共享缓冲解析（页面单点 fetch 后共享给多个 Worker）", () => {
  const blob = encodeDshIndex(records);
  const sab = new SharedArrayBuffer(blob.byteLength);
  new Uint8Array(sab).set(blob);
  const parsed = parseDshIndex(new Uint8Array(sab));
  assert.equal(parsed.files, 4);
  assert.equal(dshModuleHint(parsed, "/opt/dsh", "/opt/dsh/pkg/index.js").format, "esm");
});

test("批量原语：索引本地答 stat，内容走内容宿主的 readv", () => {
  const stats = tree.statv(["/opt/dsh/pkg/index.js", "/opt/dsh/missing.js", "/opt/dsh/pkg"], true);
  assert.equal(stats.length, 3);
  assert.equal(stats[0].stats.mode & 0o170000, 0o100000);
  assert.deepEqual(stats[1], { code: "ENOENT" });
  assert.equal(stats[2].stats.mode & 0o170000, 0o040000);

  const before = content.calls.readv;
  const reads = tree.readv(["/opt/dsh/pkg/index.js", "/opt/dsh/missing.js"]);
  assert.equal(content.calls.readv, before + 1, "一次批量读只发一次请求");
  assert.equal(new TextDecoder().decode(reads[0].content), INDEX_JS);
  assert.deepEqual(reads[1], { code: "ENOENT" });
});

test("批量原语：叠加宿主按路由分组，跨挂载点的请求各走自己的宿主", () => {
  const items = overlay.statv(["/opt/dsh/pkg/index.js", "/data/dshhome"], true);
  assert.equal(items.length, 2);
  assert.equal(items[0].stats.mode & 0o170000, 0o100000);
  assert.equal(items[1].stats.mode & 0o170000, 0o040000);
});

test("索引格式不认识时明确报错", () => {
  const broken = encoder.encode(
    JSON.stringify({ entries: [{ p: "a.js", t: "f", m: 0o644, s: 1, mt: 0, f: "wasm" }] }),
  );
  assert.throws(() => parseDshIndex(broken), /unknown format/u);
});
