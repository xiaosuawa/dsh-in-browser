/**
 * `dns.lookup` 的短缓存 + 单飞（同一个 host 的并发查询合并成一次）。
 *
 * 为什么需要这一层：guest 桥的解析是一次 capability 往返（capd 的 `/dns-resolve`），而
 * `dns.lookup` 没有缓存 —— 一次插件安装会对同一个 registry 并发发起很多连接，每个连接都
 * 解析一次，把控制面连接池（VM Worker 侧只有几格）占满；wisp 抖动时每次解析还可能占住
 * 一格好几秒。这里只做两件**不改语义**的事：
 *   - 同一个 host 的并发查询共享一次往返（单飞）；
 *   - 成功结果在 TTL 内复用。
 *
 * TTL 可以放心给：wisp 的 198.18/15 假地址由 guest 内核**按名字稳定分配**，同一名字
 * 在 TTL 内复用同一个地址是安全的（内核对满表才回收，见 unkernel `net-wisp.ts`）；
 * tailnet / 真解析下 15 s 也只是 DNS 的常规缓存时长。
 *
 * 失败**不缓存**：解析失败可能是瞬时的（wisp 抖动、出口节点切换），下一次必须真的重试。
 *
 * 并发上限不是性能优化，而是隔离：解析慢的时候最多只有 `maxConcurrent` 条控制面请求在
 * 飞，其余的在这里排队，不会把 fs / listen 的格子一起吃掉。
 */

/** 缓存选项；全部有默认值。 */
export interface DnsCacheOptions {
  /** 真正的解析实现（通常是 transport 的 `resolve`）。 */
  readonly resolve: (host: string) => Promise<string[]>;
  /** 成功结果的复用时长（毫秒；默认 15000，0 = 只做单飞不做缓存）。 */
  readonly ttlMs?: number;
  /** 最多缓存多少个 host（默认 256；超出按最久未用淘汰）。 */
  readonly maxEntries?: number;
  /** 同时向 guest 发起的解析上限（默认 4；其余排队）。 */
  readonly maxConcurrent?: number;
  /** 时钟（单测用；缺省 `Date.now`）。 */
  readonly now?: () => number;
}

/** 只读诊断计数（e2e / 探针按它判断缓存是否生效）。 */
export interface DnsCacheStats {
  /** `resolve()` 被调用的次数（含命中）。 */
  lookups: number;
  /** 命中未过期缓存的次数。 */
  hits: number;
  /** 被合并进一次在途查询的次数。 */
  coalesced: number;
  /** 底层解析失败次数（失败不缓存）。 */
  failures: number;
  /** 当前缓存条目数。 */
  entries: number;
}

export interface DnsCache {
  /** 解析一个 host；并发相同 host 时共享一次底层查询。 */
  resolve(host: string): Promise<string[]>;
  /** 清空缓存（路由关闭时用；在途查询不受影响）。 */
  clear(): void;
  readonly stats: DnsCacheStats;
}

interface CacheEntry {
  readonly addresses: string[];
  readonly expiresAt: number;
}

export function createDnsCache(options: DnsCacheOptions): DnsCache {
  if (options === null || typeof options !== "object") {
    throw new TypeError("createDnsCache(options): an object is required");
  }
  if (typeof options.resolve !== "function") {
    throw new TypeError("createDnsCache: resolve(host) must be a function");
  }
  const ttlMs = Math.max(0, options.ttlMs ?? 15_000);
  const maxEntries = Math.max(1, options.maxEntries ?? 256);
  const maxConcurrent = Math.max(1, options.maxConcurrent ?? 4);
  const now = options.now ?? ((): number => Date.now());
  /** host（小写）→ 成功结果；Map 的插入顺序就是 LRU 顺序。 */
  const cache = new Map<string, CacheEntry>();
  /** host（小写）→ 在途查询；单飞的唯一来源。 */
  const inflight = new Map<string, Promise<string[]>>();
  const stats: DnsCacheStats = {
    lookups: 0,
    hits: 0,
    coalesced: 0,
    failures: 0,
    entries: 0,
  };
  let active = 0;
  const waiters: Array<() => void> = [];

  const takeSlot = async (): Promise<void> => {
    if (active < maxConcurrent) {
      active += 1;
      return;
    }
    // 名额由 `releaseSlot` **直接转交**：醒来后不能再 ++，否则会出现"刚释放的名额被新
    // 调用抢走、等待者又加一个"的瞬间超限。
    await new Promise<void>((resolve) => waiters.push(resolve));
  };

  const releaseSlot = (): void => {
    const next = waiters.shift();
    if (next !== undefined) {
      next(); // 名额转交，`active` 不变
      return;
    }
    active -= 1;
  };

  /** 写入缓存（只存成功且非空的结果），并按 LRU 淘汰。 */
  const remember = (key: string, addresses: string[]): void => {
    if (ttlMs === 0 || addresses.length === 0) return;
    cache.delete(key);
    cache.set(key, { addresses: addresses.slice(), expiresAt: now() + ttlMs });
    while (cache.size > maxEntries) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
    stats.entries = cache.size;
  };

  const resolve = async (host: string): Promise<string[]> => {
    stats.lookups += 1;
    const key = host.toLowerCase();
    const cached = cache.get(key);
    if (cached !== undefined) {
      if (cached.expiresAt > now()) {
        stats.hits += 1;
        // 命中后移到末尾：Map 的插入顺序就是 LRU 顺序。
        cache.delete(key);
        cache.set(key, cached);
        return cached.addresses.slice();
      }
      cache.delete(key);
      stats.entries = cache.size;
    }
    const pending = inflight.get(key);
    if (pending !== undefined) {
      stats.coalesced += 1;
      return pending.then((addresses) => addresses.slice());
    }
    const task = (async (): Promise<string[]> => {
      await takeSlot();
      try {
        const addresses = await options.resolve(host);
        remember(key, addresses);
        return addresses.slice();
      } finally {
        releaseSlot();
      }
    })().catch((error: unknown) => {
      stats.failures += 1;
      throw error;
    });
    inflight.set(key, task);
    try {
      return await task;
    } finally {
      if (inflight.get(key) === task) inflight.delete(key);
    }
  };

  return {
    resolve,
    clear(): void {
      cache.clear();
      stats.entries = 0;
    },
    stats,
  };
}
