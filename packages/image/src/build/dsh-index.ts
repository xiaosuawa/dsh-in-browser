/**
 * `/opt/dsh` 的**索引**：一份 JSON，描述 guest 里那棵只读树的形状。
 *
 * 内容不在这里 —— `/opt/dsh` 的字节由 `image:erofs` 打进 `dist/dsh.erofs`（guest 挂成
 * 一块只读盘）。宿主需要的只有"这个路径存在吗、是文件还是目录、多大、模块格式是什么"：
 * 有了它，DSH 启动时那 2.9k 次 `stat`/`realpath` 全在本地的 Map 里。
 *
 * 输入是**降级树**（`image:lower` 的产物，`DOMAIN/lowered`）：索引里的 `size` 必须与
 * erofs 里的字节一致，所以两者读同一棵树。
 */
import {
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
  readlinkSync,
  mkdirSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { encodeDshIndex, TRANSFORM_VERSION, type DshIndexRecord } from "@dshweb/node-runtime";

import { DSH_INDEX_PATH, IMAGE_DIR, LOWERED_DIR } from "../paths.ts";
import { buildModuleGraph, moduleGraphStats, type ModuleGraphStats } from "./module-graph.ts";
import {
  classifyModule,
  isModuleFile,
  packageContextOf,
  type ModuleFormat,
  type PackageContext,
} from "./module-index.ts";

export interface IndexModuleStats {
  readonly esm: number;
  readonly cjs: number;
  readonly json: number;
  readonly lowered: number;
  readonly classic: number;
  readonly warnings: readonly string[];
  readonly ms: number;
}

export interface DshIndexStats {
  readonly entries: number;
  readonly files: number;
  readonly dirs: number;
  readonly links: number;
  readonly bytes: number;
  readonly graph: ModuleGraphStats;
  readonly modules: IndexModuleStats;
  readonly ms: number;
}

/** 读本目录的 `package.json`，作为子树的"最近 manifest"（格式判定要用 `type`/`dsh.client`）。 */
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

/** 权限位：`bin/`、`.bin/` 下的文件按可执行算，`.sh`/shebang 也算可执行。 */
function modeOf(relPath: string, file: string): number {
  const parts = relPath.split("/");
  if (parts.includes("bin") || parts.includes(".bin")) return 0o755;
  try {
    const head = readFileSync(file).subarray(0, 2);
    if (head[0] === 0x23 && head[1] === 0x21) return 0o755;
  } catch {
    // 读不到就按普通文件；下面 stat 会给出真实大小。
  }
  return 0o644;
}

function collect(
  root: string,
  original: string,
): {
  readonly records: DshIndexRecord[];
  readonly modules: IndexModuleStats;
} {
  const records: DshIndexRecord[] = [];
  const warnings: string[] = [];
  const modules = { esm: 0, cjs: 0, json: 0, lowered: 0, classic: 0 };
  const classifyStart = Date.now();

  const visit = (dir: string, prefix: string, inherited: PackageContext | undefined): void => {
    const pkg = manifestContextOf(dir, inherited);
    for (const name of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, name.name);
      const rel = prefix === "" ? name.name : `${prefix}/${name.name}`;
      const info = statSync(full);
      const mtimeMs = Math.trunc(info.mtimeMs);
      if (name.isSymbolicLink()) {
        records.push({
          path: rel,
          type: "l",
          mode: 0o777,
          size: 0,
          mtimeMs,
          target: readlinkSync(full),
        });
        continue;
      }
      if (name.isDirectory()) {
        records.push({ path: rel, type: "d", mode: 0o755, size: 0, mtimeMs });
        visit(full, rel, pkg);
        continue;
      }
      const mode = modeOf(rel, full);
      let size = info.size;
      let format: ModuleFormat | undefined;
      let lowered: number | undefined;
      if (isModuleFile(name.name)) {
        // 判定必须看**原始**文件：降级后的 function body 已经不是 ESM 了，拿它分类会丢掉
        // format/lv，加载器就会把降级内容再当源码包一层 CJS。
        const text = readFileSync(join(original, rel), "utf8");
        const facts = classifyModule(name.name, text, join(original, rel), pkg, (message) =>
          warnings.push(message),
        );
        if (facts !== undefined) {
          format = facts.format;
          if (facts.format === "json") modules.json += 1;
          else if (facts.format === "cjs") modules.cjs += 1;
          else modules.esm += 1;
          if (facts.classic === true) modules.classic += 1;
          if (facts.loweredCode !== undefined) {
            // 索引里的 size 必须等于 erofs 里的字节数：降级树里已经是这段代码。
            size = Buffer.byteLength(facts.loweredCode, "utf8");
            lowered = TRANSFORM_VERSION;
            modules.lowered += 1;
          }
        }
      }
      records.push({
        path: rel,
        type: "f",
        mode,
        size,
        mtimeMs,
        ...(format === undefined ? {} : { format }),
        ...(lowered === undefined ? {} : { lowered }),
      });
    }
  };

  visit(root, "", undefined);
  return { records, modules: { ...modules, warnings, ms: Date.now() - classifyStart } };
}

/** 生成索引并写盘；返回统计。 */
export function writeDshIndex(input: string, output: string, original = IMAGE_DIR): DshIndexStats {
  const started = Date.now();
  const { records, modules } = collect(input, original);
  // 模块图在降级树上算：路径与 size 必须与 erofs 里的字节逐个一致。
  const graph = buildModuleGraph(input);
  const bytes = encodeDshIndex(records, graph);
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, bytes);
  const files = records.filter((record) => record.type === "f");
  return {
    entries: records.length,
    files: files.length,
    dirs: records.filter((record) => record.type === "d").length,
    links: records.filter((record) => record.type === "l").length,
    bytes: bytes.byteLength,
    modules,
    graph: moduleGraphStats(graph),
    ms: Date.now() - started,
  };
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const arg = (name: string): string | undefined => {
    const index = args.indexOf(name);
    return index >= 0 ? args[index + 1] : undefined;
  };
  const source = resolve(arg("--tree") ?? LOWERED_DIR);
  const target = resolve(arg("--out") ?? DSH_INDEX_PATH);
  console.log(`[index] ${source}`);
  const stats = writeDshIndex(source, target);
  const index = stats.modules;
  const graph = stats.graph;
  console.log(
    `[index] ${target}\n` +
      `   ${String(stats.entries)} entries (${String(stats.files)} files / ${String(stats.dirs)} dirs / ${String(stats.links)} links)\n` +
      `   module index: esm ${String(index.esm)} / cjs ${String(index.cjs)} / json ${String(index.json)}, ` +
      `classic skipped ${String(index.classic)}, pre-lowered ${String(index.lowered)} (TRANSFORM_VERSION=${String(TRANSFORM_VERSION)}), ` +
      `${(index.ms / 1000).toFixed(1)} s\n` +
      `   module graph: ${String(graph.packages)} unique packages (${String(graph.ambiguous)} ambiguous skipped)` +
      ` / ${String(graph.roots)} node_modules roots / ${String(graph.dependencies)} dependency edges (${String(graph.missing)} missing), ` +
      `encoded ${(graph.bytes / 1024).toFixed(1)} KB\n` +
      `   index ${(stats.bytes / 1024).toFixed(0)} KB in ${(stats.ms / 1000).toFixed(1)} s`,
  );
  for (const warning of index.warnings.slice(0, 10)) console.warn(`   warning: ${warning}`);
  if (index.warnings.length > 10)
    console.warn(
      `   warning: ${String(index.warnings.length - 10)} more classic-script assertions`,
    );
}
