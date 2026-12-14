//! guest TCP 桥的数据面：**一个 TCP socket 一条 AF_VSOCK 连接**，多路复用交给内核。
//!
//! 这里没有任何帧格式、credit 窗口或流表：一条 vsock 连接就是一个 socket，EOF 就是内核
//! 的 FIN，写失败就是 RST。两端只认一个极小的前缀头：
//!
//! - 出站（浏览器 → guest，vsock `--net-port`）：`u8 hostLen | host[hostLen] | u16be port`，
//!   `hostLen == 0` 表示 `127.0.0.1`；capd 连上 TCP 后回一个状态字节（[`STATUS_OK`] 或
//!   错误码），随后双向裸字节。
//! - 入站（guest → 浏览器）：capd 连宿主 CID 2 的 [`HOST_ACCEPT_PORT`]，写
//!   `u16be localPort | u16be peerPort | peer IPv4 四字节`，随后双向裸字节。
//!
//! 为什么不再多路复用：vsock 本身就是 socket API，连接建立约 2 ms、没有握手，而且每条
//! 连接自带缓冲与流控。自己在一根管子上做 credit/顺序/生命周期，是这套代码历史上几乎
//! 所有网络类 bug 的来源（丢响应尾巴、粘流、空闲回收）。
//!
//! 代价是每条连接一个线程；宿主侧（浏览器）看到的是每条 socket 一个 `VsockConnection`。

use std::io;
use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpStream};
use std::os::unix::io::{AsRawFd, RawFd};
use std::time::Duration;

use crate::vsock;

/// 宿主（浏览器）所在的 CID。
pub const HOST_CID: u32 = 2;
/// 入站数据面：宿主在这个 vsock 端口上 listen，capd 每 accept 一条 TCP 就连一条。
pub const HOST_ACCEPT_PORT: u32 = 1011;

/// 出站建立 TCP 的超时。宿主侧同一份语义（`net.connect` 默认超时更长，这里只防挂死）。
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// 单次读的长度。vsock 的 MTU 是 16 KiB，取 64 KiB 让内核自己切包。
const CHUNK: usize = 64 * 1024;

/// 状态字节：连接已建立。
pub const STATUS_OK: u8 = 0;
/// 状态字节：目标拒绝连接。
pub const STATUS_REFUSED: u8 = 1;
/// 状态字节：目标不可达/超时。
pub const STATUS_UNREACHABLE: u8 = 2;

/// 启动出站拨号面：`port` 上 accept 宿主连进来的连接。
#[cfg(target_os = "linux")]
pub fn start(port: u32) -> io::Result<()> {
    let listener = vsock::bind_vsock(port)?;
    std::thread::Builder::new()
        .name(String::from("capd-net-accept"))
        .spawn(move || loop {
            match vsock::accept_vsock(&listener) {
                Ok(stream) => {
                    std::thread::spawn(move || dial(stream));
                }
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(error) => {
                    eprintln!("capd: data plane accept failed: {error}");
                    std::thread::sleep(Duration::from_millis(20));
                }
            }
        })?;
    Ok(())
}

/// 一条出站连接：读目标、连 TCP、回状态字节，然后双向搬字节。
#[cfg(target_os = "linux")]
fn dial(stream: std::fs::File) {
    let fd = stream.as_raw_fd();
    let (host, port) = match read_target(fd) {
        Ok(target) => target,
        Err(error) => {
            eprintln!("capd: malformed data plane header: {error}");
            return;
        }
    };

    // 头里只有 IPv4：宿主的 `dns.lookup` 已经在 guest 侧解析过（unkernel 的解析器给出
    // 198.18/15 的占位地址，由 guest 内核在 connect 时映射到真实目标），所以这里不需要
    // 再做一次名字解析，IPv6 也不在这套链路里。
    let address = SocketAddr::from((host, port));

    let tcp = match TcpStream::connect_timeout(&address, CONNECT_TIMEOUT) {
        Ok(tcp) => tcp,
        Err(error) => {
            let status = match error.kind() {
                io::ErrorKind::ConnectionRefused => STATUS_REFUSED,
                io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock => STATUS_UNREACHABLE,
                _ => STATUS_UNREACHABLE,
            };
            eprintln!("capd: connect {address} failed: {error}");
            let _ = write_all(fd, &[status]);
            return;
        }
    };
    let _ = tcp.set_nodelay(true);
    if write_all(fd, &[STATUS_OK]).is_err() {
        return;
    }
    splice(fd, tcp.as_raw_fd());
}

