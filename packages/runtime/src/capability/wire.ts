/**
 * capability 二进制帧协议 v3（capd ↔ VM Worker ↔ Broker）。
 *
 *   offset size 字段
 *   0      1    magic 'D' (0x44)
 *   1      1    version 3
 *   2      1    type：0=request，1=response
 *   3      1    flags：bit0 error，bit1 json-body
 *   4      4    id（u32 LE）
 *   8      2    opcode（u16 LE；表在 `ops.ts`）
 *   10     2    reserved = 0
 *   12     4    realm（u32 LE；request 的 fd 属主 realm，response 原样回显）
 *   16     4    paramLen（u32 LE）
 *   20     4    bodyLen（u32 LE）
 *   24     ...  params（JSON 对象）+ body（原始字节）
 *
 * 连接上只跑这个帧格式：没有 method/path/header/状态码。op 是 u16 码位；params 只放标量，
 * 大块文件内容与批量 op（statv/readv）的 JSON 都在 body 里。
 *
 * 响应没有状态码：`FLAG_ERROR` 是唯一错误信号（错误体固定是 `{code,message,path?,syscall?}`
 * JSON），`FLAG_JSON` 说明 body 是 JSON。二进制体 = 非空 body 且没置 JSON 位；空体 =
 * bodyLen 0。
 */

import { opcodeOf, opNameOf } from "./ops.ts";

export const WIRE_MAGIC = 0x44;
export const WIRE_VERSION = 3;
export const WIRE_HEADER_BYTES = 24;
export const WIRE_TYPE_REQUEST = 0;
export const WIRE_TYPE_RESPONSE = 1;
export const WIRE_FLAG_ERROR = 1;
export const WIRE_FLAG_JSON = 2;
export const WIRE_MAX_PARAM_BYTES = 16 * 1024 * 1024;
export const WIRE_MAX_BODY_BYTES = 32 * 1024 * 1024;

export type WireBodyKind = "empty" | "json" | "binary";

export interface WireRequest {
  readonly id: number;
  /** op 名（`ops.ts` 的表）；编码时翻成 u16 码位。 */
  readonly op: string;
  readonly params?: Record<string, unknown>;
  readonly body?: Uint8Array;
  /**
   * fd 属主 realm（每个运行时一个，0 = 父侧/探针）。capd 按 realm 分 fd 表，
   * 跨 realm 的 fd 在 capd 侧同样是 EBADF。
   */
  readonly realm?: number;
}

/** 解码后的一条 request 帧（帧头 + params/body）。 */
export interface WireRequestFrame {
  readonly id: number;
  readonly op: string;
  readonly opcode: number;
  readonly params: Record<string, unknown>;
  readonly body: Uint8Array;
  readonly realm: number;
}

/** 编码一条 response 帧的输入。 */
export interface WireResponse {
  readonly id: number;
  readonly error: boolean;
  readonly kind: WireBodyKind;
  readonly body: Uint8Array;
  /** 回显请求的 realm（capd 原样带回；转发层不用改）。 */
  readonly realm?: number;
  /**
   * @deprecated v3 帧没有状态码：编码时忽略它（`error` 位是唯一错误信号）。保留字段只为
   * 不惊动既有调用点；删掉那些调用点后本字段一起删。
   */
  readonly status?: number;
}

/** 解码一条 response 帧的结果。 */
export interface DecodedWireResponse {
  readonly id: number;
  /** `FLAG_ERROR`：错误体固定是 `{code,message,path?,syscall?}` JSON。 */
  readonly error: boolean;
  readonly kind: WireBodyKind;
  readonly body: Uint8Array;
  /** 回显请求的 realm。 */
  readonly realm: number;
  /**
   * @deprecated v3 帧没有状态码；这是给尚未迁移的调用点（`vm-worker` 的
   * `readGuestProcIdentity`）留的过渡值（`error ? 500 : 200`）。删掉那个调用点后本字段一起删。
   */
  readonly status: number;
}

/**
 * 一次 capability 调用的结果（客户端侧）。
 *
 * 错误不走这里：带 `FLAG_ERROR` 的响应在解码时直接抛带 `code`/`syscall`/`path` 的
 * `Error`，调用方不需要（也不该）自己判状态码。
 */
