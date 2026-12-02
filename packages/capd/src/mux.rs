//! 多路复用的 TCP 数据面（`--mux-port`）——**唯一**的数据面。
//!
//! 旧 token 平面（控制面 `/tcp-connect` 建 socket → 拿 token → 再连第二个 vsock 端口 →
//! `token\n` → `OK\n` → 裸字节）已经删除：出站连接走本模块的 `OPEN`，入站连接由宿主在
//! mux 连接上 `LISTEN` 收养一个 capd 已经 bind 好的 listener，capd 用 `ACCEPT` 把新连接
//! 交给宿主，宿主回 `ACCEPT_OK`（带 credit）之后 capd 才开始从 guest socket 读数据。
//!
//! 这里把一条 vsock 变成"帧管道"：客户端先发 4 字节魔数 `KWM1`，之后所有帧共用一个 12 字节
//! 头。流（stream）由 32 位 id 标识，客户端用 1..=0x7FFF_FFFF，服务端（accept 出来的入站流）
//! 用 0x8000_0000 起。整条连接由一个 reactor 线程用 `poll(2)` 驱动，流之间不会互相阻塞。
//!
//! capd **不**自己 bind 入站端口：`/tcp-listen`（控制面，不变）在 guest 内 bind 并返回
//! `{listener, port}`，`LISTEN` 只是把这个 id 登记到当前 mux 连接的 poll 集合里。accept 线程
//! 收进队列后往 reactor 登记的 self-pipe 写一个字节叫醒它（见 `tcp::register_wake`），
//! reactor 再把队列取空并逐条发 `ACCEPT`。
//!
//! 帧头（小端）：
//! ```text
//! 0..4   streamId
//! 4      type
//! 5      flags（FIN 的方向；其余为 0）
//! 6..8   保留
//! 8..12  payload 长度
//! ```
//!
//! 类型：
//! ```text
//! 1  OPEN        {host, port, timeoutMs, window}  客户端 → 服务端，建出站连接
//! 2  DATA        原始字节，≤ 64 KiB（接收）；本端每帧最多 [`DATA_CHUNK_BYTES`]；计入 credit
//! 3  CREDIT      u32 LE：接收方又腾出了多少字节
//! 4  FIN         flags bit0=1：发送方不再写了（半关闭）
//! 5  CLOSE       立即双向关闭（RST 语义）
//! 6  ERROR       {code, message}：流级错误，之后该流不再有帧
//! 7  OPEN_OK     {local, peer, window}
//! 8  OPEN_ERR    {code, message}
//! 9  ACCEPT      {listener, peer, local, window}  服务端 → 客户端，入站连接待接管
//! 10 ACCEPT_OK   u32 LE：客户端给的初始 credit（= 它能接收的窗口）
//! 11 LISTEN      {adopt}                         客户端要求收养一个 capd listener
//!    → 12 LISTEN_OK {listener, port} / 13 LISTEN_ERR {code, message}
//! 14 LISTEN_CLOSE {listener}                     解除收养（之后控制面 /tcp-unlisten）
//! ```
//!
//! 流控：每个方向一个 credit 窗口（默认 256 KiB，OPEN/ACCEPT 里协商）。服务端只在一个流还有
//! credit 时才读 guest socket，读完立刻发 DATA 扣掉 credit；客户端还 credit 后继续。反方向
//! 服务端把字节写进 guest socket 后回 CREDIT。任何时刻单个流的未写缓冲不会超过它的窗口，
//! 所以内存有界；超窗的客户端按协议错误处理（ERROR + CLOSE）。
//!
//! 半关闭：guest 读到 EOF → FIN；收到 FIN 后把剩余字节写完 → `shutdown(SHUT_WR)`；两个方向都
//! 结束才移除流。CLOSE / 任何读写错误都双向关闭。
//!
//! 出站发送顺序：控制帧（OPEN_OK / OPEN_ERR / ACCEPT / LISTEN_* / CREDIT / 连接级 ERROR）走
//! 独立的高优先级队列，DATA / FIN / CLOSE / 流级 ERROR 走 DATA 队列；`flush_out` 总是先写完
//! 控制帧再写 DATA。DATA 队列有界（`MAX_OUT_BYTES`，256 KiB）且只排队已编码的帧，所以一条
//! 长流（预览下载 / SSE）不会把短请求的响应挤到几分钟之后；控制帧最坏只等一个队列的排空时间。
//! 跨流之间 DATA 的相对顺序不做保证（客户端本来就按流分发），但同一条流的 DATA → FIN/CLOSE/
//! ERROR 一定按产生顺序发出。
//!
//! 出站连接在独立线程里做（DNS + `connect_timeout` 都是阻塞调用），完成后把 socket 交给
//! reactor，并用一根 self-pipe 唤醒 `poll`——reactor 自己永远不做阻塞式 connect。

use std::collections::{HashMap, VecDeque};
use std::io::{self, Read, Write};
use std::net::{Shutdown, SocketAddr, TcpStream, ToSocketAddrs};
use std::os::unix::io::{AsRawFd, FromRawFd, RawFd};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crate::fs::{json_string, CapError};
use crate::json::{self, Value};
use crate::tcp::TcpService;

/// 连接首字节：客户端必须先发它，防止旧协议/脏数据被当成帧。
pub const MUX_MAGIC: &[u8; 4] = b"KWM1";
pub const MUX_HEADER_BYTES: usize = 12;
/// 单条连接同时存在的流上限（旧数据面的 512 条连接上限由它接替）。
pub const MAX_STREAMS: usize = 512;
/// 单帧 payload 上限（接收侧）：控制帧的 JSON 远小于它。
///
/// 发送侧不再一次读满 64 KiB：长流会把出站队列堆到上限，短请求的帧只能排在后面；见
/// [`DATA_CHUNK_BYTES`]。
pub const MAX_FRAME_BYTES: usize = 64 * 1024;
/// 本端每帧 DATA 的上限：每条流每一轮最多从 guest socket 读这么多。
///
/// 分片越小，队列里一条流的"大块"就越短，控制帧与其它流的帧等待的时间也越短；同时保证
/// 一条大流不会一次把出站队列顶满（公平性）。
pub const DATA_CHUNK_BYTES: usize = 16 * 1024;
/// 默认 credit 窗口（OPEN/ACCEPT 里可协商）。
pub const DEFAULT_WINDOW: u32 = 256 * 1024;
/// 出站 connect 的默认/最大超时。
pub const DEFAULT_CONNECT_TIMEOUT_MS: u64 = 5_000;
pub const MAX_CONNECT_TIMEOUT_MS: u64 = 30_000;
/// 一次 `poll` 的最长等待（connect 超时检查的粒度）。
const POLL_TICK_MS: i32 = 200;
/// **DATA** 待写队列的字节上限；超过时暂停读 guest socket（背压）。
///
/// 只算 DATA/FIN/CLOSE/流级 ERROR 队列：控制帧走独立的高优先级队列，不受它限制（控制帧
/// 体量小，靠连接层自然反压）。
const MAX_OUT_BYTES: usize = 256 * 1024;

pub const FRAME_OPEN: u8 = 1;
pub const FRAME_DATA: u8 = 2;
pub const FRAME_CREDIT: u8 = 3;
pub const FRAME_FIN: u8 = 4;
pub const FRAME_CLOSE: u8 = 5;
pub const FRAME_ERROR: u8 = 6;
pub const FRAME_OPEN_OK: u8 = 7;
pub const FRAME_OPEN_ERR: u8 = 8;
pub const FRAME_ACCEPT: u8 = 9;
pub const FRAME_ACCEPT_OK: u8 = 10;
pub const FRAME_LISTEN: u8 = 11;
pub const FRAME_LISTEN_OK: u8 = 12;
pub const FRAME_LISTEN_ERR: u8 = 13;
pub const FRAME_LISTEN_CLOSE: u8 = 14;

/// 服务端分配的流 id 的高位。客户端用 1..=0x7FFF_FFFF。
const SERVER_ID_BIT: u32 = 0x8000_0000;

/// 帧头（已解析、未取 payload）。
#[derive(Debug, Clone, Copy)]
pub struct FrameHeader {
    pub stream: u32,
    pub kind: u8,
    pub flags: u8,
    payload_start: usize,
    payload_len: usize,
}

/// 帧解码器：把字节流切成帧，不关心语义。
#[derive(Default)]
pub struct FrameDecoder {
    buffer: Vec<u8>,
    start: usize,
}

impl FrameDecoder {
    pub fn push(&mut self, bytes: &[u8]) {
        if self.start > 0 && self.start >= self.buffer.len() {
            self.buffer.clear();
            self.start = 0;
        }
        self.buffer.extend_from_slice(bytes);
    }

