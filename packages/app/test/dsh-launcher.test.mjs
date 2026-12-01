/**
 * profile 引导的软链布局：`@deepseek-ai` 只挂在 `$DSH_HOME/node_modules`，**不进** profile 自己的
 * `node_modules`。
 *
 * 背景（回归的正是这条）：profile 是 pnpm 的工程目录，DSH 给的 `pnpm-workspace.yaml` 是
 * `node-linker: hoisted`，pnpm 于是默认 `prefer-symlinked-executables`。`linkBins` 会扫描整个
 * `node_modules`，并对每个 bin 的**源文件** `chmod 0755`；软链一旦放在 profile 的
 * `node_modules` 里，pnpm 就会顺着它 chmod 只读 erofs 上的官方包（`@deepseek-ai/dsh`、
 * `@deepseek-ai/cordis` 都带 bin），`pnpm add` 必报 EROFS。老版本留下的那条软链由
 * `prepareProfile` 启动时清掉；同名真目录（用户自己装过官方包）不能动。
 */
import assert from "node:assert/strict";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { prepareProfile, treeAliases } from "../src/dsh-launcher.ts";

/** `ProfileFs` 的宿主假面：语义直接落到临时目录（capd 的路径接口同形状）。 */
function nodeFs() {
  const missing = (error) => error?.code === "ENOENT" || error?.code === "ENOTDIR";
  /**
   * 软链 → 当初 `symlink()` 收到的目标文本。capd 存的就是这串字符串，`readlink` 原样吐回；
   * Windows 的 junction 会把分隔符归一化，所以这里自己记一份，避免测试受宿主细节影响。
   */
  const linkTargets = new Map();
  return {
    async mkdir(target, recursive) {
      mkdirSync(target, { recursive });
    },
    async exists(target) {
      try {
        statSync(target);
        return true;
      } catch (error) {
        if (missing(error)) return false;
        throw error;
      }
    },
    async lstat(target) {
      try {
        const stats = lstatSync(target);
        if (stats.isSymbolicLink()) return "link";
        if (stats.isDirectory()) return "directory";
        return "other";
      } catch (error) {
        if (missing(error)) return null;
        throw error;
      }
    },
    async readlink(target) {
      const recorded = linkTargets.get(path.resolve(target));
      if (recorded !== undefined) return recorded;
      try {
        return readlinkSync(target);
      } catch (error) {
        if (missing(error)) return null;
        throw error;
      }
    },
    async symlink(target, link) {
      // Windows 上目录软链要用 junction（不需要管理员）；Linux 上就是普通软链。
      symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
      linkTargets.set(path.resolve(link), target);
    },
    async readFile(target) {
      return readFileSync(target, "utf8");
    },
    async writeFile(target, data) {
      writeFileSync(target, data);
    },
    async unlink(target) {
      unlinkSync(target);
    },
  };
}

/** 一个临时 $DSH_HOME + 只有 `@deepseek-ai` 一棵子树的 `/opt/dsh` 替身。 */
function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), "dshweb-profile-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dshHome = path.join(root, "data", "dshhome");
  const dshTree = path.join(root, "opt", "dsh");
  mkdirSync(path.join(dshTree, "node_modules", "@deepseek-ai", "dsh", "lib"), { recursive: true });
  return { dshHome, dshTree };
}

const isLink = (target) => lstatSync(target).isSymbolicLink();

test("新 home：软链挂在 $DSH_HOME/node_modules，profile 的 node_modules 里没有", async (t) => {
  const { dshHome, dshTree } = fixture(t);
  const logs = [];
  const { profileDir } = await prepareProfile({
    fs: nodeFs(),
    dshTree,
    dshHome,
    profile: "web",
    llm: undefined,
    log: (text) => logs.push(text),
  });

  assert.equal(profileDir, `${dshHome}/profiles/web`);
  assert.equal(isLink(path.join(dshHome, "node_modules", "@deepseek-ai")), true);
  assert.deepEqual(readdirSync(path.join(dshHome, "profiles", "web", "node_modules")), []);
  assert.deepEqual(logs, []);
});

test("老 profile：profile 里的 @deepseek-ai 软链被清掉（否则 pnpm 会 chmod 只读树）", async (t) => {
  const { dshHome, dshTree } = fixture(t);
  const fs = nodeFs();
  const profileModules = path.join(dshHome, "profiles", "web", "node_modules");
  const staleLink = path.join(profileModules, "@deepseek-ai");
  mkdirSync(profileModules, { recursive: true });
  // 与 launcher 当年的写法一致：目标就是树里的 `<scope>`（同一串字符串）。
  await fs.symlink(`${dshTree}/node_modules/@deepseek-ai`, staleLink);

  const logs = [];
  await prepareProfile({
    fs,
    dshTree,
    dshHome,
    profile: "web",
    llm: undefined,
    log: (text) => logs.push(text),
  });

  assert.equal(lstatSync(staleLink, { throwIfNoEntry: false }), undefined);
  assert.equal(isLink(path.join(dshHome, "node_modules", "@deepseek-ai")), true);
  assert.match(logs.join("\n"), /removed the stale .*@deepseek-ai symlink/u);
});

