//! guest TCP 桥的控制面：guest 进程连上的是 capd 在 guest 里真实 bind 的端口。
//!
//! 必须在 capd：只有 guest 里的用户态进程有真内核 socket，与 guest 里的 curl / pnpm 同在
//! 一个网络命名空间；`listen` 真 bind（port=0 返回内核分配的端口，冲突是真实 EADDRINUSE）。
//! guest 进程看到的仍是普通 listener。
//!
//! 控制面复用 vsock 控制端口（与文件能力同一套帧与错误形状），只剩三个 op：
//! `/tcp-listen`、`/tcp-unlisten`、`/tcp-stats`（外加同属网络能力的 `/dns-resolve`）。

// 非 linux 宿主（Windows 单测）只编译控制面骨架：数据面整体是 linux-only。
#![cfg_attr(not(target_os = "linux"), allow(dead_code))]

use crate::fs::{json_string, CapError, Reply};
use crate::ops::Op;
use crate::request::{Params, Request};

use std::collections::HashMap;
use std::io;
use std::net::{Ipv4Addr, SocketAddr, TcpListener, ToSocketAddrs};
// 只有非 linux（宿主单测）用"自己连一次"叫醒 accept 线程。
#[cfg(not(target_os = "linux"))]
use std::net::TcpStream;
#[cfg(unix)]
use std::os::unix::io::RawFd;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// 非 unix 宿主（Windows 单测）没有 fd 概念：唤醒登记本来就是空操作，这里只需要一个可以
/// 比较/存储的整数，让 `TcpService` 的字段与方法在宿主上也能编译。
#[cfg(not(unix))]
type RawFd = i32;

/// 同时存在的 listener 上限。
pub const MAX_LISTENERS: usize = 64;

/// `std::io::Error` → Node 风格 errno 名。
///
/// 为什么先按 `ErrorKind` 再退回 unix errno：capd 在宿主上也要能跑单测（Windows），
/// 而 Windows 的 raw errno 是 WSAE*（10061 之类），和 guest 的 linux errno 不是一套数。
/// `ErrorKind` 由 std 在两套平台上都映射好，是唯一可移植的一层；少数 `ErrorKind`
/// 覆盖不到的（EMFILE/ENFILE/ENOBUFS）只在 unix 下补。
pub fn io_code(error: &io::Error) -> &'static str {
    match error.kind() {
        io::ErrorKind::ConnectionRefused => "ECONNREFUSED",
        io::ErrorKind::ConnectionReset => "ECONNRESET",
        io::ErrorKind::ConnectionAborted => "ECONNABORTED",
        io::ErrorKind::NotConnected => "ENOTCONN",
        io::ErrorKind::TimedOut => "ETIMEDOUT",
        io::ErrorKind::AddrInUse => "EADDRINUSE",
        io::ErrorKind::AddrNotAvailable => "EADDRNOTAVAIL",
        io::ErrorKind::PermissionDenied => "EACCES",
        io::ErrorKind::NotFound => "ENOENT",
        io::ErrorKind::BrokenPipe => "EPIPE",
        io::ErrorKind::WouldBlock => "EAGAIN",
        io::ErrorKind::InvalidInput | io::ErrorKind::InvalidData => "EINVAL",
        io::ErrorKind::UnexpectedEof => "ECONNRESET",
        io::ErrorKind::NetworkUnreachable => "ENETUNREACH",
        io::ErrorKind::HostUnreachable => "EHOSTUNREACH",
        io::ErrorKind::OutOfMemory => "ENOMEM",
        _ => io_code_unix(error).unwrap_or("EIO"),
    }
}

#[cfg(unix)]
fn io_code_unix(error: &io::Error) -> Option<&'static str> {
    match error.raw_os_error() {
        Some(libc::EMFILE) => Some("EMFILE"),
        Some(libc::ENFILE) => Some("ENFILE"),
        Some(libc::ENOBUFS) => Some("ENOBUFS"),
        Some(libc::ENOMEM) => Some("ENOMEM"),
        Some(libc::EADDRINUSE) => Some("EADDRINUSE"),
        Some(libc::ECONNREFUSED) => Some("ECONNREFUSED"),
        Some(libc::ECONNRESET) => Some("ECONNRESET"),
        Some(libc::ETIMEDOUT) => Some("ETIMEDOUT"),
        Some(libc::EPIPE) => Some("EPIPE"),
        Some(libc::ECANCELED) => Some("ECANCELED"),
        _ => None,
    }
}