    /// 取出下一帧头；不足一帧返回 `None`。payload 用 [`Self::payload`] 取。
    pub fn next(&mut self) -> Result<Option<FrameHeader>, CapError> {
        if self.buffer.len() - self.start < MUX_HEADER_BYTES {
            return Ok(None);
        }
        let base = self.start;
        let header = &self.buffer[base..base + MUX_HEADER_BYTES];
        let stream = u32::from_le_bytes([header[0], header[1], header[2], header[3]]);
        let kind = header[4];
        let flags = header[5];
        let length = u32::from_le_bytes([header[8], header[9], header[10], header[11]]) as usize;
        if length > MAX_FRAME_BYTES {
            return Err(CapError::new(
                "EPROTO",
                format!("mux frame payload {length} B exceeds the {MAX_FRAME_BYTES} B limit"),
            ));
        }
        if self.buffer.len() - base < MUX_HEADER_BYTES + length {
            return Ok(None);
        }
        let frame = FrameHeader {
            stream,
            kind,
            flags,
            payload_start: base + MUX_HEADER_BYTES,
            payload_len: length,
        };
        self.start = base + MUX_HEADER_BYTES + length;
        Ok(Some(frame))
    }

    /// 一帧的 payload。只在这一帧被处理完之前有效（下一次 `push` 可能复用缓冲）。
    pub fn payload(&self, header: &FrameHeader) -> &[u8] {
        &self.buffer[header.payload_start..header.payload_start + header.payload_len]
    }
}

/// 组一帧。调用方保证 `payload.len() <= MAX_FRAME_BYTES`。
pub fn encode_frame(out: &mut Vec<u8>, stream: u32, kind: u8, flags: u8, payload: &[u8]) {
    out.extend_from_slice(&stream.to_le_bytes());
    out.push(kind);
    out.push(flags);
    out.extend_from_slice(&[0, 0]);
    out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    out.extend_from_slice(payload);
}

// ---------------------------------------------------------------------------
// 服务端
// ---------------------------------------------------------------------------

/// 起 mux 监听：每个数据连接一个 reactor 线程。
#[cfg(target_os = "linux")]
pub fn start(port: u32, tcp: Arc<TcpService>) -> io::Result<()> {
    let listener = crate::vsock::bind_vsock(port)?;
    std::thread::Builder::new()
        .name("capd-mux-accept".to_string())
        .spawn(move || loop {
            match crate::vsock::accept_vsock(&listener) {
                Ok(stream) => {
                    let tcp = Arc::clone(&tcp);
                    let _ = std::thread::Builder::new()
                        .name("capd-mux-conn".to_string())
                        .spawn(move || run_connection(stream, tcp));
                }
                Err(error) => eprintln!("capd: mux accept failed: {error}"),
            }
        })?;
    Ok(())
}

/// 一条 mux 连接：读魔数，然后进 reactor。
#[cfg(target_os = "linux")]
pub fn run_connection(conn: std::fs::File, tcp: Arc<TcpService>) {
    let mut conn = conn;
    let mut magic = [0u8; 4];
    if let Err(error) = read_exact_with_timeout(&mut conn, &mut magic) {
        eprintln!("capd: mux handshake read failed: {error}");
        return;
    }
    if &magic != MUX_MAGIC {
        eprintln!("capd: mux connection sent a bad magic (expected KWM1)");
        return;
    }
    let _ = set_nonblocking(conn.as_raw_fd());
    match Reactor::new(conn, tcp) {
        Ok(mut reactor) => reactor.run(),
        Err(error) => eprintln!("capd: mux connection setup failed: {error}"),
    }
}

fn read_exact_with_timeout(conn: &mut std::fs::File, out: &mut [u8]) -> io::Result<()> {
    // 魔数最多等 5 s：连上却不说话的客户端不能永远占着线程。
    let timeout = libc::timeval {
        tv_sec: 5,
        tv_usec: 0,
    };
    unsafe {
        libc::setsockopt(
            conn.as_raw_fd(),
            libc::SOL_SOCKET,
            libc::SO_RCVTIMEO,
            &timeout as *const _ as *const libc::c_void,
            std::mem::size_of::<libc::timeval>() as libc::socklen_t,
        );
    }
    let mut filled = 0;
    while filled < out.len() {
        match conn.read(&mut out[filled..]) {
            Ok(0) => {
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "mux connection closed before the magic",
                ))
            }
            Ok(n) => filled += n,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        }
    }
    Ok(())
}

struct Stream {
    socket: TcpStream,
    /// 发往 guest 的待写字节（窗口有界）。
    to_guest: VecDeque<u8>,
    /// 已写进 guest、还没回 credit 的字节。
    uncredited: u32,
    /// 还能发给客户端多少字节。
    send_credit: u64,
    /// 客户端给的窗口上限（校验用）。
    window: u64,
    /// guest 已 EOF，FIN 已发。
    read_closed: bool,
    /// 收到客户端 FIN，剩余字节写完后 `shutdown(SHUT_WR)`。
    write_closed: bool,
    write_shutdown: bool,
    /// 入站流：客户端还没发 ACCEPT_OK 前不读 guest socket。
    awaiting_accept: bool,
}

/// 一个被收养的 capd listener（`adopt` 就是 `/tcp-listen` 返回的 id）。
///
/// 这里只登记 id：socket 与 accept 线程都在 `tcp` 模块里，本模块不再自己 bind。
struct ListenerEntry {
    adopt: u32,
}

struct ConnectorResult {
    id: u32,
    result: io::Result<TcpStream>,
}

struct Reactor {
    conn: std::fs::File,
    decoder: FrameDecoder,
    streams: HashMap<u32, Stream>,
    listeners: HashMap<u32, ListenerEntry>,
    next_stream_id: u32,
    /// 控制帧的高优先级队列（已编码）。`flush_out` 先写它，且不设上限。
    out_control: Vec<u8>,
    /// `out_control` 队首已写出的字节数。
    out_control_start: usize,
    /// DATA / FIN / CLOSE / 流级 ERROR 的已编码帧，按 FIFO 写；同一条流的相对顺序因此保持不变。
    out_data: VecDeque<Vec<u8>>,
    /// `out_data` 队首已写出的字节数（一帧写了一半时从这里续写）。
    out_data_start: usize,
    /// 出站连接线程的 self-pipe：连接完成/失败后叫醒 reactor。
    wake_read: std::fs::File,
    wake_write: std::fs::File,
    /// 入站连接的 self-pipe：accept 线程入队后写一个字节，reactor 把队列取空。
    listen_wake_read: std::fs::File,
    /// 登记给 `tcp` 的唤醒 fd（= `listen_wake_write` 的 raw fd）；`Drop` 时注销。
    listen_wake_write: std::fs::File,
    tcp: Arc<TcpService>,
    pending: Arc<Mutex<Vec<ConnectorResult>>>,
    /// 正在连接中的流：id → (发起时间, 超时, 客户端窗口)。
    connecting: HashMap<u32, (Instant, Duration, u64)>,
    read_buffer: Vec<u8>,
}

impl Drop for Reactor {
    fn drop(&mut self) {
        // 必须在关掉管道之前注销：accept 线程会一直往登记的 fd 写，fd 号被复用出去就写错对象。
        self.tcp.unregister_wake(self.listen_wake_write.as_raw_fd());
    }
}

impl Reactor {
    fn new(conn: std::fs::File, tcp: Arc<TcpService>) -> io::Result<Self> {
        let (wake_read, wake_write) = make_pipe()?;
        let (listen_wake_read, listen_wake_write) = make_pipe()?;
        tcp.register_wake(listen_wake_write.as_raw_fd());
        Ok(Self {
            conn,
            decoder: FrameDecoder::default(),
            streams: HashMap::new(),
            listeners: HashMap::new(),
            next_stream_id: SERVER_ID_BIT,
            out_control: Vec::new(),
            out_control_start: 0,
            out_data: VecDeque::new(),
            out_data_start: 0,
            wake_read,
            wake_write,
            listen_wake_read,
            listen_wake_write,
            tcp,
            pending: Arc::new(Mutex::new(Vec::new())),
            connecting: HashMap::new(),
            read_buffer: vec![0u8; MAX_FRAME_BYTES],
        })
    }

    fn run(&mut self) {
        loop {
            if !self.pump() {
                break;
            }
            if !self.alive() {
                break;
            }
        }
        // 收尾：流全关掉时出站队列里可能还压着最后一帧（FIN/ERROR），先发完再关连接
        // （`flush_out` 仍然先 control 后 data）。
        self.finish_output();
        self.shutdown_all();
    }

