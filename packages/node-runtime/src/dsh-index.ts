/**
 * `/opt/dsh` 的宿主侧**索引**：一份 JSON，描述 guest 里那棵只读树的形状。
 *
 * 为什么只有索引、没有内容：`/opt/dsh` 的字节在 guest 的 erofs 里（`dist/dsh.erofs`，挂成
 * 一块只读盘）；宿主需要的只是"这个路径存在吗、是文件还是目录、多大、是不是软链、模块格式
 * 是什么"。有了这份索引，DSH 启动时 2.9k 次 `stat`/`realpath` 全在本地的 Map 里，只有真正
 * 读文件才跨 Worker 去 capd（每次约 0.4 ms）。
 *
 * 索引由 `pnpm image:index` 从 `dist/image`（已降级的树）生成；发布物按内容哈希命名，
 * 页面拿到的字节和解析它的代码同一次构建产出，所以**没有版本兼容层**。
 */
import { normalizeAbsolute, relativeToMount } from "./fs-paths.ts";

/** 索引给模块加载器的提示：格式，以及（可选的）已预降级的版本号。 */
export interface DshModuleHint {
  readonly format: DshEntryFormat;
  readonly lowered?: number;
}

/** 构建期判定的模块格式（与 `ModuleLoader` 的 `ModuleRecord["format"]` 同形）。 */
export type DshEntryFormat = "cjs" | "esm" | "json";

/**
 * 构建期模块图（`packages/image/src/build/module-graph.ts` 生成）。
 *
 * 编码是"字符串表 + 索引引用"的紧凑形态；解析后转成 Map，运行期只做查表。
 */
export interface DshGraphData {
  /** 运行期挂载点（写清单的构建器知道发布物会被挂到哪）。 */
  readonly root: string;
  readonly str: readonly string[];
  /** [包名索引, 目录索引]；只收录全树唯一的包名。 */
  readonly pk: readonly (readonly [number, number])[];
  /** 树内真实存在的 `node_modules` 目录（目录索引）。 */
  readonly roots: readonly number[];
  /** [包目录索引, [[依赖名索引, 目标目录索引(-1=没有)]…]…]。 */
  readonly deps: readonly (readonly [number, readonly (readonly [number, number])[]])[];
  readonly stats: {
    readonly packages: number;
    readonly ambiguous: number;
    readonly dependencies: number;
    readonly missing: number;
  };
}

/** 解析后的模块图（运行期形态）。 */
export interface DshPackageGraph {
  /** 安装根（挂载点）。 */
  readonly installRoot: string;
  /** 包名 → 树内目录（只含全树唯一的包名）。 */
  readonly packages: ReadonlyMap<string, string>;
  /** 树内真实存在的 `node_modules` 目录集合。 */
  readonly packageRoots: ReadonlySet<string>;
  /** 包目录 → 依赖名 → 目标包目录（null = 镜像里没有这条依赖）。 */
  readonly dependencies: ReadonlyMap<string, ReadonlyMap<string, string | null>>;
  /** 因重名（嵌套副本）而没收录的包数（诊断）。 */
  readonly ambiguous: number;
}

/** 索引里的一个节点。 */
export interface DshEntry {
  /** 相对路径（无前导 `/`，根是 `""`）。 */
  readonly path: string;
  readonly type: "f" | "d" | "l";
  /** 权限位（不含类型位）。 */
  readonly mode: number;
  readonly size: number;
  readonly mtimeMs: number;
  /** 符号链接目标（仅链接）。 */
  readonly target: string;
  /** 稳定的 inode 号。 */
  readonly ino: number;
  /** 构建期判定的模块格式（只有文件；不填 = 运行时嗅探）。 */
  readonly format?: DshEntryFormat;
  /** 构建期已按哪个 `TRANSFORM_VERSION` 降级（镜像里的字节就是降级后的 function body）。 */
  readonly lowered?: number;
  /** 目录项（仅目录；解析时按父路径挂上来）。 */
  children?: DshEntry[];
}

/** 解析后的索引。 */
export interface DshIndex {
  readonly entries: ReadonlyMap<string, DshEntry>;
  readonly root: DshEntry;
  readonly files: number;
  /** 构建期模块图（可选；没有时加载器走常规解析）。 */
  readonly graph?: DshPackageGraph;
}

/** 写索引时接受的一条记录（与 `image:index` 的输出一致）。 */
export interface DshIndexRecord {
  readonly path: string;
  readonly type: "f" | "d" | "l";
  readonly mode: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly target?: string;
  readonly format?: DshEntryFormat;
  readonly lowered?: number;
}

/** JSON 里的条目（短键：5.4k 条 × 字段名会多出几百 KB）。 */
interface RawEntry {
  p: string;
  t: "f" | "d" | "l";
  m: number;
  s: number;
  mt: number;
  l?: string;
  f?: DshEntryFormat;
  lv?: number;
}

/**
 * 生成索引字节（JSON）。打包器与测试共用，保证格式只有一处定义。
 *
 * @param graph - 构建期模块图（可选；不传就是没有清单，运行期走常规解析）。
 */
