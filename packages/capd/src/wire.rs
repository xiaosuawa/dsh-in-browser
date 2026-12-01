//! capability 二进制帧协议 v3（与 `packages/runtime/src/capability/wire.ts` 同一布局）。
//!
//! ```text
//! offset size 字段
//! 0      1    magic 'D' (0x44)
//! 1      1    version = 3
//! 2      1    type: 0=request 1=response
//! 3      1    flags: bit0 error, bit1 json-body
//! 4      4    id (u32 LE)
//! 8      2    opcode (u16 LE)
//! 10     2    reserved = 0
//! 12     4    realm (u32 LE)
//! 16     4    paramLen (u32 LE)
//! 20     4    bodyLen (u32 LE)
//! 24     …    params (JSON 对象) + body (原始字节)
//! ```
//!
//! op 是 **u16 码位**（表在 `ops.rs`），不是字符串端点；params 只放标量，大块数据与批量 op
//! （statv/readv）的 JSON 都在 body 里。响应没有状态码：`FLAG_ERROR` 就是唯一错误信号，
//! `FLAG_JSON` 说明 body 是 JSON。

use std::io::{self, Read, Write};

use crate::fs::{BodyKind, Reply};
use crate::ops::Op;
use crate::request::{Params, Request};

const MAGIC: u8 = 0x44;
const VERSION: u8 = 3;
const HEADER: usize = 24;
const TYPE_REQUEST: u8 = 0;
const TYPE_RESPONSE: u8 = 1;
const FLAG_ERROR: u8 = 1;
const FLAG_JSON: u8 = 2;
const MAX_PARAMS: usize = 16 * 1024 * 1024;
const MAX_BODY: usize = 32 * 1024 * 1024;

/// 一条 request 帧（params/body 已经完整读进内存）。
pub struct Frame {
    pub id: u32,
    pub opcode: u16,
    pub params: Vec<u8>,
    pub body: Vec<u8>,
    /// fd 属主 realm（每个运行时一个，0 = 父侧/探针）；capd 按 realm 分 fd 表。
    pub realm: u32,
}

fn read_exact_or_eof<S: Read>(stream: &mut S, buffer: &mut [u8]) -> io::Result<bool> {
    let mut filled = 0;
    while filled < buffer.len() {
        match stream.read(&mut buffer[filled..]) {
            Ok(0) => {
                if filled == 0 {
                    return Ok(false);
                }
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "truncated capability frame",
                ));
            }
            Ok(read) => filled += read,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        }
    }
    Ok(true)
}

fn u16_at(bytes: &[u8], offset: usize) -> u16 {
    u16::from_le_bytes([bytes[offset], bytes[offset + 1]])
}
fn u32_at(bytes: &[u8], offset: usize) -> u32 {
    u32::from_le_bytes([
        bytes[offset],
        bytes[offset + 1],
        bytes[offset + 2],
        bytes[offset + 3],
    ])
}

/// 读一条 request 帧；对端干净关闭返回 `Ok(None)`。
pub fn read_request<S: Read>(stream: &mut S) -> io::Result<Option<Frame>> {
    let mut header = [0u8; HEADER];
    if !read_exact_or_eof(stream, &mut header)? {
        return Ok(None);
    }
    if header[0] != MAGIC || header[1] != VERSION || header[2] != TYPE_REQUEST {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("invalid capability frame header: {:02x?}", &header[..8]),
        ));
    }
    let id = u32_at(&header, 4);
    let opcode = u16_at(&header, 8);
    let realm = u32_at(&header, 12);
    let param_len = u32_at(&header, 16) as usize;
    let body_len = u32_at(&header, 20) as usize;
    if opcode == 0 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "capability frame has no opcode (0 is reserved)",
        ));
    }
    if param_len > MAX_PARAMS || body_len > MAX_BODY {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "capability frame length out of range",
        ));
    }
    let mut params = vec![0u8; param_len];
    let mut body = vec![0u8; body_len];
    if !read_exact_or_eof(stream, &mut params)? || !read_exact_or_eof(stream, &mut body)? {
        return Err(io::Error::new(
            io::ErrorKind::UnexpectedEof,
            "incomplete capability frame payload",
        ));
    }
    Ok(Some(Frame {
        id,
        opcode,
        params,
        body,
        realm,
    }))
}

impl Frame {
    /// 帧 → handler 的请求形状（params/body 借用本帧）。
    pub fn request(&self) -> io::Result<Request<'_>> {
        let op = Op::from_code(self.opcode).ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                format!("unknown capability opcode: {}", self.opcode),
            )
        })?;
        let params = Params::new(&self.params)
            .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
        Ok(Request {
            op,
            params,
            body: &self.body,
        })
    }
}

