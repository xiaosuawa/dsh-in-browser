/**
 * capability opcode 表：`packages/capd/src/ops.rs` 的手写镜像。
 *
 * v3 帧里 op 是 u16 码位（`wire.ts` 只读写码位），名字只出现在日志、错误文案与诊断里。
 * 两张表必须逐项相同：`test/capd-ops-parity.test.mjs` 用正则读 `ops.rs` 与这里比对
 * （不需要 cargo，CI 里直接跑）。
 *
 * **只增不改**：删掉或重排一个码位等于让旧客户端打到别的端点。
 */

export interface CapabilityOpEntry {
  /** 帧里的 u16 码位；从 1 开始、连续，`0` 保留。 */
  readonly code: number;
  /** 端点名（与 `ops.rs` 的 `Op::name` 逐字相同）。 */
  readonly name: string;
}

/** 全部 op，按码位顺序排列。 */
export const CAPABILITY_OPS: readonly CapabilityOpEntry[] = [
  { code: 1, name: "ping" },
  { code: 2, name: "read" },
  { code: 3, name: "read-range" },
  { code: 4, name: "readv" },
  { code: 5, name: "write" },
  { code: 6, name: "write-range" },
  { code: 7, name: "append" },
  { code: 8, name: "stat" },
  { code: 9, name: "lstat" },
  { code: 10, name: "statv" },
  { code: 11, name: "readdir" },
  { code: 12, name: "mkdir" },
  { code: 13, name: "rm" },
  { code: 14, name: "rename" },
  { code: 15, name: "link" },
  { code: 16, name: "chmod" },
  { code: 17, name: "truncate" },
  { code: 18, name: "realpath" },
  { code: 19, name: "access" },
  { code: 20, name: "symlink" },
  { code: 21, name: "readlink" },
  { code: 22, name: "chown" },
  { code: 23, name: "utimes" },
  { code: 24, name: "mkdtemp" },
  { code: 25, name: "copy-file" },
  { code: 26, name: "statfs" },
  { code: 27, name: "fd-open" },
  { code: 28, name: "fd-close" },
  { code: 29, name: "fd-read" },
  { code: 30, name: "fd-write" },
  { code: 31, name: "fd-fstat" },
  { code: 32, name: "fd-truncate" },
  { code: 33, name: "fd-chmod" },
  { code: 34, name: "fd-chown" },
  { code: 35, name: "fd-futimes" },
  { code: 36, name: "fd-sync" },
  { code: 37, name: "fd-datasync" },
  { code: 38, name: "fd-flock" },
  { code: 39, name: "proc-dump" },
  { code: 40, name: "proc-detail" },
  { code: 41, name: "kill" },
  { code: 42, name: "reserved-42" },
  { code: 43, name: "tcp-listen" },
  { code: 44, name: "reserved-44" },
  { code: 45, name: "reserved-45" },
  { code: 46, name: "tcp-unlisten" },
  { code: 47, name: "tcp-stats" },
  { code: 48, name: "proc-spawn" },
  { code: 49, name: "proc-poll" },
  { code: 50, name: "proc-wait" },
  { code: 51, name: "proc-stdin" },
  { code: 52, name: "proc-stdin-eof" },
  { code: 53, name: "proc-kill" },
  { code: 54, name: "dns-resolve" },
];

const codesByName = new Map<string, number>(CAPABILITY_OPS.map((op) => [op.name, op.code]));
const namesByCode = new Map<number, string>(CAPABILITY_OPS.map((op) => [op.code, op.name]));

/** op 名 → 码位；未知 op 抛 EINVAL（不猜、不退化）。 */
export function opcodeOf(op: string): number {
  const code = codesByName.get(op);
  if (code === undefined) {
    throw Object.assign(new Error(`unknown capability op: ${op}`), { code: "EINVAL" });
  }
  return code;
}

/** 码位 → op 名；未知码位返回 `null`（调用方决定报错还是拒绝整帧）。 */
export function opNameOf(code: number): string | null {
  return namesByCode.get(code) ?? null;
}

/** TCP 桥控制面 op（`tcp-*`；与 `ops.rs` 的 `Op::is_tcp` 同集合）。 */
export function isTcpOp(op: string): boolean {
  return op.startsWith("tcp-");
}
