/**
 * `net/dns-cache.ts`（guest 名字解析的单飞 + 短缓存）与它在 `NetworkRouter.resolve` 上的接入。
 *
 * 为什么锁这些行为：`dns.lookup` 没有缓存，而 guest 的每次解析都是一次控制面往返
 * （capd `/dns-resolve`）。一次插件安装会对同一个 registry 并发发起很多连接 —— 不合并/
 * 不缓存就会把控制面连接池占满，进而拖死 listen/accept（见 net-accept-retry.test.mjs）。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createDnsCache } from "../src/net/dns-cache.ts";
import { createNetworkRouter } from "../src/net/router.ts";

/** 计数解析器：记录真实调用次数，可选延迟（让并发查询重叠）。 */
const makeResolver = (options = {}) => {
  const calls = [];
  const resolve = async (host) => {
    calls.push(host);
    if (options.delay !== undefined) await new Promise((done) => setTimeout(done, options.delay));
    if (options.fail !== undefined && options.fail(calls.length))
      throw new Error("resolver failed");
    return options.addresses ?? ["198.18.0.7"];
  };
  return { calls, resolve };
};

test("单飞：同一 host 的并发查询只发一次底层请求", async () => {
  const resolver = makeResolver({ delay: 10 });
  const cache = createDnsCache({ resolve: resolver.resolve });
  const start = Promise.all([
    cache.resolve("registry.example"),
    cache.resolve("REGISTRY.example"),
    cache.resolve("registry.example"),
  ]);
  const [first, second, third] = await start;
  assert.deepEqual(first, ["198.18.0.7"]);
  assert.deepEqual(second, ["198.18.0.7"]);
  assert.deepEqual(third, ["198.18.0.7"]);
  assert.equal(resolver.calls.length, 1, "三次并发查询应合并成一次");
  assert.equal(cache.stats.lookups, 3);
  assert.equal(cache.stats.coalesced, 2);
  assert.equal(cache.stats.hits, 0, "合并的是在途请求，不是缓存命中");
});

test("TTL：未过期命中缓存，过期后重新解析", async () => {
  let clock = 1_000;
  const resolver = makeResolver();
  const cache = createDnsCache({
    resolve: resolver.resolve,
    ttlMs: 500,
    now: () => clock,
  });
  assert.deepEqual(await cache.resolve("a.test"), ["198.18.0.7"]);
  assert.deepEqual(await cache.resolve("a.test"), ["198.18.0.7"]);
  assert.equal(resolver.calls.length, 1, "TTL 内应命中");
  assert.equal(cache.stats.hits, 1);

  clock += 500; // expiresAt > now 不成立：到期即失效
  assert.deepEqual(await cache.resolve("a.test"), ["198.18.0.7"]);
  assert.equal(resolver.calls.length, 2, "TTL 之后必须重新解析");
});

test("ttlMs = 0 只做单飞，不做跨请求缓存", async () => {
  const resolver = makeResolver();
  const cache = createDnsCache({ resolve: resolver.resolve, ttlMs: 0 });
  await cache.resolve("a.test");
  await cache.resolve("a.test");
  assert.equal(resolver.calls.length, 2);
  assert.equal(cache.stats.entries, 0);
});

test("失败不缓存：下一次必须真的重试", async () => {
  const resolver = makeResolver({ fail: (attempt) => attempt === 1 });
  const cache = createDnsCache({ resolve: resolver.resolve });
  await assert.rejects(cache.resolve("a.test"), /resolver failed/u);
  assert.deepEqual(await cache.resolve("a.test"), ["198.18.0.7"]);
  assert.equal(resolver.calls.length, 2);
  assert.equal(cache.stats.failures, 1);
});

test("并发上限：解析慢时最多只有 maxConcurrent 条在飞（不占满控制面）", async () => {
  let active = 0;
  let peak = 0;
  const cache = createDnsCache({
    maxConcurrent: 2,
    ttlMs: 0,
    resolve: async (host) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((done) => setTimeout(done, 5));
      active -= 1;
      return [`198.18.0.${String(host.length)}`];
    },
  });
  await Promise.all(
    ["a.test", "bb.test", "ccc.test", "dddd.test", "eeeee.test"].map((h) => cache.resolve(h)),
  );
  assert.equal(peak, 2, "同时只允许两轮解析");
});

test("条目上限按 LRU 淘汰（Map 的插入顺序）", async () => {
  const clock = 0;
  const resolver = makeResolver();
  const cache = createDnsCache({
    resolve: resolver.resolve,
    maxEntries: 2,
    ttlMs: 10_000,
    now: () => clock,
  });
  await cache.resolve("a.test");
  await cache.resolve("b.test");
  await cache.resolve("a.test"); // 命中：a 变成最近使用
  await cache.resolve("c.test"); // 淘汰最久未用的 b
  assert.equal(cache.stats.entries, 2);
  await cache.resolve("a.test"); // 仍在
  assert.equal(resolver.calls.length, 3, "a 不应被重新解析");
  await cache.resolve("b.test"); // 已被淘汰
  assert.equal(resolver.calls.length, 4, "b 应被重新解析");
});

test("router.resolve：guest 分支走缓存，并发同名解析只发一次", async () => {
  const calls = [];
  const guest = {
    listen() {
      throw new Error("not used");
    },
    accept() {
      throw new Error("not used");
    },
    unlisten() {},
    async connect() {
      throw new Error("not used");
    },
    async resolve(host) {
      calls.push(host);
      await new Promise((done) => setTimeout(done, 5));
      return ["198.18.0.9"];
    },
    close() {},
  };
  // wisp / tailnet 路径：所有名字都归 guest（真实页面的 `allGuest`）。
  const router = createNetworkRouter({ guest, allGuest: true, dnsTtlMs: 1_000 });
  const [first, second] = await Promise.all([
    router.resolve("registry.example"),
    router.resolve("registry.example"),
  ]);
  assert.deepEqual(first, ["198.18.0.9"]);
  assert.deepEqual(second, ["198.18.0.9"]);
  assert.equal(calls.length, 1, "并发解析应合并");
  assert.deepEqual(await router.resolve("registry.example"), ["198.18.0.9"]);
  assert.equal(calls.length, 1, "TTL 内应命中缓存");
  router.close();
  assert.equal(calls.length, 1);
});
