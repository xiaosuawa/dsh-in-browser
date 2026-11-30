/**
 * 套件的前置检查：没有构建产物就直接失败，别让 `vite preview` 端出一份旧页面。
 *
 * 构建本身很便宜（增量 2 s 左右），但忘了重建时最危险的是"测试通过、页面还是旧的"，
 * 所以这里只检查产物存在与新鲜度，构建交给 `pnpm test:browser`。
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const DIST_INDEX = join(ROOT, "packages", "app", "dist", "index.html");
const SOURCE_DIRS = [
  join(ROOT, "packages", "app", "src"),
  join(ROOT, "packages", "app", "sw.ts"),
  join(ROOT, "packages", "runtime", "src"),
  join(ROOT, "packages", "node-runtime", "src"),
];

/** 目录树里最新的 mtime（毫秒）；单文件直接 stat。 */
function newestMtime(path: string): number {
  if (!existsSync(path)) return 0;
  const stats = statSync(path);
  if (!stats.isDirectory()) return stats.mtimeMs;
  let newest = 0;
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    newest = Math.max(newest, entry.isDirectory() ? newestMtime(child) : statSync(child).mtimeMs);
  }
  return newest;
}

export default function globalSetup(): void {
  if (!existsSync(DIST_INDEX)) {
    throw new Error(
      `browser suite needs a production build: ${DIST_INDEX} is missing. ` +
        "Run `pnpm build` (or use `pnpm test:browser`, which builds first).",
    );
  }
  const builtAt = statSync(DIST_INDEX).mtimeMs;
  const newestSource = Math.max(...SOURCE_DIRS.map(newestMtime));
  if (newestSource > builtAt) {
    throw new Error(
      "browser suite would test a stale build: packages/app/dist is older than the sources. " +
        "Run `pnpm build` (or use `pnpm test:browser`, which builds first).",
    );
  }
}
