/**
 * 模块加载预取：同一模块的字面量依赖用一次批量 `readv` 读回，且预取缓冲的寿命严格
 * 等于**一次同步模块加载**（帧随 `loadTargetSync` 返回销毁，不跨加载复用）。
 *
 * 断言的是"读了几次文件"，所以用一个记录 `readv` 路径的 transport 包住宿主 fs。
 */
import assert from "node:assert/strict";
import * as hostFs from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import test, { after } from "node:test";
import { createCapdFsHost } from "../src/fs/capd.ts";
import { createNodeRuntime } from "../src/index.ts";
import { scanLiteralDependencies } from "../src/loader/deps.ts";
import { ModuleLoader } from "../src/loader/module-loader.ts";
import { createHostTransport } from "./host-fs.mjs";

const vendor = join(import.meta.dirname, "..", "vendor");
const index = JSON.parse(hostFs.readFileSync(join(vendor, "index.json"), "utf8"));
const bytes = new Uint8Array(hostFs.readFileSync(join(vendor, "node-lib.bundle")));
const runtime = createNodeRuntime({
  parts: { index, bytes },
  process: { version: index.version, platform: process.platform, cwd: () => process.cwd() },
});

const root = hostFs.mkdtempSync(join(tmpdir(), "dshweb-prefetch-"));
after(() => hostFs.rmSync(root, { recursive: true, force: true }));

function write(name, content) {
  const file = join(root, name);
  hostFs.mkdirSync(dirname(file), { recursive: true });
  hostFs.writeFileSync(file, content);
  return file;
}

write("a.cjs", `module.exports = "a";\n`);
write("b.cjs", `module.exports = "b";\n`);
write("c.cjs", `module.exports = "c";\n`);
write("unused.cjs", `module.exports = "unused";\n`);
write(
  "entry.cjs",
  `if (false) require("./unused.cjs");\n` +
    `module.exports = [require("./a.cjs"), require("./b.cjs"), require("./c.cjs")];\n`,
);
write("node_modules/pkg/package.json", `{ "name": "pkg", "main": "main.cjs" } \n`);
write("node_modules/pkg/main.cjs", `module.exports = "pkg";\n`);
write("use-pkg.cjs", `module.exports = require("pkg");\n`);
// 单依赖模块：不值得发批（1 个文件的批和单独读一次次数相同）。
write("single.cjs", `module.exports = require("./a.cjs");\n`);
// 同一个包被不同目录的文件 require：包内解析应当只做一次。
write("one/one.cjs", `module.exports = require("pkg");\n`);
write("two/two.cjs", `module.exports = require("pkg");\n`);
// 祖先链：`m1` 有 manifest，`m1/sub` 没有；`m2` 与 `m1` 同级（向上走会经过同一批祖先）。
write("m1/package.json", `{ "name": "m1" }\n`);
write("m1/sub/x.js", `module.exports = 1;\n`);
write("m2/y.js", `module.exports = 2;\n`);
// 没有 package.json 的包目录：包根解析必须回退到 index.*（P1 的兜底路径）。
write("node_modules/nomanifest/index.js", `module.exports = "idx";\n`);
write("use-index.cjs", `module.exports = require("nomanifest");\n`);
// TLA：静态 import 在 await 之前的同步前缀里执行，帧必须活到那里。
write("tla-a.mjs", `export const a = 1;\n`);
write("tla-b.mjs", `export const b = 2;\n`);
write(
  "tla-entry.mjs",
  `import { a } from "./tla-a.mjs";\nimport { b } from "./tla-b.mjs";\n` +
    `await Promise.resolve();\nexport const sum = a + b;\n`,
);

/** 计数 transport：记录每次 `readv`/`statv` 请求的路径列表。 */
function createCountingTransport() {
  const base = createHostTransport();
  const readvCalls = [];
  const statvCalls = [];
  const transport = {
    sync(method, params, body) {
      if (method === "readv" || method === "statv") {
        const request = JSON.parse(new TextDecoder().decode(body));
        (method === "readv" ? readvCalls : statvCalls).push([...request.paths]);
      }
      return base.sync(method, params, body);
    },
    async request(method, params, body) {
      return base.request(method, params, body);
    },
  };
  return { transport, readvCalls, statvCalls };
}

function create() {
  const { transport, readvCalls, statvCalls } = createCountingTransport();
  const fsHost = createCapdFsHost(transport);
  const loader = new ModuleLoader({
    fs: fsHost,
    path: runtime.require("node:path"),
    als: runtime.als,
    builtinRequire: runtime.require,
    process: runtime.process,
  });
  return { loader, readvCalls, statvCalls };
}

test("预取：一个模块的多个依赖合并成一次 readv，依赖不再各付一次往返", () => {
  const { loader, readvCalls } = create();
  const value = loader.load(join(root, "entry.cjs"));
  assert.deepEqual(value, ["a", "b", "c"]);

  // 入口自己 1 次 + 预取 1 批 = 2 次。三个依赖都从预取帧命中，不再单独读。
  assert.equal(readvCalls.length, 2, `readv 调用：${JSON.stringify(readvCalls)}`);
  const batch = readvCalls[1];
  for (const name of ["a.cjs", "b.cjs", "c.cjs", "unused.cjs"]) {
    assert.ok(
      batch.some((path) => path.endsWith(name)),
      `预取批应包含 ${name}：${JSON.stringify(batch)}`,
    );
  }
  assert.equal(loader.stats.prefetchBatches, 1);
  assert.ok(loader.stats.prefetchHits >= 3, `预取命中 ${loader.stats.prefetchHits}`);
});

