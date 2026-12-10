use std::io;

use futures_util::{SinkExt, StreamExt};
use tokio_tungstenite::tungstenite::protocol::{frame::coding::CloseCode, CloseFrame};
use tokio_tungstenite::tungstenite::{Error, Message as Frame};

use crate::http::WsStream;
use crate::session::ExitReason;
use crate::transport::{Message, Transport};

pub struct WebSocketTransport(pub WsStream);

impl Transport for WebSocketTransport {
    async fn recv(&mut self) -> Result<Option<Message>, ExitReason> {
        match self.0.next().await {
            None | Some(Ok(Frame::Close(_))) => Ok(None),
            Some(Ok(Frame::Binary(data))) => Ok(Some(Message::Binary(data))),
            Some(Ok(Frame::Text(text))) => Ok(Some(Message::Text(text.to_string()))),
            Some(Ok(Frame::Ping(ping))) => {
                let _ = self.0.send(Frame::Pong(ping)).await;
                Ok(Some(Message::KeepAlive))
            }
            Some(Ok(Frame::Pong(_) | Frame::Frame(_))) => Ok(Some(Message::KeepAlive)),
            Some(Err(Error::Capacity(_) | Error::Protocol(_))) => Err(ExitReason::MessageTooBig),
            Some(Err(_)) => Err(ExitReason::WsClosed),
        }
    }

    async fn send_binary(&mut self, data: &[u8]) -> io::Result<()> {
        self.0
            .send(Frame::Binary(bytes::Bytes::copy_from_slice(data)))
            .await
            .map_err(io::Error::other)
    }

    async fn close(&mut self, code: u16, reason: &str) {
        let _ = self
            .0
            .close(Some(CloseFrame {
                code: CloseCode::from(code),
                reason: reason.into(),
            }))
            .await;
    }
}