export interface CapabilityReply {
  /** FLAG_JSON 时解码好的值；二进制/空体为 undefined。 */
  readonly value: unknown;
  /** 原始 body（二进制 op 用）。 */
  readonly body: Uint8Array;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const writeU32 = (view: DataView, offset: number, value: number): void => {
  view.setUint32(offset, value >>> 0, true);
};
const writeU16 = (view: DataView, offset: number, value: number): void => {
  view.setUint16(offset, value & 0xffff, true);
};

/** 编码一条 request 帧。params 必须是扁平标量对象（capd 只接受这种形状）。 */
export function encodeWireRequest(request: WireRequest): Uint8Array {
  const opcode = opcodeOf(request.op);
  const params =
    request.params === undefined || Object.keys(request.params).length === 0
      ? new Uint8Array(0)
      : encoder.encode(JSON.stringify(request.params));
  const body = request.body ?? new Uint8Array(0);
  if (params.byteLength > WIRE_MAX_PARAM_BYTES || body.byteLength > WIRE_MAX_BODY_BYTES) {
    throw Object.assign(new Error("capability request exceeds frame size limit"), {
      code: "ERR_DSH_CAP_TOO_LARGE",
    });
  }
  const out = new Uint8Array(WIRE_HEADER_BYTES + params.byteLength + body.byteLength);
  out[0] = WIRE_MAGIC;
  out[1] = WIRE_VERSION;
  out[2] = WIRE_TYPE_REQUEST;
  out[3] = 0;
  const view = new DataView(out.buffer);
  writeU32(view, 4, request.id);
  writeU16(view, 8, opcode);
  writeU16(view, 10, 0);
  writeU32(view, 12, request.realm ?? 0);
  writeU32(view, 16, params.byteLength);
  writeU32(view, 20, body.byteLength);
  out.set(params, WIRE_HEADER_BYTES);
  out.set(body, WIRE_HEADER_BYTES + params.byteLength);
  return out;
}

export interface WireFrameHeader {
  readonly type: number;
  readonly flags: number;
  readonly id: number;
  readonly opcode: number;
  readonly paramLen: number;
  readonly bodyLen: number;
  /** fd 属主 realm（0 = 父侧/探针；capd 按它分 fd 表）。 */
  readonly realm: number;
}

/** 解析 24 字节帧头；magic/version 不对时抛 EINVAL。 */
export function decodeWireHeader(bytes: Uint8Array): WireFrameHeader {
  if (bytes.byteLength < WIRE_HEADER_BYTES) {
    throw Object.assign(new Error("incomplete capability frame header"), { code: "EINVAL" });
  }
  if (bytes[0] !== WIRE_MAGIC) {
    throw Object.assign(new Error(`invalid capability frame magic: 0x${bytes[0].toString(16)}`), {
      code: "EINVAL",
    });
  }
  if (bytes[1] !== WIRE_VERSION) {
    throw Object.assign(new Error(`unsupported capability frame version: ${String(bytes[1])}`), {
      code: "EINVAL",
    });
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    type: bytes[2] as number,
    flags: bytes[3] as number,
    id: view.getUint32(4, true),
    opcode: view.getUint16(8, true),
    realm: view.getUint32(12, true),
    paramLen: view.getUint32(16, true),
    bodyLen: view.getUint32(20, true),
  };
}

/** 解码一条 request 帧的 payload（`payload` = params + body）。 */
export function decodeWireRequest(header: WireFrameHeader, payload: Uint8Array): WireRequestFrame {
  const op = opNameOf(header.opcode);
  if (op === null) {
    throw Object.assign(new Error(`unknown capability opcode: ${String(header.opcode)}`), {
      code: "EINVAL",
    });
  }
  const paramBytes = payload.subarray(0, header.paramLen);
  const body = payload.subarray(header.paramLen);
  let params: Record<string, unknown> = {};
  if (paramBytes.byteLength > 0) {
    try {
      const parsed = JSON.parse(decoder.decode(paramBytes)) as unknown;
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("params is not a JSON object");
      }
      params = parsed as Record<string, unknown>;
    } catch (error) {
      throw Object.assign(
        new Error(
          `capability params is not a valid JSON object: ${error instanceof Error ? error.message : String(error)}`,
        ),
        { code: "EINVAL" },
      );
    }
  }
  return { id: header.id, op, opcode: header.opcode, params, body, realm: header.realm };
}

/**
 * 编码一条 response 帧。flags 只有两位：错误位与 JSON 体位（空体/二进制体都不置位）。
 *
 * `response.status` 是历史字段，编码时忽略（v3 帧里没有状态码）。
 */
