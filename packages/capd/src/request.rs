//! capability handler 的请求形状，以及 params 的零拷贝视图。
//!
//! 二进制帧（`wire.rs`）把 op 解成 [`Op`]、params JSON 与 body 原样交出来；fs/tcp 的
//! handler 只依赖 [`Request`]，不需要知道传输层是 vsock 还是别的。
//!
//! [`Params`] **借用** params 缓冲区：常见请求（路径/标量）零分配、零拷贝，值就是缓冲区
//! 里的切片。只有含 JSON 转义（`\"`/`\\`/`\uXXXX`）的值才需要解码 —— 那条路径罕见，
//! 解一次到 `Params` 自己的扁平表里（仍然只有一次分配，没有 per-key `String`）。

use std::cell::OnceCell;
use std::net::Ipv4Addr;

use crate::fs::CapError;
use crate::ops::Op;

/// 一条 capability 请求：op + 标量 params + 原始 body。
pub struct Request<'a> {
    pub op: Op,
    pub params: Params<'a>,
    pub body: &'a [u8],
}

/// params JSON 对象的只读视图（借用帧里的 params 缓冲区）。
///
/// 值只有三种来源：字符串、数字、布尔；`null` 与缺失等价（v2 的 meta 语义）。
pub struct Params<'a> {
    /// params JSON 文本（空 = 没有参数）。
    raw: &'a [u8],
    /// 罕见路径：params 里出现 JSON 转义时，整份对象解码成 `key\0value\0…`。
    flat: OnceCell<Vec<u8>>,
}

impl<'a> Params<'a> {
    /// 校验并借用一段 params JSON。空缓冲区 = 没有参数。
    pub fn new(raw: &'a [u8]) -> Result<Self, String> {
        let params = Self {
            raw,
            flat: OnceCell::new(),
        };
        params.validate()?;
        Ok(params)
    }

    /// 取标量参数（缺失与 `null` 都返回 `None`）。
    ///
    /// 常见路径直接返回参数缓冲区里的切片；含 JSON 转义时返回解码后的切片（借用 `self`）。
    pub fn get(&self, name: &str) -> Option<&str> {
        if self.raw.is_empty() {
            return None;
        }
        if !self.raw.contains(&b'\\') {
            return scan_text(self.raw, name);
        }
        // 有转义：整份解码一次，后续查询都走扁平表。
        let flat = self.flat.get_or_init(|| decode_flat(self.raw));
        lookup_flat(flat.as_slice(), name)
    }

    /// 必填参数（tcp 语义：空串也算缺失）。
    pub fn required(&self, name: &str) -> Result<&str, CapError> {
        self.get(name)
            .filter(|value| !value.is_empty())
            .ok_or_else(|| CapError::new("EINVAL", format!("missing parameter: {name}")))
    }

    /// 必填参数（fs 语义：只要出现即可，空串交给 handler 自己判定）。
    pub fn required_query(&self, name: &str) -> Result<&str, CapError> {
        self.get(name)
            .ok_or_else(|| CapError::new("EINVAL", format!("missing query parameter: {name}")))
    }

    /// 整数参数（fs 语义）：缺省用 `default`。
    pub fn number(&self, name: &str, default: i64) -> Result<i64, CapError> {
        match self.get(name) {
            None => Ok(default),
            Some(value) => value.parse::<i64>().map_err(|_| {
                CapError::new("EINVAL", format!("{name} must be an integer: {value}"))
            }),
        }
    }

    /// 布尔参数（fs 语义）：只认 `1` / `true`，其余（含缺失）都是 false。
    pub fn flag(&self, name: &str) -> bool {
        matches!(self.get(name), Some("1") | Some("true"))
    }

    /// 布尔参数（tcp 语义）：缺省用 `default`，非法值报 EINVAL。
    pub fn flag_or(&self, name: &str, default: bool) -> Result<bool, CapError> {
        match self.get(name) {
            None => Ok(default),
            Some("1") | Some("true") | Some("yes") => Ok(true),
            Some("0") | Some("false") | Some("no") => Ok(false),
            Some(other) => Err(CapError::new(
                "EINVAL",
                format!("{name} must be true or false: {other}"),
            )),
        }
    }

    /// 非负整数参数（tcp 语义）。
    pub fn u32_value(&self, name: &str) -> Result<u32, CapError> {
        let raw = self.required(name)?;
        raw.parse::<u32>().map_err(|_| {
            CapError::new(
                "EINVAL",
                format!("{name} must be a non-negative integer: {raw}"),
            )
        })
    }

