//! `node:tls` 宿主用的 rustls WASM 包装。
//!
//! 一个 `WebAssembly.Instance` 只服务**一条** TLS 连接：`probe_new` 建会话，之后 JS 侧
//! （`packages/node-runtime/src/tls-shim.ts`）用 `probe_*` 驱动握手与收发。ABI 约定：
//!
//! - `probe_alloc(len)` / `probe_free(ptr, len)`：JS 准备缓冲用，成对调用。
//! - `probe_new(host, host_len, alpn, alpn_len, verify) -> 0|1`：`verify == 0` 表示
//!   `rejectUnauthorized: false`（接受任意证书，仅用于本地测试）。
//! - `probe_feed(ptr, len)`：喂入 TCP 收到的字节。返回 `>= 0` 表示本次**消费的字节数**
//!   （可能小于 `len`：rustls 的明文缓冲只有 16 KiB，满了要先让 JS `probe_read` 排空）；
//!   `-1` 错误（`probe_error` 取文本）、`-2` 对端关闭（close_notify）。调用方必须按返回值
//!   推进剩余输入，不能假设一次吃完。
//! - `probe_flush(out, cap) -> n` / `probe_read(out, cap) -> n`：把待发送的 TLS 记录 /
//!   已解密的明文拷给调用方，返回字节数；JS 循环到 0 为止。
//! - `probe_write(ptr, len) -> 0|非 0`：写入明文。rustls 的 writer 一次只吃 64 KiB
//!   （`DEFAULT_BUFFER_LIMIT`），超出返回 `Ok(0)`——JS 侧已按 16 KiB 分片，这里只做兜底。
//! - `probe_error` / `probe_alpn` / `probe_peer_cert` / `probe_version`：拷出诊断信息。
//!
//! 随机数走 JS（`env.__js_random_fill`），时间走 `env.__js_now_millis`：wasm 里没有系统调用。

use std::cell::RefCell;
use std::io::{Read, Write};
use std::sync::Arc;

use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::CryptoProvider;
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{
    ClientConfig, ClientConnection, DigitallySignedStruct, RootCertStore, SignatureScheme,
};

// `wasm_import_module = "env"` 决定 import 段里的模块名：`tls-shim.ts` 传的是 `{ env: … }`。
#[link(wasm_import_module = "env")]
extern "C" {
    /// JS 侧用 `crypto.getRandomValues` 填充（浏览器 Worker 里的唯一随机源）。
    fn __js_random_fill(ptr: *mut u8, len: usize);
    /// `Date.now()`。
    fn __js_now_millis() -> f64;
}

thread_local! {
    static SESSION: RefCell<Option<ClientConnection>> = const { RefCell::new(None) };
    static LAST_ERROR: RefCell<String> = const { RefCell::new(String::new()) };
    /// 对端是否发过 close_notify（`IoState::peer_has_closed` 只在 `probe_feed` 里能拿到）。
    static PEER_CLOSED: RefCell<bool> = const { RefCell::new(false) };
}

fn set_error(message: impl Into<String>) {
    LAST_ERROR.with(|slot| *slot.borrow_mut() = message.into());
}

/// 用会话做一件事；会话没建好（`probe_new` 失败/未调用）时返回 `fallback`。
fn with_session<R>(action: impl FnOnce(&mut ClientConnection) -> R, fallback: R) -> R {
    SESSION.with(|slot| match slot.borrow_mut().as_mut() {
        Some(connection) => action(connection),
        None => {
            set_error("the TLS session is not initialized");
            fallback
        }
    })
}

/// 把 `data` 拷进调用方缓冲，返回实际拷贝的字节数（`cap` 之外的部分丢弃）。
fn copy_out(out: *mut u8, cap: usize, data: &[u8]) -> usize {
    let length = data.len().min(cap);
    if length > 0 && !out.is_null() {
        // SAFETY: 调用方用 `probe_alloc` 保证 `out` 至少有 `cap` 字节可写。
        unsafe { std::ptr::copy_nonoverlapping(data.as_ptr(), out, length) };
    }
    length
}

