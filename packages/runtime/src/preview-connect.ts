/**
 * `preview-connect` 的字节泵：页面 ↔ guest 的一条原始 TCP 连接。
 *
 * 页面侧 `/proxy-ws.js` 在这条字节流上自己完成 RFC 6455 握手/帧编解码，VM 只借连接。
 * 连接同样走 capd 的 TCP 数据面（见 `connectPreview`），与 HTTP 完全相同的一条字节管道：
 * 对端看到的就是一条普通 TCP 连接，"升级请求先写、101 后双向裸帧"这件事在字节层面没有
 * 任何特殊之处，capd 的 splice 两个方向各一个线程，也不需要知道这是 WebSocket。
 *
 * **为什么 guest 正常关闭必须显式回一帧 `close`**：`MessagePort` 的对端关闭对页面不可观测
 * （不派发事件，`postMessage` 静默丢弃，见 `preview-relay.ts` 的 `createPreviewBackendWatchdog`）。
 * 只 `channel.close()` 的话，页面唯一能发现的方式是等
 * `PREVIEW_BACKEND_SILENCE_MS + PREVIEW_BACKEND_STALE_GRACE_MS`（40–50 s）的看门狗把它判成
 * "preview backend stopped responding"；那条路径会调 `onForcedDshReconnect`，把一条**优雅关闭**
 * 的连接升级成整个 DSH 前端重载 —— 而 DSH 客户端本来自己会重连 mux，重载只是白重置一次
 * 客户端状态并把所有 RPC 重打一遍。
 */

import type { GuestSocket } from "./bridge.ts";
import type { PreviewSocketFrame } from "./protocol.ts";

/** 一条 `preview-connect` 的运行参数（VM Worker 与单测共用同一份实现）。 */
export interface PreviewConnectOptions {
  /** guest 端口：`connect` 的入参，也只用于日志。 */
  readonly port: number;
  readonly channel: MessagePort;
  readonly connect: (port: number) => Promise<GuestSocket>;
  readonly log: (message: string) => void;
  /** 这么久收不到页面任何帧就按"消费者消失"收掉（`PREVIEW_PEER_TIMEOUT_MS`）。 */
  readonly peerTimeoutMs: number;
  readonly peerCheckMs: number;
  /** 页面隐藏态的上限（`PREVIEW_HIDDEN_MAX_MS`）：超过就按消费者消失处理。 */
  readonly hiddenMaxMs: number;
  readonly describeError: (error: unknown) => string;
}

/**
 * 起一条预览 WebSocket 的字节泵。
 *
 * 失败路径全部落在同一条端口上：`{t:"error"}` + 关端口。收尾之后端口不再派发任何帧，
 * 所以页面必须先收到一帧它认得的东西（`error` 或 `close`），不能只看到端口消失。
 */
