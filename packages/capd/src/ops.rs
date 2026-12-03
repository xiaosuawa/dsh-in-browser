//! capability opcode 表：**唯一来源**。
//!
//! v3 帧里 op 是 u16 码位（`wire.rs` 只读写码位，不再有 `format!("/{}", op)` 这种字符串
//! 端点）；名字只出现在日志、错误文案与测试里。
//!
//! `packages/runtime/src/capability/ops.ts` 是同一张表的手写镜像，
//! `packages/runtime/test/capd-ops-parity.test.mjs` 用正则读本文件逐项比对（不需要 cargo）。
//! **只增不改**：删掉或重排一个码位等于让旧客户端打到别的端点。

/// 一个 capability op。
///
/// 码位从 1 开始、按声明顺序连续递增；`0` 保留（"未设置"）。`OPS` 的下标 = 码位 - 1，
/// 所以 `from_code` 是一次下标查找而不是 53 个分支。
#[repr(u16)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Op {
    // 文件能力
    Ping = 1,
    Read = 2,
    ReadRange = 3,
    Readv = 4,
    Write = 5,
    WriteRange = 6,
    // 7 是**已删除**的 `append` 端点：码位保留（`from_code` 是下标查找，空洞会让后面的
    // 码位整体错位），解码时返回 `None`，处理分支已删。
    Reserved7 = 7,
    Stat = 8,
    Lstat = 9,
    Statv = 10,
    Readdir = 11,
    Mkdir = 12,
    Rm = 13,
    Rename = 14,
    Link = 15,
    Chmod = 16,
    Truncate = 17,
    Realpath = 18,
    Access = 19,
    Symlink = 20,
    Readlink = 21,
    Chown = 22,
    Utimes = 23,
    Mkdtemp = 24,
    CopyFile = 25,
    Statfs = 26,
    // fd 能力（fd 号按 realm 分表，见 `fs::RealmFds`）
    FdOpen = 27,
    FdClose = 28,
    FdRead = 29,
    FdWrite = 30,
    FdFstat = 31,
    FdTruncate = 32,
    FdChmod = 33,
    FdChown = 34,
    FdFutimes = 35,
    FdSync = 36,
    FdDatasync = 37,
    FdFlock = 38,
    // /proc 视图与信号（capd 侧只读 /proc，kill 只对 capd 启动的子进程）
    ProcDump = 39,
    ProcDetail = 40,
    Kill = 41,
    // TCP 控制面（数据面是 mux vsock 平面）：只有 listen/unlisten/stats 还在用。
    // 42/44/45 是**已删除**的旧 token 平面端点（tcp-connect / tcp-accept / tcp-close）：
    // 码位保留是为了让旧客户端不会打到别的端点上（`from_code` 是下标查找），解码时一律
    // 返回 `None`（未知端点），不再有对应的处理分支。
    Reserved42 = 42,
    TcpListen = 43,
    Reserved44 = 44,
    Reserved45 = 45,
    TcpUnlisten = 46,
    TcpStats = 47,
    // 进程能力：由 VM Worker 的 `guest-process.ts` 直接服务，**不过 vsock**；码位在这里
    // 是因为客户端编码的帧必须能被解析（VM Worker 用 `peekWireRequestOp` 分桶）。
    ProcSpawn = 48,
    ProcPoll = 49,
    ProcWait = 50,
    ProcStdin = 51,
    ProcStdinEof = 52,
    ProcKill = 53,
    /// guest 内 DNS（`getaddrinfo`）：node 的 `dns.lookup` 走它，域名由 unkernel 的解析器
    /// 换成 198.18/15 的假地址，connect 时再由内核映射到真实目标。
    DnsResolve = 54,
}

/// 全部 op，按码位顺序排列（`from_code` 依赖这个顺序）。
pub const OPS: &[Op] = &[
    Op::Ping,
    Op::Read,
    Op::ReadRange,
    Op::Readv,
    Op::Write,
    Op::WriteRange,
    Op::Reserved7,
    Op::Stat,
    Op::Lstat,
    Op::Statv,
    Op::Readdir,
    Op::Mkdir,
    Op::Rm,
    Op::Rename,
    Op::Link,
    Op::Chmod,
    Op::Truncate,
    Op::Realpath,
    Op::Access,
    Op::Symlink,
    Op::Readlink,
    Op::Chown,
    Op::Utimes,
    Op::Mkdtemp,
    Op::CopyFile,
    Op::Statfs,
    Op::FdOpen,
    Op::FdClose,
    Op::FdRead,
    Op::FdWrite,
    Op::FdFstat,
    Op::FdTruncate,
    Op::FdChmod,
    Op::FdChown,
    Op::FdFutimes,
    Op::FdSync,
    Op::FdDatasync,
    Op::FdFlock,
    Op::ProcDump,
    Op::ProcDetail,
    Op::Kill,
    Op::Reserved42,
    Op::TcpListen,
    Op::Reserved44,
    Op::Reserved45,
    Op::TcpUnlisten,
    Op::TcpStats,
    Op::ProcSpawn,
    Op::ProcPoll,
    Op::ProcWait,
    Op::ProcStdin,
    Op::ProcStdinEof,
    Op::ProcKill,
    Op::DnsResolve,
];

impl Op {
    /// 帧里的 u16 码位。
    pub const fn code(self) -> u16 {
        self as u16
    }

