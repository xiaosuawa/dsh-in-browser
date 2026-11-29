/**
 * 探测当前环境能不能创建 symlink。
 *
 * Windows 上这取决于开发者模式 / `SeCreateSymbolicLinkPrivilege` / 组策略：同一个仓库
 * 在有的机器上链接能建、有的机器上被拒，所以测试不能按 `process.platform` 假设，而要
 * 问文件系统。真正的构建环境（Linux）恒为 true。
 */
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** 在临时目录里真的建一次文件软链；没有权限时返回 false。 */
export function canCreateSymlinks() {
  const dir = mkdtempSync(join(tmpdir(), "dshweb-symlink-probe-"));
  try {
    const target = join(dir, "target.txt");
    writeFileSync(target, "probe");
    symlinkSync(target, join(dir, "link.txt"));
    return true;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
