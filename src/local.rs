use std::io;
use std::os::fd::{FromRawFd, RawFd};
use std::os::unix::net::UnixStream;

use bytes::{Buf, BytesMut};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream as AsyncStream;

use crate::config::Config;
use crate::error::{Error, Result};
use crate::session::ExitReason;
use crate::transport::{self, Message, Transport};

const BINARY: u8 = 1;
const TEXT: u8 = 2;
const CLOSE: u8 = 3;
const HEADER: usize = 5;

pub fn run(cfg: &Config, fd: RawFd, ipc_fd: RawFd) -> Result<()> {
    let stream = unsafe { UnixStream::from_raw_fd(fd) };
    if stream.peer_addr().is_err() {
        return Err(Error::msg("local child requires a connected Unix socket"));
    }
    stream.set_nonblocking(true)?;
    crate::privilege::drop_privileges(cfg)?;
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()?;
    rt.block_on(async {
        let transport = LocalTransport::new(AsyncStream::from_std(stream)?, cfg.max_message_size);
        let peer = ([127, 0, 0, 1], 0).into();
        let reason = transport::run_console(cfg, transport, ipc_fd, peer).await?;
        tracing::info!(reason = reason.as_str(), "consoled: local session ended");
        Ok(())
    })
}

struct LocalTransport {
    stream: AsyncStream,
    input: BytesMut,
    limit: usize,
}

impl LocalTransport {
    fn new(stream: AsyncStream, limit: usize) -> Self {
        Self {
            stream,
            input: BytesMut::new(),
            limit,
        }
    }

    async fn send_frame(&mut self, kind: u8, data: &[u8]) -> io::Result<()> {
        let len = u32::try_from(data.len()).map_err(io::Error::other)?;
        let mut header = [kind; HEADER];
        header[1..].copy_from_slice(&len.to_be_bytes());
        self.stream.write_all(&header).await?;
        self.stream.write_all(data).await
    }
}

impl Transport for LocalTransport {
    async fn recv(&mut self) -> std::result::Result<Option<Message>, ExitReason> {
        let mut chunk = [0u8; 8192];
        loop {
            if self.input.len() >= HEADER {
                let kind = self.input[0];
                let len = u32::from_be_bytes(self.input[1..HEADER].try_into().unwrap()) as usize;
                if len > self.limit {
                    self.close(1009, "message too large").await;
                    return Err(ExitReason::MessageTooBig);
                }
                if self.input.len() - HEADER >= len {
                    self.input.advance(HEADER);
                    let payload = self.input.split_to(len).freeze();
                    match kind {
                        BINARY => return Ok(Some(Message::Binary(payload))),
                        TEXT => match std::str::from_utf8(&payload) {
                            Ok(text) => return Ok(Some(Message::Text(text.into()))),
                            Err(_) => {
                                self.close(1002, "invalid UTF-8").await;
                                return Err(ExitReason::ProtocolError);
                            }
                        },
                        CLOSE if len == 0 => return Ok(None),
                        _ => {
                            self.close(1002, "invalid frame").await;
                            return Err(ExitReason::ProtocolError);
                        }
                    }
                }
            }
            match self.stream.read(&mut chunk).await {
                Ok(0) if self.input.is_empty() => return Ok(None),
                Ok(0) => return Err(ExitReason::ProtocolError),
                Ok(n) => self.input.extend_from_slice(&chunk[..n]),
                Err(_) => return Err(ExitReason::WsClosed),
            }
        }
    }

    async fn send_binary(&mut self, data: &[u8]) -> io::Result<()> {
        self.send_frame(BINARY, data).await
    }

    async fn close(&mut self, code: u16, reason: &str) {
        let mut data = code.to_be_bytes().to_vec();
        data.extend_from_slice(reason.as_bytes());
        let _ = self.send_frame(CLOSE, &data).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn split_and_coalesced_frames_keep_binary_and_text_order() {
        let (stream, mut peer) = AsyncStream::pair().unwrap();
        let mut transport = LocalTransport::new(stream, 1024);
        peer.write_all(&[BINARY, 0, 0]).await.unwrap();
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(5), transport.recv())
                .await
                .is_err()
        );
        peer.write_all(&[
            0, 2, 0, 255, TEXT, 0, 0, 0, 2, b'{', b'}', CLOSE, 0, 0, 0, 0,
        ])
        .await
        .unwrap();
        assert!(
            matches!(transport.recv().await, Ok(Some(Message::Binary(data))) if data.as_ref() == [0, 255])
        );
        assert!(matches!(transport.recv().await, Ok(Some(Message::Text(text))) if text == "{}"));
        assert!(matches!(transport.recv().await, Ok(None)));
    }

    #[tokio::test]
    async fn oversize_is_rejected_before_reading_the_payload() {
        let (stream, mut peer) = AsyncStream::pair().unwrap();
        let mut transport = LocalTransport::new(stream, 1024);
        peer.write_all(&[BINARY, 0, 0, 4, 1]).await.unwrap();
        assert!(matches!(
            transport.recv().await,
            Err(ExitReason::MessageTooBig)
        ));
    }
}
