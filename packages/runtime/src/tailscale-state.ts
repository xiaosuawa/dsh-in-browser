/**
 * Tailscale 节点的身份状态（`ControlState`：三把私钥 + 注册信息）在 IndexedDB 里的唯一存取点。
 *
 * 为什么要单独一个库：`unkernel` 只在 `"state"` 事件里把状态交出来，重启后要原样喂回
 * `NetSpec.tailscale.state`，节点才是同一台设备（否则每次启动都重新注册一个新节点）。
 * 它**是密钥**：不进 localStorage（会随配置被导出/打印）、不进数据盘（guest 里能读）、
 * 不上行到页面主线程（`vm-worker` 自己收发），只存本库 `kv/node` 一条记录。
 *
 * 库名 `dshweb-*` 会被 `resetPersistentData()` 一起删掉（见 `lifecycle.ts`）。
 */
import type { TailscaleControlState as ControlState } from "unkernel/web";

/** 库名；前缀 `dshweb-` 参与 `clearData` 的清理规则。 */
export const TAILSCALE_STATE_DB = "dshweb-tailscale";
const STORE = "kv";
const KEY = "node";

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(TAILSCALE_STATE_DB, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("cannot open tailscale state db"));
    request.onblocked = () =>
      reject(new Error("tailscale state db is blocked by another tab; close it and retry"));
  });
}

function run<T>(
  db: IDBDatabase,
  mode: IDBTransactionMode,
  work: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE, mode);
    const request = work(transaction.objectStore(STORE));
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("tailscale state request failed"));
    transaction.onabort = () =>
      reject(transaction.error ?? new Error("tailscale state transaction aborted"));
  });
}

/**
 * 读上一次保存的节点状态。
 *
 * 没有记录、IndexedDB 不可用、记录形状不认识——都返回 `undefined`（相当于"这台机器还
 * 没登录过 tailnet"），由 authKey/交互登录重新注册。**不**把损坏状态当成错误抛出：
 * 那会让整台机器起不来。
 */
export async function loadTailscaleState(): Promise<ControlState | undefined> {
  if (typeof indexedDB === "undefined") return undefined;
  let db: IDBDatabase | null = null;
  try {
    db = await openDatabase();
    const stored = await run<unknown>(db, "readonly", (store) => store.get(KEY));
    return isControlState(stored) ? stored : undefined;
  } catch {
    return undefined;
  } finally {
    db?.close();
  }
}

/** 保存 `"state"` 事件给的状态；失败时抛错（调用方记 warning，下一次事件还会重试）。 */
export async function saveTailscaleState(state: ControlState): Promise<void> {
  const db = await openDatabase();
  try {
    await run(db, "readwrite", (store) => store.put(state, KEY));
  } finally {
    db.close();
  }
}

/** 删除节点状态（`tailscale.logout` / 重新登录前用）。 */
export async function clearTailscaleState(): Promise<void> {
  const db = await openDatabase();
  try {
    await run(db, "readwrite", (store) => store.delete(KEY));
  } finally {
    db.close();
  }
}

/** 形状校验：三把私钥都是 `privkey:<hex>` 字符串。 */
function isControlState(value: unknown): value is ControlState {
  if (value === null || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return ["machineKey", "nodeKey", "discoKey"].every(
    (key) => typeof record[key] === "string" && (record[key] as string).startsWith("privkey:"),
  );
}