/// 把 `(ptr, len)` 看成字节串（`len == 0` 时是空串；JS 可能传 0 长度的悬垂指针）。
unsafe fn input_bytes<'a>(ptr: *const u8, len: usize) -> &'a [u8] {
    if len == 0 || ptr.is_null() {
        &[]
    } else {
        std::slice::from_raw_parts(ptr, len)
    }
}

// 内存：JS 侧只通过这两个函数拿/还缓冲，必须成对，且长度一致。

#[no_mangle]
pub extern "C" fn probe_alloc(len: usize) -> *mut u8 {
    let mut buffer = vec![0u8; len];
    let ptr = buffer.as_mut_ptr();
    std::mem::forget(buffer);
    ptr
}

#[no_mangle]
pub extern "C" fn probe_free(ptr: *mut u8, len: usize) {
    if ptr.is_null() {
        return;
    }
    // SAFETY: 只释放 `probe_alloc(len)` 交出去的那块（容量 == 长度）。
    unsafe { drop(Vec::from_raw_parts(ptr, len, len)) };
}

/// 接受任意证书的校验器：`rejectUnauthorized: false` 的语义（本地测试/自签服务）。
#[derive(Debug)]
struct AcceptAnyCertificate {
    schemes: Vec<SignatureScheme>,
}

impl AcceptAnyCertificate {
    fn new(provider: &CryptoProvider) -> Self {
        Self {
            schemes: provider
                .signature_verification_algorithms
                .supported_schemes(),
        }
    }
}

impl ServerCertVerifier for AcceptAnyCertificate {
    fn verify_server_cert(
        &self,
        _end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        _message: &[u8],
        _cert: &CertificateDer<'_>,
        _dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        Ok(HandshakeSignatureValid::assertion())
    }

    fn verify_tls13_signature(
        &self,
        _message: &[u8],
        _cert: &CertificateDer<'_>,
        _dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        Ok(HandshakeSignatureValid::assertion())
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.schemes.clone()
    }
}

#[no_mangle]
pub extern "C" fn probe_new(
    host_ptr: *const u8,
    host_len: usize,
    alpn_ptr: *const u8,
    alpn_len: usize,
    verify: i32,
) -> i32 {
    // SAFETY: JS 用 `probe_alloc` 写入这两段，长度自洽。
    let host_bytes = unsafe { input_bytes(host_ptr, host_len) };
    let host = match std::str::from_utf8(host_bytes) {
        Ok("") => {
            set_error(
                "no server name was given (tls.connect needs host/servername to verify the certificate)",
            );
            return 0;
        }
        Ok(value) => value.to_owned(),
        Err(_) => {
            set_error("the server name is not valid UTF-8");
            return 0;
        }
    };
    let server_name = match ServerName::try_from(host.clone()) {
        Ok(name) => name,
        Err(error) => {
            set_error(format!("invalid server name {host:?}: {error}"));
            return 0;
        }
    };

    let provider = rustls_rustcrypto::provider();
    let builder = match ClientConfig::builder_with_provider(Arc::new(provider.clone()))
        .with_safe_default_protocol_versions()
    {
        Ok(builder) => builder,
        Err(error) => {
            set_error(format!("rustls could not build a client config: {error}"));
            return 0;
        }
    };
    let mut config = if verify != 0 {
        let mut roots = RootCertStore::empty();
        roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        builder.with_root_certificates(roots).with_no_client_auth()
    } else {
        builder
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(AcceptAnyCertificate::new(&provider)))
            .with_no_client_auth()
    };

    // SAFETY: 同 host。
    let alpn_bytes = unsafe { input_bytes(alpn_ptr, alpn_len) };
    if !alpn_bytes.is_empty() {
        config.alpn_protocols = alpn_bytes
            .split(|byte| *byte == b',')
            .filter(|item| !item.is_empty())
            .map(|item| item.to_vec())
            .collect();
    }

    match ClientConnection::new(Arc::new(config), server_name) {
        Ok(connection) => {
            PEER_CLOSED.with(|closed| *closed.borrow_mut() = false);
            SESSION.with(|slot| *slot.borrow_mut() = Some(connection));
            1
        }
        Err(error) => {
            set_error(format!("TLS session creation failed: {error}"));
            0
        }
    }
}

