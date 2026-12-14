//! AF_VSOCK 绑定/接入/连接的小工具。
//!
//! 控制面端口与 mux 数据面端口必须用**同一套** `sockaddr_vm` 初始化：漏一个字段就变成
//! "bind 成功但连不上"，所以两处共用这里，不各写一份。旧 token 数据面删掉之后，这个模块
//! 与 `tcp` 模块再无关系（`--data-port` 已移除）。

use std::io;

/// 绑定并 listen 一个 AF_VSOCK 端口。
#[cfg(target_os = "linux")]
pub fn bind_vsock(port: u32) -> io::Result<std::fs::File> {
    use std::os::unix::io::FromRawFd;
    unsafe {
        let fd = libc::socket(libc::AF_VSOCK, libc::SOCK_STREAM, 0);
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        let address = libc::sockaddr_vm {
            svm_family: libc::AF_VSOCK as libc::sa_family_t,
            svm_reserved1: 0,
            svm_port: port,
            svm_cid: libc::VMADDR_CID_ANY,
            svm_zero: [0; 4],
        };
        let length = std::mem::size_of::<libc::sockaddr_vm>() as libc::socklen_t;
        if libc::bind(fd, &address as *const _ as *const libc::sockaddr, length) < 0 {
            let error = io::Error::last_os_error();
            libc::close(fd);
            return Err(error);
        }
        if libc::listen(fd, 128) < 0 {
            let error = io::Error::last_os_error();
            libc::close(fd);
            return Err(error);
        }
        Ok(std::fs::File::from_raw_fd(fd))
    }
}

/// accept 一条 AF_VSOCK 连接。
#[cfg(target_os = "linux")]
pub fn accept_vsock(listener: &std::fs::File) -> io::Result<std::fs::File> {
    use std::os::unix::io::{AsRawFd, FromRawFd};
    let fd = unsafe {
        libc::accept(
            listener.as_raw_fd(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { std::fs::File::from_raw_fd(fd) })
}

/// 连到 `cid:port`（入站数据面：capd 主动连宿主）。
///
/// `sockaddr_vm` 的字段必须和 [`bind_vsock`] 一致：`svm_reserved1`/`svm_zero` 漏填就是
/// "连不上但 bind 没问题"。
#[cfg(target_os = "linux")]
pub fn connect_vsock(cid: u32, port: u32) -> io::Result<std::fs::File> {
    use std::os::unix::io::FromRawFd;
    unsafe {
        let fd = libc::socket(libc::AF_VSOCK, libc::SOCK_STREAM, 0);
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        let address = libc::sockaddr_vm {
            svm_family: libc::AF_VSOCK as libc::sa_family_t,
            svm_reserved1: 0,
            svm_port: port,
            svm_cid: cid,
            svm_zero: [0; 4],
        };
        let length = std::mem::size_of::<libc::sockaddr_vm>() as libc::socklen_t;
        if libc::connect(fd, &address as *const _ as *const libc::sockaddr, length) < 0 {
            let error = io::Error::last_os_error();
            libc::close(fd);
            return Err(error);
        }
        Ok(std::fs::File::from_raw_fd(fd))
    }
}
