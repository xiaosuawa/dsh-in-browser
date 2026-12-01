/**
 * 宿主文件系统接口：Node 的 `fs` binding 直接打在它上面（浏览器 = capd，Node 测试 = 宿主
 * `node:fs`），Node 的 fs 语义全由 Node 源码负责，这里只搬字节。
 * 所有方法都是**同步**的；出错时抛带 `code`/`errno`/`syscall`/`path` 的 `Error`。
 */

import { errnoFromCode } from "../errno.ts";

export interface FsStats {
  readonly dev: number;
  readonly mode: number;
  readonly nlink: number;
  readonly uid: number;
  readonly gid: number;
  readonly rdev: number;
  readonly blksize: number;
  readonly ino: number;
  readonly size: number;
  readonly blocks: number;
  readonly atimeMs: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  readonly birthtimeMs: number;
}

/** Node 的 `UV_DIRENT_*` 常量。 */
export const DIRENT_FILE = 1;
export const DIRENT_DIR = 2;
export const DIRENT_LINK = 3;
export const DIRENT_FIFO = 4;
export const DIRENT_SOCKET = 5;
export const DIRENT_CHAR = 6;
export const DIRENT_BLOCK = 7;

export interface FsDirent {
  readonly name: string;
  /** `DIRENT_*`。 */
  readonly type: number;
}

/** 批量 `stat` 的单项：成功给 stats，失败给 Node 风格 errno 名（`ENOENT`/`EACCES`…）。 */
export type FsStatBatchItem = { readonly stats: FsStats } | { readonly code: string };

/** 批量读整文件的单项：成功给内容，失败给 Node 风格 errno 名。 */
export type FsReadBatchItem = { readonly content: Uint8Array } | { readonly code: string };

/** 从抛出的错误里取 Node 风格 errno 名（没有就按 EIO，不把"未知失败"说成成功）。 */
export function errnoOf(error: unknown): string {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === "string" && code !== "" ? code : "EIO";
}

/** 批量请求里的一条：要写回 `out[index]`，下发给宿主的路径是 `path`。 */
export interface FsBatchSlot {
  readonly index: number;
  readonly path: string;
}

/**
 * 把一批 `stat` 填进 `out` 的指定下标。
 *
 * 宿主实现了 {@link FsHost.statv} 就走一次批量；没实现（或整批抛错）就逐条 `stat` ——
 * 批量只是少几次往返，**不能改变结果语义**，所以回退是逐条的而不是"整批报错"。
 */
export function fillStatBatch(
  out: FsStatBatchItem[],
  host: FsHost,
  items: readonly FsBatchSlot[],
  follow: boolean,
): void {
  if (items.length === 0) return;
  const batch = host.statv;
  if (batch !== undefined) {
    let results: FsStatBatchItem[] | undefined;
    try {
      results = batch.call(
        host,
        items.map((item) => item.path),
        follow,
      );
    } catch {
      results = undefined;
    }
    if (results !== undefined && results.length === items.length) {
      items.forEach((item, index) => {
        out[item.index] = results[index] ?? { code: "EIO" };
      });
      return;
    }
  }
  for (const item of items) {
    try {
      out[item.index] = { stats: host.stat(item.path, follow) };
    } catch (error) {
      out[item.index] = { code: errnoOf(error) };
    }
  }
}

/** 同 {@link fillStatBatch}，针对整文件读（宿主没有 `readv` 时逐条 `open`/`read`/`close`）。 */
export function fillReadBatch(
  out: FsReadBatchItem[],
  host: FsHost,
  items: readonly FsBatchSlot[],
): void {
  if (items.length === 0) return;
  const batch = host.readv;
  if (batch !== undefined) {
    let results: FsReadBatchItem[] | undefined;
    try {
      results = batch.call(
        host,
        items.map((item) => item.path),
      );
    } catch {
      results = undefined;
    }
    if (results !== undefined && results.length === items.length) {
      items.forEach((item, index) => {
        out[item.index] = results[index] ?? { code: "EIO" };
      });
      return;
    }
  }
  for (const item of items) {
    try {
      out[item.index] = { content: readWholeFile(host, item.path) };
    } catch (error) {
      out[item.index] = { code: errnoOf(error) };
    }
  }
}

/** 逐条回退用的整文件读：`open` + `fstat` 定长 + 循环 `read` + `close`。 */
export function readWholeFile(host: FsHost, path: string): Uint8Array {
  const fd = host.open(path, 0, 0o666);
  try {
    const size = host.fstat(fd).size;
    const bytes = new Uint8Array(size);
    let position = 0;
    while (position < size) {
      const read = host.read(fd, bytes, position, size - position, position);
      if (read <= 0) break;
      position += read;
    }
    return position === size ? bytes : bytes.subarray(0, position);
  } finally {
    host.close(fd);
  }
}

