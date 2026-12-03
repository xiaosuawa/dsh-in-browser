/**
 * guest 命令：VM 的命令通道（不是 capability 那条路）。
 *
 * 这些用例同时是 node 假面的冒烟测试 —— guest 里的 `node` 就是浏览器 Worker 里的
 * 真 Node 运行时，退出码经 host command 的返回值交回 `kwcmd`。
 */
import { expect, test } from "../fixtures.ts";

test.describe.configure({ mode: "serial" });

test("runs a shell command in the guest", async ({ session }) => {
  const result = await session.exec("echo hello-from-guest");
  expect(result.error).toBeUndefined();
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("hello-from-guest");
});

test("runs the guest node with real Node semantics", async ({ session }) => {
  const result = await session.exec("/run/kw/bin/node -e 'console.log(process.pid > 0, 6 * 7)'");
  expect(result.error).toBeUndefined();
  expect(result.code).toBe(0);
  expect(result.stdout.trim()).toBe("true 42");
});

test("propagates process.exit code back to the shell", async ({ session }) => {
  // 退出码走的是 runtime-host 的 exit 帧 → host command 返回值，不是 JS 异常。
  const result = await session.exec("/run/kw/bin/node -e 'process.exit(7)'");
  expect(result.error).toBeUndefined();
  expect(result.code).toBe(7);
});

test("a swallowed exit sentinel still exits with the requested code", async ({ session }) => {
  // 真 Node 的 process.exit() 不可 catch；我们把退出动作放在抛之前，所以脚本吞掉哨兵
  // 也必须按码退出（否则宿主看到的是 0）。
  const script = "try { process.exit(6) } catch (error) { console.log('swallowed') }";
  const result = await session.exec(`/run/kw/bin/node -e "${script}"`);
  expect(result.code).toBe(6);
});

test("exposes the official dsh CLI on the data-disk home", async ({ session }) => {
  // 真安装把 npm bin 链接到 PATH；镜像里由 /opt/dsh/bin/dsh 分发器补上，两个常见
  // PATH 位置（capd exec 的 /opt/dsh/bin 与 vm.exec 的 /usr/local/bin）都要能解析。
  const version = await session.exec("dsh --version");
  expect(version.error).toBeUndefined();
  expect(version.code).toBe(0);
  expect(version.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/u);

  // `--dump-config` 只组合 profile、不挂载树：能成功说明 CLI 读到了 Web 实例
  // `$DSH_HOME/profiles/web`（同一个数据盘 home），而不是在会话用户的 ~/.dsh 里新建一棵。
  const dump = await session.exec("dsh --profile web --dump-config");
  expect(dump.error).toBeUndefined();
  expect(dump.code).toBe(0);
  expect(dump.stdout).toContain("@deepseek-ai/dsh-base");
  const leaked = await session.exec(
    'for dir in /root/.dsh /data/home/.dsh /home/user/.dsh; do [ -e "$dir" ] && echo "leaked $dir"; done; echo done',
  );
  expect(leaked.stdout).not.toContain("leaked");
});