test("profile 里的同名真目录不动（用户自己装过官方包）", async (t) => {
  const { dshHome, dshTree } = fixture(t);
  const realDir = path.join(dshHome, "profiles", "web", "node_modules", "@deepseek-ai");
  mkdirSync(path.join(realDir, "dsh"), { recursive: true });

  const logs = [];
  await prepareProfile({
    fs: nodeFs(),
    dshTree,
    dshHome,
    profile: "web",
    llm: undefined,
    log: (text) => logs.push(text),
  });

  assert.equal(statSync(realDir).isDirectory(), true);
  assert.equal(isLink(path.join(dshHome, "node_modules", "@deepseek-ai")), true);
  assert.deepEqual(logs, []);
});

test("profile 里指向别处的同名软链不动（不是我们建的）", async (t) => {
  const { dshHome, dshTree } = fixture(t);
  const fs = nodeFs();
  const profileModules = path.join(dshHome, "profiles", "web", "node_modules");
  const foreignLink = path.join(profileModules, "@deepseek-ai");
  const foreignTarget = path.join(dshHome, "vendor", "deepseek-ai");
  mkdirSync(foreignTarget, { recursive: true });
  mkdirSync(profileModules, { recursive: true });
  await fs.symlink(foreignTarget, foreignLink);

  const logs = [];
  await prepareProfile({
    fs,
    dshTree,
    dshHome,
    profile: "web",
    llm: undefined,
    log: (text) => logs.push(text),
  });

  assert.equal(lstatSync(foreignLink, { throwIfNoEntry: false })?.isSymbolicLink(), true);
  assert.equal(isLink(path.join(dshHome, "node_modules", "@deepseek-ai")), true);
  assert.deepEqual(logs, []);
});

test("tree aliases 只覆盖 $DSH_HOME 那一层软链", () => {
  assert.deepEqual(treeAliases("/data/dshhome", "/opt/dsh"), [
    { from: "/data/dshhome/node_modules/@deepseek-ai", to: "/opt/dsh/node_modules/@deepseek-ai" },
  ]);
});

test("上次被刷新打断的保存：profile 的写者锁在启动时清掉", async (t) => {
  const { dshHome, dshTree } = fixture(t);
  const profileDir = path.join(dshHome, "profiles", "web");
  mkdirSync(profileDir, { recursive: true });
  // 与 DSH 的 `withFileLock` 写的一致：只有持有者的 pid。
  const lock = path.join(profileDir, "package.json.lock");
  writeFileSync(lock, "156\n");

  const logs = [];
  await prepareProfile({
    fs: nodeFs(),
    dshTree,
    dshHome,
    profile: "web",
    llm: undefined,
    log: (text) => logs.push(text),
  });

  assert.equal(lstatSync(lock, { throwIfNoEntry: false }), undefined);
  assert.match(logs.join("\n"), /removed a stale writer lock .*package\.json\.lock/u);
});

test("登录凭证的写者锁同样清掉（同一个原子写实现）", async (t) => {
  const { dshHome, dshTree } = fixture(t);
  mkdirSync(dshHome, { recursive: true });
  const lock = path.join(dshHome, ".credentials.yaml.lock");
  writeFileSync(lock, "156\n");

  const logs = [];
  await prepareProfile({
    fs: nodeFs(),
    dshTree,
    dshHome,
    profile: "web",
    llm: undefined,
    log: (text) => logs.push(text),
  });

  assert.equal(lstatSync(lock, { throwIfNoEntry: false }), undefined);
  assert.match(logs.join("\n"), /removed a stale writer lock .*\.credentials\.yaml\.lock/u);
});

test("同名的目录不是原子写的锁：留着（不递归删用户的东西）", async (t) => {
  const { dshHome, dshTree } = fixture(t);
  const profileDir = path.join(dshHome, "profiles", "web");
  const lock = path.join(profileDir, "package.json.lock");
  mkdirSync(lock, { recursive: true });

  const logs = [];
  await prepareProfile({
    fs: nodeFs(),
    dshTree,
    dshHome,
    profile: "web",
    llm: undefined,
    log: (text) => logs.push(text),
  });

  assert.equal(statSync(lock).isDirectory(), true);
  assert.match(logs.join("\n"), /stale writer lock is not a regular file/u);
});