    /// 连接要关之前，把已排队的帧尽量写完（最多等 1 s）。
    fn finish_output(&mut self) {
        let deadline = Instant::now() + Duration::from_secs(1);
        while self.has_out() && Instant::now() < deadline {
            if !self.flush_out() {
                return;
            }
            if !self.has_out() {
                return;
            }
            let mut fd = libc::pollfd {
                fd: self.conn.as_raw_fd(),
                events: libc::POLLOUT,
                revents: 0,
            };
            unsafe { libc::poll(&mut fd, 1, 50) };
        }
    }

    fn alive(&self) -> bool {
        !self.streams.is_empty() || !self.listeners.is_empty() || !self.connecting.is_empty()
    }

    /// 两个队列任一非空就还有帧要写（poll 要注册 POLLOUT）。
    fn has_out(&self) -> bool {
        self.out_control_start < self.out_control.len() || !self.out_data.is_empty()
    }

    /// 待写 DATA 的字节数（背压只看它；控制帧不参与计数）。
    fn data_backlog(&self) -> usize {
        // `out_data_start` 只对队首那帧有意义，其余帧都是整帧待写。
        let queued: usize = self.out_data.iter().map(Vec::len).sum();
        queued.saturating_sub(self.out_data_start)
    }

    /// 一轮：处理连接线程结果 / 超时 → poll → 处理事件。返回 false 表示连接该关了。
    fn pump(&mut self) -> bool {
        if !self.wake_connectors() {
            return false;
        }
        self.expire_connects();

        let mut fds: Vec<libc::pollfd> =
            Vec::with_capacity(3 + self.streams.len() + self.listeners.len());
        let conn_index = push_fd(
            &mut fds,
            self.conn.as_raw_fd(),
            libc::POLLIN | if self.has_out() { libc::POLLOUT } else { 0 },
        );
        let wake_index = push_fd(&mut fds, self.wake_read.as_raw_fd(), libc::POLLIN);
        // 入站连接的唤醒：accept 线程往这个管道写字节，不需要为每个 listener 单独 poll。
        let listen_wake_index = push_fd(&mut fds, self.listen_wake_read.as_raw_fd(), libc::POLLIN);

        // 快照：poll 之后流可能被删，按 id 再查。
        let mut stream_index: Vec<(u32, usize)> = Vec::new();
        let out_backlog = self.data_backlog();
        for (id, stream) in &self.streams {
            let mut events = 0;
            if !stream.read_closed
                && !stream.awaiting_accept
                && stream.send_credit > 0
                && out_backlog < MAX_OUT_BYTES
            {
                events |= libc::POLLIN;
            }
            if !stream.to_guest.is_empty() || (stream.write_closed && !stream.write_shutdown) {
                events |= libc::POLLOUT;
            }
            if events != 0 {
                let index = push_fd(&mut fds, stream.socket.as_raw_fd(), events);
                stream_index.push((*id, index));
            }
        }

        let ready =
            unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, POLL_TICK_MS) };
        if ready < 0 {
            let error = io::Error::last_os_error();
            if error.kind() == io::ErrorKind::Interrupted {
                return true;
            }
            eprintln!("capd: mux poll failed: {error}");
            return false;
        }

        if fds[wake_index].revents != 0 {
            let mut sink = [0u8; 64];
            let _ = self.wake_read.read(&mut sink);
        }
        if !self.wake_connectors() {
            return false;
        }
        if fds[listen_wake_index].revents & (libc::POLLIN as i16) != 0 {
            drain_pipe(&mut self.listen_wake_read);
            // 一次唤醒可能带来多条连接：把每个收养的 listener 都取空。
            let adopted: Vec<u32> = self.listeners.keys().copied().collect();
            for listener in adopted {
                self.on_accept(listener);
            }
        }

        if fds[conn_index].revents & (libc::POLLIN as i16) != 0 && !self.on_readable() {
            return false;
        }
        for (id, index) in stream_index {
            let revents = fds[index].revents;
            if revents == 0 {
                continue;
            }
            if revents & (libc::POLLOUT as i16) != 0 {
                self.on_stream_writable(id);
            }
            if revents & ((libc::POLLIN as i16) | (libc::POLLHUP as i16) | (libc::POLLERR as i16))
                != 0
            {
                self.on_stream_readable(id);
            }
        }
        if fds[conn_index].revents & (libc::POLLOUT as i16) != 0 && !self.flush_out() {
            return false;
        }
        if fds[conn_index].revents & ((libc::POLLHUP as i16) | (libc::POLLERR as i16)) != 0 {
            return false;
        }
        true
    }

    fn on_readable(&mut self) -> bool {
        loop {
            match self.conn.read(&mut self.read_buffer) {
                Ok(0) => return false,
                Ok(n) => {
                    self.decoder.push(&self.read_buffer[..n]);
                    loop {
                        let header = match self.decoder.next() {
                            Ok(Some(header)) => header,
                            Ok(None) => break,
                            Err(error) => {
                                eprintln!("capd: mux protocol error: {}", error.message);
                                return false;
                            }
                        };
                        // payload 借用 decoder，dispatch 又要 &mut self：控制帧很小，拷一份；
                        // DATA 帧本来就要拷进流的待写缓冲，这里统一拷一次，先把语义做对。
                        let payload = self.decoder.payload(&header).to_vec();
                        if !self.dispatch(header.stream, header.kind, header.flags, &payload) {
                            return false;
                        }
                    }
                }
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => return true,
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) => return false,
            }
        }
    }

    /// 处理一帧；返回 false = 整个连接不可继续。
    fn dispatch(&mut self, stream: u32, kind: u8, flags: u8, payload: &[u8]) -> bool {
        match kind {
            FRAME_OPEN => self.on_open(stream, payload),
            FRAME_DATA => self.on_data(stream, payload),
            FRAME_CREDIT => self.on_credit(stream, payload),
            FRAME_FIN => self.on_fin(stream, flags),
            FRAME_CLOSE => self.on_close(stream),
            FRAME_ERROR => self.on_peer_error(stream, payload),
            FRAME_ACCEPT_OK => self.on_accept_ok(stream, payload),
            FRAME_LISTEN => self.on_listen(stream, payload),
            FRAME_LISTEN_CLOSE => self.on_listen_close(stream, payload),
            other => {
                eprintln!("capd: mux connection sent unknown frame type {other}");
                false
            }
        }
    }

    fn on_open(&mut self, id: u32, payload: &[u8]) -> bool {
        if id == 0
            || id & SERVER_ID_BIT != 0
            || self.streams.contains_key(&id)
            || self.connecting.contains_key(&id)
        {
            self.send_error(
                id,
                "EINVAL",
                "mux OPEN: stream id is invalid or already in use",
            );
            return true;
        }
        if self.streams.len() + self.connecting.len() >= MAX_STREAMS {
            self.send_error(
                id,
                "ENOBUFS",
                &format!("mux OPEN: the connection already holds {MAX_STREAMS} streams"),
            );
            return true;
        }
        let params = match json::parse(payload) {
            Ok(value) => value,
            Err(message) => {
                self.send_error(id, "EINVAL", &format!("mux OPEN: {message}"));
                return true;
            }
        };
        let host = match params.get("host").and_then(Value::as_str) {
            Some(host) if !host.is_empty() => host.to_string(),
            _ => {
                self.send_error(id, "EINVAL", "mux OPEN: host is required");
                return true;
            }
        };
        let port = match number_field(&params, "port") {
            Some(port) if port > 0 && port < 65_536 => port as u16,
            _ => {
                self.send_error(id, "EINVAL", "mux OPEN: port must be 1..65535");
                return true;
            }
        };
        let timeout_ms = number_field(&params, "timeoutMs")
            .map(|value| value.clamp(1, MAX_CONNECT_TIMEOUT_MS as u64))
            .unwrap_or(DEFAULT_CONNECT_TIMEOUT_MS);
        let window = number_field(&params, "window")
            .unwrap_or(DEFAULT_WINDOW as u64)
            .clamp(1, 16 * 1024 * 1024);
        let timeout = Duration::from_millis(timeout_ms);
        self.connecting
            .insert(id, (Instant::now(), timeout, window));

        let pending = Arc::clone(&self.pending);
        let wake = match self.wake_write.try_clone() {
            Ok(wake) => wake,
            Err(error) => {
                eprintln!("capd: mux cannot clone the wake pipe: {error}");
                return false;
            }
        };
        std::thread::Builder::new()
            .name(format!("capd-mux-connect-{id}"))
            .spawn(move || {
                let result = resolve_and_connect(&host, port, timeout);
                if let Ok(mut queue) = pending.lock() {
                    queue.push(ConnectorResult { id, result });
                }
                let _ = (&wake).write(&[1u8]);
            })
            .is_ok()
    }

    /// 把连接线程的结果并进 reactor；返回 false 只在管道坏了时。
    fn wake_connectors(&mut self) -> bool {
        let results = match self.pending.lock() {
            Ok(mut queue) => std::mem::take(&mut *queue),
            Err(_) => return true,
        };
        for entry in results {
            // 超时/取消过的 id 不再认。
            let Some((_, _, window)) = self.connecting.remove(&entry.id) else {
                continue;
            };
            match entry.result {
                Ok(socket) => {
                    let _ = socket.set_nonblocking(true);
                    let local = socket
                        .local_addr()
                        .map(|a| a.to_string())
                        .unwrap_or_default();
                    let peer = socket
                        .peer_addr()
                        .map(|a| a.to_string())
                        .unwrap_or_default();
                    self.streams.insert(
                        entry.id,
                        Stream {
                            socket,
                            to_guest: VecDeque::new(),
                            uncredited: 0,
                            send_credit: window,
                            window: DEFAULT_WINDOW as u64,
                            read_closed: false,
                            write_closed: false,
                            write_shutdown: false,
                            awaiting_accept: false,
                        },
                    );
                    let body = format!(
                        "{{\"local\":{},\"peer\":{},\"window\":{DEFAULT_WINDOW}}}",
                        json_string(&local),
                        json_string(&peer)
                    );
                    self.send_frame(entry.id, FRAME_OPEN_OK, 0, body.as_bytes());
                }
                Err(error) => {
                    let (code, message) = cap_error_parts(&error);
                    self.send_open_error(entry.id, &code, &message);
                }
            }
        }
        true
    }

    fn expire_connects(&mut self) {
        let now = Instant::now();
        let expired: Vec<u32> = self
            .connecting
            .iter()
            .filter(|(_, (started, timeout, _))| now.duration_since(*started) >= *timeout)
            .map(|(id, _)| *id)
            .collect();
        for id in expired {
            self.connecting.remove(&id);
            self.send_open_error(id, "ETIMEDOUT", "mux OPEN: connect timed out");
        }
    }

    fn on_data(&mut self, id: u32, payload: &[u8]) -> bool {
        if payload.is_empty() {
            return true;
        }
        let Some(stream) = self.streams.get_mut(&id) else {
            self.send_error(id, "ENOENT", "mux DATA: unknown stream");
            return true;
        };
        if stream.write_closed {
            self.send_error(
                id,
                "EPROTO",
                "mux DATA: the stream is half-closed for writing",
            );
            return true;
        }
        if stream.to_guest.len() + payload.len() > stream.window as usize {
            let message = format!(
                "mux DATA: {} B exceeds the negotiated window {} B",
                stream.to_guest.len() + payload.len(),
                stream.window
            );
            self.close_stream(id, true);
            self.send_error(id, "EPROTO", &message);
            return true;
        }
        stream.to_guest.extend(payload.iter().copied());
        true
    }

    fn on_credit(&mut self, id: u32, payload: &[u8]) -> bool {
        if payload.len() != 4 {
            self.send_error(id, "EPROTO", "mux CREDIT: payload must be a u32");
            return true;
        }
        let credit = u32::from_le_bytes([payload[0], payload[1], payload[2], payload[3]]) as u64;
        if let Some(stream) = self.streams.get_mut(&id) {
            stream.send_credit = stream
                .send_credit
                .saturating_add(credit)
                .min(16 * 1024 * 1024);
        }
        true
    }

    fn on_fin(&mut self, id: u32, flags: u8) -> bool {
        let _ = flags;
        if let Some(stream) = self.streams.get_mut(&id) {
            stream.write_closed = true;
        }
        true
    }

    fn on_close(&mut self, id: u32) -> bool {
        self.close_stream(id, true);
        true
    }

    fn on_peer_error(&mut self, id: u32, payload: &[u8]) -> bool {
        if let Ok(text) = std::str::from_utf8(payload) {
            eprintln!("capd: mux peer reported a stream error: {text}");
        }
        self.close_stream(id, true);
        true
    }

    fn on_accept_ok(&mut self, id: u32, payload: &[u8]) -> bool {
        if payload.len() != 4 {
            self.send_error(id, "EPROTO", "mux ACCEPT_OK: payload must be a u32");
            return true;
        }
        let credit = u32::from_le_bytes([payload[0], payload[1], payload[2], payload[3]]) as u64;
        if let Some(stream) = self.streams.get_mut(&id) {
            stream.awaiting_accept = false;
            stream.send_credit = credit.min(16 * 1024 * 1024);
        }
        true
    }

    /// `LISTEN`：收养一个 capd 已经 bind 好的 listener（`/tcp-listen` 的 id）。
    ///
    /// capd 不自己 bind：控制面 `/tcp-listen` 仍然是同步的（`net.Server.listen()` 同步返回），
    /// 这里只是把那个 id 登记进当前 mux 连接，之后 accept 出来的连接用 `ACCEPT` 帧交给宿主。
    fn on_listen(&mut self, id: u32, payload: &[u8]) -> bool {
        // 空 payload 就是"没有 adopt"，和缺字段同一个错误。
        let adopt = if payload.is_empty() {
            None
        } else {
            match json::parse(payload) {
                Ok(value) => number_field(&value, "adopt"),
                Err(message) => {
                    self.send_listen_error(id, "EINVAL", &format!("mux LISTEN: {message}"));
                    return true;
                }
            }
        };
        let adopt = match adopt {
            Some(adopt) if adopt > 0 && adopt <= u64::from(u32::MAX) => adopt as u32,
            _ => {
                self.send_listen_error(
                    id,
                    "EINVAL",
                    "mux LISTEN: adopt (a capd listener id) is required",
                );
                return true;
            }
        };
        if !self.tcp.listener_exists(adopt) {
            self.send_listen_error(
                id,
                "ENOENT",
                &format!("mux LISTEN: unknown listener {adopt}"),
            );
            return true;
        }
        let port = self.tcp.listener_port(adopt).unwrap_or(0);
        self.listeners.insert(adopt, ListenerEntry { adopt });
        let body = format!("{{\"listener\":{adopt},\"port\":{port}}}");
        self.send_frame(id, FRAME_LISTEN_OK, 0, body.as_bytes());
        // 收养之前到达的连接已经排在该 listener 的队列里：立刻交出去，别等下一条新连接来唤醒。
        self.on_accept(adopt);
        true
    }

    /// `LISTEN` 失败：单独的帧类型（客户端据此把它当成"收养失败"而不是流级错误）。
    fn send_listen_error(&mut self, id: u32, code: &str, message: &str) {
        let body = format!(
            "{{\"code\":{},\"message\":{}}}",
            json_string(code),
            json_string(message)
        );
        self.send_frame(id, FRAME_LISTEN_ERR, 0, body.as_bytes());
        let _ = self.flush_out();
    }

    fn on_listen_close(&mut self, _id: u32, payload: &[u8]) -> bool {
        if let Ok(value) = json::parse(payload) {
            if let Some(listener) = number_field(&value, "listener") {
                self.listeners.remove(&(listener as u32));
            }
        }
        true
    }

    fn on_stream_readable(&mut self, id: u32) {
        // 背压：注册 POLLIN 时判过一次，但同一轮里别的流可能已经把 DATA 队列顶满。这里再判
        // 一次，保证队列严格有界（数据留在内核缓冲里，下一轮再读）；控制帧不受影响。
        if self.data_backlog() >= MAX_OUT_BYTES {
            return;
        }
        // 两段式：先在流上做 I/O（占着 &mut Stream），结束后再发帧（要 &mut self）。
        // 每条流每轮只读一帧，且上限是 DATA_CHUNK_BYTES：一条大流不会把队列一次占满。
        let mut buffer = [0u8; DATA_CHUNK_BYTES];
        let outcome = {
            let Some(stream) = self.streams.get_mut(&id) else {
                return;
            };
            if stream.read_closed || stream.awaiting_accept || stream.send_credit == 0 {
                return;
            }
            let limit = (stream.send_credit as usize).min(buffer.len());
            match stream.socket.read(&mut buffer[..limit]) {
                Ok(0) => {
                    stream.read_closed = true;
                    Ok(Some((FRAME_FIN, 1u8, 0usize)))
                }
                Ok(n) => {
                    stream.send_credit -= n as u64;
                    Ok(Some((FRAME_DATA, 0u8, n)))
                }
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => Ok(None),
                Err(error) if error.kind() == io::ErrorKind::Interrupted => Ok(None),
                Err(error) => Err(cap_error_parts(&error)),
            }
        };
        match outcome {
            Ok(Some((kind, flags, length))) => {
                let payload = &buffer[..length];
                self.send_frame(id, kind, flags, payload);
                let finished = self
                    .streams
                    .get(&id)
                    .map(|stream| stream.read_closed && stream.write_shutdown)
                    .unwrap_or(false);
                if finished {
                    self.streams.remove(&id);
                }
            }
            Ok(None) => {}
            Err((code, message)) => {
                self.close_stream(id, true);
                self.send_error(id, &code, &message);
            }
        }
    }

    fn on_stream_writable(&mut self, id: u32) {
        let credit;
        let finished;
        let failure;
        {
            let Some(stream) = self.streams.get_mut(&id) else {
                return;
            };
            failure = write_to_guest(stream);
            credit = stream.uncredited;
            stream.uncredited = 0;
            finished = stream.read_closed && stream.write_shutdown;
        }
        if credit > 0 {
            self.send_frame(id, FRAME_CREDIT, 0, &credit.to_le_bytes());
        }
        if let Some((code, message)) = failure {
            self.close_stream(id, true);
            self.send_error(id, &code, &message);
            return;
        }
        if finished {
            self.streams.remove(&id);
        }
    }

    /// 把该 listener 上排队的连接取空，并逐条发 `ACCEPT`。
    ///
    /// 连接已经在 accept 线程里 accept 好了（socket 保存在 listener 队列里），这里不再
    /// `accept(2)`：拿不到就返回（空队列 / 过期 / 已被丢弃都在 `take_accepted` 里处理）。
    fn on_accept(&mut self, listener_id: u32) {
        loop {
            if self.streams.len() >= MAX_STREAMS {
                return;
            }
            let Some(entry) = self.listeners.get(&listener_id) else {
                return;
            };
            let adopt = entry.adopt;
            let Some((socket, peer)) = self.tcp.take_accepted(adopt) else {
                // 控制面已经把 listener 关掉（宿主漏发 LISTEN_CLOSE）：摘掉死条目，别让
                // reactor 以为自己还有 listener 而永远不退出。
                if !self.tcp.listener_exists(adopt) {
                    self.listeners.remove(&listener_id);
                }
                return;
            };
            let _ = socket.set_nodelay(true);
            let _ = socket.set_nonblocking(true);
            let id = self.next_stream_id | SERVER_ID_BIT;
            self.next_stream_id = self.next_stream_id.wrapping_add(1).max(SERVER_ID_BIT);
            let local = socket
                .local_addr()
                .map(|address| address.to_string())
                .unwrap_or_default();
            self.streams.insert(
                id,
                Stream {
                    socket,
                    to_guest: VecDeque::new(),
                    uncredited: 0,
                    // 宿主回 ACCEPT_OK 之前不读 guest socket：credit 由它给。
                    send_credit: 0,
                    window: DEFAULT_WINDOW as u64,
                    read_closed: false,
                    write_closed: false,
                    write_shutdown: false,
                    awaiting_accept: true,
                },
            );
            let body = format!(
                "{{\"listener\":{adopt},\"peer\":{},\"local\":{},\"window\":{DEFAULT_WINDOW}}}",
                json_string(&peer.to_string()),
                json_string(&local)
            );
            self.send_frame(id, FRAME_ACCEPT, 0, body.as_bytes());
        }
    }

    /// 按帧类型入队：控制帧走高优先级队列，DATA/FIN/CLOSE/流级 ERROR 走 DATA 队列。
    ///
    /// 流级帧（FIN/CLOSE/ERROR）必须在**同一条流**已入队的 DATA 之后，否则响应会被截断或
    /// 顺序错乱；直接进 FIFO 的 DATA 队列就满足这个约束（跨流的相对顺序无所谓）。
    fn send_frame(&mut self, id: u32, kind: u8, flags: u8, payload: &[u8]) {
        if is_control_frame(id, kind) {
            // 队首已经写掉一部分：先把死字节挪掉，别让控制帧缓冲随着背压一路长大。
            if self.out_control_start > 0 {
                self.out_control.drain(..self.out_control_start);
                self.out_control_start = 0;
            }
            encode_frame(&mut self.out_control, id, kind, flags, payload);
        } else {
            let mut frame = Vec::with_capacity(MUX_HEADER_BYTES + payload.len());
            encode_frame(&mut frame, id, kind, flags, payload);
            self.out_data.push_back(frame);
        }
    }

    fn send_error(&mut self, id: u32, code: &str, message: &str) {
        let body = format!(
            "{{\"code\":{},\"message\":{}}}",
            json_string(code),
            json_string(message)
        );
        self.send_frame(id, FRAME_ERROR, 0, body.as_bytes());
        let _ = self.flush_out();
    }

    /// 出站连接失败：`OPEN_ERR`（客户端据此把 OPEN 当失败，而不是流级错误）。
    fn send_open_error(&mut self, id: u32, code: &str, message: &str) {
        let body = format!(
            "{{\"code\":{},\"message\":{}}}",
            json_string(code),
            json_string(message)
        );
        self.send_frame(id, FRAME_OPEN_ERR, 0, body.as_bytes());
        let _ = self.flush_out();
    }

    fn close_stream(&mut self, id: u32, hard: bool) {
        if let Some(stream) = self.streams.remove(&id) {
            if hard {
                let _ = stream.socket.shutdown(Shutdown::Both);
            } else {
                let _ = stream.socket.shutdown(Shutdown::Write);
            }
        }
        self.connecting.remove(&id);
    }

    /// 把出站队列写进连接：先 control，再 data。返回 false = 连接该关了。
    fn flush_out(&mut self) -> bool {
        if !self.flush_control() {
            return false;
        }
        if self.out_control_start < self.out_control.len() {
            // 控制帧被对端背压挡住：本轮不写 DATA，免得把高优先级帧继续往后推。
            return true;
        }
        self.flush_data()
    }

    fn flush_control(&mut self) -> bool {
        while self.out_control_start < self.out_control.len() {
            match self.conn.write(&self.out_control[self.out_control_start..]) {
                Ok(0) => return false,
                Ok(n) => self.out_control_start += n,
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => return true,
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) => return false,
            }
        }
        self.out_control.clear();
        self.out_control_start = 0;
        true
    }

    fn flush_data(&mut self) -> bool {
        loop {
            let Some(len) = self.out_data.front().map(Vec::len) else {
                self.out_data_start = 0;
                return true;
            };
            if self.out_data_start >= len {
                self.out_data.pop_front();
                self.out_data_start = 0;
                continue;
            }
            // 一帧可能只写出一部分（非阻塞写）：记下偏移，下次从这里续写。
            let result = {
                let frame = self.out_data.front().expect("front frame");
                self.conn.write(&frame[self.out_data_start..])
            };
            match result {
                Ok(0) => return false,
                Ok(n) => {
                    self.out_data_start += n;
                    if self.out_data_start >= len {
                        self.out_data.pop_front();
                        self.out_data_start = 0;
                    }
                }
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => return true,
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) => return false,
            }
        }
    }

    fn shutdown_all(&mut self) {
        for (_, stream) in self.streams.drain() {
            let _ = stream.socket.shutdown(Shutdown::Both);
        }
        self.listeners.clear();
        self.connecting.clear();
    }
}