#[cfg(not(unix))]
fn io_code_unix(_error: &io::Error) -> Option<&'static str> {
    None
}

/// 把 io 错误包成能力错误（与文件能力同一套 `{code,message}` 形状）。
fn cap_error(error: io::Error) -> CapError {
    CapError::new(io_code(&error), error.to_string())
}

#[derive(Default)]
pub struct TcpStats {
    pub listens: AtomicU64,
    pub accepted: AtomicU64,
}

impl TcpStats {
    /// `/tcp-stats` 的 `stats` 子对象。
    ///
    /// 旧 token 数据面删掉之后，`connectRequests`/`connectFailures`/`attached`/
    /// `handshakeFailures`/`spliceEnds`/`spliceErrors`/`bytesToGuest`/`bytesFromGuest`
    /// 不再有计数来源，但**键不能消失**：宿主的诊断代码可能还在读它们，所以固定输出 0。
    fn snapshot(&self) -> String {
        use Ordering::Relaxed;
        format!(
            "{{\"connectRequests\":0,\"connectFailures\":0,\"listens\":{},\"accepted\":{},\"attached\":0,\"handshakeFailures\":0,\"dropped\":0,\"spliceEnds\":0,\"spliceErrors\":0,\"bytesToGuest\":0,\"bytesFromGuest\":0}}",
            self.listens.load(Relaxed),
            self.accepted.load(Relaxed),
        )
    }
}

/// listener 上 accept 线程与关闭逻辑共享的状态。
struct ListenerRuntime {
    /// 监听地址。accept 线程用它回报本地端口；非 linux 的宿主单测靠它"自己连自己"把阻塞
    /// 在 accept 的线程叫醒。
    address: SocketAddr,
    closed: AtomicBool,
    /// 用来从别的线程 `shutdown(2)` 这个 listening socket，把阻塞在 accept 的线程叫醒。
    #[cfg(target_os = "linux")]
    raw_fd: RawFd,
}

#[derive(Default)]
struct State {
    listeners: HashMap<u32, Arc<ListenerRuntime>>,
    next_listener: u32,
}

/// guest TCP 桥的共享状态，挂在 capd 上（控制面的每个连接线程都会用到）。
pub struct TcpService {
    state: Mutex<State>,
    stats: TcpStats,
}