#[no_mangle]
pub extern "C" fn probe_handshaking() -> i32 {
    with_session(|connection| i32::from(connection.is_handshaking()), 1)
}

#[no_mangle]
pub extern "C" fn probe_handshake_done() -> i32 {
    with_session(|connection| i32::from(!connection.is_handshaking()), 0)
}

#[no_mangle]
pub extern "C" fn probe_feed(ptr: *const u8, len: usize) -> i32 {
    // SAFETY: JS 用 `probe_alloc` 准备这段输入。
    let data = unsafe { input_bytes(ptr, len) };
    if data.is_empty() {
        return 0;
    }
    with_session(
        |connection| {
            // rustls 的 deframer 只保留一条 TLS record 的空间（`MAX_WIRE_SIZE`，约 16 KiB），
            // 明文缓冲也只有 16 KiB（`DEFAULT_RECEIVED_PLAINTEXT_LIMIT`）。所以不能"把
            // 整段输入喂完再 process"：一个 16 KiB 的输入里可能接着上一条 record 的尾巴，
            // 一次 process 就可能解出 >16 KiB 明文，下一次 read_tls 直接报
            // "received plaintext buffer full"。
            //
            // 这里做两件事：
            //   1. 每读一段就 process（deframer 不积压）；
            //   2. 明文达到 16 KiB 就停手，把**已消费的字节数**返回给 JS；JS 先 pump 明文，
            //      再从剩余位置继续喂。
            // 返回值：>=0 = 消费的字节数；-1 = TLS 错误；-2 = 对端 close_notify。
            let total = data.len();
            let mut cursor = data;
            let mut peer_closed = false;
            let mut pending_process = false;
            loop {
                if cursor.is_empty() {
                    break;
                }
                match connection.read_tls(&mut cursor) {
                    // 0 = close_notify 之后不再读；仍要 process 一次才能拿到 peer_has_closed。
                    Ok(0) => {
                        pending_process = true;
                        break;
                    }
                    Ok(_) => pending_process = true,
                    Err(error) => {
                        set_error(format!("read_tls failed: {error}"));
                        return -1;
                    }
                }
                if pending_process {
                    match connection.process_new_packets() {
                        Ok(state) => {
                            pending_process = false;
                            peer_closed |= state.peer_has_closed();
                            if state.plaintext_bytes_to_read() >= 16 * 1024 {
                                break;
                            }
                        }
                        Err(error) => {
                            set_error(format!("{error}"));
                            return -1;
                        }
                    }
                }
            }
            if pending_process {
                match connection.process_new_packets() {
                    Ok(state) => peer_closed |= state.peer_has_closed(),
                    Err(error) => {
                        set_error(format!("{error}"));
                        return -1;
                    }
                }
            }
            if peer_closed {
                PEER_CLOSED.with(|closed| *closed.borrow_mut() = true);
                return -2;
            }
            (total - cursor.len()) as i32
        },
        -1,
    )
}

#[no_mangle]
pub extern "C" fn probe_flush(out_ptr: *mut u8, cap: usize) -> usize {
    with_session(
        |connection| {
            // SAFETY: 调用方用 `probe_alloc(cap)` 保证可写。
            let buffer = unsafe { std::slice::from_raw_parts_mut(out_ptr, cap) };
            let mut cursor: &mut [u8] = buffer;
            match connection.write_tls(&mut cursor) {
                Ok(written) => written,
                Err(error) => {
                    set_error(format!("write_tls failed: {error}"));
                    0
                }
            }
        },
        0,
    )
}

#[no_mangle]
pub extern "C" fn probe_read(out_ptr: *mut u8, cap: usize) -> usize {
    if cap == 0 {
        return 0;
    }
    with_session(
        |connection| {
            // SAFETY: 同 `probe_flush`。
            let buffer = unsafe { std::slice::from_raw_parts_mut(out_ptr, cap) };
            // 没有明文时 rustls 返回 WouldBlock；JS 的循环以此收尾。
            connection.reader().read(buffer).unwrap_or(0)
        },
        0,
    )
}

