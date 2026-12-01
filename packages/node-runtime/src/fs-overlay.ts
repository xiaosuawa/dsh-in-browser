/**
 * 只读挂载点叠在 capd 宿主前面：`/opt/dsh`（含别名）走索引宿主，其余（`/data`、`/tmp`、
 * `/root`）原样走 capd。
 *
 * fd 类方法按 fd 归属路由——不能按"当前目录"猜，Node 的 `read(fd)` 不带路径。
 */
import type { FsHost, FsReadBatchItem, FsStatBatchItem } from "./fs-host.ts";
import { fillReadBatch, fillStatBatch } from "./fs-host.ts";
import { FdTable, attachFdTable, shareFdTable } from "./fs/fd-table.ts";
import { fsError } from "./fs-index.ts";
import { isUnderMount, mountAncestors, normalizeAbsolute } from "./fs-paths.ts";
// 与 capd 宿主叠加

/**
 * 路径别名：把宿主侧的软链路径改写成树内路径。
 *
 * DSH 启动器把 `$DSH_HOME/.../node_modules/<官方 scope>` 软链到 `/opt/dsh`，模块解析从
 * profile 目录出发，候选路径拼成 `/data/...`；而路由是**纯词法前缀**（不跟随软链），这些
 * 探测会全部绕回 capd。别名让"软链路径"在路由层直接落进树。
 */
export interface FsAlias {
  /** 软链所在的路径（绝对路径）。 */
  readonly from: string;
  /** 树内的真实目标（必须在挂载点下）。 */
  readonly to: string;
}

/**
 * 把只读树叠在 capd 宿主前面：`/opt/dsh`（含别名）走树，其余（`/data`、`/tmp`、
 * `/root`）原样走 capd。
 *
 * fd 类方法按 fd 归属路由——不能按"当前目录"猜，Node 的 `read(fd)` 不带路径。
 */