export function encodeDshIndex(
  records: readonly DshIndexRecord[],
  graph?: DshGraphData,
): Uint8Array {
  const sorted = [...records].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const entries: RawEntry[] = sorted.map((record) => {
    if (record.type === "f") {
      return {
        p: record.path,
        t: "f",
        m: record.mode,
        s: record.size,
        mt: Math.trunc(record.mtimeMs),
        ...(record.format === undefined ? {} : { f: record.format }),
        ...(record.lowered === undefined ? {} : { lv: record.lowered }),
      };
    }
    if (record.type === "l") {
      return {
        p: record.path,
        t: "l",
        m: record.mode,
        s: 0,
        mt: Math.trunc(record.mtimeMs),
        l: record.target ?? "",
      };
    }
    return { p: record.path, t: "d", m: record.mode, s: 0, mt: Math.trunc(record.mtimeMs) };
  });
  const body = graph === undefined ? { entries } : { entries, graph };
  return new TextEncoder().encode(JSON.stringify(body));
}

/** 解析索引；形状不对时抛带字段的错误（不要静默当成空树）。 */
export function parseDshIndex(bytes: Uint8Array): DshIndex {
  const text = new TextDecoder().decode(
    bytes.buffer instanceof SharedArrayBuffer ? bytes.slice() : bytes,
  );
  let raw: { entries?: unknown; graph?: DshGraphData };
  try {
    raw = JSON.parse(text) as { entries?: unknown; graph?: DshGraphData };
  } catch (error) {
    throw new Error(`DSH index is not valid JSON: ${String(error)}`);
  }
  if (!Array.isArray(raw.entries)) throw new Error("DSH index is missing its entries array");

  const entries = new Map<string, DshEntry>();
  let nextIno = 1;
  for (const item of raw.entries as RawEntry[]) {
    if (item.f !== undefined && item.f !== "cjs" && item.f !== "esm" && item.f !== "json") {
      throw new Error(`DSH index has unknown format: ${JSON.stringify(item.f)} (${item.p})`);
    }
    const entry: DshEntry = {
      path: item.p,
      type: item.t,
      mode: item.t === "d" ? 0o755 : item.t === "l" ? 0o777 : item.m,
      size: item.s,
      mtimeMs: item.mt,
      target: item.l ?? "",
      ino: nextIno++,
      ...(item.f === undefined ? {} : { format: item.f }),
      ...(item.lv === undefined ? {} : { lowered: item.lv }),
    };
    entries.set(entry.path, entry);
  }

  const root: DshEntry = {
    path: "",
    type: "d",
    mode: 0o755,
    size: 0,
    mtimeMs: Date.now(),
    target: "",
    ino: nextIno++,
    children: [],
  };
  for (const entry of entries.values()) {
    const slash = entry.path.lastIndexOf("/");
    const parent = slash < 0 ? root : entries.get(entry.path.slice(0, slash));
    if (parent === undefined)
      throw new Error(`DSH index entry has no parent directory: ${entry.path}`);
    (parent.children ??= []).push(entry);
  }

  let files = 0;
  for (const entry of entries.values()) if (entry.type === "f") files += 1;

  const graph = raw.graph === undefined ? undefined : parsePackageGraph(raw.graph);
  return { entries, root, files, ...(graph === undefined ? {} : { graph }) };
}

/**
 * 解析模块图：编码是"字符串表 + 索引引用"，这里校验索引并把字符串换回来。
 *
 * 校验从严（索引越界就抛）：索引是发布物，坏索引意味着"路径/依赖表错位"，静默当成空清单
 * 会让运行时退化成逐条探测——那正是这张清单要消除的成本。
 */
function parsePackageGraph(raw: DshGraphData): DshPackageGraph {
  const text = (index: number, field: string): string => {
    const value = raw.str[index];
    if (typeof value !== "string") {
      throw new Error(
        `DSH index module graph ${field} index out of range: ${String(index)} (string table has ${String(raw.str.length)} entries)`,
      );
    }
    return value;
  };
  if (!Array.isArray(raw.pk) || !Array.isArray(raw.deps) || !Array.isArray(raw.roots)) {
    throw new Error("DSH index module graph is missing pk/roots/deps");
  }
  const packages = new Map<string, string>();
  for (const pair of raw.pk)
    packages.set(text(pair[0], "package name"), text(pair[1], "package directory"));
  const packageRoots = new Set<string>();
  for (const index of raw.roots) packageRoots.add(text(index, "node_modules root"));
  const dependencies = new Map<string, Map<string, string | null>>();
  for (const edge of raw.deps) {
    const dir = text(edge[0], "dependency source directory");
    const map = new Map<string, string | null>();
    for (const [nameIndex, targetIndex] of edge[1]) {
      map.set(
        text(nameIndex, "dependency name"),
        targetIndex < 0 ? null : text(targetIndex, "dependency target directory"),
      );
    }
    dependencies.set(dir, map);
  }
  return {
    installRoot: normalizeAbsolute(raw.root),
    packages,
    packageRoots,
    dependencies,
    ambiguous: typeof raw.stats?.ambiguous === "number" ? raw.stats.ambiguous : 0,
  };
}

/**
 * 查一个**绝对路径**在索引里的模块信息；不在挂载点下 / 没标格式时返回 undefined。
 *
 * 只做词法路径归一化（不触盘、不跟随软链）：`/opt/dsh` 是只读树，路径就是索引键。
 * 调用方会先 `realpath`，所以这里拿到的一定是树内真实路径。
 */
export function dshModuleHint(
  index: DshIndex,
  mountPath: string,
  filename: string,
): DshModuleHint | undefined {
  const relative = relativeToMount(mountPath, filename);
  if (relative === null) return undefined;
  const entry = index.entries.get(relative);
  if (entry === undefined || entry.type !== "f" || entry.format === undefined) return undefined;
  return entry.lowered === undefined
    ? { format: entry.format }
    : { format: entry.format, lowered: entry.lowered };
}
