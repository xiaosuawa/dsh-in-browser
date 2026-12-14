/**
 * guest 数据面的**线上类型**：浏览器侧的 VM Worker（`packages/runtime`）与 Node 运行时
 * （本包）共用这一份定义，两边都不许再各写一份。
 *
 * 数据面没有帧格式：一个 TCP socket 一条 AF_VSOCK 连接，连接上的字节流由 capd 直接转发。
 * 这里定义的只是**每条连接一个 MessagePort** 上的控制消息，以及运行时 ↔ VM Worker 的
 * 控制端口消息。
 */

/**
 * `MessagePort` 的最小面（本包的 tsconfig 没有 DOM 类型，宿主传进来的真端口是它的超集）。
 */
export interface GuestPortLike {
  postMessage(message: unknown, transfer?: readonly object[]): void;
  onmessage: ((event: { readonly data: unknown }) => void) | null;
  close?(): void;
}

/** 运行时 → VM Worker（连接端口上）：拉一块数据、写一块数据、半关闭、关连接。 */
export type GuestPortIn =
  | { readonly k: "pull" }
  | { readonly k: "write"; readonly bytes: ArrayBuffer }
  | { readonly k: "end" }
  | { readonly k: "close" };

/** VM Worker → 运行时（连接端口上）。 */
export type GuestPortOut =
  | { readonly k: "data"; readonly bytes: ArrayBuffer }
  | { readonly k: "done" }
  | { readonly k: "written" }
  | { readonly k: "error"; readonly message: string };

/** 运行时 → VM Worker（控制端口上）。 */
export type GuestNetControlIn =
  | {
      readonly type: "connect";
      readonly id: number;
      readonly host: string;
      readonly port: number;
      /** 这条连接专用的端口（另一头由 VM Worker 持有）。 */
      readonly channel: GuestPortLike;
    }
  | { readonly type: "listen"; readonly port: number }
  | { readonly type: "unlisten"; readonly port: number };

/** VM Worker → 运行时（控制端口上）。 */
export type GuestNetControlOut =
  | { readonly type: "connected"; readonly id: number }
  | {
      readonly type: "connect-error";
      readonly id: number;
      readonly code: string;
      readonly message: string;
    }
  | {
      readonly type: "accept";
      /** guest 侧被连的端口（路由键）。 */
      readonly localPort: number;
      readonly peerPort: number;
      /** 对端 IPv4 的四个字节（IPv6 不在这套链路里）。 */
      readonly peerAddress: readonly number[];
      /** 这条入站连接专用的端口。 */
      readonly port: GuestPortLike;
    }
  | { readonly type: "error"; readonly code: string; readonly message: string };