/// 帧类型 → 是否走控制队列（高优先级，不与 DATA 抢位置）。
///
/// 流级 `ERROR`（`stream != 0`）必须排在该流已入队的 DATA 之后，所以它和 DATA/FIN/CLOSE 一样
/// 走 DATA 队列；`stream == 0` 的 `ERROR` 是连接级的，属于控制帧。
fn is_control_frame(stream: u32, kind: u8) -> bool {
    match kind {
        FRAME_OPEN | FRAME_CREDIT | FRAME_OPEN_OK | FRAME_OPEN_ERR | FRAME_ACCEPT
        | FRAME_ACCEPT_OK | FRAME_LISTEN | FRAME_LISTEN_OK | FRAME_LISTEN_ERR
        | FRAME_LISTEN_CLOSE => true,
        FRAME_ERROR => stream == 0,
        // FRAME_DATA / FRAME_FIN / FRAME_CLOSE / 流级 FRAME_ERROR：按流有序。
        _ => false,
    }
}

fn push_fd(fds: &mut Vec<libc::pollfd>, fd: RawFd, events: i16) -> usize {
    fds.push(libc::pollfd {
        fd,
        events,
        revents: 0,
    });
    fds.len() - 1
}

/// 读空一个非阻塞管道：唤醒字只要"有"就够，不关心个数。
fn drain_pipe(pipe: &mut std::fs::File) {
    let mut sink = [0u8; 256];
    loop {
        match pipe.read(&mut sink) {
            Ok(0) => return,
            Ok(_) => continue,
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => return,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => return,
        }
    }
}