    /// 端口。`allow_zero` 只给 listen 用（0 = 让内核分配一个真实端口）。
    pub fn port(&self, name: &str, allow_zero: bool) -> Result<u16, CapError> {
        let raw = self.required(name)?;
        let port = raw.parse::<u16>().map_err(|_| {
            CapError::new(
                "EINVAL",
                format!("{name} must be an integer in 0..65535: {raw}"),
            )
        })?;
        if port == 0 && !allow_zero {
            return Err(CapError::new("EINVAL", format!("{name} must not be 0")));
        }
        Ok(port)
    }

    /// 毫秒数：缺省用 `default`，超过 `max` 截到 `max`，负数/非数字报 EINVAL。
    pub fn milliseconds(&self, name: &str, default: u64, max: u64) -> Result<u64, CapError> {
        match self.get(name) {
            None => Ok(default),
            Some(raw) => {
                let value = raw.parse::<i64>().map_err(|_| {
                    CapError::new(
                        "EINVAL",
                        format!("{name} must be an integer number of milliseconds: {raw}"),
                    )
                })?;
                if value < 0 {
                    return Err(CapError::new(
                        "EINVAL",
                        format!("{name} must not be negative: {raw}"),
                    ));
                }
                Ok((value as u64).min(max))
            }
        }
    }

    /// `host` 参数：只接受 IPv4 字面量或 `localhost`（guest 回环）。
    pub fn host(&self, default: Ipv4Addr) -> Result<Ipv4Addr, CapError> {
        match self.get("host") {
            None => Ok(default),
            Some("localhost") => Ok(Ipv4Addr::LOCALHOST),
            Some(raw) => raw.parse::<Ipv4Addr>().map_err(|_| {
                CapError::new(
                    "EINVAL",
                    format!(
                        "host only accepts IPv4 literals or localhost (guest loopback only): {raw}"
                    ),
                )
            }),
        }
    }

    /// 结构校验：必须是扁平 JSON 对象（键是字符串，值是标量）。
    ///
    /// 逐字节线性扫，不分配：畸形 params 在 handler 之前就报 EINVAL，而不是被当成"参数缺失"。
    fn validate(&self) -> Result<(), String> {
        if self.raw.is_empty() {
            return Ok(());
        }
        let mut scanner = Scanner::new(self.raw);
        scanner.skip_whitespace();
        if scanner.peek() != Some(b'{') {
            return Err("capability params must be a JSON object".to_string());
        }
        scanner.index += 1;
        scanner.skip_whitespace();
        if scanner.peek() == Some(b'}') {
            scanner.index += 1;
            scanner.skip_whitespace();
            return if scanner.index == self.raw.len() {
                Ok(())
            } else {
                Err(format!(
                    "trailing bytes after the params object at byte {}",
                    scanner.index
                ))
            };
        }
        loop {
            scanner.skip_whitespace();
            if scanner.peek() != Some(b'"') {
                return Err(format!(
                    "params key must be a string at byte {}",
                    scanner.index
                ));
            }
            scanner.skip_string()?;
            scanner.skip_whitespace();
            if scanner.peek() != Some(b':') {
                return Err(format!("missing ':' in params at byte {}", scanner.index));
            }
            scanner.index += 1;
            scanner.skip_whitespace();
            scanner.skip_scalar()?;
            scanner.skip_whitespace();
            match scanner.peek() {
                Some(b',') => scanner.index += 1,
                Some(b'}') => {
                    scanner.index += 1;
                    scanner.skip_whitespace();
                    return if scanner.index == self.raw.len() {
                        Ok(())
                    } else {
                        Err(format!(
                            "trailing bytes after the params object at byte {}",
                            scanner.index
                        ))
                    };
                }
                _ => {
                    return Err(format!(
                        "unterminated params object at byte {}",
                        scanner.index
                    ))
                }
            }
        }
    }
}

/// 一个极小的位置式扫描器：只做结构判定与切片，不做任何分配。
struct Scanner<'a> {
    bytes: &'a [u8],
    index: usize,
}