/** 单次 `readv` 的字节预算：超过它的文件退回分片读（与模块加载器原来的上限一致）。 */
export const READV_MAX_BYTES = 1024 * 1024;

/** 读错误的 Node 形状（`code`/`errno`/`syscall`/`path`）：批量读单条失败时用它，别抛裸 Error。 */
const readFailure = (code: string, syscall: string, path: string): Error =>
  Object.assign(new Error(`${code}: ${syscall} '${path}'`), {
    code,
    errno: errnoFromCode(code),
    syscall,
    path,
  });

/**
 * 从 fd 读到 EOF（**不用 fstat 定长**：`/proc` 这类 size=0 的文件也要能读）。
 *
 * 按 64 KiB 分块：同步 lane 的共享缓冲装不下大文件，一次 `read(size)` 会整条失败。
 */
export function readAllFromFd(host: FsHost, fd: number): Uint8Array {
  const chunks: Uint8Array[] = [];
  const buffer = new Uint8Array(64 * 1024);
  for (;;) {
    const read = host.read(fd, buffer, 0, buffer.length, null);
    if (read <= 0) break;
    chunks.push(buffer.slice(0, read));
  }
  if (chunks.length === 1) return chunks[0] as Uint8Array;
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

/**
 * 读**整个文件**（路径形态）：优先 `readv`（一次往返拿回内容），不可用/超预算/整单失败时
 * 退回 `open` + 分块读到 EOF。
 *
 * 这是"读一个文件"的唯一实现：`internalBinding('fs').readFileUtf8`（`fs.readFileSync` 的
 * utf8 快路径）与模块加载器都走它。两处各写一份的话，`readv` 的边界（EFBIG/ENOBUFS/
 * 共享缓冲截断）迟早会在其中一处漏掉。
 *
 * 批量读（一次往返读 N 个小文件）不在这里：那是 `FsHost.readv` 的直接调用。
 *
 * 返回的字节可能是**宿主自己的缓冲**（只读树的解压结果、预取句柄的内容），调用方只读，
 * 不要就地修改。
 */
export function readFileBytes(host: FsHost, path: string): Uint8Array {
  const readv = host.readv;
  if (readv !== undefined) {
    let item: FsReadBatchItem | undefined;
    try {
      item = readv.call(host, [path])[0];
    } catch {
      // 整单失败（不支持/被共享缓冲截断）：退回分片读，语义不变。
      item = undefined;
    }
    if (item !== undefined && "content" in item) return item.content;
    if (item !== undefined && "code" in item && item.code !== "EFBIG" && item.code !== "ENOBUFS") {
      throw readFailure(item.code, "open", path);
    }
  }
  const fd = host.open(path, 0, 0o666);
  try {
    return readAllFromFd(host, fd);
  } finally {
    host.close(fd);
  }
}

/**
 * 纯路径映射装饰器：`mapPath` 改写每个路径参数后转发给 `base`，fd 类方法原样透传。
 *
 * cwd（相对路径 → 绝对）与 `/proc/self`（→ guest pid）两个宿主原本各手写 31/21 个方法，
 * 逻辑都是"映入参、原样出参"；这里生成同一份骨架。`FsHost` 将来新增路径方法时，
 * 生成器会**编译报错**（而不是像 `{...base}` 那样静默漏映射）。
 *
 * 不能自动生成的语义必须由调用方覆盖或留在专门宿主里：
 *  - `readlink` 可能返回合成值（`/proc/self` → pid），见 {@link MapFsPathsOptions.readlink}；
 *  - `statv`/`readv` 的批量策略（分组/本地合成）不是纯映射；
 *  - 错误对象里的 `path` 保持映射后的值（与 Node 的"传什么报什么"略有偏差）。
 */
export interface MapFsPathsOptions {
  /** 是否改写 `symlink` 的 target（cwd 不改写：target 相对链接所在目录；`/proc/self` 要改写）。 */
  readonly mapTarget?: boolean;
}

export function mapFsPaths(
  base: FsHost,
  mapPath: (path: string) => string,
  options: MapFsPathsOptions = {},
): FsHost {
  const mapTarget = options.mapTarget === true;
  const batch = (paths: readonly string[]): FsBatchSlot[] =>
    paths.map((value, index) => ({ index, path: mapPath(value) }));
  return {
    open: (path, flags, mode) => base.open(mapPath(path), flags, mode),
    close: (fd) => base.close(fd),
    read: (fd, buffer, offset, length, position) => base.read(fd, buffer, offset, length, position),
    write: (fd, buffer, offset, length, position) =>
      base.write(fd, buffer, offset, length, position),
    fstat: (fd) => base.fstat(fd),
    stat: (path, follow) => base.stat(mapPath(path), follow),
    fchmod: (fd, mode) => base.fchmod(fd, mode),
    fchown: (fd, uid, gid) => base.fchown(fd, uid, gid),
    ftruncate: (fd, length) => base.ftruncate(fd, length),
    fsync: (fd) => base.fsync(fd),
    fdatasync: (fd) => base.fdatasync(fd),
    mkdir: (path, mode, recursive) => base.mkdir(mapPath(path), mode, recursive),
    rmdir: (path) => base.rmdir(mapPath(path)),
    unlink: (path) => base.unlink(mapPath(path)),
    rename: (from, to) => base.rename(mapPath(from), mapPath(to)),
    readdir: (path) => base.readdir(mapPath(path)),
    realpath: (path) => base.realpath(mapPath(path)),
    readlink: (path) => base.readlink(mapPath(path)),
    symlink: (target, path, type) =>
      base.symlink(mapTarget ? mapPath(target) : target, mapPath(path), type),
    link: (existing, next) => base.link(mapPath(existing), mapPath(next)),
    chmod: (path, mode) => base.chmod(mapPath(path), mode),
    chown: (path, uid, gid) => base.chown(mapPath(path), uid, gid),
    utimes: (path, atime, mtime) => base.utimes(mapPath(path), atime, mtime),
    futimes: (fd, atime, mtime) => base.futimes(fd, atime, mtime),
    ...(base.flock === undefined
      ? {}
      : {
          flock: (fd: number, op: number) => {
            base.flock?.(fd, op);
          },
        }),
    access: (path, mode) => base.access(mapPath(path), mode),
    truncate: (path, length) => base.truncate(mapPath(path), length),
    copyFile: (from, to, mode) => base.copyFile(mapPath(from), mapPath(to), mode),
    mkdtemp: (prefix) => base.mkdtemp(mapPath(prefix)),
    statfs: (path) => base.statfs(mapPath(path)),
    statv: (paths, follow) => {
      const out: FsStatBatchItem[] = Array.from<FsStatBatchItem>({ length: paths.length });
      fillStatBatch(out, base, batch(paths), follow);
      return out;
    },
    readv: (paths) => {
      const out: FsReadBatchItem[] = Array.from<FsReadBatchItem>({ length: paths.length });
      fillReadBatch(out, base, batch(paths));
      return out;
    },
  };
}

export interface FsHost {
  open(path: string, flags: number, mode: number): number;
  close(fd: number): void;
  read(
    fd: number,
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number | null,
  ): number;
  write(
    fd: number,
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number | null,
  ): number;
  fstat(fd: number): FsStats;
  stat(path: string, follow: boolean): FsStats;
  fchmod(fd: number, mode: number): void;
  fchown(fd: number, uid: number, gid: number): void;
  ftruncate(fd: number, length: number): void;
  fsync(fd: number): void;
  fdatasync(fd: number): void;
  mkdir(path: string, mode: number, recursive?: boolean): void;
  rmdir(path: string): void;
  unlink(path: string): void;
  rename(from: string, to: string): void;
  readdir(path: string): FsDirent[];
  realpath(path: string): string;
  readlink(path: string): string;
  symlink(target: string, path: string, type?: string): void;
  link(existing: string, next: string): void;
  chmod(path: string, mode: number): void;
  chown(path: string, uid: number, gid: number): void;
  utimes(path: string, atime: number, mtime: number): void;
  futimes(fd: number, atime: number, mtime: number): void;
  access(path: string, mode: number): void;
  truncate(path: string, length: number): void;
  copyFile(from: string, to: string, mode: number): void;
  mkdtemp(prefix: string): string;
  statfs(path: string): FsStats;
  /**
   * 文件锁（`flock(2)` 语义，`op` 是 LOCK_SH=1/LOCK_EX=2/LOCK_NB=4/LOCK_UN=8 的位或）。
   *
   * 只有能发 `/fd-flock` 的 capability 宿主实现；内存宿主（只读树/proc/stdio）不实现，
   * 调用方拿到 `undefined` 时按 `ENOTSUP` 诚实失败。node-addon-system 的 `tryLock`
   * 是唯一使用者。
   */
  flock?(fd: number, op: number): void;
  /**
   * 一次往返问 N 个路径的 `stat`（同步）。
   *
   * 语义等价于对每个路径各调一次 {@link FsHost.stat}，但只付**一次** capability 往返：
   * 结果与 `paths` 等长同序，单项失败只体现在该项的 `code` 上，所以调用方可以照旧
   * 按顺序取第一个命中。可选：不支持的宿主不实现，调用方退回逐条 `stat`。
   */
  statv?(paths: readonly string[], follow: boolean): FsStatBatchItem[];
  /**
   * 一次往返读 N 个**整文件**（同步），只用于已知小文件（`package.json` 之类）：
   * 响应体受同步 lane 的共享缓冲上限约束，大文件必须走 `open`/`read` 分片。
   *
   * 结果与 `paths` 等长同序；不存在的路径给 `ENOENT`，目录给 `EISDIR`。
   */
  readv?(paths: readonly string[]): FsReadBatchItem[];
}