fn number_field(value: &Value, key: &str) -> Option<u64> {
    match value.get(key) {
        Some(Value::Number(number)) if number.is_finite() && *number >= 0.0 => Some(*number as u64),
        _ => None,
    }
}

/// 把待写字节推进 guest socket；返回流级错误（写失败）。
fn write_to_guest(stream: &mut Stream) -> Option<(String, String)> {
    if !stream.to_guest.is_empty() {
        stream.to_guest.make_contiguous();
        loop {
            if stream.to_guest.is_empty() {
                break;
            }
            let written = {
                let slice = stream.to_guest.as_slices().0;
                let chunk = &slice[..slice.len().min(MAX_FRAME_BYTES)];
                match stream.socket.write(chunk) {
                    Ok(0) => break,
                    Ok(n) => n,
                    Err(error) if error.kind() == io::ErrorKind::WouldBlock => break,
                    Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                    Err(error) => return Some(cap_error_parts(&error)),
                }
            };
            stream.to_guest.drain(..written);
            stream.uncredited = stream.uncredited.saturating_add(written as u32);
        }
    }
    if stream.to_guest.is_empty() && stream.write_closed && !stream.write_shutdown {
        let _ = stream.socket.shutdown(Shutdown::Write);
        stream.write_shutdown = true;
    }
    None
}

