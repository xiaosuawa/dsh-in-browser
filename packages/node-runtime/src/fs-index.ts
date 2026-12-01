/**
 * `/opt/dsh` 的**索引宿主**：元数据来自索引（JSON），内容来自 `content`（capd）。
 *
 * 这是"`/opt/dsh` 的字节在 guest 的 erofs 里"的形态：宿主手里只有一份 ~1 MB 的索引，
 * `stat`/`readdir`/`realpath`/`access` 全在本地的 Map 里，只有真正读写文件才跨 Worker 去
 * capd（每次约 0.4 ms）。写操作一律 EROFS —— 挂载点是只读的。
 *
 * fd 类操作**全部转发**给内容宿主：fd 由 capd 发号，索引不持有第二套句柄。
 */
import type { FsDirent, FsHost, FsReadBatchItem, FsStatBatchItem, FsStats } from "./fs-host.ts";
import { DIRENT_DIR, DIRENT_FILE, DIRENT_LINK, errnoOf, readWholeFile } from "./fs-host.ts";
import { attachFdTable, FdTable, shareFdTable } from "./fs/fd-table.ts";
import { errnoFromCode, type ErrnoName } from "./errno.ts";
import { mountAncestors, normalizeAbsolute, relativeToMount } from "./fs-paths.ts";
import type { DshEntry, DshIndex } from "./dsh-index.ts";

const S_IFDIR = 0o040000;
const S_IFREG = 0o100000;
const S_IFLNK = 0o120000;

/** Node fs 的错误形态：`code` + 负 `errno` + `syscall`/`path`（rimraf 这类代码会读）。 */
export function fsError(code: ErrnoName, syscall: string, path: string, message?: string): Error {
  const error = new Error(message ?? `${code}: ${syscall} '${path}'`) as Error & {
    errno: number;
    code: string;
    syscall: string;
    path: string;
  };
  error.code = code;
  error.errno = errnoFromCode(code);
  error.syscall = syscall;
  error.path = path;
  return error;
}

/** 挂载链上的一个合成目录（`/opt`、`/` 这类祖先）。 */
interface MountAncestor {
  readonly path: string;
  /** 它下面通往挂载点的那一段名字（`/opt` → `dsh`；`/` → `opt`）。 */
  readonly child: string;
}

/**
 * 索引 → `FsHost`。
 *
 * `content` 是内容来源（生产里是 capd 宿主）：`open`/`read`/`readv`/`fstat`/`fsync` 全部
 * 转给它，索引只回答"这个路径存在吗、是什么类型、多大、模块格式是什么"。
 *
 * `table` 是运行时的单张 fd 表：fd 与 capd/proc/stdio/预取共用一个号空间。
 */
