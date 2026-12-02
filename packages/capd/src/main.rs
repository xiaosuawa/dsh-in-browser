//! capd —— guest 侧的守护进程：文件能力 + 进程能力 + **TCP 桥**。
//!
//! 浏览器里的 Node 运行时需要真实、任意路径、同步可读的文件系统，也需要真实的 TCP
//! 回环（Node listener 要被 guest 进程连上、Node connect 要连到 guest 进程）；这台 VM
//! 是那个唯一真实边界，capd 是它的服务端。
//!
//! 传输是 **AF_VSOCK**（宿主 `vm.vsock.connect()` 直连），控制面协议是二进制帧（见
//! `wire` 模块）；TCP 的数据面是 `mux` 模块（`--mux-port`，唯一的数据面：一条 vsock
//! 连接多路复用出站 OPEN 与入站 LISTEN/ACCEPT）。
//!
//! 用法：
//!   capd --vsock-port 1017 --mux-port 1019 --root /   # 生产（guest 里）
//!   capd --tcp 127.0.0.1:1017 --root /                # 本地/探针调试

mod fs;
mod json;
#[cfg(target_os = "linux")]
mod mux;
mod ops;
mod request;
mod tcp;
#[cfg(target_os = "linux")]
mod vsock;
mod wire;

use std::io::{self, Read, Write};
use std::sync::Arc;

const USAGE: &str = "\
capd —— guest 侧能力守护进程

用法：
  capd --vsock-port PORT --mux-port PORT --root DIR   # 生产（AF_VSOCK）
  capd --tcp ADDR --root DIR                          # 本地调试（TCP，无数据面）

参数：
  --vsock-port PORT   控制面 vsock 端口（二进制帧：文件能力 + TCP 控制端点）
  --mux-port PORT     多路复用数据面 vsock 端口（唯一的数据面：一条连接承载全部 TCP 流，
                      出站 OPEN 与入站 LISTEN/ACCEPT 都走它）
  --tcp ADDR          改用 TCP 监听（只用于宿主探针）
  --root DIR          capd 看到的根目录（生产是 /）
  -h, --help          打印这段说明
";

/// 启动参数。
///
/// 单独抽出是为了让参数解析能被 `cargo test` 覆盖：端口写错、漏值、控制面与数据面端口
/// 撞车都不该只在真机探针里才暴露。
pub struct Options {
    pub vsock_port: u32,
    pub mux_port: Option<u32>,
    pub tcp: Option<String>,
    pub root: String,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            vsock_port: 1017,
            mux_port: None,
            tcp: None,
            root: String::from("/"),
        }
    }
}

/// `parse_args` 的结果：要么跑，要么打印帮助。
pub enum Command {
    Run(Options),
    Help,
}

/// vsock 端口范围：0 是保留值（VMADDR_CID_ANY 的端口通配），2^32-1 也不行。
fn parse_vsock_port(flag: &str, raw: &str) -> Result<u32, String> {
    let port = raw
        .parse::<u32>()
        .map_err(|_| format!("{flag} requires a port in 1..4294967294, got {raw}"))?;
    if port == 0 || port == u32::MAX {
        return Err(format!(
            "{flag} requires a port in 1..4294967294, got {raw}"
        ));
    }
    Ok(port)
}

/// 解析命令行（不含 argv[0]）。
pub fn parse_args<I: IntoIterator<Item = String>>(args: I) -> Result<Command, String> {
    let mut options = Options::default();
    let mut args = args.into_iter();
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--vsock-port" => {
                let raw = args
                    .next()
                    .ok_or_else(|| "--vsock-port requires a port number".to_string())?;
                options.vsock_port = parse_vsock_port("--vsock-port", &raw)?;
            }
            "--mux-port" => {
                let raw = args
                    .next()
                    .ok_or_else(|| "--mux-port requires a port number".to_string())?;
                let port = parse_vsock_port("--mux-port", &raw)?;
                if port == options.vsock_port {
                    return Err(format!(
                        "--mux-port must differ from the control plane --vsock-port ({port})"
                    ));
                }
                options.mux_port = Some(port);
            }
            "--tcp" => {
                let address = args
                    .next()
                    .ok_or_else(|| "--tcp requires a listen address".to_string())?;
                options.tcp = Some(address);
            }
            "--root" => {
                options.root = args
                    .next()
                    .ok_or_else(|| "--root requires a directory".to_string())?;
            }
            "--help" | "-h" => return Ok(Command::Help),
            other => return Err(format!("unknown argument {other} (see --help)")),
        }
    }
    Ok(Command::Run(options))
}