    /// 端点名（与 TS 侧 `ops.ts` 的 `name` 逐字相同）。
    pub const fn name(self) -> &'static str {
        match self {
            Op::Ping => "ping",
            Op::Read => "read",
            Op::ReadRange => "read-range",
            Op::Readv => "readv",
            Op::Write => "write",
            Op::WriteRange => "write-range",
            Op::Reserved7 => "reserved-7",
            Op::Stat => "stat",
            Op::Lstat => "lstat",
            Op::Statv => "statv",
            Op::Readdir => "readdir",
            Op::Mkdir => "mkdir",
            Op::Rm => "rm",
            Op::Rename => "rename",
            Op::Link => "link",
            Op::Chmod => "chmod",
            Op::Truncate => "truncate",
            Op::Realpath => "realpath",
            Op::Access => "access",
            Op::Symlink => "symlink",
            Op::Readlink => "readlink",
            Op::Chown => "chown",
            Op::Utimes => "utimes",
            Op::Mkdtemp => "mkdtemp",
            Op::CopyFile => "copy-file",
            Op::Statfs => "statfs",
            Op::FdOpen => "fd-open",
            Op::FdClose => "fd-close",
            Op::FdRead => "fd-read",
            Op::FdWrite => "fd-write",
            Op::FdFstat => "fd-fstat",
            Op::FdTruncate => "fd-truncate",
            Op::FdChmod => "fd-chmod",
            Op::FdChown => "fd-chown",
            Op::FdFutimes => "fd-futimes",
            Op::FdSync => "fd-sync",
            Op::FdDatasync => "fd-datasync",
            Op::FdFlock => "fd-flock",
            Op::ProcDump => "proc-dump",
            Op::ProcDetail => "proc-detail",
            Op::Kill => "kill",
            Op::Reserved42 => "reserved-42",
            Op::TcpListen => "tcp-listen",
            Op::Reserved44 => "reserved-44",
            Op::Reserved45 => "reserved-45",
            Op::TcpUnlisten => "tcp-unlisten",
            Op::TcpStats => "tcp-stats",
            Op::ProcSpawn => "proc-spawn",
            Op::ProcPoll => "proc-poll",
            Op::ProcWait => "proc-wait",
            Op::ProcStdin => "proc-stdin",
            Op::ProcStdinEof => "proc-stdin-eof",
            Op::ProcKill => "proc-kill",
            Op::DnsResolve => "dns-resolve",
        }
    }

    /// 码位 → op；`0`、越界码位与空洞都返回 `None`。
    pub fn from_code(code: u16) -> Option<Op> {
        if code == 0 {
            return None;
        }
        let op = OPS.get(usize::from(code - 1)).copied()?;
        // 防御：`OPS` 的顺序必须与码位一致，否则这里会把请求打到别的端点上。
        debug_assert_eq!(op.code(), code);
        match op {
            // 已删除的端点（append / 旧 token 平面）：码位保留，解码即"未知端点"。
            Op::Reserved7 | Op::Reserved42 | Op::Reserved44 | Op::Reserved45 => None,
            _ => Some(op),
        }
    }

    /// TCP 桥控制面 op（`main` 用它决定交给 `tcp` 还是 `fs`）。
    pub const fn is_tcp(self) -> bool {
        matches!(self, Op::TcpListen | Op::TcpUnlisten | Op::TcpStats)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn codes_are_dense_and_ordered() {
        // `from_code` 是下标查找，前提是码位 = 下标 + 1 且没有空洞。
        for (index, op) in OPS.iter().enumerate() {
            assert_eq!(
                usize::from(op.code()),
                index + 1,
                "{} is out of order in OPS",
                op.name()
            );
        }
        assert_eq!(Op::from_code(0), None);
        assert_eq!(Op::from_code(1), Some(Op::Ping));
        assert_eq!(
            Op::from_code(u16::try_from(OPS.len()).expect("op count fits in u16")),
            Some(*OPS.last().expect("at least one op"))
        );
        assert_eq!(Op::from_code(OPS.len() as u16 + 1), None);
    }

    #[test]
    fn names_are_unique() {
        let mut seen = HashSet::new();
        for op in OPS {
            assert!(seen.insert(op.name()), "duplicate op name: {}", op.name());
        }
    }

    #[test]
    fn only_tcp_ops_are_tcp() {
        assert!(Op::TcpListen.is_tcp());
        assert!(Op::TcpStats.is_tcp());
        assert!(!Op::Ping.is_tcp());
        assert!(!Op::ProcSpawn.is_tcp());
        assert!(!Op::FdOpen.is_tcp());
    }

    #[test]
    fn removed_append_code_decodes_to_nothing() {
        // 7 曾是 append：码位保留，解码必须是 None（相邻码位不移动）。
        assert_eq!(Op::from_code(7), None, "code 7 must stay removed");
        assert_eq!(Op::from_code(6), Some(Op::WriteRange));
        assert_eq!(Op::from_code(8), Some(Op::Stat));
    }

    #[test]
    fn removed_token_plane_codes_decode_to_nothing() {
        // 42/44/45 曾是 tcp-connect / tcp-accept / tcp-close：码位保留，解码必须是 None。
        for code in [42u16, 44, 45] {
            assert_eq!(Op::from_code(code), None, "code {code} must stay removed");
        }
        // 相邻的仍在用的码位不受影响（旧客户端不会打到别的端点上）。
        assert_eq!(Op::from_code(43), Some(Op::TcpListen));
        assert_eq!(Op::from_code(46), Some(Op::TcpUnlisten));
        assert_eq!(Op::from_code(47), Some(Op::TcpStats));
    }
}
