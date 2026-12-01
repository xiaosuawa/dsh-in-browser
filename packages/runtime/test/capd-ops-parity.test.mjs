/**
 * opcode 表的跨语言 parity：`capd/src/ops.rs` ↔ `capability/ops.ts`。
 *
 * 两张表是手写的（Rust 侧不能依赖 TS，TS 侧不能跑 cargo），所以这里用正则读源码逐项比对：
 * 码位、名字、顺序、集合都必须相同。**不需要 cargo**，CI 里直接跑。
 *
 * 只增不改：删掉或重排一个码位等于让旧客户端打到别的端点。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { CAPABILITY_OPS, opNameOf, opcodeOf } from "../src/capability/ops.ts";

const rustPath = fileURLToPath(new URL("../../capd/src/ops.rs", import.meta.url));
const tsPath = fileURLToPath(new URL("../src/capability/ops.ts", import.meta.url));

const rustSource = readFileSync(rustPath, "utf8");
const tsSource = readFileSync(tsPath, "utf8");

/** `enum Op { Ping = 1, ... }` → Map<RustName, code>。 */
const rustCodes = new Map();
for (const match of rustSource.matchAll(/^\s{4}([A-Z][A-Za-z0-9]*)\s*=\s*(\d+),$/gmu)) {
  rustCodes.set(match[1], Number(match[2]));
}

/** `Op::Ping => "ping",` → Map<RustName, opName>。 */
const rustNames = new Map();
for (const match of rustSource.matchAll(/Op::([A-Z][A-Za-z0-9]*)\s*=>\s*"([a-z0-9-]+)",/gu)) {
  rustNames.set(match[1], match[2]);
}

/** `{ code: 1, name: "ping" },` → 数组。 */
const tsOps = [];
for (const match of tsSource.matchAll(/\{\s*code:\s*(\d+),\s*name:\s*"([a-z0-9-]+)"\s*\}/gu)) {
  tsOps.push({ code: Number(match[1]), name: match[2] });
}

test("parity：Rust 的 (码位, 名字) 与 TS 表逐项相同", () => {
  assert.ok(rustCodes.size > 0, "ops.rs 的枚举没有被解析出来");
  assert.equal(rustNames.size, rustCodes.size, "每个 enum 变体都必须有 name() 文案");
  const rustOps = [...rustCodes.entries()]
    .map(([rustName, code]) => {
      const name = rustNames.get(rustName);
      assert.ok(name !== undefined, `ops.rs 的 ${rustName} 在 name() 里没有文案`);
      return { code, name };
    })
    .sort((left, right) => left.code - right.code);
  assert.deepEqual(
    tsOps,
    rustOps,
    "capability/ops.ts 与 capd/src/ops.rs 的码位/名字不一致（只增不改，改了就重排）",
  );
});

test("parity：码位从 1 开始、连续、不重复", () => {
  const codes = tsOps.map((op) => op.code);
  assert.deepEqual(
    codes,
    codes.map((_code, index) => index + 1),
    "码位必须从 1 开始按顺序连续（0 保留）",
  );
  const names = tsOps.map((op) => op.name);
  assert.equal(new Set(names).size, names.length, "op 名必须唯一");
  assert.equal(new Set(codes).size, codes.length, "码位必须唯一");
});

test("parity：TCP 控制面集合一致（`Op::is_tcp` ↔ TS `tcp-*`）", () => {
  // Rust 侧在 `is_tcp` 里显式列出 TCP op；TS 侧按 `tcp-` 前缀判定。
  const body = /pub const fn is_tcp\(self\) -> bool \{(?<body>[\s\S]*?)\n    \}/u.exec(rustSource);
  assert.ok(body?.groups?.body !== undefined, "ops.rs 的 is_tcp 没有被解析出来");
  const rustTcp = [...body.groups.body.matchAll(/Op::([A-Z][A-Za-z0-9]*)/gu)]
    .map((match) => rustNames.get(match[1]))
    .sort();
  const tsTcp = CAPABILITY_OPS.filter((op) => op.name.startsWith("tcp-"))
    .map((op) => op.name)
    .sort();
  assert.deepEqual(tsTcp, rustTcp, "TCP op 集合必须两边一致");
});

test("parity：TS 表自身的查询函数与表一致", () => {
  for (const op of CAPABILITY_OPS) {
    assert.equal(opcodeOf(op.name), op.code, `${op.name} 的码位查询不一致`);
    assert.equal(opNameOf(op.code), op.name, `${op.code} 的名字查询不一致`);
  }
  assert.equal(opNameOf(0), null, "0 是保留码位");
  assert.equal(opNameOf(60_000), null, "未知码位返回 null");
  assert.throws(
    () => opcodeOf("no-such-op"),
    (error) => error.code === "EINVAL",
  );
});