impl TcpService {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(State {
                next_listener: 1,
                ..State::default()
            }),
            stats: TcpStats::default(),
        })
    }

    /// 在 guest 内 bind/listen 一个真实 TCP 端口（port=0 → 内核分配）。
    fn raw_listen(
        self: &Arc<Self>,
        host: Ipv4Addr,
        port: u16,
        backlog: u16,
    ) -> Result<(u32, SocketAddr), CapError> {
        let listener = bind_listener(host, port, i32::from(backlog)).map_err(cap_error)?;
        let address = listener.local_addr().map_err(cap_error)?;
        #[cfg(target_os = "linux")]
        let raw_fd = {
            use std::os::unix::io::AsRawFd;
            listener.as_raw_fd()
        };

        let (id, runtime) = {
            let mut state = self.state.lock().expect("tcp state");
            if state.listeners.len() >= MAX_LISTENERS {
                return Err(CapError::new(
                    "EMFILE",
                    format!("TCP listener limit reached ({MAX_LISTENERS})"),
                ));
            }
            let id = state.next_listener;
            state.next_listener = state.next_listener.wrapping_add(1).max(1);
            #[cfg(target_os = "linux")]
            let runtime = Arc::new(ListenerRuntime {
                address,
                closed: AtomicBool::new(false),
                raw_fd,
            });
            #[cfg(not(target_os = "linux"))]
            let runtime = Arc::new(ListenerRuntime {
                address,
                closed: AtomicBool::new(false),
            });
            state.listeners.insert(id, Arc::clone(&runtime));
            (id, runtime)
        };

        let service = Arc::clone(self);
        let accept_runtime = Arc::clone(&runtime);
        let spawned = std::thread::Builder::new()
            .name(format!("capd-tcp-accept-{id}"))
            .spawn(move || {
                loop {
                    match listener.accept() {
                        Ok((stream, peer)) => {
                            if accept_runtime.closed.load(Ordering::Relaxed) {
                                break;
                            }
                            service.stats.accepted.fetch_add(1, Ordering::Relaxed);
                            #[cfg(target_os = "linux")]
                            crate::netproxy::forward(stream, peer, accept_runtime.address.port());
                        }
                        Err(error) => {
                            if accept_runtime.closed.load(Ordering::Relaxed) {
                                break;
                            }
                            if error.kind() == io::ErrorKind::Interrupted {
                                continue;
                            }
                            eprintln!("capd: TCP listener #{id} accept failed: {error}");
                            std::thread::sleep(Duration::from_millis(20));
                        }
                    }
                }
                // accept 线程退出即释放 listening socket：端口从此刻起空出来。
            });
        if let Err(error) = spawned {
            let mut state = self.state.lock().expect("tcp state");
            state.listeners.remove(&id);
            return Err(CapError::new(
                "EMFILE",
                format!("failed to start the listener thread: {error}"),
            ));
        }
        Ok((id, address))
    }

    /// 关闭 listener（`shutdown(2)` 叫醒 accept 线程、释放端口）。返回 false 表示没有这个 listener。
    fn raw_unlisten(&self, listener: u32) -> bool {
        let runtime = {
            let mut state = self.state.lock().expect("tcp state");
            match state.listeners.remove(&listener) {
                Some(runtime) => runtime,
                None => return false,
            }
        };
        runtime.closed.store(true, Ordering::Relaxed);
        wake_listener(&runtime);
        true
    }

    fn listen_endpoint(self: &Arc<Self>, params: &Params<'_>) -> Result<Reply, CapError> {
        let port = params.port("port", true)?;
        let host = params.host(Ipv4Addr::LOCALHOST)?;
        let backlog = params.milliseconds("backlog", 128, 1024)? as u16;
        let (listener, address) = self.raw_listen(host, port, backlog.max(1))?;
        self.stats.listens.fetch_add(1, Ordering::Relaxed);
        Ok(Reply::json(format!(
            "{{\"listener\":{},\"port\":{},\"address\":{}}}",
            listener,
            address.port(),
            json_string(&address.ip().to_string()),
        )))
    }

    fn unlisten_endpoint(&self, params: &Params<'_>) -> Result<Reply, CapError> {
        let listener = params.u32_value("listener")?;
        if self.raw_unlisten(listener) {
            Ok(Reply::empty())
        } else {
            Err(CapError::new(
                "ENOENT",
                format!("unknown TCP listener: {listener}"),
            ))
        }
    }

    fn stats_endpoint(&self) -> Result<Reply, CapError> {
        let listeners = {
            let state = self.state.lock().expect("tcp state");
            state.listeners.len()
        };
        Ok(Reply::json(format!(
            "{{\"listeners\":{listeners},\"stats\":{}}}",
            self.stats.snapshot(),
        )))
    }

    /// `/dns-resolve`：guest 的 `getaddrinfo`。
    ///
    /// node 的 `dns.lookup` 用它：unkernel 的解析器把域名换成 198.18/15 的占位地址，
    /// `connect` 时由 guest 内核映射到真实目标，所以这里返回的"假 IP"对 node 是正确形状。
    fn resolve_endpoint(&self, params: &Params<'_>) -> Result<Reply, CapError> {
        let host = params.required("host")?;
        if host.trim().is_empty() {
            return Err(CapError::new(
                "EINVAL",
                "dns-resolve requires a non-empty host",
            ));
        }
        let addresses: Vec<String> = match (host, 0u16).to_socket_addrs() {
            Ok(iter) => iter.map(|address| address.ip().to_string()).collect(),
            Err(error) => {
                return Err(CapError::new(
                    "ENOTFOUND",
                    format!("cannot resolve {host}: {error}"),
                ))
            }
        };
        if addresses.is_empty() {
            return Err(CapError::new("ENOTFOUND", format!("no address for {host}")));
        }
        let body = addresses
            .iter()
            .map(|address| json_string(address))
            .collect::<Vec<_>>()
            .join(",");
        Ok(Reply::json(format!("{{\"addresses\":[{body}]}}")))
    }

    pub fn handle(self: &Arc<Self>, request: &Request<'_>) -> Reply {
        let outcome = (|| -> Result<Reply, CapError> {
            let params = &request.params;
            match request.op {
                Op::TcpListen => self.listen_endpoint(params),
                Op::TcpUnlisten => self.unlisten_endpoint(params),
                Op::TcpStats => self.stats_endpoint(),
                Op::DnsResolve => self.resolve_endpoint(params),
                other => Err(CapError::new(
                    "EINVAL",
                    format!("unknown tcp endpoint: {}", other.name()),
                )),
            }
        })();
        match outcome {
            Ok(reply) => reply,
            Err(error) => Reply::error(error),
        }
    }
}

