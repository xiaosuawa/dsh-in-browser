/**
 * 把运行时资源放进 `public/`：Node 的 vendored 库、`/opt/dsh` 树容器、Alpine 发行版
 * 和可选的 TLS wasm。
 *
 * 只写**带内容 hash** 的文件；路径清单写到 `.generated/runtime-assets.json`，由 Vite 的
 * `virtual:runtime-assets` 在构建时嵌进页面/Worker/SW。这样 Worker fallback 也能用
 * 同一组 hash URL，不再需要固定名副本，也不再需要运行时 fetch 清单。
 *
 * 固定名旧文件会在每次生成时清掉；源文件（tree blob / alpine erofs / node-runtime
 * vendor）不在这里改名。
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const APP_ROOT = resolve(HERE, "..");
const REPO = resolve(APP_ROOT, "..", "..");
const VENDOR = resolve(APP_ROOT, "..", "node-runtime", "vendor");
const PUBLIC = resolve(APP_ROOT, "public");
const OUT = join(PUBLIC, "node-runtime");
const IMAGES = join(PUBLIC, "images");
const MANIFEST_OUT = join(APP_ROOT, ".generated", "runtime-assets.json");

/** 文件名里的哈希长度：sha256 前 16 位十六进制（64 bit），碰撞概率可忽略且 URL 短。 */
const HASH_CHARS = 16;

/**
 * 单个静态文件必须小于 Cloudflare Pages 的 25 MiB 上限；8 MiB 给压缩/代理留余量，也让
 * "服务器不支持 Range" 时的整片回退不至于一次就下掉半个镜像。
 */
const PART_BYTES = 8 * 1024 * 1024;

interface AssetPart {
  readonly path: string;
  readonly bytes: number;
  readonly offset: number;
}

interface AssetEntry {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
  /** 内容超过 PART_BYTES 时分片发布；`path` 只是逻辑文件名（用于日志/报错），不写文件。 */
  readonly parts?: readonly AssetPart[];
}

function fingerprint(file: string): { sha256: string; bytes: number } {
  const bytes = readFileSync(file);
  return { sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.byteLength };
}

/** 删掉上一次构建留下的带 hash 文件（固定名旧文件也一起清掉）。 */
function resetDirectory(
  directory: string,
  hashedPattern: RegExp,
  fixedNames: readonly string[],
): void {
  if (!existsSync(directory)) return;
  for (const name of readdirSync(directory)) {
    if (hashedPattern.test(name) || fixedNames.includes(name)) {
      rmSync(join(directory, name), { force: true });
    }
  }
}

/** 发布一份资产：只写 `<base>.<hash16><ext>` 并返回清单条目。 */
function publish(
  source: string,
  directory: string,
  baseName: string,
  extension: string,
  urlPrefix: string,
): AssetEntry {
  const { sha256, bytes } = fingerprint(source);
  const hashedName = `${baseName}.${sha256.slice(0, HASH_CHARS)}${extension}`;
  copyFileSync(source, join(directory, hashedName));
  console.log(`[runtime-assets] ${source}\n  → ${join(directory, hashedName)}`);
  return { path: `${urlPrefix}/${hashedName}`, sha256, bytes };
}

/**
 * 分片发布一份大资产：`<base>.<hash16>.part-NN<ext>`，每片 ≤ PART_BYTES。
 * 逻辑文件名 `<base>.<hash16><logicalExt>` 不落盘，只用于错误信息。
 */
function publishParts(
  source: string,
  directory: string,
  baseName: string,
  extension: { readonly logical: string; readonly part: string },
  urlPrefix: string,
): AssetEntry {
  const bytes = readFileSync(source);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const hash = sha256.slice(0, HASH_CHARS);
  const parts: AssetPart[] = [];
  for (let offset = 0, index = 0; offset < bytes.byteLength; offset += PART_BYTES, index += 1) {
    const end = Math.min(offset + PART_BYTES, bytes.byteLength);
    const name = `${baseName}.${hash}.part-${String(index).padStart(2, "0")}${extension.part}`;
    writeFileSync(join(directory, name), bytes.subarray(offset, end));
    parts.push({ path: `${urlPrefix}/${name}`, bytes: end - offset, offset });
    console.log(
      `[runtime-assets] ${source} [part ${String(index)}]\n  → ${join(directory, name)} (${String(end - offset)} B)`,
    );
  }
  return {
    path: `${urlPrefix}/${baseName}.${hash}${extension.logical}`,
    sha256,
    bytes: bytes.byteLength,
    parts,
  };
}

