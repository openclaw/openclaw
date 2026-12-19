use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::net::SocketAddr;
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::{accept_async, tungstenite::Message, WebSocketStream};

pub(super) type TestSocket = WebSocketStream<TcpStream>;

pub(super) async fn loopback_listener() -> (TcpListener, SocketAddr) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    (listener, address)
}

pub(super) async fn challenge_node(
    listener: &TcpListener,
    nonce: &str,
    timestamp: u64,
) -> TestSocket {
    let (tcp, _) = listener.accept().await.unwrap();
    let mut socket = accept_async(tcp).await.unwrap();
    send_json(
        &mut socket,
        json!({
            "type":"event", "event":"connect.challenge",
            "payload":{"nonce":nonce,"ts":timestamp}
        }),
    )
    .await;
    socket
}

pub(super) async fn accept_node_connect(
    listener: &TcpListener,
    nonce: &str,
    timestamp: u64,
) -> (TestSocket, Value) {
    let mut socket = challenge_node(listener, nonce, timestamp).await;
    let connect = receive_json(&mut socket).await;
    (socket, connect)
}

pub(super) async fn send_json(socket: &mut TestSocket, value: Value) {
    socket
        .send(Message::Text(value.to_string().into()))
        .await
        .unwrap();
}

pub(super) async fn receive_json(socket: &mut TestSocket) -> Value {
    let message = socket.next().await.unwrap().unwrap();
    serde_json::from_str(message.into_text().unwrap().as_str()).unwrap()
}
