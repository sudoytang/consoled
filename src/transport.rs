use std::net::SocketAddr;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::net::UnixStream;
use std::time::Duration;

use bytes::Bytes;
use tokio::io::unix::AsyncFd;

use crate::config::Config;
use crate::error::Result;
use crate::ipc::{self, StartSessionRequest, StartStatus};
use crate::protocol::{parse_control, ControlError, ControlMessage, Resize};
use crate::pty::set_winsize;
use crate::session::ExitReason;

pub enum Message {
    Binary(Bytes),
    Text(String),
    KeepAlive,
}

pub trait Transport {
    // Receiving must be cancel-safe because PTY output can win the select.
    async fn recv(&mut self) -> std::result::Result<Option<Message>, ExitReason>;
    async fn send_binary(&mut self, data: &[u8]) -> std::io::Result<()>;
    async fn close(&mut self, code: u16, reason: &str);
}

async fn wait_initial_resize(
    transport: &mut impl Transport,
    timeout: Duration,
) -> std::result::Result<Resize, ExitReason> {
    loop {
        match tokio::time::timeout(timeout, transport.recv()).await {
            Err(_) => {
                transport.close(4000, "initial resize timeout").await;
                return Err(ExitReason::ResizeTimeout);
            }
            Ok(Ok(Some(Message::Binary(_)))) => {
                transport.close(1002, "binary before resize").await;
                return Err(ExitReason::ProtocolError);
            }
            Ok(Ok(Some(Message::Text(text)))) => match parse_control(&text) {
                Ok(ControlMessage::Resize(resize)) => return Ok(resize),
                Err(err) => {
                    transport.close(close_code(err), err.as_str()).await;
                    return Err(ExitReason::ProtocolError);
                }
            },
            Ok(Ok(Some(Message::KeepAlive))) => {}
            Ok(Ok(None) | Err(_)) => return Err(ExitReason::WsClosed),
        }
    }
}

fn close_code(err: ControlError) -> u16 {
    match err {
        ControlError::Malformed => 1002,
        ControlError::UnknownType | ControlError::InvalidResize => 1008,
    }
}

pub async fn run_console(
    cfg: &Config,
    mut transport: impl Transport,
    ipc_fd: RawFd,
    peer: SocketAddr,
) -> Result<ExitReason> {
    let resize = match wait_initial_resize(&mut transport, cfg.initial_resize_timeout).await {
        Ok(resize) => resize,
        Err(reason) => return Ok(reason),
    };

    let ipc_fd_copy = ipc_fd;
    let ip = peer.ip().to_string();
    let started = tokio::task::spawn_blocking(move || {
        let mut ipc = unsafe { UnixStream::from_raw_fd(ipc_fd_copy) };
        ipc::send_request(
            &mut ipc,
            &StartSessionRequest {
                resize,
                client_ip: ip,
            },
        )?;
        let (status, fd) = ipc::recv_reply_with_fd(&ipc)?;
        let _ = ipc;
        if status != StartStatus::Ok {
            return Err(crate::error::Error::msg("monitor refused session"));
        }
        fd.ok_or_else(|| crate::error::Error::msg("monitor sent no pty fd"))
    })
    .await
    .map_err(|e| crate::error::Error::msg(format!("ipc task: {e}")))?;

    let master = match started {
        Ok(fd) => fd,
        Err(e) => {
            tracing::error!("start session failed: {e}");
            return Ok(ExitReason::SessionSetupFailed);
        }
    };

    crate::linux::set_nonblocking(master.as_raw_fd(), true)?;
    let pty = tokio::io::unix::AsyncFd::new(master)?;
    Ok(pump(transport, pty, cfg).await)
}

/// Read from the non-blocking PTY master once it is readable.
///
/// Cancel-safe: `readable()` holds no data, and the read itself is a
/// single synchronous syscall inside `try_io`.
async fn pty_read(pty: &AsyncFd<OwnedFd>, buf: &mut [u8]) -> std::io::Result<usize> {
    loop {
        let mut guard = pty.readable().await?;
        match guard.try_io(|fd| {
            nix::unistd::read(fd.get_ref().as_raw_fd(), buf).map_err(std::io::Error::from)
        }) {
            Ok(res) => return res,
            Err(_would_block) => continue,
        }
    }
}

/// Write all of `data` to the non-blocking PTY master, waiting for
/// writability when the PTY input buffer is full.
async fn pty_write_all(pty: &AsyncFd<OwnedFd>, mut data: &[u8]) -> std::io::Result<()> {
    while !data.is_empty() {
        let mut guard = pty.writable().await?;
        match guard
            .try_io(|fd| nix::unistd::write(fd.get_ref(), data).map_err(std::io::Error::from))
        {
            Ok(Ok(0)) => return Err(std::io::ErrorKind::WriteZero.into()),
            Ok(Ok(n)) => data = &data[n..],
            Ok(Err(e)) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Ok(Err(e)) => return Err(e),
            Err(_would_block) => {}
        }
    }
    Ok(())
}