impl<'a> Scanner<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Self { bytes, index: 0 }
    }

    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.index).copied()
    }

    fn skip_whitespace(&mut self) {
        while matches!(
            self.peek(),
            Some(b' ') | Some(b'\t') | Some(b'\n') | Some(b'\r')
        ) {
            self.index += 1;
        }
    }

    /// 跳过一个 JSON 字符串（校验转义序列，不解码）。
    fn skip_string(&mut self) -> Result<(), String> {
        debug_assert_eq!(self.peek(), Some(b'"'));
        self.index += 1;
        loop {
            let byte = self
                .peek()
                .ok_or_else(|| "unterminated string in params".to_string())?;
            self.index += 1;
            match byte {
                b'"' => return Ok(()),
                b'\\' => {
                    let escape = self
                        .peek()
                        .ok_or_else(|| "unterminated escape in params".to_string())?;
                    self.index += 1;
                    match escape {
                        b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't' => {}
                        b'u' => {
                            for _ in 0..4 {
                                let digit = self
                                    .peek()
                                    .ok_or_else(|| "truncated \\u escape in params".to_string())?;
                                if !digit.is_ascii_hexdigit() {
                                    return Err(
                                        "\\u escape is not hexadecimal in params".to_string()
                                    );
                                }
                                self.index += 1;
                            }
                        }
                        other => {
                            return Err(format!("unknown escape \\{} in params", other as char))
                        }
                    }
                }
                // JSON 不允许裸控制字符。
                byte if byte < 0x20 => {
                    return Err(format!(
                        "raw control character 0x{byte:02x} in params string"
                    ))
                }
                _ => {}
            }
        }
    }

    /// 跳过一个标量值（字符串/数字/true/false/null）；数组与对象按 EINVAL 拒绝。
    fn skip_scalar(&mut self) -> Result<(), String> {
        match self.peek() {
            Some(b'"') => self.skip_string(),
            Some(b't') => self.skip_literal(b"true"),
            Some(b'f') => self.skip_literal(b"false"),
            Some(b'n') => self.skip_literal(b"null"),
            Some(b'-') | Some(b'0'..=b'9') => {
                let start = self.index;
                if self.peek() == Some(b'-') {
                    self.index += 1;
                }
                while matches!(
                    self.peek(),
                    Some(b'0'..=b'9')
                        | Some(b'.')
                        | Some(b'e')
                        | Some(b'E')
                        | Some(b'+')
                        | Some(b'-')
                ) {
                    self.index += 1;
                }
                let text = std::str::from_utf8(&self.bytes[start..self.index]).unwrap_or_default();
                text.parse::<f64>()
                    .map(|_| ())
                    .map_err(|_| format!("invalid number in params: {text}"))
            }
            Some(b'[') | Some(b'{') => Err(
                "capability params only support scalar values (no arrays or objects)".to_string(),
            ),
            Some(other) => Err(format!(
                "unexpected character {:?} in params at byte {}",
                other as char, self.index
            )),
            None => Err("unexpected end of params".to_string()),
        }
    }

    fn skip_literal(&mut self, literal: &[u8]) -> Result<(), String> {
        if self.bytes[self.index..].starts_with(literal) {
            self.index += literal.len();
            Ok(())
        } else {
            Err(format!(
                "expected {} in params at byte {}",
                String::from_utf8_lossy(literal),
                self.index
            ))
        }
    }
}

/// 直接扫 JSON 文本找 `name` 的值（无转义路径）。
fn scan_text<'a>(raw: &'a [u8], name: &str) -> Option<&'a str> {
    let mut scanner = Scanner::new(raw);
    scanner.skip_whitespace();
    if scanner.peek() != Some(b'{') {
        return None;
    }
    scanner.index += 1;
    loop {
        scanner.skip_whitespace();
        match scanner.peek() {
            Some(b'"') => {}
            _ => return None,
        }
        let (key_start, key_end) = scanner_string_content(&mut scanner)?;
        scanner.skip_whitespace();
        if scanner.peek() != Some(b':') {
            return None;
        }
        scanner.index += 1;
        scanner.skip_whitespace();
        let is_string = scanner.peek() == Some(b'"');
        let (value_start, value_end) = if is_string {
            scanner_string_content(&mut scanner)?
        } else {
            let start = scanner.index;
            scanner.skip_scalar().ok()?;
            (start, scanner.index)
        };
        if std::str::from_utf8(&raw[key_start..key_end]).ok()? == name {
            // null 与缺失等价。
            if !is_string && &raw[value_start..value_end] == b"null" {
                return None;
            }
            return std::str::from_utf8(&raw[value_start..value_end]).ok();
        }
        scanner.skip_whitespace();
        match scanner.peek() {
            Some(b',') => scanner.index += 1,
            _ => return None,
        }
    }
}

/// 读一个 JSON 字符串的内容区间（`[start, end)`，不含两侧引号）。
fn scanner_string_content(scanner: &mut Scanner<'_>) -> Option<(usize, usize)> {
    debug_assert_eq!(scanner.peek(), Some(b'"'));
    scanner.index += 1;
    let start = scanner.index;
    loop {
        let byte = scanner.peek()?;
        scanner.index += 1;
        match byte {
            b'"' => return Some((start, scanner.index - 1)),
            // 转义序列整体跳过：`\uXXXX` 的 4 个十六进制位不可能是 `"`/`\`。
            b'\\' => scanner.index += 1,
            _ => {}
        }
    }
}