export function createOverlayFsHost(
  mountPath: string,
  tree: FsHost,
  base: FsHost,
  aliases: readonly FsAlias[] = [],
  table?: FdTable,
): FsHost {
  // 两个 backing 必须共用同一张 fd 表：树的 fd 与 capd 的 fd 在同一个号空间里，
  // 靠表项的 kind 路由（不再用"高位区间"猜归属）。
  let fdTable = table ?? shareFdTable([tree, base]);

  const normalizedAliases = aliases
    .map((alias) => ({ from: normalizeAbsolute(alias.from), to: normalizeAbsolute(alias.to) }))
    // 目标必须在挂载点下：否则别名会把请求发给一个读不到它的宿主。
    .filter((alias) => alias.from !== alias.to && isUnderMount(mountPath, alias.to))
    // 最长前缀优先：有嵌套别名时不能先命中短的那个。
    .sort((a, b) => b.from.length - a.from.length);

  /**
   * 挂载链上的祖先目录（`/opt`、`/`）：路由给树宿主回答。
   *
   * 原因是挂载语义（见 {@link mountAncestors}）：逐段 lstat 的 JS `realpathSync` 每个文件
   * 都要问一次 `/opt`。**只路由祖先目录本身**：祖先下面的其它路径（`/opt/node_modules`
   * 之类）仍按原样走 base，树宿主不替宿主文件系统编造内容。
   */
  const mountChain = new Set(mountAncestors(mountPath));

  /** 命中别名时返回树内路径，否则 null。 */
  const aliasPath = (path: string): string | null => {
    const normalized = normalizeAbsolute(path);
    for (const alias of normalizedAliases) {
      if (normalized === alias.from) return alias.to;
      if (normalized.startsWith(`${alias.from}/`))
        return alias.to + normalized.slice(alias.from.length);
    }
    return null;
  };

  /**
   * 路径 → (宿主, 实际下发的路径)。
   *
   * 别名命中时下发的必须是树内绝对路径；普通树路径保留原始写法（树宿主自己归一化），
   * 这样 capd 侧的相对路径语义不受影响。
   */
  const route = (path: string): { host: FsHost; path: string } => {
    const mapped = aliasPath(path);
    if (mapped !== null) return { host: tree, path: mapped };
    if (isUnderMount(mountPath, path)) return { host: tree, path };
    if (mountChain.has(normalizeAbsolute(path))) return { host: tree, path };
    return { host: base, path };
  };
  /** fd 归属由共享表的表项 kind 决定（不按区间猜）。 */
  const hostOfFd = (fd: number): FsHost => (fdTable.kindOf(fd) === "tree" ? tree : base);

  const overlayHost: FsHost = {
    flock(fd, op) {
      // 只读树没有文件锁：EROFS 比"静默成功"诚实（tryLock 会如实失败）。
      const host = hostOfFd(fd);
      if (host.flock === undefined) {
        throw fsError("EROFS", "flock", String(fd), "read-only tree has no file locks");
      }
      host.flock(fd, op);
    },
    open(path, flags, mode) {
      const target = route(path);
      return target.host.open(target.path, flags, mode);
    },
    close(fd) {
      hostOfFd(fd).close(fd);
    },
    read(fd, buffer, offset, length, position) {
      return hostOfFd(fd).read(fd, buffer, offset, length, position);
    },
    write(fd, buffer, offset, length, position) {
      return hostOfFd(fd).write(fd, buffer, offset, length, position);
    },
    fstat(fd) {
      return hostOfFd(fd).fstat(fd);
    },
    stat(path, follow) {
      const target = route(path);
      return target.host.stat(target.path, follow);
    },
    /**
     * 批量 stat：按路由把路径分组（树 / 宿主），每组只发**一次**批量请求，再按原始顺序
     * 拼回去。这样跨挂载点的候选列表（`/opt/dsh` 与 `/data` 混着问）仍然是一次往返。
     */
    statv(paths, follow) {
      const out: FsStatBatchItem[] = Array.from<FsStatBatchItem>({ length: paths.length });
      const groups = new Map<FsHost, Array<{ index: number; path: string }>>();
      paths.forEach((path, index) => {
        const target = route(path);
        const item = { index, path: target.path };
        const list = groups.get(target.host);
        if (list === undefined) groups.set(target.host, [item]);
        else list.push(item);
      });
      for (const [host, items] of groups) {
        fillStatBatch(out, host, items, follow);
      }
      return out;
    },
    /** 批量读整文件：同 `statv`，按路由分组后各发一次。 */
    readv(paths) {
      const out: FsReadBatchItem[] = Array.from<FsReadBatchItem>({ length: paths.length });
      const groups = new Map<FsHost, Array<{ index: number; path: string }>>();
      paths.forEach((path, index) => {
        const target = route(path);
        const item = { index, path: target.path };
        const list = groups.get(target.host);
        if (list === undefined) groups.set(target.host, [item]);
        else list.push(item);
      });
      for (const [host, items] of groups) {
        fillReadBatch(out, host, items);
      }
      return out;
    },
    fchmod(fd, mode) {
      hostOfFd(fd).fchmod(fd, mode);
    },
    fchown(fd, uid, gid) {
      hostOfFd(fd).fchown(fd, uid, gid);
    },
    ftruncate(fd, length) {
      hostOfFd(fd).ftruncate(fd, length);
    },
    fsync(fd) {
      hostOfFd(fd).fsync(fd);
    },
    fdatasync(fd) {
      hostOfFd(fd).fdatasync(fd);
    },
    mkdir(path, mode, recursive) {
      const target = route(path);
      target.host.mkdir(target.path, mode, recursive);
    },
    rmdir(path) {
      const target = route(path);
      target.host.rmdir(target.path);
    },
    unlink(path) {
      const target = route(path);
      target.host.unlink(target.path);
    },
    rename(from, to) {
      // 任一端在只读树里都必须按只读失败，不能真动另一端的文件。
      const source = route(from);
      const destination = route(to);
      if (source.host === tree || destination.host === tree) {
        tree.rename(source.path, destination.path);
        return;
      }
      base.rename(from, to);
    },
    readdir(path) {
      const target = route(path);
      return target.host.readdir(target.path);
    },
    realpath(path) {
      const target = route(path);
      return target.host.realpath(target.path);
    },
    readlink(path) {
      // 别名根本身是宿主侧软链：真实语义应返回它的目标，而不是树里同名目录。
      const normalized = normalizeAbsolute(path);
      const exact = normalizedAliases.find((alias) => alias.from === normalized);
      if (exact !== undefined) return exact.to;
      const target = route(path);
      return target.host.readlink(target.path);
    },
    symlink(target, path, type) {
      const destination = route(path);
      destination.host.symlink(target, destination.path, type);
    },
    link(existing, next) {
      const source = route(existing);
      const destination = route(next);
      if (source.host === tree || destination.host === tree) {
        tree.link(source.path, destination.path);
        return;
      }
      base.link(existing, next);
    },
    chmod(path, mode) {
      const target = route(path);
      target.host.chmod(target.path, mode);
    },
    chown(path, uid, gid) {
      const target = route(path);
      target.host.chown(target.path, uid, gid);
    },
    utimes(path, atime, mtime) {
      const target = route(path);
      target.host.utimes(target.path, atime, mtime);
    },
    futimes(fd, atime, mtime) {
      hostOfFd(fd).futimes(fd, atime, mtime);
    },
    access(path, mode) {
      const target = route(path);
      target.host.access(target.path, mode);
    },
    truncate(path, length) {
      const target = route(path);
      target.host.truncate(target.path, length);
    },
    copyFile(from, to, mode) {
      const source = route(from);
      const destination = route(to);
      if (source.host === tree || destination.host === tree) {
        tree.copyFile(source.path, destination.path, mode);
        return;
      }
      base.copyFile(from, to, mode);
    },
    mkdtemp(prefix) {
      const target = route(prefix);
      return target.host.mkdtemp(target.path);
    },
    statfs(path) {
      const target = route(path);
      return target.host.statfs(target.path);
    },
  };
  attachFdTable(overlayHost, {
    get: () => fdTable,
    set: (next) => {
      fdTable = next;
      shareFdTable([tree, base], next);
    },
  });
  return overlayHost;
}
