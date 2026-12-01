/**
 * 页面主线程的异步 capability 客户端。
 * 页面不建 SAB 同步 lane（主线程不能 `Atomics.wait`），只用 Broker 的 `cap-call` /
 * `cap-response` 异步帧；文件语义仍全在 capd。端口必须用 `onmessage` 挂接 —— 改用
 * `addEventListener` 时要显式 `start()`，否则永远收不到消息。
 *
 * 结果形状与 DSH Worker 的客户端一致：成功是 {@link CapabilityReply}（`{value, body}`），
 * capd 的错误（`FLAG_ERROR`）在这里**抛出**带 `code`/`syscall`/`path` 的 `Error`。
 */

import type { BrokerToDsh, CapabilityCallRequest } from "./broker.ts";
import type { CapabilityReply } from "./wire.ts";
import { decodeResponseFrame, encodeWireRequest } from "./wire.ts";

export type { CapabilityReply } from "./wire.ts";

export interface PageCapability {
  /** 发一个异步 capability 请求；传输层失败（超时/端口关闭）与 capd 错误都 reject。 */
  call(op: string, params?: Record<string, unknown>, body?: Uint8Array): Promise<CapabilityReply>;
  /** 页面卸载/重启时断开：在途请求全部 reject，不再占用端口。 */
  close(): void;
}

export interface PageCapabilityOptions {
  readonly timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 30_000;

interface Pending {
  readonly resolve: (reply: CapabilityReply) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export function createPageCapability(
  port: MessagePort,
  options: PageCapabilityOptions = {},
): PageCapability {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const pending = new Map<number, Pending>();
  let nextId = 1;
  let closed = false;

  const fail = (error: Error): void => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  };

  port.onmessage = (event: MessageEvent<BrokerToDsh>) => {
    const message = event.data;
    if (message?.type !== "cap-response") return;
    const entry = pending.get(message.id);
    if (entry === undefined) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (typeof message.error === "string" && message.frame === undefined) {
      entry.reject(new Error(message.error));
      return;
    }
    if (!(message.frame instanceof ArrayBuffer)) {
      entry.reject(new Error("capability response is missing its wire frame"));
      return;
    }
    let reply: CapabilityReply;
    try {
      reply = decodeResponseFrame(message.frame);
    } catch (error) {
      entry.reject(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    entry.resolve(reply);
  };

  return {
    call(op, params, body) {
      if (closed) return Promise.reject(new Error("capability channel is closed"));
      if (typeof op !== "string" || op === "") {
        return Promise.reject(new Error("capability op must not be empty"));
      }
      const id = nextId++;
      // 复制一份独立 buffer：调用方可能传 Buffer 视图，subarray 语义会把 64 KiB
      // 池一起带出去，导致跨 Worker 的大消息错位。
      const copy = body === undefined || body.byteLength === 0 ? undefined : new Uint8Array(body);
      return new Promise<CapabilityReply>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`capability request timed out: ${op} (${String(timeoutMs)} ms)`));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        const frame = encodeWireRequest({
          id,
          op,
          params: params ?? {},
          ...(copy === undefined ? {} : { body: copy }),
        }).slice();
        const message: CapabilityCallRequest = {
          type: "cap-call",
          id,
          frame: frame.buffer as ArrayBuffer,
        };
        try {
          port.postMessage(message, [message.frame as ArrayBuffer]);
        } catch (error) {
          pending.delete(id);
          clearTimeout(timer);
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
    },

    close() {
      if (closed) return;
      closed = true;
      fail(new Error("capability channel is closed"));
      port.onmessage = null;
      try {
        port.close();
      } catch {
        // 另一端已经关过：关闭语义已经达成。
      }
    },
  };
}