export function createIndexFsHost(
  index: DshIndex,
  mountPath: string,
  content: FsHost,
  table?: FdTable,
): FsHost {
  let fdTable = table ?? new FdTable();
  const mount = normalizeAbsolute(mountPath);
  /** 挂载链上的祖先目录：存在性是挂载语义给的，不必问宿主（见 {@link mountAncestors}）。 */
  const ancestorOf = new Map<string, MountAncestor>();
  {
    const parts = mount === "/" ? [] : mount.slice(1).split("/");
    const ancestors = mountAncestors(mount);
    for (let index = 0; index < ancestors.length; index += 1) {
      ancestorOf.set(ancestors[index] as string, {
        path: ancestors[index] as string,
        child: parts[index] ?? "",
      });
    }
  }
  /** 祖先目录的 stat：普通可读目录，ino 用挂载链位置（稳定且与卷内 inode 不冲突）。 */
  const ancestorStats = (abs: string): FsStats => {
    const depth = mountAncestors(mount).indexOf(abs);
    return {
      dev: 0x44534857,
      mode: S_IFDIR | 0o755,
      nlink: 2,
      uid: 0,
      gid: 0,
      rdev: 0,
      blksize: 4096,
      ino: 0x7fff_0000 + depth,
      size: 4096,
      blocks: 8,
      atimeMs: 0,
      mtimeMs: 0,
      ctimeMs: 0,
      birthtimeMs: 0,
    };
  };

  const relative = (path: string, syscall: string): string => {
    const rel = relativeToMount(mount, path);
    if (rel === null)
      throw fsError(
        "ENOENT",
        syscall,
        path,
        `ENOENT: ${syscall} '${path}' (not under read-only index ${mount})`,
      );
    return rel;
  };

  const absolute = (entry: DshEntry): string =>
    entry.path === "" ? mount : `${mount}/${entry.path}`;

  /**
   * 路径 → 索引条目：逐段走、展开符号链接（与 Linux 的解析一致），缺失即 ENOENT。
   *
   * 索引里的链接只允许指向卷内：指向卷外的目标按 ENOENT 处理（与挂载点外不可达一致）。
   */
  const resolve = (rel: string, follow: boolean, syscall: string, path: string): DshEntry => {
    const parts = rel === "" ? [] : rel.split("/");
    const resolved: string[] = [];
    const pending = [...parts];
    let hops = 0;
    while (pending.length > 0) {
      const part = pending.shift() as string;
      if (part === "" || part === ".") continue;
      if (part === "..") {
        if (resolved.length === 0) throw fsError("ENOENT", syscall, path);
        resolved.pop();
        continue;
      }
      const candidate = [...resolved, part].join("/");
      const entry = index.entries.get(candidate);
      if (entry === undefined) throw fsError("ENOENT", syscall, path);
      const last = pending.length === 0;
      if (entry.type === "l" && (follow || !last)) {
        hops += 1;
        if (hops > 40) throw fsError("ELOOP", syscall, path);
        if (entry.target.startsWith("/")) {
          const target = relativeToMount(mount, entry.target);
          if (target === null) {
            throw fsError(
              "ENOENT",
              syscall,
              path,
              `ENOENT: ${syscall} '${path}' (link target escapes the volume: ${entry.target})`,
            );
          }
          resolved.length = 0;
          pending.unshift(...target.split("/").filter((value) => value !== ""));
        } else {
          pending.unshift(...entry.target.split("/"));
        }
        continue;
      }
      resolved.push(part);
    }
    if (resolved.length === 0) return index.root;
    const entry = index.entries.get(resolved.join("/"));
    if (entry === undefined) throw fsError("ENOENT", syscall, path);
    return entry;
  };

  const statsOf = (entry: DshEntry): FsStats => {
    const typeBits = entry.type === "d" ? S_IFDIR : entry.type === "l" ? S_IFLNK : S_IFREG;
    const size = entry.type === "f" ? entry.size : entry.type === "l" ? entry.target.length : 4096;
    return {
      dev: 0x44534857,
      mode: typeBits | (entry.mode & 0o7777),
      nlink: entry.type === "d" ? 2 : 1,
      uid: 0,
      gid: 0,
      rdev: 0,
      blksize: 4096,
      ino: entry.ino,
      size,
      blocks: Math.ceil(size / 512),
      atimeMs: entry.mtimeMs,
      mtimeMs: entry.mtimeMs,
      ctimeMs: entry.mtimeMs,
      birthtimeMs: entry.mtimeMs,
    };
  };

  const host: FsHost = {
    open(path, flags, mode) {
      // Node 的数值 flags：O_WRONLY=1, O_RDWR=2, O_CREAT=64, O_TRUNC=512, O_APPEND=1024。
      if ((flags & (1 | 2 | 64 | 512 | 1024)) !== 0) {
        throw fsError("EROFS", "open", path, `EROFS: cannot write to read-only tree '${path}'`);
      }
      // 索引先确认路径存在（否则 capd 会替一个不该存在的路径回答），再交给 capd 真打开：
      // 软链由 guest 内核解析，与真实挂载语义一致。
      if (!ancestorOf.has(normalizeAbsolute(path))) {
        resolve(relative(path, "open"), true, "open", path);
      }
      return content.open(path, flags, mode);
    },
    close(fd) {
      content.close(fd);
    },
    read(fd, buffer, offset, length, position) {
      return content.read(fd, buffer, offset, length, position);
    },
    write(fd) {
      throw fsError("EROFS", "write", String(fd));
    },
    fstat(fd) {
      return content.fstat(fd);
    },
    stat(path, follow) {
      const ancestor = ancestorOf.get(normalizeAbsolute(path));
      if (ancestor !== undefined) return ancestorStats(ancestor.path);
      return statsOf(resolve(relative(path, "stat"), follow, follow ? "stat" : "lstat", path));
    },
    /**
     * 批量 stat：索引里就是 Map 查找，逐条跑即可 —— 关键是**保持接口存在**，否则批量化在
     * 叠加宿主那一层就退化成"对 capd 逐条 stat"，`/opt/dsh` 反而变慢。
     */
    statv(paths, follow) {
      return paths.map((path): FsStatBatchItem => {
        try {
          const ancestor = ancestorOf.get(normalizeAbsolute(path));
          if (ancestor !== undefined) return { stats: ancestorStats(ancestor.path) };
          return {
            stats: statsOf(
              resolve(relative(path, "stat"), follow, follow ? "stat" : "lstat", path),
            ),
          };
        } catch (error) {
          return { code: errnoOf(error) };
        }
      });
    },
    /** 批量读整文件：转给 capd 的 `/readv`（一次往返读整批）。 */
    readv(paths) {
      const batch = content.readv;
      if (batch === undefined) {
        return paths.map((path): FsReadBatchItem => {
          try {
            return { content: readWholeFile(content, path) };
          } catch (error) {
            return { code: errnoOf(error) };
          }
        });
      }
      return batch.call(content, paths);
    },
    fchmod(fd) {
      throw fsError("EROFS", "fchmod", String(fd));
    },
    fchown(fd) {
      throw fsError("EROFS", "fchown", String(fd));
    },
    ftruncate(fd) {
      throw fsError("EROFS", "ftruncate", String(fd));
    },
    fsync(fd) {
      // fd 是 capd 的（目录 fsync 是 DSH 存附件的标准动作），转给它。
      content.fsync(fd);
    },
    fdatasync(fd) {
      content.fdatasync(fd);
    },
    mkdir(path, _mode, recursive) {
      // `recursive: true` 对已存在的目录应当成功（Node 的语义）；挂载链祖先也是已存在目录。
      if (ancestorOf.has(normalizeAbsolute(path))) {
        if (recursive === true) return;
        throw fsError("EEXIST", "mkdir", path);
      }
      try {
        const entry = resolve(relative(path, "mkdir"), true, "mkdir", path);
        if (entry.type === "d") return;
      } catch {
        // 不存在 → 下面按只读卷拒绝。
      }
      throw fsError("EROFS", "mkdir", path);
    },
    rmdir(path) {
      throw fsError("EROFS", "rmdir", path);
    },
    unlink(path) {
      throw fsError("EROFS", "unlink", path);
    },
    rename(from, to) {
      throw fsError(
        "EROFS",
        "rename",
        from,
        `EROFS: cannot rename in read-only tree '${from}' -> '${to}'`,
      );
    },
    readdir(path): FsDirent[] {
      const ancestor = ancestorOf.get(normalizeAbsolute(path));
      if (ancestor !== undefined) {
        return ancestor.child === "" ? [] : [{ name: ancestor.child, type: DIRENT_DIR }];
      }
      const entry = resolve(relative(path, "readdir"), true, "readdir", path);
      if (entry.type !== "d") throw fsError("ENOTDIR", "readdir", path);
      return (entry.children ?? []).map((child) => ({
        name: child.path.slice(child.path.lastIndexOf("/") + 1),
        type: child.type === "d" ? DIRENT_DIR : child.type === "l" ? DIRENT_LINK : DIRENT_FILE,
      }));
    },
    realpath(path) {
      const normalized = normalizeAbsolute(path);
      if (ancestorOf.has(normalized)) return normalized;
      return absolute(resolve(relative(path, "realpath"), true, "realpath", path));
    },
    readlink(path) {
      if (ancestorOf.has(normalizeAbsolute(path))) {
        throw fsError("EINVAL", "readlink", path, `EINVAL: not a symbolic link '${path}'`);
      }
      const entry = resolve(relative(path, "readlink"), false, "readlink", path);
      if (entry.type !== "l")
        throw fsError("EINVAL", "readlink", path, `EINVAL: not a symbolic link '${path}'`);
      return entry.target;
    },
    symlink(_target, path) {
      throw fsError("EROFS", "symlink", path);
    },
    link(_existing, next) {
      throw fsError(
        "EPERM",
        "link",
        next,
        `EPERM: read-only tree does not support hard links '${next}'`,
      );
    },
    chmod(path) {
      throw fsError("EROFS", "chmod", path);
    },
    chown(path) {
      throw fsError("EROFS", "chown", path);
    },
    utimes(path) {
      throw fsError("EROFS", "utimes", path);
    },
    futimes(fd) {
      throw fsError("EROFS", "futimes", String(fd));
    },
    access(path, mode) {
      if (ancestorOf.has(normalizeAbsolute(path))) {
        if ((mode & 2) !== 0) throw fsError("EACCES", "access", path);
        return;
      }
      const entry = resolve(relative(path, "access"), true, "access", path);
      if ((mode & 2) !== 0) throw fsError("EACCES", "access", path);
      if ((mode & 1) !== 0 && (entry.mode & 0o111) === 0) throw fsError("EACCES", "access", path);
    },
    truncate(path) {
      throw fsError("EROFS", "truncate", path);
    },
    copyFile(from, to) {
      throw fsError(
        "EROFS",
        "copyfile",
        from,
        `EROFS: cannot copyFile into read-only tree '${from}' -> '${to}'`,
      );
    },
    mkdtemp(prefix) {
      throw fsError("EROFS", "mkdtemp", prefix);
    },
    statfs(path) {
      // 整个文件系统就是 guest 的 overlay，statfs 要如实反映它。
      return content.statfs(path);
    },
  };
  // fd 表由 capd 那一侧拥有：组合器（overlay）会重新绑定，必须把新表转给内容宿主。
  attachFdTable(host, {
    get: () => fdTable,
    set: (next) => {
      fdTable = next;
      shareFdTable([content], next);
    },
  });
  return host;
}