/// 写一条 response 帧。flags 只有两位：错误位与 JSON 体位（空体/二进制体都不置位）。
pub fn write_reply<S: Write>(stream: &mut S, realm: u32, id: u32, reply: &Reply) -> io::Result<()> {
    let mut flags = 0u8;
    if reply.error {
        flags |= FLAG_ERROR;
    }
    if reply.kind == BodyKind::Json {
        flags |= FLAG_JSON;
    }
    let body_len = reply.body.len();
    if body_len > MAX_BODY {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "capability response exceeds the frame limit",
        ));
    }
    let mut header = [0u8; HEADER];
    header[0] = MAGIC;
    header[1] = VERSION;
    header[2] = TYPE_RESPONSE;
    header[3] = flags;
    header[4..8].copy_from_slice(&id.to_le_bytes());
    header[8..10].copy_from_slice(&0u16.to_le_bytes());
    header[10..12].copy_from_slice(&0u16.to_le_bytes());
    header[12..16].copy_from_slice(&realm.to_le_bytes());
    header[16..20].copy_from_slice(&0u32.to_le_bytes());
    header[20..24].copy_from_slice(&(body_len as u32).to_le_bytes());
    stream.write_all(&header)?;
    stream.write_all(&reply.body)?;
    stream.flush()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fs::CapError;
    use std::io::Cursor;

    /// 手写一条 request 帧（不经过编码器，钉住偏移）。
    fn request_frame(id: u32, opcode: u16, realm: u32, params: &[u8], body: &[u8]) -> Vec<u8> {
        let mut out = vec![0u8; HEADER];
        out[0] = MAGIC;
        out[1] = VERSION;
        out[2] = TYPE_REQUEST;
        out[3] = 0;
        out[4..8].copy_from_slice(&id.to_le_bytes());
        out[8..10].copy_from_slice(&opcode.to_le_bytes());
        out[10..12].copy_from_slice(&0u16.to_le_bytes());
        out[12..16].copy_from_slice(&realm.to_le_bytes());
        out[16..20].copy_from_slice(&(params.len() as u32).to_le_bytes());
        out[20..24].copy_from_slice(&(body.len() as u32).to_le_bytes());
        out.extend_from_slice(params);
        out.extend_from_slice(body);
        out
    }

    #[test]
    fn header_layout_matches_v3() {
        let frame = request_frame(7, Op::Stat.code(), 9, br#"{"path":"/a"}"#, b"");
        assert_eq!(frame.len(), HEADER + 13);
        let mut stream = Cursor::new(frame);
        let parsed = read_request(&mut stream).unwrap().expect("one frame");
        assert_eq!(parsed.id, 7);
        assert_eq!(parsed.opcode, 8);
        assert_eq!(parsed.realm, 9);
        assert_eq!(parsed.params, br#"{"path":"/a"}"#);
        assert!(parsed.body.is_empty());
        let request = parsed.request().unwrap();
        assert_eq!(request.op, Op::Stat);
        assert_eq!(request.params.get("path"), Some("/a"));
    }

    #[test]
    fn reads_clean_eof_as_none() {
        let mut stream = Cursor::new(Vec::new());
        assert!(read_request(&mut stream).unwrap().is_none());
    }

    #[test]
    fn rejects_unknown_opcode_and_bad_versions() {
        let frame = request_frame(1, 0, 0, b"", b"");
        let mut stream = Cursor::new(frame.clone());
        assert!(read_request(&mut stream).is_err(), "opcode 0 is reserved");

        let mut stream = Cursor::new(request_frame(1, 600, 0, b"", b""));
        let parsed = read_request(&mut stream).unwrap().expect("frame");
        assert!(parsed.request().is_err(), "unknown opcode must be rejected");

        let mut wrong = frame;
        wrong[1] = 2;
        let mut stream = Cursor::new(wrong);
        assert!(
            read_request(&mut stream).is_err(),
            "v2 header must be rejected"
        );
    }

    #[test]
    fn writes_error_replies_with_flags_only() {
        let reply = Reply::error(CapError::new("ENOENT", "no such file"));
        let mut out = Vec::new();
        write_reply(&mut out, 3, 5, &reply).unwrap();
        assert_eq!(out[0], MAGIC);
        assert_eq!(out[1], VERSION);
        assert_eq!(out[2], TYPE_RESPONSE);
        assert_eq!(out[3], FLAG_ERROR | FLAG_JSON);
        assert_eq!(u32_at(&out, 4), 5);
        assert_eq!(u16_at(&out, 8), 0, "response has no opcode");
        assert_eq!(u16_at(&out, 10), 0, "reserved must stay zero");
        assert_eq!(u32_at(&out, 12), 3);
        assert_eq!(u32_at(&out, 16), 0, "response has no params");
        assert_eq!(u32_at(&out, 20) as usize, out.len() - HEADER);
        assert_eq!(&out[HEADER..], reply.body.as_slice());

        let binary = Reply::bytes(vec![1, 2, 3]);
        let mut out = Vec::new();
        write_reply(&mut out, 0, 1, &binary).unwrap();
        assert_eq!(out[3], 0, "binary bodies carry no flag");
    }
}
