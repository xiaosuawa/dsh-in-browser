/**
 * 索引宿主的"内容宿主"（测试用）：把同一份文件内容放在内存里。
 *
 * 生产里内容是 capd（guest 的 erofs），测试里没必要起 VM：索引只负责元数据，内容宿主
 * 提供 `open`/`read`/`close`/`fstat`/`readv` 就够了。其它方法一律抛 —— 索引宿主不该调它们。
 */
import { DIRENT_DIR, DIRENT_FILE, errnoOf } from "../../src/fs-host.ts";

/**
 * @param files - `{ "/abs/path": content }`；content 是 string 或 bytes。
 * @param dirs - 需要能 `open` 的目录（例如 `fsync(dirfd)` 的场景）。
 */
export function createIndexContent(files, dirs = []) {
  const encoder = new TextEncoder();
  const blobs = new Map();
  for (const [path, content] of Object.entries(files)) {
    blobs.set(path, typeof content === "string" ? encoder.encode(content) : content);
  }
  const dirSet = new Set(dirs);
  const opened = new Map();
  let nextFd = 100;
  const calls = { open: 0, read: 0, close: 0, readv: 0 };
  const unexpected = (name) => () => {
    throw new Error(`index host must not call the content host for ${name}`);
  };
  const fdOf = (fd) => {
    const state = opened.get(fd);
    if (state === undefined) {
      throw Object.assign(new Error(`EBADF: fd ${fd}`), { code: "EBADF", errno: -9 });
    }
    return state;
  };
  const statsOf = (bytes, dir) => ({
    dev: 1,
    mode: dir ? 0o040755 : 0o100644,
    nlink: dir ? 2 : 1,
    uid: 0,
    gid: 0,
    rdev: 0,
    blksize: 4096,
    ino: 1,
    size: dir ? 4096 : bytes.byteLength,
    blocks: 1,
    atimeMs: 0,
    mtimeMs: 0,
    ctimeMs: 0,
    birthtimeMs: 0,
  });

  return {
    calls,
    host: {
      open(path) {
        calls.open += 1;
        const bytes = blobs.get(path);
        if (bytes === undefined && !dirSet.has(path)) {
          throw Object.assign(new Error(`ENOENT: open '${path}'`), {
            code: "ENOENT",
            errno: -2,
            path,
            syscall: "open",
          });
        }
        const fd = nextFd++;
        opened.set(fd, {
          path,
          bytes: bytes ?? new Uint8Array(0),
          position: 0,
          dir: bytes === undefined,
        });
        return fd;
      },
      close(fd) {
        calls.close += 1;
        opened.delete(fd);
      },
      read(fd, buffer, offset, length, position) {
        calls.read += 1;
        const state = fdOf(fd);
        const start = position ?? state.position;
        const slice = state.bytes.subarray(start, Math.min(state.bytes.length, start + length));
        buffer.set(slice, offset);
        if (position === null || position === undefined) state.position = start + slice.length;
        return slice.length;
      },
      fstat(fd) {
        const state = fdOf(fd);
        return statsOf(state.bytes, state.dir);
      },
      readv(paths) {
        calls.readv += 1;
        return paths.map((path) => {
          const bytes = blobs.get(path);
          if (bytes !== undefined) return { content: bytes };
          return { code: dirSet.has(path) ? "EISDIR" : "ENOENT" };
        });
      },
      fsync() {},
      fdatasync() {},
      statfs: () => statsOf(new Uint8Array(0), true),
      stat: unexpected("stat"),
      readdir: unexpected("readdir"),
      realpath: unexpected("realpath"),
      readlink: unexpected("readlink"),
      access: unexpected("access"),
      write: unexpected("write"),
      mkdir: unexpected("mkdir"),
      rmdir: unexpected("rmdir"),
      unlink: unexpected("unlink"),
      rename: unexpected("rename"),
      symlink: unexpected("symlink"),
      link: unexpected("link"),
      chmod: unexpected("chmod"),
      chown: unexpected("chown"),
      utimes: unexpected("utimes"),
      futimes: unexpected("futimes"),
      truncate: unexpected("truncate"),
      copyFile: unexpected("copyFile"),
      mkdtemp: unexpected("mkdtemp"),
      fchmod: unexpected("fchmod"),
      fchown: unexpected("fchown"),
      ftruncate: unexpected("ftruncate"),
    },
  };
}

/** 索引记录（从同一份 files 生成；`hints` 可覆盖 format/lowered）。 */
export function recordsOf(files, hints = {}) {
  const encoder = new TextEncoder();
  return Object.entries(files).map(([path, content], index) => ({
    path,
    type: "f",
    mode: 0o644,
    size: encoder.encode(content).byteLength,
    mtimeMs: 1_700_000_000_000 + index,
    ...hints[path],
  }));
}

/** 目录记录（索引需要目录节点存在，`readdir` 才走得通）。 */
export function dirRecord(path, mtimeMs = 1_700_000_000_000) {
  return { path, type: "d", mode: 0o755, size: 0, mtimeMs };
}

export { DIRENT_DIR, DIRENT_FILE, errnoOf };
