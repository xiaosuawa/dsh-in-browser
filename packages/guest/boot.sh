#!/bin/sh
# guest 启动脚本：补齐 node/pnpm 的绝对路径链接，然后 exec capd。
# capd 用 `##dshweb ready {"capabilityPort":N,"netPort":M}` 行报告两个 vsock 端口。
#
# 本脚本以 **root** 运行（VM Worker spawn 时指定 `user: "root"`）：capd 需要在 1024 以下的
# vsock 端口监听（1017 控制面 / 1019 数据面，避开页面/宿主的端口抢占），而且 guest 里可能执行
# `sudo node …` 这类命令，root 建的文件得由 root 的 capd 读写。会话本身仍是 uid 1000（pty 由
# 页面按默认用户 spawn）。

set -e
# kwcmd 的命令链接由 unkernel 放在 /run/kw/bin（PATH 最前）。这里补上常见的
# 绝对路径，`#!/usr/bin/env node` 与写死 /usr/bin/node 的插件都能命中。
for dir in /usr/local/bin /usr/bin; do
  mkdir -p "$dir"
  ln -sfn /run/kw/bin/node "$dir/node" 2>/dev/null || true
done
if [ -x /run/kw/bin/pnpm ] || [ -L /run/kw/bin/pnpm ]; then
  ln -sfn /run/kw/bin/pnpm /usr/local/bin/pnpm 2>/dev/null || true
fi

# `/opt/dsh`（只读 erofs 盘）已经由 VM Worker 在启动本脚本**之前**挂好：脚本本身就在那个
# 盘上，自举挂载是做不到的。
# capd 先拷到 tmpfs 再执行：erofs 是只读盘，但按需解压的缺页由内核在本地完成（没有宿主
# 往返），拷一份只是避免"镜像在被换页时被卸载"。二进制只有 0.5 MB。
cp /opt/dsh/bin/capd /tmp/capd
chmod 755 /tmp/capd

# 两个 vsock 端口：
#   --vsock-port    控制面（二进制帧：文件能力 + tcp-listen/tcp-unlisten/tcp-stats）
#   --net-port      数据面（一个 TCP socket 一条 vsock 连接；宿主连它拨号，入站由 capd
#                   连宿主 1020）
# 两者必须不同；端口号由 VM Worker 经 DSHWEB_CAP_PORT / DSHWEB_NET_PORT 传入。
# netPort 必须出现在 ready 行里，VM Worker 没有它就无法建数据面连接。
exec /tmp/capd \
  --vsock-port "${DSHWEB_CAP_PORT:-1017}" \
  --net-port "${DSHWEB_NET_PORT:-1019}" \
  --root /
