/**
 * 冷启动：页面壳 + VM + DSH 一条链走完，且没有未捕获异常。
 *
 * 这是套件的基线 —— 它失败时后面的用例都不用看。
 */
import { expect, test } from "../fixtures.ts";

test.describe.configure({ mode: "serial" });

test("boots to a live DSH with a running VM", async ({ session }) => {
  const status = await session.status();

  expect(status.phase).toBe("live");
  expect(status.failure).toBeNull();
  expect(status.vm.state).toBe("running");
  expect(status.dsh.state).toBe("ready");
  expect(status.dsh.port).toBeGreaterThan(0);
  // guest 里的真实 pid：DSH 是 kwcmd 起的一个真进程。
  expect(status.dsh.pid).toBeGreaterThan(0);

  // cross-origin isolation 是 unkernel 的硬要求；服务端头丢了这里会先炸。
  expect(status.page.crossOriginIsolated).toBe(true);

  // 数据盘默认落在 OPFS（同步文件句柄），不是 IndexedDB。静默降级会让这条先炸：
  // 快照模式、非安全上下文或环境不支持时才会是 idb，那种情况要能在日志里看到原因。
  expect(status.dataDisk.persistent).toBe(true);
  expect(status.dataDisk.backend).toBe("opfs");

  const classes = await session.page.evaluate(() => [...document.body.classList]);
  expect(classes).toContain("live");
  expect(classes).not.toContain("failed");
});

test("boots without uncaught page errors", async ({ session }) => {
  expect(session.errors).toEqual([]);
  // 线程里的 process.exit 曾以 "Uncaught (in promise) Error: process.exit(...)" 的形式漏到
  // 控制台；这条断言防止它悄悄回来。
  const leaked = session.logs.filter((line) => /Uncaught .*process\.exit\(/u.test(line));
  expect(leaked).toEqual([]);
});

/**
 * guest 里两块盘都真的挂上了：`/opt/dsh` 是 erofs（`boot.sh`/capd 都在上面），`/data` 是
 * 数据盘。少了 `/opt/dsh` 时 boot.sh 只会报 `can't open`，所以这条要单独断言。
 */
test("the guest mounted the DSH erofs and the data disk", async ({ session }) => {
  const mounts = await session.exec("cat /proc/mounts");
  expect(mounts.code).toBe(0);
  expect(mounts.stdout).toMatch(/ \/opt\/dsh erofs /u);
  expect(mounts.stdout).toMatch(/ \/data /u);
});

/**
 * capd 的身份与端口：root 跑（1024 以下的 vsock 端口要 `CAP_NET_BIND_SERVICE`），但**新建的
 * 文件仍归会话用户（1000）** —— root 建的 `sudo node` 文件才由它读写。
 */
test("capd runs as root on the low vsock ports, and new files stay the user's", async ({
  session,
}) => {
  const ps = await session.exec("ps -o user,args | grep '[c]apd'");
  expect(ps.code).toBe(0);
  expect(ps.stdout).toMatch(/^root\s+.*capd/mu);

  // ready 行里的两个端口都在 1024 以下：只有 root 能 bind。
  const ready = session.logs.filter((line) => line.includes("##dshweb ready"));
  expect(ready.length).toBeGreaterThan(0);
  const line = ready[ready.length - 1];
  const info = JSON.parse(line.slice(line.indexOf("{"))) as {
    capabilityPort: number;
    dataPort: number;
  };
  expect(info.capabilityPort).toBeLessThan(1024);
  expect(info.capabilityPort).toBeGreaterThan(0);
  expect(info.dataPort).toBeLessThan(1024);
  expect(info.dataPort).toBeGreaterThan(0);

  // 经能力通道新建的文件（capd 是 root）必须仍归 uid 1000，否则用户改不了自己建的文件。
  await session.writeFile("/data/dshhome/owner-probe.txt", "probe");
  const stat = await session.exec("stat -c '%u:%g' /data/dshhome/owner-probe.txt");
  expect(stat.code).toBe(0);
  expect(stat.stdout.trim()).toBe("1000:1000");
});

/**
 * 导出数据盘**不需要停机器**：内核 worker 同时握着内存页与 OPFS 文件，`exportDisk` 直接
 * 把内容交回来。这条同时验证导出确实是 gzip 的 kwsparse，而且导完机器仍在跑。
 */
test("exports the data disk while the machine keeps running", async ({ session }) => {
  const probe = await session.exec("echo dshweb-export-probe > /data/dshhome/export-probe.txt");
  expect(probe.code).toBe(0);

  const result = await session.page.evaluate(async () => {
    const exported = (await (globalThis as any).__dshwebControl("exportDataDisk")) as {
      filename: string;
      sizeBytes: number;
      bytes: Uint8Array;
    };
    return {
      filename: exported.filename,
      sizeBytes: exported.sizeBytes,
      length: exported.bytes.byteLength,
      magic: [exported.bytes[0] ?? 0, exported.bytes[1] ?? 0],
    };
  });

  expect(result.filename).toMatch(/^dshweb-data\.\d{4}-\d{2}-\d{2}\.kwsparse\.gz$/u);
  expect(result.sizeBytes).toBeGreaterThan(0);
  expect(result.length).toBeGreaterThan(0);
  // gzip 魔数：导出的是压缩后的 kwsparse。
  expect(result.magic).toEqual([0x1f, 0x8b]);

  // 导出路径不许把机器停掉：内核 worker 的盘还挂在那儿。
  const status = await session.status();
  expect(status.vm.state).toBe("running");
  expect(status.phase).toBe("live");
});
