use openclaw_iroh_ffi::{BiStream, CancelToken, CloseKind, Connection, Endpoint, IrohError, bind};
use std::{
    future::Future,
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    sync::Arc,
    time::Duration,
};
use tokio::time::timeout;

const ALPN: &[u8] = b"openclaw/tunnel/1";
async fn bounded<T>(future: impl Future<Output = T>) -> T {
    timeout(Duration::from_secs(5), future)
        .await
        .expect("operation hung")
}
async fn endpoint(seed: u8) -> Arc<Endpoint> {
    bind(vec![seed; 32], None, vec![ALPN.to_vec()], true, 1000)
        .await
        .unwrap()
}
fn loopback(endpoint: &Endpoint) -> Vec<String> {
    endpoint
        .bound_sockets()
        .iter()
        .map(|s| {
            let mut addr: SocketAddr = s.parse().unwrap();
            addr.set_ip(match addr.ip() {
                IpAddr::V4(_) => Ipv4Addr::LOCALHOST.into(),
                IpAddr::V6(_) => Ipv6Addr::LOCALHOST.into(),
            });
            addr.to_string()
        })
        .collect()
}
async fn pair(
    alpn: &[u8],
) -> (
    Arc<Endpoint>,
    Arc<Endpoint>,
    Arc<Connection>,
    Arc<Connection>,
) {
    let server = bind(vec![1; 32], None, vec![alpn.to_vec()], true, 1000)
        .await
        .unwrap();
    let client = endpoint(2).await;
    let (outgoing, incoming) = bounded(async {
        tokio::join!(
            client.connect(server.id(), alpn.to_vec(), None, loopback(&server), None),
            server.accept()
        )
    })
    .await;
    (
        server,
        client,
        outgoing.unwrap(),
        incoming.unwrap().unwrap(),
    )
}
async fn streams(client: &Connection, server: &Connection) -> (BiStream, BiStream) {
    let local = client.open_bi(None).await.unwrap();
    local.send.write(b"x".to_vec()).await.unwrap();
    let peer = bounded(server.accept_bi(None)).await.unwrap();
    assert_eq!(peer.recv.read(1).await.unwrap(), Some(b"x".to_vec()));
    (local, peer)
}

#[tokio::test]
async fn tunnel_v2_exporter_agrees_only_on_the_same_connection() {
    async fn binding() -> Vec<u8> {
        let (server, client, conn, accepted) = pair(b"openclaw/tunnel/2").await;
        let binding = conn.tls_exporter_binding().unwrap();
        assert_eq!(binding.len(), 32);
        assert!(binding == accepted.tls_exporter_binding().unwrap());
        bounded(client.shutdown()).await;
        bounded(server.shutdown()).await;
        binding
    }
    assert!(binding().await != binding().await);
}

#[tokio::test]
async fn direct_alpn_streams_and_full_range_close_codes() {
    let (server, client, conn, accepted) = pair(ALPN).await;
    assert!(conn.tls_exporter_binding().is_err());
    assert_eq!(conn.remote_id(), server.id());
    assert_eq!(accepted.remote_id(), client.id());
    accepted.set_max_concurrent_bi_streams(64);
    let (local, peer) = streams(&conn, &accepted).await;
    // Reject invalid signed codes before any connection or stream state changes.
    for code in [-1, 1_i64 << 62] {
        assert!(matches!(
            conn.close(code, vec![]),
            Err(IrohError::InvalidArgument { .. })
        ));
        assert!(matches!(
            local.send.reset(code).await,
            Err(IrohError::InvalidArgument { .. })
        ));
        assert!(matches!(
            local.recv.stop(code).await,
            Err(IrohError::InvalidArgument { .. })
        ));
    }
    peer.send.write(b"still readable".to_vec()).await.unwrap();
    assert_eq!(
        bounded(local.recv.read(64)).await.unwrap(),
        Some(b"still readable".to_vec())
    );
    local.send.write(b"tunnel".to_vec()).await.unwrap();
    local.send.finish().await.unwrap();
    assert_eq!(
        bounded(peer.recv.read(64)).await.unwrap(),
        Some(b"tunnel".to_vec())
    );
    assert_eq!(bounded(peer.recv.read(64)).await.unwrap(), None);
    let high = (1_i64 << 62) - 1;
    accepted.close(high, b"display only".to_vec()).unwrap();
    let close = bounded(conn.closed()).await;
    assert_eq!(close.kind, CloseKind::Application);
    assert_eq!(close.code, Some(high));
    assert_eq!(close.reason, "display only");
    bounded(client.shutdown()).await;
    bounded(server.shutdown()).await;
}

