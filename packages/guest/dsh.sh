#!/bin/sh
# guest 里的 `dsh` 命令：官方 CLI（`@deepseek-ai/dsh/lib/bin.js`）的启动器。
#
# 真实安装把 npm 包的 bin 链接进 PATH；本镜像只装配安装树，没有那条链接
# （`/opt/dsh` 是只读 erofs，`/opt/dsh/bin` 里只有启动层）。分发器做三件事：
#   1) 用 guest 的 node（`/usr/bin/node`，kwbox host command）执行官方 CLI；
#   2) 默认 `DSH_HOME=/data/dshhome` —— 与 Web 壳启动 DSH 时同一份数据盘 home，
#      而不是会话用户的 `~/.dsh`；
#   3) PATH 里带 `/opt/dsh/bin`，`dsh plugin` 需要的 pnpm 与树内工具都能解析。
#
# 为什么经 `/tmp` 的启动器而不是直接 `node .../lib/bin.js`：官方 bin.js 的自运行壳
# 是 `if (import.meta.main) await runCli()`，它用**相对动态 import** 载入
# `.dsh-chunks`；在本运行时里，从只读树内的入口发起的这条动态 import 不会返回
# （命令只能等到被信号杀掉）。启动器放在 `/tmp`（树外）、用**绝对路径** import
# 官方 bin.js，再调用它导出的 `runCli()` —— 这是 Node 24 embedded CLI 的入口，
# 参数、process.argv、退出码仍由官方 CLI 自己决定。
set -e

TREE=${DSHWEB_DSH_TREE:-/opt/dsh}
CLI=$TREE/node_modules/@deepseek-ai/dsh/lib/bin.js
# 按 uid 分开：/tmp 的 sticky 位不允许一个用户 rename 掉另一个用户的文件，
# root 先跑过一次 `dsh` 之后，uid 1000 的终端也必须能写自己的启动器。
LAUNCHER=/tmp/.dshweb-dsh-cli.$(id -u).mjs

if [ ! -f "$CLI" ]; then
  echo "dsh: the DSH CLI entry is missing: $CLI (rebuild the image with pnpm image:build)" >&2
  exit 127
fi

# 与 packages/app/src/dsh-launcher.ts 的 bootstrapEnv 保持一致：Web 壳里跑的 DSH
# 用这个 home，终端里再起的 CLI 必须落在同一份 profile/凭证上。
: "${DSH_HOME:=/data/dshhome}"
export DSH_HOME
: "${DSH_TELEMETRY:=0}"
export DSH_TELEMETRY
export DSHWEB_DSH_TREE="$TREE"

PATH="$TREE/bin:/usr/local/bin:/usr/bin:/bin${PATH:+:$PATH}"
export PATH

if [ -x /usr/bin/node ]; then
  NODE=/usr/bin/node
elif command -v node >/dev/null 2>&1; then
  NODE=node
else
  echo "dsh: no node executable is available on PATH" >&2
  exit 127
fi

# 每次重写、临时文件 + rename：并发调用各自拿到完整文件，不会读到半截。
# umask 只包住这次写入，不能留给 exec 之后的 CLI（DSH 自己的文件权限要按默认来）。
UMASK=$(umask)
umask 077
TMP=$LAUNCHER.$$
cat > "$TMP" <<'DSHWEB_DSH_LAUNCHER'
const tree = process.env.DSHWEB_DSH_TREE || "/opt/dsh";
const { runCli } = await import(`${tree}/node_modules/@deepseek-ai/dsh/lib/bin.js`);
await runCli();
DSHWEB_DSH_LAUNCHER
mv -f "$TMP" "$LAUNCHER"
umask "$UMASK"

exec "$NODE" "$LAUNCHER" "$@"