/// 出站连接（在独立线程里跑）：解析 + 带超时的 connect。
fn resolve_and_connect(host: &str, port: u16, timeout: Duration) -> io::Result<TcpStream> {
    let mut last: Option<io::Error> = None;
    let addresses: Vec<SocketAddr> = match (host, port).to_socket_addrs() {
        Ok(iter) => iter.collect(),
        Err(error) => {
            return Err(io::Error::new(
                io::ErrorKind::NotFound,
                format!("cannot resolve {host}: {error}"),
            ))
        }
    };
    for address in addresses {
        match TcpStream::connect_timeout(&address, timeout) {
            Ok(socket) => {
                let _ = socket.set_nodelay(true);
                return Ok(socket);
            }
            Err(error) => last = Some(error),
        }
    }
    Err(last.unwrap_or_else(|| io::Error::new(io::ErrorKind::NotFound, "no address for host")))
}

fn cap_error_parts(error: &io::Error) -> (String, String) {
    let code = errno_name(error).to_string();
    (code, error.to_string())
}

fn errno_name(error: &io::Error) -> &'static str {
    match error.raw_os_error() {
        Some(libc::ECONNREFUSED) => "ECONNREFUSED",
        Some(libc::ECONNRESET) => "ECONNRESET",
        Some(libc::ECONNABORTED) => "ECONNABORTED",
        Some(libc::ETIMEDOUT) => "ETIMEDOUT",
        Some(libc::ENETUNREACH) => "ENETUNREACH",
        Some(libc::EHOSTUNREACH) => "EHOSTUNREACH",
        Some(libc::EADDRINUSE) => "EADDRINUSE",
        Some(libc::EADDRNOTAVAIL) => "EADDRNOTAVAIL",
        Some(libc::EACCES) => "EACCES",
        Some(libc::EPIPE) => "EPIPE",
        Some(libc::ENOBUFS) => "ENOBUFS",
        Some(libc::EMFILE) => "EMFILE",
        Some(libc::ENFILE) => "ENFILE",
        Some(libc::EINVAL) => "EINVAL",
        None if error.kind() == io::ErrorKind::NotFound => "ENOTFOUND",
        None if error.kind() == io::ErrorKind::TimedOut => "ETIMEDOUT",
        _ => "EIO",
    }
}

