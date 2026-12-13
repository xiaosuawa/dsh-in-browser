/**
 * 构建 `assets/codec.wasm`：zstd + brotli 的流式编解码（C 参考实现，wasi reactor）。
 *
 * 为什么是 C：zstd/brotli 的参考实现就是 C；Rust 侧的纯 Rust 编码器要么太年轻
 * （star/下载量个位数），要么只实现了 level 1（ruzstd 的 `Default` 直接 `unimplemented!()`）。
 * 用参考实现可以拿到完整语义（zstd 的 level/params/checksum、brotli 的 quality/lgwin/mode、
 * 两边都是**增量**的 push 接口），且产物一个 wasm 就够了。
 *
 * 工具链：Zig 自带 clang + wasi-libc，`zig cc --target=wasm32-wasi` 不需要额外安装
 * emsdk/wasi-sdk。查找顺序：`$ZIG` → `.ci/zig/zig` → `.ci/zig-npm/package/zig` → PATH。
 *
 * 源码（固定版本，首次构建时下载到 `<repo>/.cache/codec-wasm/`，不入库）：
 *   - zstd   v1.5.7  (BSD-3-Clause / GPL-2.0 dual)
 *   - brotli v1.1.0  (MIT)
 *
 * 产物是发布物（入库），和 `assets/rustls.wasm` 同一模式；改 ABI/参数后重跑本脚本，
 * 把 `assets/codec.wasm` 的 sha256 一起提交。
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const REPO = resolve(ROOT, "..", "..");
const CACHE = join(REPO, ".cache", "codec-wasm");
const WRAPPER = join(ROOT, "codec-wasm", "codec.c");
const OUTPUT = join(ROOT, "assets", "codec.wasm");

const ZSTD_VERSION = "1.5.7";
const BROTLI_VERSION = "1.1.0";
const ZSTD_URL = `https://github.com/facebook/zstd/archive/refs/tags/v${ZSTD_VERSION}.tar.gz`;
const BROTLI_URL = `https://github.com/google/brotli/archive/refs/tags/v${BROTLI_VERSION}.tar.gz`;

const EXPORTS =
  "--export=dsh_alloc,--export=dsh_free,--export=zd_create,--export=zd_push,--export=zd_free," +
  "--export=zc_create,--export=zc_push,--export=zc_free,--export=bd_create,--export=bd_push,--export=bd_free," +
  "--export=be_create,--export=be_push,--export=be_free";

/** 把 `$ZIG`/`.ci`/PATH 里能用的 zig 找出来（Windows 上带 .exe）。 */
function findZig() {
  const candidates = [
    process.env.ZIG,
    join(REPO, ".ci", "zig", "zig"),
    join(REPO, ".ci", "zig", "zig.exe"),
    join(REPO, ".ci", "zig-npm", "package", "zig.exe"),
    join(REPO, ".ci", "zig-npm", "package", "zig"),
  ].filter((value) => typeof value === "string" && value !== "");
  for (const candidate of candidates) if (existsSync(candidate)) return candidate;
  const probe = spawnSync("zig", ["version"], { stdio: "ignore", shell: false });
  if (probe.status === 0) return "zig";
  throw new Error(
    "build:codec-wasm needs Zig (cc + wasi-libc). Set $ZIG, install into .ci/zig, or put zig on PATH.",
  );
}

/** 下载并解包一次，返回源码根目录。 */
async function ensureSources() {
  mkdirSync(CACHE, { recursive: true });
  const jobs = [
    { name: `zstd-${ZSTD_VERSION}`, url: ZSTD_URL, dir: `zstd-${ZSTD_VERSION}` },
    { name: `brotli-${BROTLI_VERSION}`, url: BROTLI_URL, dir: `brotli-${BROTLI_VERSION}` },
  ];
  for (const job of jobs) {
    const dir = join(CACHE, job.dir);
    if (existsSync(dir)) continue;
    const archive = join(CACHE, `${job.dir}.tar.gz`);
    if (!existsSync(archive)) {
      console.log(`[codec-wasm] downloading ${job.url}`);
      const response = await fetch(job.url, { redirect: "follow" });
      if (!response.ok)
        throw new Error(`cannot download ${job.url}: HTTP ${String(response.status)}`);
      writeFileSync(archive, Buffer.from(await response.arrayBuffer()));
    }
    const unpack = spawnSync("tar", ["-xzf", archive, "-C", CACHE], { stdio: "inherit" });
    if (unpack.status !== 0) throw new Error(`cannot extract ${archive}`);
  }
  return {
    zstd: join(CACHE, `zstd-${ZSTD_VERSION}`),
    brotli: join(CACHE, `brotli-${BROTLI_VERSION}`),
  };
}

/** 收集要编译的 C 源文件（zstd 只取 common/compress/decompress，brotli 取 common/dec/enc）。 */
function collectSources(sources) {
  const files = [WRAPPER];
  const directories = [
    join(sources.zstd, "lib", "common"),
    join(sources.zstd, "lib", "compress"),
    join(sources.zstd, "lib", "decompress"),
    join(sources.brotli, "c", "common"),
    join(sources.brotli, "c", "dec"),
    join(sources.brotli, "c", "enc"),
  ];
  for (const directory of directories) {
    for (const name of readdirSync(directory).sort()) {
      if (name.endsWith(".c")) files.push(join(directory, name));
    }
  }
  return files;
}

const zig = findZig();
console.log(`[codec-wasm] zig: ${zig}`);
const sources = await ensureSources();
const files = collectSources(sources);
console.log(`[codec-wasm] sources: ${String(files.length)}`);

const args = [
  "cc",
  "--target=wasm32-wasi",
  "-Os",
  "-mexec-model=reactor",
  "-DZSTD_LEGACY_SUPPORT=0",
  "-DZSTD_DISABLE_ASM",
  "-DZSTD_DEBUG=0",
  "-I",
  join(sources.zstd, "lib"),
  "-I",
  join(sources.brotli, "c", "include"),
  `-Wl,${EXPORTS}`,
  "-Wl,--strip-all",
  "-Wl,--gc-sections",
  "-o",
  OUTPUT,
  ...files,
];
console.log(`[codec-wasm] zig cc → ${OUTPUT}`);
const build = spawnSync(zig, args, { stdio: "inherit", shell: false });
if (build.error !== undefined) throw build.error;
if (build.status !== 0) throw new Error(`zig cc failed with exit code ${String(build.status)}`);

const bytes = readFileSync(OUTPUT);
const digest = createHash("sha256").update(bytes).digest("hex");
console.log(
  `[codec-wasm] ${OUTPUT}\n` +
    `  ${String(statSync(OUTPUT).size)} bytes · sha256 ${digest}\n` +
    "  verify: node --test packages/node-runtime/test/codec-wasm.test.mjs",
);
