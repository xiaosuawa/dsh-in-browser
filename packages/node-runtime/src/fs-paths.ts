/**
 * 路径工具：挂载点判定 + 子进程 `cwd` 解析。两件事都是**纯词法**的（不触盘、不跟随链接），
 * 也都是 fs 组合层共用的唯一一份：
 *
 * - `normalizeAbsolute` 决定"路由看到的路径"；`relativeToMount`/`isUnderMount` 决定"这条路径
 *   归哪个宿主"；`mountAncestors` 给出挂载链上的祖先目录。任何一处另写前缀判断，都会出现
 *   "路由判进只读、缓存判不进"的分歧。
 * - `createCwdFsHost` 把子进程的相对路径按 `process.cwd()` 补成绝对路径（`fs-binding` 原样透传）。
 */

/** 词法归一化：折叠 `//`、去掉 `.`、处理 `..`（不触盘、不跟随链接）。 */
export function normalizeAbsolute(path: string): string {
  const out: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      out.pop();
      continue;
    }
    out.push(part);
  }
  return `/${out.join("/")}`;
}

/** `path` 在挂载点下时返回相对路径（`""` = 挂载根），否则 null。 */
export function relativeToMount(mountPath: string, path: string): string | null {
  const normalized = normalizeAbsolute(path);
  const mount = normalizeAbsolute(mountPath);
  if (normalized === mount) return "";
  const prefix = mount === "/" ? "/" : `${mount}/`;
  return normalized.startsWith(prefix) ? normalized.slice(prefix.length) : null;
}

/** 路径是否在挂载点下（叠加宿主用它路由）。 */
export function isUnderMount(mountPath: string, path: string): boolean {
  return relativeToMount(mountPath, path) !== null;
}

/**
 * 挂载点的**祖先目录**（从根到挂载点，不含挂载点本身），例如 `/opt/dsh` → `["/", "/opt"]`。
 *
 * Node 的 `fs.realpathSync`（非 `.native`）是 JS 实现，解析时逐段 lstat，第一步就 lstat 到
 * 挂载点外的祖先（`/opt`），于是每条路径都多绕一次 capd。挂载点存在本身就说明这些祖先目录
 * 存在（挂载语义），由索引宿主直接回答，语义没有放宽。
 */
export function mountAncestors(mountPath: string): string[] {
  const parts = normalizeAbsolute(mountPath)
    .split("/")
    .filter((part) => part !== "");
  const ancestors: string[] = [];
  for (let depth = 0; depth < parts.length; depth += 1) {
    ancestors.push(depth === 0 ? "/" : `/${parts.slice(0, depth).join("/")}`);
  }
  return ancestors;
}

// 子进程 cwd：fs-binding 透传原样路径，相对路径必须在这里补齐。

/**
 * 子进程的 `FsHost`：把相对路径按该进程的 cwd 解析成绝对路径。
 * `fs-binding.ts` 把 path 原样透传给宿主，而 `node script.js` 里的用户代码一定用相对路径。
 * 只做路径归一，其余语义原样交给宿主；符号链接的 target 不归一（它相对链接所在目录解析）。
 */
import { mapFsPaths, type FsHost } from "./fs-host.ts";

/** 相对路径 → 绝对路径（`normalizeAbsolute` 折叠 `.`/`..`/`//`）。 */
const absolute = (cwd: string, path: string): string =>
  path.startsWith("/") ? normalizeAbsolute(path) : normalizeAbsolute(`${cwd}/${path}`);

/** `cwd` 做成函数：子进程可能在运行期 `process.chdir()`。 */
export function createCwdFsHost(host: FsHost, cwd: () => string): FsHost {
  return mapFsPaths(host, (value) => absolute(cwd(), value));
}