/// 控制面 op 判定（`main` 用它分派给 [`TcpService`] 还是文件能力）。
pub fn is_tcp_op(op: Op) -> bool {
    op.is_tcp()
}

/// 绑定 guest 的 TCP 监听 socket。
///
/// 为什么 linux 上手写 socket 而不用 `TcpListener::bind`：要在 bind **之前** 打开
/// SO_REUSEADDR。Node/libuv 的 listener 默认带这个选项，所以"关掉再立刻 listen 同一端口"
/// 在 Node 里能成功；std 的 bind 不带，TIME_WAIT 期间会假 EADDRINUSE，把运行时的
/// server 重启语义弄坏。
#[cfg(target_os = "linux")]
fn bind_listener(host: Ipv4Addr, port: u16, backlog: i32) -> io::Result<TcpListener> {
    use std::os::unix::io::FromRawFd;
    unsafe {
        let fd = libc::socket(libc::AF_INET, libc::SOCK_STREAM | libc::SOCK_CLOEXEC, 0);
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        let enable: libc::c_int = 1;
        if libc::setsockopt(
            fd,
            libc::SOL_SOCKET,
            libc::SO_REUSEADDR,
            &enable as *const _ as *const libc::c_void,
            std::mem::size_of::<libc::c_int>() as libc::socklen_t,
        ) < 0
        {
            let error = io::Error::last_os_error();
            libc::close(fd);
            return Err(error);
        }
        let mut address: libc::sockaddr_in = std::mem::zeroed();
        address.sin_family = libc::AF_INET as libc::sa_family_t;
        address.sin_port = port.to_be();
        address.sin_addr.s_addr = u32::from_ne_bytes(host.octets());
        if libc::bind(
            fd,
            &address as *const _ as *const libc::sockaddr,
            std::mem::size_of::<libc::sockaddr_in>() as libc::socklen_t,
        ) < 0
        {
            let error = io::Error::last_os_error();
            libc::close(fd);
            return Err(error);
        }
        if libc::listen(fd, backlog) < 0 {
            let error = io::Error::last_os_error();
            libc::close(fd);
            return Err(error);
        }
        Ok(TcpListener::from_raw_fd(fd))
    }
}

#[cfg(not(target_os = "linux"))]
fn bind_listener(host: Ipv4Addr, port: u16, _backlog: i32) -> io::Result<TcpListener> {
    // 宿主单测路径（Windows）：std 的 bind 已足够验证端口分配/EADDRINUSE 语义。
    TcpListener::bind(SocketAddr::new(std::net::IpAddr::V4(host), port))
}

#[cfg(target_os = "linux")]
fn wake_listener(runtime: &ListenerRuntime) {
    // `shutdown(2)` 一个 listening socket 会让阻塞中的 accept 返回 EINVAL —— 这是
    // linux 上唯一不用 poll/超时轮询就能叫醒 accept 线程的便携做法。
    unsafe {
        libc::shutdown(runtime.raw_fd, libc::SHUT_RDWR);
    }
}

