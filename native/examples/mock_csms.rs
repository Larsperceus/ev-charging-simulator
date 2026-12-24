//! A CSMS that accepts everything, to try the load generator without a real one:
//! cargo run --release --example mock_csms -- [address] [delay in ms]

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::{sync::{atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering::Relaxed}, Arc, Mutex}, time::Duration};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::tungstenite::{
    handshake::server::{ErrorResponse, Request, Response}, http::HeaderValue, protocol::WebSocketConfig, Message,
};

#[derive(Default, Clone)]
pub struct Options {
    pub delay_ms: u64,
    /// Drops the first connection that gets this far, after this many messages.
    pub drop_after: Option<usize>,
    pub refuse_cards: bool,
    /// Remembers all messages.
    pub record: bool,
}

type Call = (String, String, Value);

pub struct Csms { options: Options, dropped: AtomicBool, transactions: AtomicI64, connected: AtomicU64, messages: AtomicU64, calls: Mutex<Vec<Call>> }

impl Csms {
    pub fn new(options: Options) -> Self {
        Self { options, dropped: AtomicBool::new(false), transactions: AtomicI64::new(0), connected: AtomicU64::new(0), messages: AtomicU64::new(0), calls: Mutex::default() }
    }
    pub fn calls(&self) -> Vec<Call> { self.calls.lock().unwrap().clone() }
    pub fn of(&self, action: &str) -> Vec<(String, Value)> {
        self.calls().into_iter().filter(|call| call.1 == action).map(|(id, _, payload)| (id, payload)).collect()
    }

    pub async fn serve(self: Arc<Self>, listener: TcpListener) {
        loop {
            match listener.accept().await {
                Ok((stream, _)) => { tokio::spawn(self.clone().connection(stream)); }
                Err(error) => { eprintln!("accept: {error}"); tokio::time::sleep(Duration::from_millis(100)).await; }
            }
        }
    }

    async fn connection(self: Arc<Self>, stream: TcpStream) {
        let _ = stream.set_nodelay(true);
        let mut id = String::new();
        #[allow(clippy::result_large_err)]
        let accept = |request: &Request, mut response: Response| -> Result<Response, ErrorResponse> {
            id = request.uri().path().rsplit('/').next().unwrap_or_default().to_string();
            response.headers_mut().insert("Sec-WebSocket-Protocol", HeaderValue::from_static("ocpp1.6"));
            Ok(response)
        };
        let small = WebSocketConfig::default().read_buffer_size(1024).write_buffer_size(0);
        let Ok(mut socket) = Box::pin(tokio_tungstenite::accept_hdr_async_with_config(stream, accept, Some(small))).await else { return };
        self.connected.fetch_add(1, Relaxed);
        let mut count = 0;
        while let Some(Ok(message)) = socket.next().await {
            let Message::Text(text) = message else { continue };
            let Ok((2, message_id, action, payload)) = serde_json::from_str::<(u8, String, String, Value)>(&text) else { continue };
            self.messages.fetch_add(1, Relaxed);
            count += 1;
            let answer = self.answer(&action);
            if self.options.record { self.calls.lock().unwrap().push((id.clone(), action, payload)); }
            if self.options.drop_after.is_some_and(|limit| count > limit) && !self.dropped.swap(true, Relaxed) { break; }
            if self.options.delay_ms > 0 { tokio::time::sleep(Duration::from_millis(self.options.delay_ms)).await; }
            if socket.send(Message::text(json!([3, message_id, answer]).to_string())).await.is_err() { break; }
        }
        self.connected.fetch_sub(1, Relaxed);
    }

    fn answer(&self, action: &str) -> Value {
        let time = || humantime::format_rfc3339_millis(std::time::SystemTime::now()).to_string();
        let card = json!({ "status": if self.options.refuse_cards { "Invalid" } else { "Accepted" } });
        match action {
            "BootNotification" => json!({ "status": "Accepted", "currentTime": time(), "interval": 300 }),
            "Heartbeat" => json!({ "currentTime": time() }),
            "Authorize" => json!({ "idTagInfo": card }),
            "StartTransaction" => json!({ "idTagInfo": card, "transactionId": self.transactions.fetch_add(1, Relaxed) + 1 }),
            _ => json!({}),
        }
    }
}

#[tokio::main]
async fn main() {
    let mut args = std::env::args().skip(1);
    let address = args.next().unwrap_or("127.0.0.1:9000".into());
    let delay_ms = args.next().map_or(0, |ms| ms.parse().expect("the delay is a number of ms"));
    let csms = Arc::new(Csms::new(Options { delay_ms, ..Default::default() }));
    println!("Mock CSMS on ws://{address}");
    tokio::spawn({
        let csms = csms.clone();
        async move {
            loop {
                tokio::time::sleep(Duration::from_secs(5)).await;
                println!("{} connected, {} messages", csms.connected.load(Relaxed), csms.messages.load(Relaxed));
            }
        }
    });
    let listener = TcpListener::bind(&address).await.expect("cannot listen");
    csms.serve(listener).await;
}
