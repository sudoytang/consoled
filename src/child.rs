use std::net::SocketAddr;
use std::os::fd::{FromRawFd, RawFd};
use std::sync::Arc;
use std::time::Instant;

use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use tokio::sync::{oneshot, Mutex};
use tokio_rustls::TlsAcceptor;

use crate::config::Config;
use crate::error::Result;
use crate::http::{self, HttpState, WsStream};
use crate::privilege;
use crate::session::ExitReason;
use crate::transport::run_console;
use crate::websocket::WebSocketTransport;

pub fn run(cfg: Config, client_fd: RawFd, ipc_fd: RawFd, peer: SocketAddr) -> Result<()> {
    let tls = http::tls_server_config(&cfg)?;
    privilege::drop_privileges(&cfg)?;

    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()?;
    rt.block_on(child_main(cfg, tls, client_fd, ipc_fd, peer))
}

async fn child_main(
    cfg: Config,
    tls: rustls::ServerConfig,
    client_fd: RawFd,
    ipc_fd: RawFd,
    peer: SocketAddr,
) -> Result<()> {
    let started = Instant::now();
    let std_tcp = unsafe { std::net::TcpStream::from_raw_fd(client_fd) };
    std_tcp.set_nonblocking(true)?;
    let tcp = tokio::net::TcpStream::from_std(std_tcp)?;
    let acceptor = TlsAcceptor::from(Arc::new(tls));
    let tls_stream = acceptor
        .accept(tcp)
        .await
        .map_err(|e| crate::error::Error::msg(format!("tls handshake failed: {e}")))?;

    let (upgrade_tx, upgrade_rx) = oneshot::channel::<WsStream>();
    let state = HttpState {
        cfg: Arc::new(cfg.clone()),
        peer,
        upgrade_tx: Arc::new(Mutex::new(Some(upgrade_tx))),
    };

    let io = TokioIo::new(tls_stream);
    let conn = http1::Builder::new()
        .serve_connection(
            io,
            service_fn(move |req: hyper::Request<Incoming>| {
                let state = state.clone();
                async move { http::handle(state, req).await }
            }),
        )
        .with_upgrades();

    let http_task = tokio::spawn(async move {
        if let Err(e) = conn.await {
            tracing::debug!("http connection ended: {e}");
        }
    });

    let reason = match upgrade_rx.await {
        Ok(ws) => match run_console(&cfg, WebSocketTransport(ws), ipc_fd, peer).await {
            Ok(r) => r,
            Err(e) => {
                tracing::error!("console session error: {e}");
                ExitReason::ChildError
            }
        },
        Err(_) => {
            let _ = http_task.await;
            ExitReason::HttpOnly
        }
    };

    if reason != ExitReason::HttpOnly {
        tracing::info!(
            src = %peer.ip(),
            duration_s = format!("{:.3}", started.elapsed().as_secs_f64()),
            reason = reason.as_str(),
            "consoled: event=session_end"
        );
    }
    Ok(())
}