#[cfg(not(target_os = "linux"))]
fn wake_listener(runtime: &ListenerRuntime) {
    // 宿主单测没有 shutdown(listen fd) 的便携写法：自己连一次把 accept 叫醒，
    // accept 线程随后看到 closed 标志退出（真实数据面只在 linux guest 里跑）。
    use std::net::IpAddr;
    let target = if runtime.address.ip().is_unspecified() {
        SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), runtime.address.port())
    } else {
        runtime.address
    };
    let _ = TcpStream::connect_timeout(&target, Duration::from_millis(50));
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fs::BodyKind;
    use crate::json::{self, Value};
    use std::io::{Read, Write};
    use std::net::IpAddr;
    use std::net::TcpStream;
    use std::time::Instant;

    /// 一条请求的测试夹具：params JSON 与 body 都是拥有的，`request()` 借用它们。
    struct Fixture {
        op: Op,
        params: String,
        body: Vec<u8>,
    }

    impl Fixture {
        fn request(&self) -> Request<'_> {
            Request {
                op: self.op,
                params: Params::new(self.params.as_bytes()).expect("test params must be valid"),
                body: &self.body,
            }
        }
    }

    fn make_request(op: Op, pairs: &[(&str, &str)], body: &[u8]) -> Fixture {
        let mut params = String::from("{");
        for (index, (key, value)) in pairs.iter().enumerate() {
            if index > 0 {
                params.push(',');
            }
            params.push_str(&json_string(key));
            params.push(':');
            params.push_str(&json_string(value));
        }
        params.push('}');
        Fixture {
            op,
            params,
            body: body.to_vec(),
        }
    }

    fn assert_ok(reply: &Reply) {
        assert!(
            !reply.error,
            "expected a successful reply, got {}",
            String::from_utf8_lossy(&reply.body)
        );
    }

    fn assert_failed(reply: &Reply) {
        assert!(
            reply.error,
            "expected an error reply, got {}",
            String::from_utf8_lossy(&reply.body)
        );
    }

    /// 空体成功响应（v3 没有 204 状态码：空体就是空体）。
    fn assert_empty(reply: &Reply) {
        assert_ok(reply);
        assert_eq!(reply.kind, BodyKind::Empty);
        assert!(reply.body.is_empty(), "an empty reply must carry no body");
    }

    fn reply_json(reply: &Reply) -> Value {
        json::parse(&reply.body).expect("reply is json")
    }

    fn reply_field<'a>(reply: &'a Value, key: &str) -> &'a Value {
        reply
            .get(key)
            .unwrap_or_else(|| panic!("reply is missing field {key}"))
    }

    fn number_field(value: &Value, key: &str) -> u64 {
        match value.get(key) {
            Some(Value::Number(number)) => *number as u64,
            other => panic!("{key} is not a number: {other:?}"),
        }
    }

    #[test]
    fn io_errors_map_to_node_errno_names() {
        let refused = io::Error::new(io::ErrorKind::ConnectionRefused, "refused");
        assert_eq!(io_code(&refused), "ECONNREFUSED");
        let reset = io::Error::new(io::ErrorKind::ConnectionReset, "reset");
        assert_eq!(io_code(&reset), "ECONNRESET");
        let timeout = io::Error::new(io::ErrorKind::TimedOut, "timeout");
        assert_eq!(io_code(&timeout), "ETIMEDOUT");
        let in_use = io::Error::new(io::ErrorKind::AddrInUse, "in use");
        assert_eq!(io_code(&in_use), "EADDRINUSE");
        let unreachable = io::Error::new(io::ErrorKind::NetworkUnreachable, "unreachable");
        assert_eq!(io_code(&unreachable), "ENETUNREACH");
        assert_eq!(cap_error(timeout).code, "ETIMEDOUT");
    }

    #[test]
    fn listen_reports_a_real_port_and_registers_the_listener() {
        let service = TcpService::new();
        let reply = service.handle(&make_request(Op::TcpListen, &[("port", "0")], b"").request());
        assert_ok(&reply);
        let body = reply_json(&reply);
        let listener = number_field(&body, "listener") as u32;
        let port = number_field(&body, "port") as u16;
        assert_ne!(port, 0, "port=0 must return a real kernel-assigned port");
        assert_eq!(
            reply_field(&body, "address").as_str(),
            Some("127.0.0.1"),
            "listen defaults to the guest loopback"
        );
        let listener_text = listener.to_string();
        let reply = service.handle(
            &make_request(
                Op::TcpUnlisten,
                &[("listener", listener_text.as_str())],
                b"",
            )
            .request(),
        );
        assert_empty(&reply);
    }

    #[test]
    fn listen_same_port_twice_reports_eaddrinuse() {
        let squatter = TcpListener::bind(("127.0.0.1", 0)).expect("squatter");
        let port = squatter.local_addr().expect("addr").port();
        let port_text = port.to_string();
        let service = TcpService::new();
        let reply = service
            .handle(&make_request(Op::TcpListen, &[("port", port_text.as_str())], b"").request());
        assert_failed(&reply);
        assert_eq!(
            reply_field(&reply_json(&reply), "code").as_str(),
            Some("EADDRINUSE")
        );
        drop(squatter);
    }

    #[test]
    fn unlisten_closes_listener_and_frees_port() {
        let service = TcpService::new();
        let reply = service.handle(&make_request(Op::TcpListen, &[("port", "0")], b"").request());
        assert_ok(&reply);
        let body = reply_json(&reply);
        let listener = number_field(&body, "listener") as u32;
        let port = number_field(&body, "port") as u16;
        let address = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port);

        let listener_text = listener.to_string();
        let reply = service.handle(
            &make_request(
                Op::TcpUnlisten,
                &[("listener", listener_text.as_str())],
                b"",
            )
            .request(),
        );
        assert_empty(&reply);

        // 端口最终必须真的空出来：accept 线程被叫醒后会释放 listening socket。
        let deadline = Instant::now() + Duration::from_secs(2);
        loop {
            if TcpStream::connect_timeout(&address, Duration::from_millis(50)).is_err() {
                break;
            }
            assert!(
                Instant::now() < deadline,
                "the port is still connectable after unlisten: {address}"
            );
            std::thread::sleep(Duration::from_millis(10));
        }

        // 再关一次是 ENOENT（正常生命周期之外，不再有第二次 unlisten）。
        let reply = service.handle(
            &make_request(
                Op::TcpUnlisten,
                &[("listener", listener_text.as_str())],
                b"",
            )
            .request(),
        );
        assert_failed(&reply);
        assert_eq!(
            reply_field(&reply_json(&reply), "code").as_str(),
            Some("ENOENT")
        );
    }

    #[test]
    fn unlisten_unknown_listener_reports_enoent() {
        let service = TcpService::new();
        let reply = service
            .handle(&make_request(Op::TcpUnlisten, &[("listener", "424242")], b"").request());
        assert_failed(&reply);
        assert_eq!(
            reply_field(&reply_json(&reply), "code").as_str(),
            Some("ENOENT")
        );
    }

    #[test]
    fn listener_limit_reports_emfile() {
        let service = TcpService::new();
        let mut listeners = Vec::new();
        for _ in 0..MAX_LISTENERS {
            listeners.push(
                service
                    .raw_listen(Ipv4Addr::LOCALHOST, 0, 8)
                    .expect("listen"),
            );
        }
        let error = service
            .raw_listen(Ipv4Addr::LOCALHOST, 0, 8)
            .expect_err("listener limit reached");
        assert_eq!(error.code, "EMFILE");
        for (listener, _address) in listeners {
            let _ = service.raw_unlisten(listener);
        }
    }

    #[test]
    fn removed_data_plane_endpoints_are_unknown() {
        // 42/44/45 曾是 tcp-connect / tcp-accept / tcp-close：码位还留在码表里（只增不改），
        // 但解码就是"未知端点"，控制面不再有任何分支会服务它们。
        for code in [42u16, 44, 45] {
            assert_eq!(Op::from_code(code), None, "code {code} must stay removed");
        }
    }

    #[test]
    fn stats_endpoint_reports_registry_state_and_legacy_keys() {
        let service = TcpService::new();
        let reply = service.handle(&make_request(Op::TcpStats, &[], b"").request());
        assert_ok(&reply);
        let body = reply_json(&reply);
        assert_eq!(number_field(&body, "listeners"), 0);
        let stats = reply_field(&body, "stats");
        // 仍然有意义的计数。
        for key in ["listens", "accepted", "dropped"] {
            assert_eq!(number_field(stats, key), 0, "{key} must exist");
        }
        // 旧数据面的键保留并输出 0：宿主诊断代码可能还在读。
        for key in [
            "connectRequests",
            "connectFailures",
            "attached",
            "handshakeFailures",
            "spliceEnds",
            "spliceErrors",
            "bytesToGuest",
            "bytesFromGuest",
        ] {
            assert_eq!(
                number_field(stats, key),
                0,
                "{key} must stay present and be 0"
            );
        }
    }

    #[test]
    fn dns_resolve_returns_addresses_for_localhost() {
        let service = TcpService::new();
        let reply =
            service.handle(&make_request(Op::DnsResolve, &[("host", "localhost")], b"").request());
        assert_ok(&reply);
        let body = reply_json(&reply);
        let addresses = match reply_field(&body, "addresses") {
            Value::Array(values) => values
                .iter()
                .filter_map(|value| value.as_str().map(str::to_string))
                .collect::<Vec<_>>(),
            other => panic!("addresses is not an array: {other:?}"),
        };
        assert!(
            addresses
                .iter()
                .any(|address| address == "127.0.0.1" || address == "::1"),
            "localhost should resolve to a loopback address, got {addresses:?}"
        );
    }

    #[test]
    fn dns_resolve_rejects_an_empty_host() {
        let service = TcpService::new();
        let reply = service.handle(&make_request(Op::DnsResolve, &[("host", "")], b"").request());
        assert_failed(&reply);
        let body = reply_json(&reply);
        assert_eq!(reply_field(&body, "code").as_str(), Some("EINVAL"));
    }

    #[test]
    fn unknown_tcp_endpoint_is_rejected() {
        let service = TcpService::new();
        // 非 TCP op 不该被路由到 TCP 控制面：EINVAL 而不是假装成功。
        let reply = service.handle(&make_request(Op::Stat, &[], b"").request());
        assert_failed(&reply);
        let body = reply_json(&reply);
        assert_eq!(reply_field(&body, "code").as_str(), Some("EINVAL"));
    }

    #[test]
    fn params_come_from_the_params_object() {
        // v3 只有一份标量参数：params JSON（不再有 query 与 body JSON 的合并）。
        let fixture = make_request(
            Op::TcpListen,
            &[("host", "127.0.0.2"), ("port", "8080"), ("backlog", "256")],
            b"",
        );
        let request = fixture.request();
        let params = &request.params;
        assert_eq!(params.get("host"), Some("127.0.0.2"));
        assert_eq!(params.port("port", false).expect("port"), 8080);
        assert_eq!(
            params.milliseconds("backlog", 128, 1024).expect("backlog"),
            256
        );
        assert_eq!(params.get("waitMs"), None);
        assert_eq!(params.milliseconds("waitMs", 15, 30).expect("wait"), 15);
    }

    #[test]
    fn params_must_be_a_flat_scalar_object() {
        assert!(Params::new(b"{not json}").is_err());
        assert!(Params::new(b"[1,2]").is_err());
        assert!(Params::new(br#"{"host":["127.0.0.2"]}"#).is_err());
        // 扁平标量对象是唯一合法形状。
        assert!(Params::new(br#"{"port":8080}"#).is_ok());
    }

    #[test]
    fn tcp_ops_are_recognized() {
        assert!(is_tcp_op(Op::TcpListen));
        assert!(is_tcp_op(Op::TcpStats));
        assert!(!is_tcp_op(Op::Stat));
        assert!(!is_tcp_op(Op::ProcPoll));
    }

    #[test]
    fn tcp_service_is_send_and_sync() {
        fn assert_send_sync<T: Send + Sync>() {}
        assert_send_sync::<TcpService>();
        assert_send_sync::<TcpStats>();
    }
}