/// 把一条 guest 侧 accept 到的 TCP 连接交给宿主。
///
/// 调用方（`tcp` 模块的 accept 线程）已经 accept 完；这里连宿主、写 8 字节的本地/对端
/// 四元组，然后双向搬字节。宿主连不上就直接关掉：让 guest 进程看到 reset，好过永远等
/// 一个没人接的连接。
pub fn forward(stream: TcpStream, peer: SocketAddr, local_port: u16) {
    std::thread::spawn(move || {
        let socket = match vsock::connect_vsock(HOST_CID, HOST_ACCEPT_PORT) {
            Ok(socket) => socket,
            Err(error) => {
                eprintln!(
                    "capd: cannot reach the host data plane on vsock {HOST_CID}:{HOST_ACCEPT_PORT}: {error}"
                );
                return;
            }
        };
        let octets = match peer.ip() {
            IpAddr::V4(address) => address.octets(),
            IpAddr::V6(_) => [0, 0, 0, 0],
        };
        let mut header = [0u8; 8];
        header[0..2].copy_from_slice(&local_port.to_be_bytes());
        header[2..4].copy_from_slice(&peer.port().to_be_bytes());
        header[4..8].copy_from_slice(&octets);
        if write_all(socket.as_raw_fd(), &header).is_err() {
            return;
        }
        let _ = stream.set_nodelay(true);
        splice(socket.as_raw_fd(), stream.as_raw_fd());
    });
}

/// 解析以 `\0` 结束的目标：`u16be` 端口 + 4 字节 IPv4。
fn read_target(fd: RawFd) -> io::Result<(Ipv4Addr, u16)> {
    let mut port = [0u8; 2];
    read_exact(fd, &mut port)?;
    let mut address = [0u8; 4];
    read_exact(fd, &mut address)?;
    Ok((Ipv4Addr::from(address), u16::from_be_bytes(port)))
}

/// 在两个 fd 之间双向搬字节，直到两边都 EOF（或任一出错）。
///
/// 一个线程、`poll` 两个 fd：比"每条连接两个线程"省一半线程，也不需要边界缓冲。
#[cfg(target_os = "linux")]
fn splice(left: RawFd, right: RawFd) {
    let mut buffer = vec![0u8; CHUNK];
    let mut left_reads = true;
    let mut right_reads = true;
    while left_reads || right_reads {
        let mut fds = [
            libc::pollfd {
                fd: left,
                events: if left_reads { libc::POLLIN } else { 0 },
                revents: 0,
            },
            libc::pollfd {
                fd: right,
                events: if right_reads { libc::POLLIN } else { 0 },
                revents: 0,
            },
        ];
        let ready = unsafe { libc::poll(fds.as_mut_ptr(), 2, -1) };
        if ready < 0 {
            if io::Error::last_os_error().kind() == io::ErrorKind::Interrupted {
                continue;
            }
            return;
        }
        for (index, source) in [left, right].into_iter().enumerate() {
            let revents = fds[index].revents;
            if revents == 0 {
                continue;
            }
            let sink = if index == 0 { right } else { left };
            match read_fd(source, &mut buffer) {
                Ok(0) => {
                    // 这一侧不再有数据：把半关闭传给对面，另一方向继续。
                    unsafe { libc::shutdown(sink, libc::SHUT_WR) };
                    if index == 0 {
                        left_reads = false;
                    } else {
                        right_reads = false;
                    }
                }
                Ok(count) => {
                    if write_all(sink, &buffer[..count]).is_err() {
                        return;
                    }
                }
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) => return,
            }
        }
    }
}

fn read_fd(fd: RawFd, buffer: &mut [u8]) -> io::Result<usize> {
    let count = unsafe { libc::read(fd, buffer.as_mut_ptr().cast(), buffer.len()) };
    if count < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(count as usize)
}

fn write_all(fd: RawFd, mut bytes: &[u8]) -> io::Result<()> {
    while !bytes.is_empty() {
        let written = unsafe { libc::write(fd, bytes.as_ptr().cast(), bytes.len()) };
        if written < 0 {
            let error = io::Error::last_os_error();
            if error.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            return Err(error);
        }
        bytes = &bytes[written as usize..];
    }
    Ok(())
}

fn read_exact(fd: RawFd, mut bytes: &mut [u8]) -> io::Result<()> {
    while !bytes.is_empty() {
        let count = read_fd(fd, bytes)?;
        if count == 0 {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "data plane connection closed while reading the header",
            ));
        }
        bytes = &mut bytes[count..];
    }
    Ok(())
}
