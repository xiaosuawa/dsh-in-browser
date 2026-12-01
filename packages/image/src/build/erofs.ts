/**
 * `/opt/dsh` 的**内容**：把降级树（`image:lower` 的产物）打成只读 erofs。
 *
 * guest 把这块盘挂到 `/opt/dsh`（`/dev/wdc`），宿主不下载它 —— VM Worker 按分片 + HTTP
 * Range 懒读。所以这里只关心"能不能挂"和"压缩率够不够小"，不关心宿主怎么读。
 *
 * 需要 `mkfs.erofs`：Linux 上装 `erofs-utils`；Windows 上走 WSL（默认 `Ubuntu-24.04`，
 * 可用 `DSHWEB_WSL_DISTRO` 覆盖），WSL 里同样要装 `erofs-utils`。
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { DSH_EROFS_PATH, LOWERED_DIR } from "../paths.ts";

/**
 * 默认 zstd,15 + 128 KiB 物理簇：unkernel 的内核在 lz4/lz4hc 上读压缩文件会 ENOMEM
 * （见 `ref` 里 `image.sh` 的说明），zstd 是它自己发行版用的算法。mkfs 必须带 libzstd
 * （`erofs-utils` 1.9.4 的 `--with-libzstd`）。
 */
const DEFAULT_COMPRESS = "zstd,15";
/** 128 KiB 物理簇 + 碎片整包：与 unkernel 发行版的默认值一致（压缩率/随机读的折中）。 */
const DEFAULT_OPTS = ["-C131072", "-Efragments"];

export interface ErofsResult {
  readonly path: string;
  readonly bytes: number;
  readonly ms: number;
  readonly via: "native" | "wsl";
}

/** `/mnt/c/...` 形式：WSL 里的 Windows 路径。 */
function wslPath(path: string): string {
  const match = /^([A-Za-z]):[\\/](.*)$/u.exec(path);
  if (match === null) return path.replaceAll("\\", "/");
  return `/mnt/${String(match[1]).toLowerCase()}/${(match[2] as string).replaceAll("\\", "/")}`;
}

function hasNativeMkfs(): boolean {
  const result = spawnSync(process.env.MKFS_EROFS ?? "mkfs.erofs", ["--help"], {
    stdio: "ignore",
  });
  return result.status === 0;
}

/** 打 erofs；`source`/`output` 必须是绝对路径。 */
export function writeDshErofs(
  source: string,
  output: string,
  options: { readonly compress?: string } = {},
): ErofsResult {
  if (!existsSync(source)) {
    throw new Error(`lowered tree is missing: ${source} (run \`pnpm image:lower\` first)`);
  }
  const compress = options.compress ?? process.env.DSHWEB_EROFS_COMPRESS ?? DEFAULT_COMPRESS;
  mkdirSync(dirname(output), { recursive: true });
  rmSync(output, { force: true });
  const started = Date.now();
  const args = [...(compress === "none" ? [] : [`-z${compress}`]), ...DEFAULT_OPTS, output, source];
  let via: ErofsResult["via"] = "native";
  if (hasNativeMkfs()) {
    const result = spawnSync(process.env.MKFS_EROFS ?? "mkfs.erofs", args, { stdio: "inherit" });
    if (result.status !== 0)
      throw new Error(`mkfs.erofs failed with status ${String(result.status)}`);
  } else if (process.platform === "win32") {
    via = "wsl";
    const distro = process.env.DSHWEB_WSL_DISTRO ?? "Ubuntu-24.04";
    const result = spawnSync(
      "wsl",
      [
        "-d",
        distro,
        "-u",
        "root",
        "-e",
        "bash",
        "-lc",
        // 在 WSL 的原生 ext4 上构建：DrvFs 上 mkfs 会慢一个数量级（2m40s vs 30s）。
        [
          "rm -rf /tmp/dshweb-erofs-src && cp -a " +
            JSON.stringify(wslPath(source)) +
            " /tmp/dshweb-erofs-src",
          "mkfs.erofs " +
            args
              .map((value) => JSON.stringify(value))
              .join(" ")
              .replace(JSON.stringify(output), "/tmp/dshweb-erofs.erofs")
              .replace(JSON.stringify(source), "/tmp/dshweb-erofs-src"),
          "cp /tmp/dshweb-erofs.erofs " + JSON.stringify(wslPath(output)),
        ].join(" && "),
      ],
      { stdio: "inherit" },
    );
    if (result.status !== 0) {
      throw new Error(
        `mkfs.erofs failed in WSL (${distro}) with status ${String(result.status)}: ` +
          "install erofs-utils inside WSL (apt install erofs-utils)",
      );
    }
  } else {
    throw new Error("mkfs.erofs not found on PATH (install erofs-utils)");
  }
  return { path: output, bytes: statSync(output).size, ms: Date.now() - started, via };
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const arg = (name: string): string | undefined => {
    const index = args.indexOf(name);
    return index >= 0 ? args[index + 1] : undefined;
  };
  const source = resolve(arg("--tree") ?? LOWERED_DIR);
  const target = resolve(arg("--out") ?? DSH_EROFS_PATH);
  console.log(`[erofs] ${source} -> ${target}`);
  const result = writeDshErofs(
    source,
    target,
    arg("--compress") === undefined ? {} : { compress: arg("--compress") as string },
  );
  console.log(
    `[erofs] ${(result.bytes / 1048576).toFixed(1)} MB in ${(result.ms / 1000).toFixed(1)} s (${result.via})`,
  );
}