#[tokio::test]
async fn received_datagrams_follow_the_peer_and_ignore_local_sends() {
    let (ready, server) = std::sync::mpsc::channel();
    let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
    let (release, released) = std::sync::mpsc::channel::<()>();
    let (frozen, freeze) = tokio::sync::oneshot::channel();
    // The peer's runtime stops being driven without closing anything, like a killed process.
    let peer = std::thread::spawn(move || {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let held = runtime.block_on(async {
            let server = endpoint(1).await;
            ready.send((server.id(), loopback(&server))).unwrap();
            let conn = server.accept().await.unwrap().unwrap();
            stopped.await.unwrap();
            (server, conn)
        });
        frozen.send(()).unwrap();
        released.recv().unwrap();
        runtime.block_on(held.0.shutdown());
    });
    let (id, addrs) = server.recv().unwrap();
    let client = endpoint(2).await;
    let conn = bounded(client.connect(id, ALPN.to_vec(), None, addrs, None))
        .await
        .unwrap();
    // No stream is open: only keep-alive acknowledgements can raise the count.
    tokio::time::sleep(Duration::from_secs(1)).await;
    let idle = conn.received_datagrams();
    bounded(async {
        while conn.received_datagrams() < idle + 2 {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await;
    stop.send(()).unwrap();
    freeze.await.unwrap();
    tokio::time::sleep(Duration::from_millis(200)).await;
    let last = conn.received_datagrams();
    let stream = conn.open_bi(None).await.unwrap();
    stream.send.write(vec![0; 4096]).await.unwrap();
    tokio::time::sleep(Duration::from_secs(3)).await;
    assert_eq!(conn.received_datagrams(), last);
    bounded(client.shutdown()).await;
    release.send(()).unwrap();
    peer.join().unwrap();
}

#[tokio::test]
async fn stop_reset_and_shutdown_interrupt_blocked_operations() {
    let (server, client, conn, accepted) = pair(ALPN).await;
    let (local, peer) = streams(&conn, &accepted).await;
    // Explicitly poll pending I/O once before invoking its interrupt (no timing sleeps).
    let mut read = Box::pin(local.recv.read(64));
    assert!(
        std::future::poll_fn(|cx| std::task::Poll::Ready(read.as_mut().poll(cx)))
            .await
            .is_pending()
    );
    let high = (1_i64 << 62) - 1;
    let (stopped, read) = bounded(async { tokio::join!(local.recv.stop(high), read) }).await;
    stopped.unwrap();
    assert!(matches!(read, Err(IrohError::Cancelled)));
    let stopped = bounded(peer.send.write(vec![0; 64 << 20])).await;
    assert!(matches!(stopped, Err(IrohError::StreamStopped { code }) if code == high));

    let mut write = Box::pin(local.send.write(vec![0; 64 << 20]));
    assert!(
        std::future::poll_fn(|cx| std::task::Poll::Ready(write.as_mut().poll(cx)))
            .await
            .is_pending()
    );
    let (reset, write) = bounded(async { tokio::join!(local.send.reset(high), write) }).await;
    reset.unwrap();
    assert!(matches!(write, Err(IrohError::Cancelled)));
    let reset = bounded(async {
        loop {
            match peer.recv.read(1 << 20).await {
                Ok(Some(_)) => {}
                other => break other,
            }
        }
    })
    .await;
    assert!(matches!(reset, Err(IrohError::StreamReset { code }) if code == high));

    let (local, _peer) = streams(&conn, &accepted).await;
    let watcher = client.watch_home_relay().await;
    assert!(watcher.next().await.unwrap().is_empty());
    let mut read = Box::pin(local.recv.read(64));
    assert!(
        std::future::poll_fn(|cx| std::task::Poll::Ready(read.as_mut().poll(cx)))
            .await
            .is_pending()
    );
    let mut accept = Box::pin(client.accept());
    assert!(
        std::future::poll_fn(|cx| std::task::Poll::Ready(accept.as_mut().poll(cx)))
            .await
            .is_pending()
    );
    // An unused loopback UDP address guarantees a handshake that cannot complete.
    let unused = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
    let mut connect = Box::pin(client.connect(
        endpoint(3).await.id(),
        ALPN.to_vec(),
        None,
        vec![unused.local_addr().unwrap().to_string()],
        None,
    ));
    assert!(
        std::future::poll_fn(|cx| std::task::Poll::Ready(connect.as_mut().poll(cx)))
            .await
            .is_pending()
    );
    bounded(client.shutdown()).await;
    assert!(matches!(
        bounded(read).await,
        Err(IrohError::EndpointClosed)
    ));
    assert!(bounded(accept).await.unwrap().is_none());
    assert!(matches!(
        bounded(connect).await,
        Err(IrohError::EndpointClosed)
    ));
    assert!(bounded(watcher.next()).await.is_none());
    assert!(bounded(watcher.next()).await.is_none());
    bounded(server.shutdown()).await;
}

#[tokio::test]
async fn rejects_invalid_bind_inputs_and_read_bounds() {
    assert!(matches!(
        bind(vec![42; 32], None, vec![], true, 0).await,
        Err(IrohError::InvalidArgument { .. })
    ));
    assert!(bind(vec![42; 31], None, vec![], true, 1000).await.is_err());
    assert!(
        bind(vec![42; 32], Some("not a url".into()), vec![], true, 1000)
            .await
            .is_err()
    );
    let (server, client, conn, accepted) = pair(ALPN).await;
    let (local, _peer) = streams(&conn, &accepted).await;
    assert!(local.recv.read(0).await.is_err());
    assert!(local.recv.read((1 << 20) + 1).await.is_err());
    bounded(client.shutdown()).await;
    bounded(server.shutdown()).await;
}

#[tokio::test]
async fn cancel_token_aborts_one_dial_and_keeps_the_endpoint_usable() {
    let server = endpoint(4).await;
    let client = endpoint(5).await;
    // An unused loopback UDP address guarantees a handshake that cannot complete.
    let unused = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
    let token = CancelToken::new();
    let mut connect = Box::pin(client.connect(
        endpoint(6).await.id(),
        ALPN.to_vec(),
        None,
        vec![unused.local_addr().unwrap().to_string()],
        Some(token.clone()),
    ));
    assert!(
        std::future::poll_fn(|cx| std::task::Poll::Ready(connect.as_mut().poll(cx)))
            .await
            .is_pending()
    );
    token.cancel();
    token.cancel();
    assert!(matches!(bounded(connect).await, Err(IrohError::Cancelled)));
    // An already-cancelled token fails a new dial immediately.
    assert!(matches!(
        bounded(client.connect(
            server.id(),
            ALPN.to_vec(),
            None,
            loopback(&server),
            Some(token)
        ))
        .await,
        Err(IrohError::Cancelled)
    ));
    let (outgoing, incoming) = bounded(async {
        tokio::join!(
            client.connect(
                server.id(),
                ALPN.to_vec(),
                None,
                loopback(&server),
                Some(CancelToken::new())
            ),
            server.accept()
        )
    })
    .await;
    assert_eq!(outgoing.unwrap().remote_id(), server.id());
    assert!(incoming.unwrap().is_some());
    bounded(client.shutdown()).await;
    bounded(server.shutdown()).await;
}

#[tokio::test]
async fn cancel_token_abandons_one_stream_wait_and_keeps_the_connection() {
    let (server, client, conn, accepted) = pair(ALPN).await;
    // Nothing is opened toward the client yet, so this accept waits.
    let token = CancelToken::new();
    let mut accept = Box::pin(conn.accept_bi(Some(token.clone())));
    assert!(
        std::future::poll_fn(|cx| std::task::Poll::Ready(accept.as_mut().poll(cx)))
            .await
            .is_pending()
    );
    token.cancel();
    assert!(matches!(bounded(accept).await, Err(IrohError::Cancelled)));

    // Use up the peer's stream credit (the bind default is 64), so the next open waits.
    let mut held = Vec::new();
    for _ in 0..64 {
        held.push(bounded(conn.open_bi(None)).await.unwrap());
    }
    let token = CancelToken::new();
    let mut open = Box::pin(conn.open_bi(Some(token.clone())));
    assert!(
        std::future::poll_fn(|cx| std::task::Poll::Ready(open.as_mut().poll(cx)))
            .await
            .is_pending()
    );
    token.cancel();
    assert!(matches!(bounded(open).await, Err(IrohError::Cancelled)));

    // The connection is still healthy in both directions.
    held[0].send.write(b"after cancel".to_vec()).await.unwrap();
    let peer = bounded(accepted.accept_bi(None)).await.unwrap();
    assert_eq!(
        bounded(peer.recv.read(64)).await.unwrap(),
        Some(b"after cancel".to_vec())
    );
    let reverse = bounded(accepted.open_bi(None)).await.unwrap();
    reverse.send.write(b"reverse".to_vec()).await.unwrap();
    let local = bounded(conn.accept_bi(None)).await.unwrap();
    assert_eq!(
        bounded(local.recv.read(64)).await.unwrap(),
        Some(b"reverse".to_vec())
    );
    bounded(client.shutdown()).await;
    bounded(server.shutdown()).await;
}
