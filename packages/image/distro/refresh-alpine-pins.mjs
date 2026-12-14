#!/usr/bin/env node
/**
 * 刷新 `alpine-extra-apks.txt` 的 apk 钉（文件名里的版本 + sha256）。
 *
 * 为什么需要它：钉是按**文件名**从 `v3.24/main/aarch64` 拉的，而 Alpine 的 stable 分支会
 * 滚动更新（`-rN` 递增或换版本），一推新包，旧文件名就从镜像上消失了——CI 构建
 * `alpine.erofs` 只会在最后得到一句 `curl: (22) The requested URL returned error: 404`，
 * 看不出是哪个包。APKINDEX 里永远只有当前版本，所以这里按 APKINDEX 把每个包钉回当前
 * 文件名，并从下载到的文件算 sha256（`fetch_verified` 校验的就是 sha256）。
 *
 * 用法（需要网络；只用 Node 内建模块）：
 *   node packages/image/distro/refresh-alpine-pins.mjs           # 就地更新
 *   node packages/image/distro/refresh-alpine-pins.mjs --check   # 只报告，不写文件
 *
 * 注释行与包顺序都保留；只改数据行。拿不到 APKINDEX、包名对不上、下载失败都直接报错，
 * 不会静默删包或写半个文件。
 */
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";

/** Alpine 的 minor 版本（镜像路径与 pins.sh 的 ALPINE_VERSION 同源）。 */
const ALPINE_MINOR = "v3.24";
const BASE_URL = `https://dl-cdn.alpinelinux.org/alpine/${ALPINE_MINOR}/main/aarch64`;

const pinsPath = new URL("./alpine-extra-apks.txt", import.meta.url);
const checkOnly = process.argv.includes("--check");

/** `name-<version>-rN.apk` → 包名（包名本身可以带 `-`，版本一定以数字开头、`-rN` 结尾）。 */
function packageNameOf(file) {
  const match = /^(.*)-\d[^-]*-r\d+\.apk$/u.exec(file);
  if (match === null) throw new Error(`cannot parse an apk file name: ${file}`);
  return match[1];
}

/** APKINDEX 的文本（`P:`/`V:` 每段）→ 包名到版本。 */
function parseIndex(text) {
  const versions = new Map();
  for (const block of text.split("\n\n")) {
    let name;
    let version;
    for (const line of block.split("\n")) {
      if (line.startsWith("P:")) name = line.slice(2).trim();
      else if (line.startsWith("V:")) version = line.slice(2).trim();
    }
    if (name !== undefined && version !== undefined) versions.set(name, version);
  }
  if (versions.size === 0) throw new Error("APKINDEX has no package entries");
  return versions;
}

async function fetchBytes(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`GET ${url} failed: HTTP ${String(response.status)}`);
  return new Uint8Array(await response.arrayBuffer());
}

const source = await readFile(pinsPath, "utf8");
const lines = source.split("\n");

// 1) APKINDEX：当前版本。
const indexBytes = await fetchBytes(`${BASE_URL}/APKINDEX.tar.gz`);
const versions = parseIndex(new TextDecoder().decode(gunzipSync(indexBytes)));
console.log(`[pins] ${ALPINE_MINOR}: ${String(versions.size)} packages in APKINDEX`);

// 2) 逐行对齐到当前版本；版本没变就不下载（保留原有 sha256）。
const changed = [];
const missing = [];
const sha256Of = async (file) => {
  const bytes = await fetchBytes(`${BASE_URL}/${file}`);
  return createHash("sha256").update(bytes).digest("hex");
};

for (const [index, line] of lines.entries()) {
  const trimmed = line.trim();
  if (trimmed === "" || trimmed.startsWith("#")) continue;
  const [file, sum] = trimmed.split(/\s+/u);
  if (file === undefined) continue;
  const name = packageNameOf(file);
  const version = versions.get(name);
  if (version === undefined) {
    missing.push(name);
    continue;
  }
  const current = `${name}-${version}.apk`;
  if (current === file && /^[0-9a-f]{64}$/u.test(sum ?? "")) continue;
  const digest = await sha256Of(current);
  changed.push({ index, from: file, to: current, sum: digest });
  console.log(`[pins] ${file} -> ${current}`);
}

if (missing.length > 0) {
  throw new Error(`packages are not in APKINDEX (removed upstream?): ${missing.join(", ")}`);
}

if (changed.length === 0) {
  console.log("[pins] up to date");
} else if (checkOnly) {
  console.log(`[pins] stale: ${String(changed.length)} line(s); rerun without --check to write`);
  process.exitCode = 1;
} else {
  for (const change of changed) lines[change.index] = `${change.to} ${change.sum}`;
  await writeFile(pinsPath, lines.join("\n"));
  console.log(`[pins] wrote ${String(changed.length)} line(s) to ${pinsPath.pathname}`);
}