/** 发布内存里生成的资产（node-lib 的 gzip 版）。 */
function publishBytes(
  bytes: Uint8Array,
  directory: string,
  baseName: string,
  extension: string,
  urlPrefix: string,
): AssetEntry {
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const hashedName = `${baseName}.${sha256.slice(0, HASH_CHARS)}${extension}`;
  writeFileSync(join(directory, hashedName), bytes);
  console.log(`[runtime-assets] (gzip) → ${join(directory, hashedName)} (${bytes.byteLength} B)`);
  return { path: `${urlPrefix}/${hashedName}`, sha256, bytes: bytes.byteLength };
}

mkdirSync(OUT, { recursive: true });
mkdirSync(IMAGES, { recursive: true });
mkdirSync(dirname(MANIFEST_OUT), { recursive: true });

// 只保留本轮发布的 hash 文件；旧固定名/旧 hash 全部清掉。
resetDirectory(
  IMAGES,
  /^(?:dsh-index\.[0-9a-f]{16}\.json|(?:dsh|alpine)\.[0-9a-f]{16}(?:\.part-\d{2})?\.(?:bin|erofs))$/u,
  ["dsh-index.json", "dsh.erofs", "alpine.erofs"],
);
resetDirectory(
  OUT,
  /^(?:index\.[0-9a-f]{16}\.json|node-lib\.[0-9a-f]{16}\.bundle(?:\.gz)?|(?:rustls|codec)\.[0-9a-f]{16}\.wasm)$/u,
  ["index.json", "node-lib.bundle", "rustls.wasm", "codec.wasm"],
);
// 旧版本的清单文件。
rmSync(join(PUBLIC, "runtime-assets.json"), { force: true });

const bundlePath = join(VENDOR, "node-lib.bundle");
const assets = {
  tlsWasm: publish(
    join(APP_ROOT, "..", "node-runtime", "assets", "rustls.wasm"),
    OUT,
    "rustls",
    ".wasm",
    "/node-runtime",
  ),
  codecWasm: publish(
    join(APP_ROOT, "..", "node-runtime", "assets", "codec.wasm"),
    OUT,
    "codec",
    ".wasm",
    "/node-runtime",
  ),
  index: publish(join(VENDOR, "index.json"), OUT, "index", ".json", "/node-runtime"),
  nodeLib: publish(bundlePath, OUT, "node-lib", ".bundle", "/node-runtime"),
  nodeLibGz: publishBytes(
    gzipSync(readFileSync(bundlePath), { level: 6 }),
    OUT,
    "node-lib",
    ".bundle.gz",
    "/node-runtime",
  ),
  /**
   * `/opt/dsh` 的索引（~1 MB）：宿主需要的唯一一份元数据。
   *
   * 内容是 `dshErofs`（guest 的只读盘），页面**不**下载它 —— VM Worker 按 Range 懒读。
   */
  dshIndex: publish(
    resolve(REPO, "packages", "image", "dist", "dsh-index.json"),
    IMAGES,
    "dsh-index",
    ".json",
    "/images",
  ),
  /**
   * `/opt/dsh` 的 erofs。同样按 8 MiB 分片发布：逻辑 URL 由 Service Worker 的
   * `serveSplitAsset` 应答（它把 `Range` 翻译到具体分片），所以分片不会让 Range 失效。
   */
  dshErofs: publishParts(
    resolve(REPO, "packages", "image", "dist", "dsh.erofs"),
    IMAGES,
    "dsh",
    { logical: ".erofs", part: ".bin" },
    "/images",
  ),
  distro: publishParts(
    resolve(REPO, "packages", "image", "dist", "alpine.erofs"),
    IMAGES,
    "alpine",
    { logical: ".erofs", part: ".bin" },
    "/images",
  ),
} satisfies Record<string, AssetEntry>;

// buildId 只由当前资产路径/hash 决定：内容没变，SW 缓存名也不变。
const buildId = createHash("sha256")
  .update(
    Object.entries(assets)
      .map(([key, value]) => `${key}:${value.sha256}`)
      .sort()
      .join("\n"),
  )
  .digest("hex")
  .slice(0, HASH_CHARS);

writeFileSync(MANIFEST_OUT, `${JSON.stringify({ formatVersion: 3, buildId, assets }, null, 2)}\n`);
console.log(
  `[runtime-assets] manifest → ${MANIFEST_OUT}\n` +
    `  buildId ${buildId}\n` +
    Object.entries(assets)
      .map(
        ([key, value]) =>
          `  ${key}: ${value.path} (${value.sha256.slice(0, 12)}… / ${value.bytes} B` +
          `${value.parts === undefined ? "" : `, ${String(value.parts.length)} parts`})`,
      )
      .join("\n"),
);
