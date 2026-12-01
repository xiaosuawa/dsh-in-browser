/**
 * "读整个文件"的唯一实现（`readFileBytes`）与 `readFileUtf8` 的接线：
 * 一次 `readv` 拿回内容；不可用/超预算/整单失败才退回 open + 分块读。
 *
 * 断言的是**调用次数**：`fs.readFileSync(path, 'utf8')` 在 capd 上曾经是
 * open + 64 KiB 循环 read + close（3–4 次往返），这条测试钉住"默认只付一次"。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createFsBinding } from "../src/fs/binding.ts";
import { readFileBytes } from "../src/fs/host.ts";

const encoder = new TextEncoder();

/**
 * 最小宿主：`readv` 由调用方决定行为，`open`/`read`/`close` 走一条内存文件。
 *
 * `read` 按 `position === null` 的顺序读（`readAllFromFd` 就是这么用的）。
 */
function createHost(options = {}) {
  const content = encoder.encode(options.content ?? "hello");
  const calls = { readv: 0, open: 0, read: 0, close: 0, fstat: 0 };
  let position = 0;
  const host = {
    open() {
      calls.open += 1;
      position = 0;
      return 7;
    },
    close() {
      calls.close += 1;
    },
    read(_fd, buffer, offset, length) {
      calls.read += 1;
      const slice = content.subarray(position, Math.min(content.length, position + length));
      buffer.set(slice, offset);
      position += slice.length;
      return slice.length;
    },
    fstat() {
      calls.fstat += 1;
      return { size: content.length };
    },
    stat() {
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    },
    readdir: () => [],
    realpath: (path) => path,
    readlink() {
      throw Object.assign(new Error("EINVAL"), { code: "EINVAL" });
    },
    access() {},
    statfs: () => ({}),
    mkdir() {},
    rmdir() {},
    unlink() {},
    rename() {},
    symlink() {},
    link() {},
    chmod() {},
    chown() {},
    utimes() {},
    futimes() {},
    truncate() {},
    copyFile() {},
    mkdtemp: () => "/tmp/x",
    fchmod() {},
    fchown() {},
    ftruncate() {},
    fsync() {},
    fdatasync() {},
    write() {
      return 0;
    },
  };
  if (options.readv !== undefined) {
    host.readv = (paths) => {
      calls.readv += 1;
      return options.readv(paths, content);
    };
  }
  return { host, calls, content };
}

test("readFileBytes：一次 readv 拿回整文件，不 open", () => {
  const { host, calls, content } = createHost({ readv: () => [{ content }] });
  assert.equal(new TextDecoder().decode(readFileBytes(host, "/x")), "hello");
  assert.deepEqual(calls, { readv: 1, open: 0, read: 0, close: 0, fstat: 0 });
});

test("readFileBytes：EFBIG 退回 open + 分块读", () => {
  const { host, calls } = createHost({ readv: () => [{ code: "EFBIG" }] });
  assert.equal(new TextDecoder().decode(readFileBytes(host, "/x")), "hello");
  assert.equal(calls.readv, 1);
  assert.equal(calls.open, 1);
  assert.equal(calls.close, 1);
  assert.ok(calls.read >= 2, "读到 EOF 才算结束（数据 + 一次 0）");
});

test("readFileBytes：整单抛错（共享缓冲装不下）退回分片读", () => {
  const { host, calls } = createHost({
    readv: () => {
      throw Object.assign(new Error("ERR_DSH_CAP_SYNC_TOO_LARGE"), {
        code: "ERR_DSH_CAP_SYNC_TOO_LARGE",
      });
    },
  });
  assert.equal(new TextDecoder().decode(readFileBytes(host, "/x")), "hello");
  assert.equal(calls.open, 1);
});

test("readFileBytes：真实错误（ENOENT）原样抛出，不退回", () => {
  const { host, calls } = createHost({ readv: () => [{ code: "ENOENT" }] });
  assert.throws(
    () => readFileBytes(host, "/missing"),
    (error) => error.code === "ENOENT" && error.syscall === "open" && error.path === "/missing",
  );
  assert.equal(calls.open, 0);
});

test("readFileBytes：宿主没有 readv 时直接分块读", () => {
  const { host, calls } = createHost();
  assert.equal(new TextDecoder().decode(readFileBytes(host, "/x")), "hello");
  assert.equal(calls.open, 1);
});

test("readFileUtf8：路径形态走 readv，fd 形态走分块读", () => {
  const { host, calls } = createHost({ readv: () => [{ content: encoder.encode("cfg") }] });
  const binding = createFsBinding(host);
  assert.equal(binding.readFileUtf8("/x", 0), "cfg");
  assert.equal(calls.readv, 1);
  assert.equal(calls.open, 0);
  // fd 形态：句柄可能是 /proc 或管道，不能假设能 readv（这里读的是宿主的内存文件）。
  assert.equal(binding.readFileUtf8(3, 0), "hello");
  assert.equal(calls.readv, 1);
  assert.ok(calls.read >= 1);
});