export function encodeWireResponse(response: WireResponse): Uint8Array {
  const flags =
    (response.error ? WIRE_FLAG_ERROR : 0) | (response.kind === "json" ? WIRE_FLAG_JSON : 0);
  const body = response.body;
  if (body.byteLength > WIRE_MAX_BODY_BYTES) {
    throw Object.assign(new Error("capability response exceeds frame size limit"), {
      code: "ERR_DSH_CAP_TOO_LARGE",
    });
  }
  const out = new Uint8Array(WIRE_HEADER_BYTES + body.byteLength);
  out[0] = WIRE_MAGIC;
  out[1] = WIRE_VERSION;
  out[2] = WIRE_TYPE_RESPONSE;
  out[3] = flags;
  const view = new DataView(out.buffer);
  writeU32(view, 4, response.id);
  writeU16(view, 8, 0);
  writeU16(view, 10, 0);
  writeU32(view, 12, response.realm ?? 0);
  writeU32(view, 16, 0);
  writeU32(view, 20, body.byteLength);
  out.set(body, WIRE_HEADER_BYTES);
  return out;
}

/** 解码一条 response 帧的 payload（`payload` = body；response 没有 params）。 */
export function decodeWireResponse(header: WireFrameHeader, body: Uint8Array): DecodedWireResponse {
  const error = (header.flags & WIRE_FLAG_ERROR) !== 0;
  const json = (header.flags & WIRE_FLAG_JSON) !== 0;
  return {
    id: header.id,
    error,
    kind: json ? "json" : body.byteLength > 0 ? "binary" : "empty",
    body,
    realm: header.realm,
    /**
     * @deprecated v3 帧没有状态码；这是给尚未迁移的调用点留的过渡值
     * （`error ? 500 : 200`）。删掉那些调用点后本字段一起删。
     */
    status: error ? 500 : 200,
  };
}

/** 只读地 peek 一个 request 的 op 名（VM Worker 判断是否 `proc-*` 拦截、Broker 诊断分桶）。 */
export function peekWireRequestOp(bytes: Uint8Array): string | null {
  try {
    const header = decodeWireHeader(bytes);
    if (header.type !== WIRE_TYPE_REQUEST) return null;
    return opNameOf(header.opcode);
  } catch {
    return null;
  }
}

/** capd 的错误体是 `{code,message,path?,syscall?}`；解析不了就用 `EIO` 兜底。 */
const errorFromBody = (bytes: Uint8Array): Error => {
  let detail: { code?: unknown; message?: unknown; path?: unknown; syscall?: unknown } = {};
  try {
    if (bytes.byteLength > 0) detail = JSON.parse(decoder.decode(bytes)) as typeof detail;
  } catch {
    // 非 JSON 错误体：下面按 EIO 兜底。
  }
  const code = typeof detail.code === "string" && detail.code !== "" ? detail.code : "EIO";
  const message =
    typeof detail.message === "string" && detail.message !== ""
      ? detail.message
      : `${code}: capability request failed`;
  return Object.assign(
    new Error(message),
    { code },
    typeof detail.path === "string" ? { path: detail.path } : {},
    typeof detail.syscall === "string" ? { syscall: detail.syscall } : {},
  );
};

/**
 * 客户端侧：响应帧 → {@link CapabilityReply}。
 *
 * 帧解析只在客户端做一次（Broker 只做透明转发），两条客户端（DSH Worker / 页面）用同一份
 * 实现，避免"Broker 解一遍、客户端再猜一遍"的语义分叉。带 `FLAG_ERROR` 时抛错（错误体已经
 * 是 `{code,message,path?,syscall?}`，直接落成带 `code` 的 Error，errno 映射链不变）。
 */
export function decodeResponseFrame(frame: ArrayBuffer | Uint8Array): CapabilityReply {
  const bytes = frame instanceof Uint8Array ? frame : new Uint8Array(frame);
  if (bytes.byteLength < WIRE_HEADER_BYTES) {
    throw Object.assign(new Error("incomplete capability response frame"), { code: "EINVAL" });
  }
  const header = decodeWireHeader(bytes.subarray(0, WIRE_HEADER_BYTES));
  const response = decodeWireResponse(header, bytes.subarray(WIRE_HEADER_BYTES));
  if (response.error) throw errorFromBody(response.body);
  const value =
    response.kind === "json" && response.body.byteLength > 0
      ? (JSON.parse(decoder.decode(response.body)) as unknown)
      : undefined;
  return { value, body: response.body };
}