/// 把 params 解码成扁平表 `key\0value\0…`（只在出现转义时调用）。
fn decode_flat(raw: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(raw.len());
    let mut scanner = Scanner::new(raw);
    scanner.skip_whitespace();
    if scanner.peek() != Some(b'{') {
        return out;
    }
    scanner.index += 1;
    loop {
        scanner.skip_whitespace();
        match scanner.peek() {
            Some(b'"') => {}
            _ => return out,
        }
        let Some((key_start, key_end)) = scanner_string_content(&mut scanner) else {
            return out;
        };
        scanner.skip_whitespace();
        if scanner.peek() != Some(b':') {
            return out;
        }
        scanner.index += 1;
        scanner.skip_whitespace();
        let Some((value_start, value_end)) = scanner_scalar_content(&mut scanner) else {
            return out;
        };
        decode_json_string(raw, key_start, key_end, &mut out);
        out.push(0);
        decode_json_string(raw, value_start, value_end, &mut out);
        out.push(0);
        scanner.skip_whitespace();
        match scanner.peek() {
            Some(b',') => scanner.index += 1,
            _ => return out,
        }
    }
}

/// 读一个标量值的内容区间：字符串取引号内，其余取字面量本身。
fn scanner_scalar_content(scanner: &mut Scanner<'_>) -> Option<(usize, usize)> {
    if scanner.peek() == Some(b'"') {
        return scanner_string_content(scanner);
    }
    let start = scanner.index;
    scanner.skip_scalar().ok()?;
    Some((start, scanner.index))
}

/// 在扁平表里查一个键。
fn lookup_flat<'a>(flat: &'a [u8], name: &str) -> Option<&'a str> {
    let needle = name.as_bytes();
    let mut index = 0;
    while index < flat.len() {
        let key_end = index + flat[index..].iter().position(|byte| *byte == 0)?;
        let value_start = key_end + 1;
        let value_end = value_start + flat[value_start..].iter().position(|byte| *byte == 0)?;
        if &flat[index..key_end] == needle {
            return std::str::from_utf8(&flat[value_start..value_end]).ok();
        }
        index = value_end + 1;
    }
    None
}

/// 把 `[start, end)` 之间的 JSON 字符串内容解码后追加到 `out`。
fn decode_json_string(raw: &[u8], start: usize, end: usize, out: &mut Vec<u8>) {
    let mut index = start;
    while index < end {
        let byte = raw[index];
        index += 1;
        if byte != b'\\' {
            out.push(byte);
            continue;
        }
        if index >= end {
            return;
        }
        let escape = raw[index];
        index += 1;
        match escape {
            b'"' => out.push(b'"'),
            b'\\' => out.push(b'\\'),
            b'/' => out.push(b'/'),
            b'b' => out.push(0x08),
            b'f' => out.push(0x0c),
            b'n' => out.push(b'\n'),
            b'r' => out.push(b'\r'),
            b't' => out.push(b'\t'),
            b'u' => {
                let Some(high) = read_hex4(raw, &mut index) else {
                    return;
                };
                let code = if (0xd800..=0xdbff).contains(&high) {
                    // 高代理项：后面必须是 `\uDC00`–`\uDFFF` 才算合法。
                    if index + 1 < end && raw[index] == b'\\' && raw[index + 1] == b'u' {
                        index += 2;
                        let Some(low) = read_hex4(raw, &mut index) else {
                            return;
                        };
                        if (0xdc00..=0xdfff).contains(&low) {
                            0x10000 + ((high - 0xd800) << 10) + (low - 0xdc00)
                        } else {
                            out.extend_from_slice("\u{fffd}".as_bytes());
                            continue;
                        }
                    } else {
                        out.extend_from_slice("\u{fffd}".as_bytes());
                        continue;
                    }
                } else if (0xdc00..=0xdfff).contains(&high) {
                    0xfffd
                } else {
                    high
                };
                match char::from_u32(code) {
                    Some(ch) => {
                        let mut buffer = [0u8; 4];
                        out.extend_from_slice(ch.encode_utf8(&mut buffer).as_bytes());
                    }
                    None => out.extend_from_slice("\u{fffd}".as_bytes()),
                }
            }
            other => out.push(other),
        }
    }
}