fn main() {
    #[cfg(unix)]
    unsafe {
        // 对端提前关闭时不要让写端把进程打死。
        libc::signal(libc::SIGPIPE, libc::SIG_IGN);
    }

    let options = match parse_args(std::env::args().skip(1)) {
        Ok(Command::Help) => {
            println!("{USAGE}");
            return;
        }
        Ok(Command::Run(options)) => options,
        Err(message) => {
            eprintln!("capd: {message}");
            std::process::exit(2);
        }
    };

    let fds = Arc::new(fs::RealmFds::new());
    let workspace = match fs::Workspace::new(&options.root) {
        Ok(workspace) => Arc::new(workspace),
        Err(error) => {
            eprintln!("capd: cannot open root {}: {error}", options.root);
            std::process::exit(1);
        }
    };
    eprintln!("capd: root={} ", workspace.root().display());

    let tcp = tcp::TcpService::new();
    match options.tcp {
        Some(address) => serve_tcp(&address, workspace, fds, tcp),
        None => serve_vsock(options.vsock_port, options.mux_port, workspace, fds, tcp),
    }
}

/// VM Worker 只认这一行（`vm-worker.ts` 的 recordGuestLine）。
///
/// `muxPort` 只在起了多路复用数据面时出现（它是唯一的数据面）。
fn ready(port: u32, mux_port: Option<u32>) {
    let extra = match mux_port {
        Some(mux_port) => format!(",\"muxPort\":{mux_port}"),
        None => String::new(),
    };
    println!("##dshweb ready {{\"capabilityPort\":{port}{extra}}}");
    let _ = io::stdout().flush();
}

fn serve_tcp(
    address: &str,
    workspace: Arc<fs::Workspace>,
    fds: Arc<fs::RealmFds>,
    tcp: Arc<tcp::TcpService>,
) {
    let listener = match std::net::TcpListener::bind(address) {
        Ok(listener) => listener,
        Err(error) => {
            eprintln!("capd: failed to listen on TCP {address}: {error}");
            std::process::exit(1);
        }
    };
    let port = listener
        .local_addr()
        .map(|address| address.port())
        .unwrap_or(0);
    eprintln!(
        "capd: listening on TCP {}",
        listener
            .local_addr()
            .map(|a| a.to_string())
            .unwrap_or_default()
    );
    ready(u32::from(port), None);
    for stream in listener.incoming() {
        match stream {
            Ok(stream) => {
                let workspace = Arc::clone(&workspace);
                let fds = Arc::clone(&fds);
                let tcp = Arc::clone(&tcp);
                std::thread::spawn(move || handle_connection(stream, workspace, fds, tcp));
            }
            Err(error) => eprintln!("capd: accept failed: {error}"),
        }
    }
}

#[cfg(target_os = "linux")]
fn serve_vsock(
    port: u32,
    mux_port: Option<u32>,
    workspace: Arc<fs::Workspace>,
    fds: Arc<fs::RealmFds>,
    tcp: Arc<tcp::TcpService>,
) {
    let listener = match vsock::bind_vsock(port) {
        Ok(listener) => listener,
        Err(error) => {
            eprintln!("capd: failed to bind vsock:{port}: {error}");
            std::process::exit(1);
        }
    };
    eprintln!("capd: listening on AF_VSOCK :{port}");

    // 数据面必须在 ready 之前起来：页面拿到端口就该能连，否则第一批连接会
    // 因为"没有数据面"被拒掉。
    if let Some(mux_port) = mux_port {
        if let Err(error) = mux::start(mux_port, Arc::clone(&tcp)) {
            eprintln!("capd: failed to start the mux data plane on vsock:{mux_port}: {error}");
            std::process::exit(1);
        }
        eprintln!("capd: mux data plane listening on AF_VSOCK :{mux_port}");
    }

    ready(port, mux_port);
    loop {
        match vsock::accept_vsock(&listener) {
            Ok(stream) => {
                let workspace = Arc::clone(&workspace);
                let fds = Arc::clone(&fds);
                let tcp = Arc::clone(&tcp);
                std::thread::spawn(move || handle_connection(stream, workspace, fds, tcp));
            }
            Err(error) => eprintln!("capd: accept failed: {error}"),
        }
    }
}

#[cfg(not(target_os = "linux"))]
fn serve_vsock(
    _port: u32,
    _mux_port: Option<u32>,
    _workspace: Arc<fs::Workspace>,
    _fds: Arc<fs::RealmFds>,
    _tcp: Arc<tcp::TcpService>,
) {
    eprintln!("capd: AF_VSOCK is only available on linux; use --tcp for local debugging");
    std::process::exit(1);
}

