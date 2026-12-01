/**
 * `/opt/dsh` 的**降级树**：`dist/image` 的副本，其中 ESM 文件的字节换成 `lowerModule()` 的
 * 输出（"function body"）。`mkfs.erofs` 直接打它，guest 的 `/opt/dsh` 就是这份内容。
 *
 * 为什么要有这一步：容器索引里每个 ESM 文件都标着 `lv`（已按哪个 TRANSFORM_VERSION 降级），
 * 加载器据此跳过 acorn + 降级。镜像里就必须真的是降级后的字节 —— 否则索引在说谎，加载器会
 * 把原始 ESM 当 function body 求值（`Cannot use import statement outside a module`）。
 *
 * 为什么不在 `dist/image` 就地改：产物目录里的文件是**硬链接回输入树**的（pnpm store），
 * 就地写会截断 store。这里对不需要降级的文件建硬链接（零拷贝）、只把降级的写成新文件。
 */
import {
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  classifyModule,
  isModuleFile,
  packageContextOf,
  type PackageContext,
} from "./module-index.ts";
import { IMAGE_DIR, LOWERED_DIR } from "../paths.ts";

export interface LoweredTreeStats {
  readonly files: number;
  readonly lowered: number;
  readonly links: number;
  readonly bytes: number;
  readonly ms: number;
}

/** 读本目录的 `package.json` 作为子树的上下文（与 `tree-blob.ts` 的遍历规则一致）。 */
function manifestContextOf(
  dir: string,
  inherited: PackageContext | undefined,
): PackageContext | undefined {
  let text: string;
  try {
    text = readFileSync(join(dir, "package.json"), "utf8");
  } catch {
    return inherited;
  }
  return packageContextOf(text) ?? inherited;
}

/**
 * 写降级树；返回统计。
 *
 * @param input - `dist/image`（只读，不会被改）。
 * @param output - 目标目录（会被整体重建）。
 */
export function writeLoweredTree(input: string, output: string): LoweredTreeStats {
  const started = Date.now();
  rmSync(output, { recursive: true, force: true });
  mkdirSync(output, { recursive: true });
  const stats = { files: 0, lowered: 0, links: 0, bytes: 0 };
  const warnings: string[] = [];

  const visit = (dir: string, prefix: string, inherited: PackageContext | undefined): void => {
    const pkg = manifestContextOf(dir, inherited);
    for (const name of readdirSync(dir, { withFileTypes: true })) {
      const source = join(dir, name.name);
      const rel = prefix === "" ? name.name : `${prefix}/${name.name}`;
      const target = join(output, rel);
      if (name.isSymbolicLink()) {
        // `dist/image` 现在没有软链（装配是硬链接）；真出现时要显式处理，别静默丢掉。
        symlinkSync(readlinkSync(source), target);
        stats.links += 1;
        continue;
      }
      if (name.isDirectory()) {
        mkdirSync(target, { recursive: true });
        visit(source, rel, pkg);
        continue;
      }
      mkdirSync(dirname(target), { recursive: true });
      if (!isModuleFile(name.name)) {
        linkSync(source, target);
        stats.files += 1;
        continue;
      }
      const bytes = readFileSync(source);
      const facts = classifyModule(name.name, bytes.toString("utf8"), source, pkg, (message) =>
        warnings.push(message),
      );
      if (facts?.loweredCode === undefined) {
        linkSync(source, target);
        stats.files += 1;
        continue;
      }
      writeFileSync(target, facts.loweredCode, "utf8");
      stats.files += 1;
      stats.lowered += 1;
      stats.bytes += Buffer.byteLength(facts.loweredCode, "utf8");
    }
  };

  visit(input, "", undefined);
  if (warnings.length > 0) {
    // 这里只是复用 module-index 的断言；不阻断构建，但要把数量报出来。
    process.stderr.write(
      `[lower] ${String(warnings.length)} warnings (first: ${warnings[0] ?? ""})\n`,
    );
  }
  return { ...stats, ms: Date.now() - started };
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const arg = (name: string): string | undefined => {
    const index = args.indexOf(name);
    return index >= 0 ? args[index + 1] : undefined;
  };
  const source = resolve(arg("--tree") ?? IMAGE_DIR);
  const target = resolve(arg("--out") ?? LOWERED_DIR);
  console.log(`[lower] ${source} -> ${target}`);
  const stats = writeLoweredTree(source, target);
  console.log(
    `[lower] ${String(stats.files)} files (${String(stats.lowered)} lowered, ${String(stats.links)} links), ` +
      `${(stats.bytes / 1048576).toFixed(1)} MB of lowered source, ${(stats.ms / 1000).toFixed(1)} s`,
  );
}