test("预取帧在模块加载结束时销毁：死分支的预取不会留给下一次加载", () => {
  const { loader, readvCalls } = create();
  loader.load(join(root, "entry.cjs"));
  const before = readvCalls.length;
  assert.ok(
    loader.stats.prefetchDropped >= 1,
    `死分支 ./unused.cjs 的预取应在帧销毁时丢弃（实际 ${loader.stats.prefetchDropped}）`,
  );

  // 单独加载那个"没人用过"的依赖：帧已经没了，必须重新读一次文件。
  assert.equal(loader.load(join(root, "unused.cjs")), "unused");
  assert.equal(
    readvCalls.length,
    before + 1,
    `第二次加载应各自读一次：${JSON.stringify(readvCalls.slice(before))}`,
  );
});

test("预取：裸说明符的 package.json 与依赖同批读回，解析不再单独付一次往返", () => {
  const { loader, readvCalls } = create();
  assert.equal(loader.load(join(root, "use-pkg.cjs")), "pkg");

  // 入口 1 次 + manifest 批 1 次 + 依赖批 1 次。
  assert.equal(readvCalls.length, 3, `readv 调用：${JSON.stringify(readvCalls)}`);
  assert.ok(
    readvCalls[1].some((path) => path.endsWith(join("pkg", "package.json"))),
    `manifest 批应包含 pkg/package.json：${JSON.stringify(readvCalls[1])}`,
  );
  assert.ok(
    readvCalls[2].some((path) => path.endsWith(join("pkg", "main.cjs"))),
    `依赖批应包含 pkg/main.cjs：${JSON.stringify(readvCalls[2])}`,
  );
  // 依赖只有 1 个文件 → 按"至少 2 个才发批"的规则不预取，由正常读取补上；
  // 预取命中只剩 manifest 那一条。
  assert.ok(loader.stats.prefetchHits >= 1, `预取命中 ${loader.stats.prefetchHits}`);
  assert.equal(loader.stats.prefetchBatches, 1, "只有 manifest 那一批");
});

test("单依赖模块不发预取批：调用次数不亏，不多付批量开销", () => {
  const { loader, readvCalls } = create();
  assert.equal(loader.load(join(root, "single.cjs")), "a");
  assert.equal(readvCalls.length, 2, `readv 调用：${JSON.stringify(readvCalls)}`);
  assert.equal(loader.stats.prefetchBatches, 0);
  assert.equal(loader.stats.prefetchFiles, 0);
});

test("TLA：静态 import 在 await 前的同步前缀里命中预取（帧活到前缀结束）", async () => {
  const { loader, readvCalls } = create();
  const exports = await loader.loadEntry(join(root, "tla-entry.mjs"));
  assert.equal(exports.sum, 3);

  // 入口 1 次 + 两个静态依赖 1 批 = 2 次；依赖没有各付一次往返。
  assert.equal(readvCalls.length, 2, `readv 调用：${JSON.stringify(readvCalls)}`);
  assert.equal(loader.stats.prefetchBatches, 1);
  assert.ok(loader.stats.prefetchHits >= 2, `预取命中 ${loader.stats.prefetchHits}`);
});

test("预取：整批依赖的候选路径只发一次 statv（不再每条说明符一次）", () => {
  const { loader, statvCalls } = create();
  loader.load(join(root, "entry.cjs"));
  assert.equal(statvCalls.length, 1, `statv 调用：${JSON.stringify(statvCalls)}`);
  // 4 条说明符 × 9 个候选（原样 + 4 扩展名 + 4 index）。
  assert.equal(statvCalls[0].length, 36, "候选应在一次请求里全部探测");
});

test("树外解析不跨加载缓存：同一个包从两个目录进来各解析一次（不依赖失效通知）", () => {
  const { loader, statvCalls } = create();
  loader.prefetchDependencies = () => {};
  assert.equal(loader.load(join(root, "one/one.cjs")), "pkg");
  assert.equal(statvCalls.length, 2, `第一次：搜索链 + 包内目标：${JSON.stringify(statvCalls)}`);

  assert.equal(loader.load(join(root, "two/two.cjs")), "pkg");
  assert.equal(
    statvCalls.length,
    4,
    `第二次必须重新解析（树外没有可靠的变更通知，缓存会读到旧结果）：${JSON.stringify(statvCalls)}`,
  );
});
test("包根解析：先读 manifest，只探 main 目标（省掉包目录那 9 个候选）", () => {
  const { loader, statvCalls } = create();
  loader.prefetchDependencies = () => {};
  assert.equal(loader.load(join(root, "use-pkg.cjs")), "pkg");
  assert.equal(statvCalls.length, 2, `statv 调用：${JSON.stringify(statvCalls)}`);
  assert.ok(
    statvCalls[1].some((path) => path.endsWith(join("pkg", "main.cjs"))),
    "第二次探测应该是 main 目标",
  );
});

test("包根解析：没有 package.json 时回退到 index.*", () => {
  const { loader } = create();
  loader.prefetchDependencies = () => {};
  assert.equal(loader.load(join(root, "use-index.cjs")), "idx");
});

test("扫描器：认得降级后的 require/动态 import，且能跨注释/字符串工作", () => {
  const source = [
    `const a = __dshweb_require("./a.cjs");`,
    `import x from "./x.mjs";`,
    `const y = await __dynamicImport("./y.cjs");`,
    "const z = import(`./z.cjs`);",
    `export { q } from "./q.cjs";`,
    `module.exports.plain = require('./plain.cjs');`,
  ].join("\n");
  const deps = scanLiteralDependencies(source);
  for (const expected of ["./a.cjs", "./x.mjs", "./y.cjs", "./z.cjs", "./q.cjs", "./plain.cjs"]) {
    assert.ok(deps.includes(expected), `扫描结果缺少 ${expected}：${JSON.stringify(deps)}`);
  }
});