#[no_mangle]
pub extern "C" fn probe_write(ptr: *const u8, len: usize) -> i32 {
    // SAFETY: 同 `probe_feed`。
    let data = unsafe { input_bytes(ptr, len) };
    with_session(
        |connection| {
            let mut remaining = data;
            let mut writer = connection.writer();
            while !remaining.is_empty() {
                match writer.write(remaining) {
                    Ok(0) => {
                        // rustls 的 writer 在缓冲满（64 KiB）时返回 0；握手期更早。
                        set_error("writer returned 0");
                        return -1;
                    }
                    Ok(written) => remaining = &remaining[written..],
                    Err(error) => {
                        set_error(format!("write failed: {error}"));
                        return -1;
                    }
                }
            }
            0
        },
        -1,
    )
}

#[no_mangle]
pub extern "C" fn probe_error(out_ptr: *mut u8, cap: usize) -> usize {
    LAST_ERROR.with(|slot| copy_out(out_ptr, cap, slot.borrow().as_bytes()))
}

#[no_mangle]
pub extern "C" fn probe_error_code() -> i32 {
    0
}

#[no_mangle]
pub extern "C" fn probe_alpn(out_ptr: *mut u8, cap: usize) -> usize {
    with_session(
        |connection| match connection.alpn_protocol() {
            Some(protocol) => copy_out(out_ptr, cap, protocol),
            None => 0,
        },
        0,
    )
}

#[no_mangle]
pub extern "C" fn probe_peer_cert(out_ptr: *mut u8, cap: usize) -> usize {
    with_session(
        |connection| match connection
            .peer_certificates()
            .and_then(|certs| certs.first())
        {
            Some(certificate) => copy_out(out_ptr, cap, certificate.as_ref()),
            None => 0,
        },
        0,
    )
}

#[no_mangle]
pub extern "C" fn probe_peer_der(out_ptr: *mut u8, cap: usize) -> usize {
    probe_peer_cert(out_ptr, cap)
}

#[no_mangle]
pub extern "C" fn probe_version(out_ptr: *mut u8, cap: usize) -> usize {
    with_session(
        |connection| match connection.protocol_version() {
            Some(rustls::ProtocolVersion::TLSv1_2) => copy_out(out_ptr, cap, b"TLSv1.2"),
            Some(rustls::ProtocolVersion::TLSv1_3) => copy_out(out_ptr, cap, b"TLSv1.3"),
            Some(_) => copy_out(out_ptr, cap, b"unknown"),
            None => 0,
        },
        0,
    )
}

#[no_mangle]
pub extern "C" fn probe_pending_write() -> i32 {
    with_session(|connection| i32::from(connection.wants_write()), 0)
}

#[no_mangle]
pub extern "C" fn probe_pending_read() -> i32 {
    with_session(|connection| i32::from(connection.wants_read()), 0)
}

#[no_mangle]
pub extern "C" fn probe_closed() -> i32 {
    PEER_CLOSED.with(|closed| i32::from(*closed.borrow()))
}

#[no_mangle]
pub extern "C" fn probe_close_notify() -> i32 {
    with_session(
        |connection| {
            connection.send_close_notify();
            0
        },
        -1,
    )
}

#[no_mangle]
pub extern "C" fn probe_now_millis() -> f64 {
    // SAFETY: 宿主（tls-shim 的 wasm imports）总是提供这个函数。
    unsafe { __js_now_millis() }
}

/// getrandom 0.3 的 `custom` 后端入口（`--cfg getrandom_backend="custom"`）。
///
/// # Safety
/// 由 getrandom 调用：`dest` 至少 `len` 字节可写。
#[no_mangle]
pub unsafe extern "Rust" fn __getrandom_v03_custom(
    dest: *mut u8,
    len: usize,
) -> Result<(), getrandom::Error> {
    __js_random_fill(dest, len);
    Ok(())
}