/// Shuttle bytes between the transport and the PTY master.
///
/// `pty` must be a non-blocking PTY master fd registered with the tokio
/// reactor, so an idle session sleeps in epoll instead of spinning.
pub async fn pump(
    mut transport: impl Transport,
    pty: AsyncFd<OwnedFd>,
    cfg: &Config,
) -> ExitReason {
    let master_fd = pty.as_raw_fd();
    let mut buf = vec![0u8; cfg.max_message_size.min(64 * 1024)];
    let lifetime = sleep_opt(cfg.max_connection_lifetime);
    tokio::pin!(lifetime);
    let mut last_io = tokio::time::Instant::now();

    loop {
        let idle = idle_sleep(cfg.idle_timeout, last_io);
        tokio::pin!(idle);
        tokio::select! {
            _ = &mut lifetime => {
                transport.close(4001, "lifetime exceeded").await;
                return ExitReason::LifetimeExceeded;
            }
            _ = &mut idle => {
                transport.close(4002, "idle timeout").await;
                return ExitReason::IdleTimeout;
            }
            msg = transport.recv() => {
                match msg {
                    Ok(None) => return ExitReason::WsClosed,
                    Ok(Some(Message::KeepAlive)) => {}
                    Err(reason) => return reason,
                    Ok(Some(Message::Binary(data))) => {
                        if let Err(e) = pty_write_all(&pty, &data).await {
                            tracing::debug!("pty write failed: {e}");
                            return ExitReason::PtyEof;
                        }
                        last_io = tokio::time::Instant::now();
                    }
                    Ok(Some(Message::Text(text))) => {
                        match parse_control(&text) {
                            Ok(ControlMessage::Resize(resize)) => {
                                if let Err(e) = set_winsize(master_fd, resize) {
                                    tracing::debug!("TIOCSWINSZ failed: {e}");
                                }
                                last_io = tokio::time::Instant::now();
                            }
                            Err(err) => {
                                transport.close(close_code(err), err.as_str()).await;
                                return ExitReason::ProtocolError;
                            }
                        }
                    }
                }
            }
            read = pty_read(&pty, &mut buf) => {
                match read {
                    Ok(0) => {
                        transport.close(1000, "session ended").await;
                        return ExitReason::PtyEof;
                    }
                    Ok(n) => {
                        if transport.send_binary(&buf[..n]).await.is_err() {
                            return ExitReason::WsClosed;
                        }
                        last_io = tokio::time::Instant::now();
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
                    Err(_) => {
                        transport.close(1000, "session ended").await;
                        return ExitReason::PtyEof;
                    }
                }
            }
        }
    }
}

fn sleep_opt(d: Option<Duration>) -> tokio::time::Sleep {
    match d {
        Some(d) => tokio::time::sleep(d),
        None => tokio::time::sleep(Duration::from_secs(u64::MAX / 4)),
    }
}

fn idle_sleep(d: Option<Duration>, last_io: tokio::time::Instant) -> tokio::time::Sleep {
    match d {
        Some(limit) => {
            let elapsed = last_io.elapsed();
            let remain = limit.saturating_sub(elapsed);
            tokio::time::sleep(remain)
        }
        None => tokio::time::sleep(Duration::from_secs(u64::MAX / 4)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;

    #[derive(Default)]
    struct InMemory {
        input: VecDeque<Message>,
        closed: Option<u16>,
    }

    impl Transport for InMemory {
        async fn recv(&mut self) -> std::result::Result<Option<Message>, ExitReason> {
            Ok(self.input.pop_front())
        }

        async fn send_binary(&mut self, _data: &[u8]) -> std::io::Result<()> {
            Ok(())
        }

        async fn close(&mut self, code: u16, _reason: &str) {
            self.closed = Some(code);
        }
    }

    #[tokio::test]
    async fn initial_resize_accepts_control_after_keepalive() {
        let mut transport = InMemory {
            input: [
                Message::KeepAlive,
                Message::Text(r#"{"type":"resize","rows":26,"cols":81}"#.into()),
            ]
            .into(),
            ..InMemory::default()
        };
        let resize = wait_initial_resize(&mut transport, Duration::from_secs(1))
            .await
            .unwrap();
        assert_eq!((resize.rows, resize.cols), (26, 81));
        assert_eq!(transport.closed, None);
    }

    #[tokio::test]
    async fn initial_resize_rejects_binary_and_invalid_dimensions() {
        for (message, code) in [
            (Message::Binary(Bytes::from_static(b"data")), 1002),
            (
                Message::Text(r#"{"type":"resize","rows":0,"cols":81}"#.into()),
                1008,
            ),
        ] {
            let mut transport = InMemory {
                input: [message].into(),
                ..InMemory::default()
            };
            assert_eq!(
                wait_initial_resize(&mut transport, Duration::from_secs(1)).await,
                Err(ExitReason::ProtocolError)
            );
            assert_eq!(transport.closed, Some(code));
        }
    }
}