fn handle_connection<S: Read + Write>(
    mut stream: S,
    workspace: Arc<fs::Workspace>,
    fds: Arc<fs::RealmFds>,
    tcp: Arc<tcp::TcpService>,
) {
    // capability 连接上只跑二进制帧（wire.rs）；没有 HTTP 请求行/头/URL query。
    loop {
        let frame = match wire::read_request(&mut stream) {
            Ok(Some(frame)) => frame,
            Ok(None) => return,
            Err(error) => {
                eprintln!("capd: failed to read capability frame: {error}");
                return;
            }
        };
        let id = frame.id;
        let realm = frame.realm;
        // 每个 realm 一张 fd 表：跨运行时的 fd 号在 capd 侧同样是 EBADF。
        let realm_fds = fds.of(realm);
        let request = match frame.request() {
            Ok(request) => request,
            Err(error) => {
                // 畸形帧（未知 opcode/坏 params）只坏这一条：回 EINVAL 后继续服务。
                let reply = fs::Reply::error(fs::CapError::new("EINVAL", error.to_string()));
                if wire::write_reply(&mut stream, realm, id, &reply).is_err() {
                    return;
                }
                continue;
            }
        };
        let reply = if request.op == ops::Op::DnsResolve || tcp::is_tcp_op(request.op) {
            tcp.handle(&request)
        } else {
            fs::handle(&workspace, &realm_fds, &request)
        };
        if let Err(error) = wire::write_reply(&mut stream, realm, id, &reply) {
            eprintln!("capd: failed to write capability frame: {error}");
            return;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(args: &[&str]) -> Result<Command, String> {
        parse_args(args.iter().map(|arg| (*arg).to_string()))
    }

    fn parse_run(args: &[&str]) -> Options {
        match parse(args) {
            Ok(Command::Run(options)) => options,
            Ok(Command::Help) => panic!("help was not expected"),
            Err(message) => panic!("argument parsing failed: {message}"),
        }
    }

    #[test]
    fn defaults_match_production() {
        let options = parse_run(&[]);
        assert_eq!(options.vsock_port, 1017);
        assert_eq!(options.mux_port, None);
        assert_eq!(options.tcp, None);
        assert_eq!(options.root, "/");
    }

    #[test]
    fn parses_vsock_and_mux_ports() {
        let options = parse_run(&[
            "--vsock-port",
            "43120",
            "--mux-port",
            "43121",
            "--root",
            "/",
        ]);
        assert_eq!(options.vsock_port, 43120);
        assert_eq!(options.mux_port, Some(43121));
        assert_eq!(options.root, "/");
    }

    #[test]
    fn help_is_recognized() {
        assert!(matches!(parse(&["--help"]), Ok(Command::Help)));
        assert!(matches!(parse(&["-h"]), Ok(Command::Help)));
    }

    #[test]
    fn rejects_missing_values() {
        assert!(parse(&["--vsock-port"]).is_err());
        assert!(parse(&["--mux-port"]).is_err());
        assert!(parse(&["--tcp"]).is_err());
        assert!(parse(&["--root"]).is_err());
    }

    #[test]
    fn rejects_bad_ports() {
        assert!(parse(&["--mux-port", "0"]).is_err());
        assert!(parse(&["--mux-port", "abc"]).is_err());
        assert!(parse(&["--mux-port", "4294967295"]).is_err());
        assert!(parse(&["--vsock-port", "0"]).is_err());
    }

    #[test]
    fn rejects_same_control_and_mux_port() {
        // 同一个 vsock 端口既 listen 控制面又 listen 数据面必然 bind 冲突：提前报出来。
        assert!(parse(&["--vsock-port", "43110", "--mux-port", "43110"]).is_err());
    }

    #[test]
    fn tcp_debug_mode_parses() {
        // 只有 --tcp 是合法的本地调试模式（没有 vsock，也就没有 mux 数据面）。
        let options = parse_run(&["--tcp", "127.0.0.1:43110"]);
        assert_eq!(options.tcp.as_deref(), Some("127.0.0.1:43110"));
        assert_eq!(options.mux_port, None);
    }

    #[test]
    fn data_port_is_gone() {
        // 旧 token 数据面已删除：它不能再被当成"未知参数"混进来之后又静默生效。
        assert!(parse(&["--data-port", "43111"]).is_err());
    }

    #[test]
    fn rejects_unknown_argument() {
        assert!(parse(&["--nope"]).is_err());
    }
}