export function pumpPreviewConnect(options: PreviewConnectOptions): void {
  const { port, channel, connect, log, describeError, peerTimeoutMs, peerCheckMs, hiddenMaxMs } =
    options;
  void (async () => {
    let socket: GuestSocket;
    try {
      socket = await connect(port);
    } catch (error) {
      log(`[proxy] ws connect to guest port ${String(port)} failed: ${describeError(error)}`);
      try {
        channel.postMessage({
          t: "error",
          message: describeError(error),
        } satisfies PreviewSocketFrame);
      } catch {
        // 页面已放弃。
      }
      try {
        channel.close();
      } catch {
        // 已经关了。
      }
      return;
    }
    let closed = false;
    const writer = socket.writable.getWriter();
    const reader = socket.readable.getReader();
    const finish = (): void => {
      if (closed) return;
      closed = true;
      clearInterval(peerWatchdog);
      // 端口关掉之后页面不会再收到帧：先摘掉 handler，避免收尾期间还往一个半关的流里写。
      channel.onmessage = null;
      void writer.abort().catch(() => {});
      void reader.cancel().catch(() => {});
      try {
        socket.close();
      } catch {
        // 已经关了。
      }
      try {
        channel.close();
      } catch {
        // 已经关了。
      }
    };
    /**
     * 页面消失的兜底：它每 15 s 打一拍 `ping`（页面是唯一消费者，没有别的通道告诉我们它
     * 还在）。收不到就按"消费者已消失"收掉 —— 否则 guest 里那条 TCP 连接会跟着一个没人读
     * 的 WebSocket 一直挂着，capd 那边的 splice 线程也不会退出。阈值见
     * `PREVIEW_PEER_TIMEOUT_MS`；页面在 `visibilitychange` 里发 `visibility(hidden)` 时暂停。
     */
    let lastPeerFrameAt = Date.now();
    let peerHidden = false;
    let hiddenSince = 0;
    const peerWatchdog = setInterval(() => {
      if (closed) return;
      if (peerHidden) {
        if (Date.now() - hiddenSince > hiddenMaxMs) {
          log(
            `[proxy] ws to guest port ${String(port)} closed: page stayed hidden for ` +
              `${String(Math.round((Date.now() - hiddenSince) / 1000))} s`,
          );
          finish();
        }
        return;
      }
      const silentMs = Date.now() - lastPeerFrameAt;
      if (silentMs <= peerTimeoutMs) return;
      log(
        `[proxy] ws to guest port ${String(port)} closed: no frame from the page for ` +
          `${String(Math.round(silentMs))} ms (consumer is gone)`,
      );
      finish();
    }, peerCheckMs);
    // 心跳是页面发起的请求/响应：页面 `ping`，这里回 `pong`。VM 不再自己起定时器。
    const sendPong = (): void => {
      if (closed) return;
      try {
        channel.postMessage({ t: "pong", at: Date.now() } satisfies PreviewSocketFrame);
      } catch {
        finish();
      }
    };
    channel.onmessage = (event: MessageEvent<PreviewSocketFrame>): void => {
      const frame = event.data;
      // 任何帧都算"页面还活着"（`ping` 的唯一作用就是它）。
      lastPeerFrameAt = Date.now();
      if (frame?.t === "visibility") {
        peerHidden = frame.hidden;
        hiddenSince = frame.hidden ? Date.now() : 0;
        return;
      }
      if (frame?.t === "ping") {
        // 页面 probe：立刻回一帧带"现在"的心跳，证明 VM 还活着。
        sendPong();
        return;
      }
      if (frame?.t === "data") {
        void writer.write(new Uint8Array(frame.data)).catch(finish);
        return;
      }
      if (frame?.t === "close") finish();
    };
    // 读循环：guest → 页面。transfer 前复制成独立 buffer（readable 给出的 value 可能是
    // 复用视图，transfer 后原视图失效）。
    let downstreamSeq = 0;
    void (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done === true) {
            // guest 正常关闭（FIN）。**必须显式告诉页面**：端口关闭它观测不到，只能等看门狗
            // 判成"后端失联"——那条路径会重载整个 DSH 前端，把一次正常关闭放大成一次断线。
            if (!closed) {
              try {
                channel.postMessage({ t: "close" } satisfies PreviewSocketFrame);
              } catch {
                // 页面已放弃。
              }
            }
            break;
          }
          if (value === undefined || value.byteLength === 0) continue;
          // value 可能是宿主/复用的视图：复制成独立 buffer 再 transfer（Buffer 池的坑）。
          const copy = new Uint8Array(value.byteLength);
          copy.set(value);
          try {
            channel.postMessage(
              {
                t: "data",
                data: copy.buffer,
                seq: downstreamSeq++,
              } satisfies PreviewSocketFrame,
              [copy.buffer],
            );
          } catch {
            // 端口已经关了：继续读下去只会把一个没人要的连接越读越大。
            break;
          }
        }
      } catch (error) {
        log(`[proxy] ws stream from guest port ${String(port)} failed: ${describeError(error)}`);
        if (!closed) {
          try {
            channel.postMessage({
              t: "error",
              message: describeError(error),
            } satisfies PreviewSocketFrame);
          } catch {
            // 页面已放弃。
          }
        }
      } finally {
        finish();
      }
    })();
  })();
}