fn read_hex4(raw: &[u8], index: &mut usize) -> Option<u32> {
    if *index + 4 > raw.len() {
        return None;
    }
    let mut value = 0u32;
    for _ in 0..4 {
        let digit = (raw[*index] as char).to_digit(16)?;
        value = value * 16 + digit;
        *index += 1;
    }
    Some(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse_params(raw: &'static str) -> Params<'static> {
        Params::new(raw.as_bytes()).expect("params should be valid")
    }

    #[test]
    fn reads_scalars_without_allocating() {
        let params = parse_params(r#"{"path":"/data/a b","offset":12,"follow":false,"flag":true}"#);
        assert_eq!(params.get("path"), Some("/data/a b"));
        assert_eq!(params.get("offset"), Some("12"));
        assert_eq!(params.get("follow"), Some("false"));
        assert_eq!(params.get("flag"), Some("true"));
        assert_eq!(params.get("missing"), None);
        assert_eq!(params.number("offset", 0).unwrap(), 12);
        assert!(params.flag("flag"));
        assert!(!params.flag("follow"));
    }

    #[test]
    fn null_is_absent() {
        let params = parse_params(r#"{"path":null,"mode":7}"#);
        assert_eq!(params.get("path"), None);
        assert_eq!(params.get("mode"), Some("7"));
    }

    #[test]
    fn decodes_escapes_when_needed() {
        let params = parse_params(r#"{"path":"a\"b\\c\n\u4e2d\u6587","next":"x"}"#);
        assert_eq!(params.get("path"), Some("a\"b\\c\n中文"));
        assert_eq!(params.get("next"), Some("x"));
    }

    #[test]
    fn decodes_surrogate_pairs() {
        let params = parse_params(r#"{"p":"\ud83d\ude00"}"#);
        assert_eq!(params.get("p"), Some("😀"));
    }

    #[test]
    fn keeps_error_texts() {
        let params = parse_params(r#"{"empty":"","path":"/x"}"#);
        let error = params.required("empty").expect_err("empty is missing");
        assert_eq!(error.message, "missing parameter: empty");
        let error = params.required_query("nope").expect_err("missing");
        assert_eq!(error.message, "missing query parameter: nope");
        assert_eq!(params.required_query("empty").unwrap(), "");
        let error = params.number("path", 0).expect_err("not a number");
        assert_eq!(error.message, "path must be an integer: /x");
        let error = params.port("path", false).expect_err("not a port");
        assert_eq!(error.message, "path must be an integer in 0..65535: /x");
        let error = params.flag_or("path", true).expect_err("not a flag");
        assert_eq!(error.message, "path must be true or false: /x");
        // `host` 只认 `host` 这个键（tcp 端点的既有语义）。
        let error = parse_params(r#"{"host":"example.com"}"#)
            .host(Ipv4Addr::LOCALHOST)
            .expect_err("not a host");
        assert_eq!(
            error.message,
            "host only accepts IPv4 literals or localhost (guest loopback only): example.com"
        );
        assert_eq!(error.code, "EINVAL");
    }

    #[test]
    fn host_defaults_to_loopback() {
        assert_eq!(
            parse_params("{}").host(Ipv4Addr::LOCALHOST).unwrap(),
            Ipv4Addr::LOCALHOST
        );
        assert_eq!(
            parse_params(r#"{"host":"localhost"}"#)
                .host(Ipv4Addr::UNSPECIFIED)
                .unwrap(),
            Ipv4Addr::LOCALHOST
        );
        assert_eq!(
            parse_params(r#"{"host":"127.0.0.2"}"#)
                .host(Ipv4Addr::LOCALHOST)
                .unwrap(),
            Ipv4Addr::new(127, 0, 0, 2)
        );
    }

    #[test]
    fn rejects_non_objects_and_nested_values() {
        assert!(Params::new(b"[1]").is_err());
        assert!(Params::new(br#"{"a":[1]}"#).is_err());
        assert!(Params::new(br#"{"a":{"b":1}}"#).is_err());
        assert!(Params::new(br#"{"a":1} trailing"#).is_err());
        assert!(Params::new(br#"{"a":}"#).is_err());
        assert!(Params::new(br#"{"a":"b}"#).is_err());
        // 空缓冲区 = 没有参数（合法）。
        let empty = Params::new(b"").unwrap();
        assert_eq!(empty.get("path"), None);
    }

    #[test]
    fn milliseconds_clamps_and_rejects() {
        let params = parse_params(r#"{"waitMs":"999999999","timeoutMs":"-1"}"#);
        assert_eq!(params.milliseconds("waitMs", 5, 100).unwrap(), 100);
        assert_eq!(params.milliseconds("none", 5, 100).unwrap(), 5);
        assert!(params.milliseconds("timeoutMs", 5, 100).is_err());
    }
}