/// 给裸 fd 打开 O_NONBLOCK（`std::fs::File` 没有 `set_nonblocking`）。
fn set_nonblocking(fd: RawFd) -> io::Result<()> {
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    if flags < 0 {
        return Err(io::Error::last_os_error());
    }
    if unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

fn make_pipe() -> io::Result<(std::fs::File, std::fs::File)> {
    let mut fds = [0i32; 2];
    let rc = unsafe { libc::pipe2(fds.as_mut_ptr(), libc::O_NONBLOCK | libc::O_CLOEXEC) };
    if rc < 0 {
        return Err(io::Error::last_os_error());
    }
    unsafe {
        Ok((
            std::fs::File::from_raw_fd(fds[0]),
            std::fs::File::from_raw_fd(fds[1]),
        ))
    }
}

// ---------------------------------------------------------------------------
// 测试
// ---------------------------------------------------------------------------

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;
    use crate::ops::Op;
    use crate::request::{Params, Request};
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::os::unix::io::IntoRawFd;
    use std::os::unix::net::UnixStream;

    fn test_connection() -> (UnixStream, std::fs::File) {
        let (client, server) = UnixStream::pair().expect("socketpair");
        client
            .set_read_timeout(Some(Duration::from_secs(5)))
            .expect("read timeout");
        let file = unsafe { std::fs::File::from_raw_fd(server.into_raw_fd()) };
        (client, file)
    }

    fn start_reactor(file: std::fs::File, tcp: Arc<TcpService>) -> std::thread::JoinHandle<()> {
        std::thread::spawn(move || run_connection(file, tcp))
    }

    /// 走真实控制面在 guest 内 bind 一个 listener（返回 capd listener id 与真实端口）。
    fn listen_via_control(tcp: &Arc<TcpService>) -> (u32, u16) {
        let params = Params::new(br#"{"port":"0"}"#).expect("params");
        let request = Request {
            op: Op::TcpListen,
            params,
            body: b"",
        };
        let reply = tcp.handle(&request);
        assert!(
            !reply.error,
            "tcp-listen failed: {}",
            String::from_utf8_lossy(&reply.body)
        );
        let value = json::parse(&reply.body).expect("json");
        let listener = number_field(&value, "listener").expect("listener") as u32;
        let port = number_field(&value, "port").expect("port") as u16;
        (listener, port)
    }

    fn unlisten_via_control(tcp: &Arc<TcpService>, listener: u32) {
        let text = format!("{{\"listener\":{listener}}}");
        let params = Params::new(text.as_bytes()).expect("params");
        let request = Request {
            op: Op::TcpUnlisten,
            params,
            body: b"",
        };
        let reply = tcp.handle(&request);
        assert!(
            !reply.error,
            "tcp-unlisten failed: {}",
            String::from_utf8_lossy(&reply.body)
        );
    }

    fn write_frame(client: &mut UnixStream, stream: u32, kind: u8, payload: &[u8]) {
        let mut bytes = Vec::new();
        encode_frame(&mut bytes, stream, kind, 0, payload);
        client.write_all(&bytes).expect("write frame");
    }

    fn read_frame(client: &mut UnixStream) -> (u32, u8, Vec<u8>) {
        let mut header = [0u8; MUX_HEADER_BYTES];
        client.read_exact(&mut header).expect("read header");
        let stream = u32::from_le_bytes([header[0], header[1], header[2], header[3]]);
        let kind = header[4];
        let length = u32::from_le_bytes([header[8], header[9], header[10], header[11]]) as usize;
        let mut payload = vec![0u8; length];
        client.read_exact(&mut payload).expect("read payload");
        (stream, kind, payload)
    }

    /// 跳过 CREDIT 之类的控制帧，等指定类型（真实客户端也这么读）。
    fn read_until(client: &mut UnixStream, want: u8) -> (u32, Vec<u8>) {
        loop {
            let (stream, kind, payload) = read_frame(client);
            if kind == want {
                return (stream, payload);
            }
        }
    }

    /// 直接驱动一个 reactor（不进 `run()`）：用来断言出站队列的入队/发送顺序。
    fn test_reactor() -> (UnixStream, Reactor) {
        let (client, server) = test_connection();
        let reactor = Reactor::new(server, TcpService::new()).expect("reactor");
        (client, reactor)
    }

    /// 把一个真实 TcpStream 挂进 reactor：测试不跑 poll，直接调 `on_stream_readable`。
    fn attach_stream(reactor: &mut Reactor, id: u32, socket: TcpStream, credit: u64) {
        socket.set_nonblocking(true).expect("nonblocking");
        reactor.streams.insert(
            id,
            Stream {
                socket,
                to_guest: VecDeque::new(),
                uncredited: 0,
                send_credit: credit,
                window: DEFAULT_WINDOW as u64,
                read_closed: false,
                write_closed: false,
                write_shutdown: false,
                awaiting_accept: false,
            },
        );
    }

    fn echo_server() -> (String, u16) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind echo");
        let port = listener.local_addr().expect("addr").port();
        std::thread::spawn(move || {
            for accepted in listener.incoming() {
                let Ok(mut socket) = accepted else { return };
                std::thread::spawn(move || {
                    let mut buffer = [0u8; 4096];
                    loop {
                        match socket.read(&mut buffer) {
                            Ok(0) => return,
                            Ok(n) => {
                                if socket.write_all(&buffer[..n]).is_err() {
                                    return;
                                }
                            }
                            Err(_) => return,
                        }
                    }
                });
            }
        });
        ("127.0.0.1".to_string(), port)
    }

    #[test]
    fn frame_decoder_splits_and_rejects_oversized_payloads() {
        let mut bytes = Vec::new();
        encode_frame(&mut bytes, 7, FRAME_DATA, 0, b"hello");
        encode_frame(&mut bytes, 8, FRAME_FIN, 1, &[]);
        let mut decoder = FrameDecoder::default();
        // 分两半喂：第一半不够一帧。
        decoder.push(&bytes[..5]);
        assert!(decoder.next().expect("parse").is_none());
        decoder.push(&bytes[5..]);
        let first = decoder.next().expect("parse").expect("frame");
        assert_eq!((first.stream, first.kind), (7, FRAME_DATA));
        assert_eq!(decoder.payload(&first), b"hello");
        let second = decoder.next().expect("parse").expect("frame");
        assert_eq!(
            (second.stream, second.kind, second.flags),
            (8, FRAME_FIN, 1)
        );

        // 声明一个超过上限的 payload：必须在读满之前就拒绝。
        let mut bad = Vec::new();
        bad.extend_from_slice(&1u32.to_le_bytes());
        bad.push(FRAME_DATA);
        bad.push(0);
        bad.extend_from_slice(&[0, 0]);
        bad.extend_from_slice(&((MAX_FRAME_BYTES + 1) as u32).to_le_bytes());
        let mut decoder = FrameDecoder::default();
        decoder.push(&bad);
        assert!(decoder.next().is_err());
    }

    #[test]
    fn open_echo_and_half_close() {
        let (host, port) = echo_server();
        let (mut client, server) = test_connection();
        let handle = start_reactor(server, TcpService::new());
        client.write_all(MUX_MAGIC).expect("magic");

        let open = format!("{{\"host\":\"{host}\",\"port\":{port},\"window\":65536}}");
        write_frame(&mut client, 1, FRAME_OPEN, open.as_bytes());
        let (id, kind, _) = read_frame(&mut client);
        assert_eq!((id, kind), (1, FRAME_OPEN_OK));

        write_frame(&mut client, 1, FRAME_DATA, b"ping");
        let (id, payload) = read_until(&mut client, FRAME_DATA);
        assert_eq!(id, 1);
        assert_eq!(payload, b"ping".to_vec());
        // 回 credit，避免对端窗口被打满（这里只有一帧，顺手验证 CREDIT 不会断流）。
        write_frame(&mut client, 1, FRAME_CREDIT, &(4u32).to_le_bytes());

        write_frame(&mut client, 1, FRAME_FIN, &[]);
        let (id, _) = read_until(&mut client, FRAME_FIN);
        assert_eq!(id, 1);

        drop(client);
        let _ = handle.join();
    }

    #[test]
    fn refused_connect_reports_open_err() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().expect("addr").port();
        drop(listener);
        let (mut client, server) = test_connection();
        let handle = start_reactor(server, TcpService::new());
        client.write_all(MUX_MAGIC).expect("magic");
        let open = format!("{{\"host\":\"127.0.0.1\",\"port\":{port},\"timeoutMs\":1000}}");
        write_frame(&mut client, 2, FRAME_OPEN, open.as_bytes());
        let (id, kind, payload) = read_frame(&mut client);
        assert_eq!((id, kind), (2, FRAME_OPEN_ERR));
        let text = String::from_utf8(payload).expect("utf8");
        assert!(text.contains("ECONNREFUSED"), "unexpected error: {text}");
        drop(client);
        let _ = handle.join();
    }

    #[test]
    fn listen_accept_and_forward() {
        let tcp = TcpService::new();
        let (adopt, port) = listen_via_control(&tcp);
        let (mut client, server) = test_connection();
        let handle = start_reactor(server, Arc::clone(&tcp));
        client.write_all(MUX_MAGIC).expect("magic");

        // capd 不再自己 bind：LISTEN 只收养控制面已经建好的 listener。
        let listen = format!("{{\"adopt\":{adopt}}}");
        write_frame(&mut client, 1, FRAME_LISTEN, listen.as_bytes());
        let (stream, kind, payload) = read_frame(&mut client);
        assert_eq!((stream, kind), (1, FRAME_LISTEN_OK));
        let value = json::parse(&payload).expect("json");
        assert_eq!(number_field(&value, "listener"), Some(u64::from(adopt)));
        assert_eq!(
            number_field(&value, "port"),
            Some(u64::from(port)),
            "LISTEN_OK must report the real guest port"
        );

        let mut peer = TcpStream::connect(("127.0.0.1", port)).expect("connect listener");
        peer.set_nodelay(true).expect("nodelay");
        let (stream_id, kind, payload) = read_frame(&mut client);
        assert_eq!(kind, FRAME_ACCEPT);
        let value = json::parse(&payload).expect("json");
        assert_eq!(
            number_field(&value, "listener"),
            Some(u64::from(adopt)),
            "ACCEPT must carry the capd listener id"
        );
        assert_eq!(
            number_field(&value, "window"),
            Some(u64::from(DEFAULT_WINDOW))
        );
        write_frame(
            &mut client,
            stream_id,
            FRAME_ACCEPT_OK,
            &(65536u32).to_le_bytes(),
        );

        peer.write_all(b"hello").expect("peer write");
        let (id, kind, payload) = read_frame(&mut client);
        assert_eq!((id, kind), (stream_id, FRAME_DATA));
        assert_eq!(payload, b"hello".to_vec());

        write_frame(&mut client, stream_id, FRAME_DATA, b"world");
        let mut echoed = [0u8; 5];
        peer.set_read_timeout(Some(Duration::from_secs(5)))
            .expect("timeout");
        peer.read_exact(&mut echoed).expect("peer read");
        assert_eq!(&echoed, b"world");

        // 宿主关监听：先 LISTEN_CLOSE 解除收养，再走控制面 /tcp-unlisten。
        let close = format!("{{\"listener\":{adopt}}}");
        write_frame(&mut client, 1, FRAME_LISTEN_CLOSE, close.as_bytes());
        drop(peer);
        drop(client);
        let _ = handle.join();
        unlisten_via_control(&tcp, adopt);
    }

    #[test]
    fn listen_errors_report_einval_and_enoent() {
        let tcp = TcpService::new();
        let (adopt, _port) = listen_via_control(&tcp);
        let (mut client, server) = test_connection();
        let handle = start_reactor(server, Arc::clone(&tcp));
        client.write_all(MUX_MAGIC).expect("magic");

        // 先收养成功，reactor 才会因为有 listener 而保持存活（否则一次 poll 后就退出）。
        let listen = format!("{{\"adopt\":{adopt}}}");
        write_frame(&mut client, 1, FRAME_LISTEN, listen.as_bytes());
        let (stream, kind, _) = read_frame(&mut client);
        assert_eq!((stream, kind), (1, FRAME_LISTEN_OK));

        // 缺 adopt / adopt 非法 → EINVAL。
        write_frame(&mut client, 2, FRAME_LISTEN, b"{}");
        let (stream, kind, payload) = read_frame(&mut client);
        assert_eq!((stream, kind), (2, FRAME_LISTEN_ERR));
        let text = String::from_utf8(payload).expect("utf8");
        assert!(text.contains("EINVAL"), "unexpected error: {text}");
        assert!(
            text.contains("adopt (a capd listener id) is required"),
            "unexpected error: {text}"
        );

        // 空 payload 等于没有 adopt：同样的 EINVAL。
        write_frame(&mut client, 4, FRAME_LISTEN, b"");
        let (stream, kind, payload) = read_frame(&mut client);
        assert_eq!((stream, kind), (4, FRAME_LISTEN_ERR));
        let text = String::from_utf8(payload).expect("utf8");
        assert!(
            text.contains("adopt (a capd listener id) is required"),
            "unexpected error: {text}"
        );

        // capd 不认识这个 listener id → ENOENT。
        write_frame(&mut client, 3, FRAME_LISTEN, b"{\"adopt\":424242}");
        let (stream, kind, payload) = read_frame(&mut client);
        assert_eq!((stream, kind), (3, FRAME_LISTEN_ERR));
        let text = String::from_utf8(payload).expect("utf8");
        assert!(text.contains("ENOENT"), "unexpected error: {text}");
        assert!(
            text.contains("unknown listener 424242"),
            "unexpected error: {text}"
        );

        let close = format!("{{\"listener\":{adopt}}}");
        write_frame(&mut client, 1, FRAME_LISTEN_CLOSE, close.as_bytes());
        drop(client);
        let _ = handle.join();
        unlisten_via_control(&tcp, adopt);
    }

    #[test]
    fn listen_adopts_connections_queued_before_it() {
        let tcp = TcpService::new();
        let (adopt, port) = listen_via_control(&tcp);
        // LISTEN 之前就到的连接已经躺在 capd 的 accept 队列里：收养时必须立刻交出来，
        // 不能等"下一条新连接"的唤醒（那条唤醒可能永远不会来）。
        let mut peer = TcpStream::connect(("127.0.0.1", port)).expect("connect before LISTEN");
        peer.write_all(b"early").expect("peer write");

        let (mut client, server) = test_connection();
        let handle = start_reactor(server, Arc::clone(&tcp));
        client.write_all(MUX_MAGIC).expect("magic");
        let listen = format!("{{\"adopt\":{adopt}}}");
        write_frame(&mut client, 1, FRAME_LISTEN, listen.as_bytes());
        let (stream, kind, _) = read_frame(&mut client);
        assert_eq!((stream, kind), (1, FRAME_LISTEN_OK));

        let (stream_id, payload) = read_until(&mut client, FRAME_ACCEPT);
        let value = json::parse(&payload).expect("json");
        assert_eq!(number_field(&value, "listener"), Some(u64::from(adopt)));
        write_frame(
            &mut client,
            stream_id,
            FRAME_ACCEPT_OK,
            &(65536u32).to_le_bytes(),
        );

        let (id, payload) = read_until(&mut client, FRAME_DATA);
        assert_eq!(id, stream_id);
        assert_eq!(payload, b"early".to_vec());

        let close = format!("{{\"listener\":{adopt}}}");
        write_frame(&mut client, 1, FRAME_LISTEN_CLOSE, close.as_bytes());
        drop(peer);
        drop(client);
        let _ = handle.join();
        unlisten_via_control(&tcp, adopt);
    }

    #[test]
    fn control_unlisten_retires_the_adopted_listener() {
        let tcp = TcpService::new();
        let (adopt, _port) = listen_via_control(&tcp);
        let (mut client, server) = test_connection();
        let handle = start_reactor(server, Arc::clone(&tcp));
        client.write_all(MUX_MAGIC).expect("magic");
        let listen = format!("{{\"adopt\":{adopt}}}");
        write_frame(&mut client, 1, FRAME_LISTEN, listen.as_bytes());
        let (stream, kind, _) = read_frame(&mut client);
        assert_eq!((stream, kind), (1, FRAME_LISTEN_OK));

        // 宿主漏发 LISTEN_CLOSE 时，控制面 /tcp-unlisten 也必须让 reactor 摘掉死条目并退出。
        unlisten_via_control(&tcp, adopt);
        let mut byte = [0u8; 1];
        let read = client.read(&mut byte).expect("read after unlisten");
        assert_eq!(
            read, 0,
            "the reactor must close the mux connection once its last listener is gone"
        );
        let _ = handle.join();
    }

    #[test]
    fn control_frames_jump_ahead_of_queued_data() {
        let (mut client, mut reactor) = test_reactor();
        // 流 1 是一条长流（预览下载 / SSE）：DATA 已经在队列里排着。
        for seq in 0..4u8 {
            reactor.send_frame(1, FRAME_DATA, 0, &[seq; 4096]);
        }
        assert_eq!(reactor.out_data.len(), 4);
        // 短请求的 OPEN_OK：不能排在那些 DATA 后面（否则 27 KiB/s 上要等几分钟）。
        let body = format!(
            "{{\"local\":\"127.0.0.1:40000\",\"peer\":\"127.0.0.1:443\",\"window\":{DEFAULT_WINDOW}}}"
        );
        reactor.send_frame(2, FRAME_OPEN_OK, 0, body.as_bytes());
        assert_eq!(reactor.out_control.len(), MUX_HEADER_BYTES + body.len());
        assert!(reactor.flush_out());

        let (stream, kind, payload) = read_frame(&mut client);
        assert_eq!(
            (stream, kind),
            (2, FRAME_OPEN_OK),
            "OPEN_OK must be sent before the queued stream-1 DATA"
        );
        assert_eq!(payload, body.as_bytes());
        // 剩下的 DATA 仍然完整、按顺序。
        for seq in 0..4u8 {
            let (stream, kind, payload) = read_frame(&mut client);
            assert_eq!((stream, kind), (1, FRAME_DATA));
            assert_eq!(payload, vec![seq; 4096]);
        }
        assert!(!reactor.has_out());
    }

    #[test]
    fn fin_stays_after_its_own_data() {
        let (mut client, mut reactor) = test_reactor();
        reactor.send_frame(1, FRAME_DATA, 0, b"response");
        // 另一条流插在中间排队：跨流顺序无所谓，但不能让流 1 的 FIN 越过自己的 DATA。
        reactor.send_frame(2, FRAME_DATA, 0, b"other");
        reactor.send_frame(1, FRAME_FIN, 1, b"");
        reactor.send_frame(2, FRAME_FIN, 1, b"");
        assert!(reactor.flush_out());

        let mut frames = Vec::new();
        for _ in 0..4 {
            frames.push(read_frame(&mut client));
        }
        let kinds_of = |stream: u32| -> Vec<u8> {
            frames
                .iter()
                .filter(|(id, _, _)| *id == stream)
                .map(|(_, kind, _)| *kind)
                .collect()
        };
        assert_eq!(
            kinds_of(1),
            vec![FRAME_DATA, FRAME_FIN],
            "a FIN must stay behind the DATA of its own stream"
        );
        assert_eq!(kinds_of(2), vec![FRAME_DATA, FRAME_FIN]);
    }

    #[test]
    fn data_queue_is_bounded() {
        // 有可读数据的 guest socket：accept 在测试里，reactor 只拿到已连接的 socket。
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let address = listener.local_addr().expect("addr");
        let socket = TcpStream::connect(address).expect("connect");
        let (mut peer, _) = listener.accept().expect("accept");
        peer.write_all(b"payload").expect("peer write");

        let (_client, mut reactor) = test_reactor();
        // 模拟长流：把 DATA 队列顶到上限（模拟 256 KiB 队列）。
        let chunk = [0u8; DATA_CHUNK_BYTES];
        while reactor.data_backlog() < MAX_OUT_BYTES {
            reactor.send_frame(7, FRAME_DATA, 0, &chunk);
        }
        let queued = reactor.out_data.len();
        let backlog = reactor.data_backlog();
        assert!(backlog >= MAX_OUT_BYTES);

        attach_stream(&mut reactor, 1, socket, 64 * 1024);
        reactor.on_stream_readable(1);
        assert_eq!(
            reactor.out_data.len(),
            queued,
            "a full DATA queue must not accept more DATA"
        );
        assert_eq!(
            reactor.data_backlog(),
            backlog,
            "the DATA backlog must stay bounded"
        );
        assert_eq!(
            reactor.streams.get(&1).map(|stream| stream.send_credit),
            Some(64 * 1024),
            "the guest socket must not be read while the queue is full"
        );

        // 队列排空后立刻恢复读取：背压只是暂停，不是永久卡死。
        // （loopback 的送达可能由 softirq 延后，这里给一个短窗口重试。）
        reactor.out_data.clear();
        reactor.out_data_start = 0;
        let deadline = Instant::now() + Duration::from_secs(2);
        while reactor.data_backlog() == 0 && Instant::now() < deadline {
            reactor.on_stream_readable(1);
            if reactor.data_backlog() == 0 {
                std::thread::sleep(Duration::from_millis(5));
            }
        }
        assert_eq!(
            reactor.streams.get(&1).map(|stream| stream.send_credit),
            Some(64 * 1024 - 7),
            "the paused stream must resume once the queue drains"
        );
        assert_eq!(reactor.data_backlog(), MUX_HEADER_BYTES + 7);
    }
}
