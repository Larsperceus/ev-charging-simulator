//! The client side of WebSocket (RFC 6455), for very many connections with small messages.
//! Buffers are shared per thread, so a quiet connection needs almost no memory.

use std::{cell::RefCell, future::poll_fn, io, pin::Pin, task::{ready, Context, Poll}};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};

const SCRATCH: usize = 64 * 1024;
const MAX_MESSAGE: usize = 16 * 1024 * 1024;
const MAX_RESPONSE: usize = 16 * 1024;
/// Room for the largest header, which depends on a length that is only known afterwards.
const HEADER: usize = 14;

const CONTINUATION: u8 = 0;
const TEXT: u8 = 1;
const BINARY: u8 = 2;
const CLOSE: u8 = 8;
const PING: u8 = 9;
const PONG: u8 = 10;

thread_local! {
    static INPUT: RefCell<Vec<u8>> = RefCell::new(vec![0; SCRATCH]);
    static OUTPUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

pub struct WebSocket<S> {
    stream: S,
    /// Received, but not a complete frame yet.
    partial: Vec<u8>,
    /// The start of a message that is spread over several frames.
    fragments: Option<Vec<u8>>,
    /// What the network did not accept yet, and answers to pings.
    unsent: Vec<u8>,
    /// `partial` may hold complete frames, received together with the handshake.
    unread: bool,
}

fn invalid(problem: &str) -> io::Error { io::Error::new(io::ErrorKind::InvalidData, problem) }

fn accept_key(key: &str) -> String {
    let hash = sha1_smol::Sha1::from(format!("{key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11")).digest().bytes();
    data_encoding::BASE64.encode(&hash)
}

fn check_response(head: &str, key: &str) -> Result<(), String> {
    let mut lines = head.split("\r\n");
    let status = lines.next().and_then(|line| line.split(' ').nth(1)).unwrap_or_default();
    if status != "101" { return Err(format!("the CSMS answered with HTTP {status}")); }
    let header = |name: &str| head.split("\r\n").skip(1).filter_map(|line| line.split_once(':'))
        .find(|(found, _)| found.eq_ignore_ascii_case(name)).map(|(_, value)| value.trim());
    if header("Sec-WebSocket-Accept") != Some(&accept_key(key)) { return Err("the CSMS sent an invalid WebSocket handshake".into()); }
    if header("Sec-WebSocket-Protocol") != Some("ocpp1.6") { return Err("the CSMS did not accept the protocol ocpp1.6".into()); }
    Ok(())
}

/// Puts a complete frame in `out`, whose payload starts at HEADER, and returns where the frame starts.
fn enclose(out: &mut [u8], kind: u8) -> usize {
    let length = out.len() - HEADER;
    let mask = fastrand::u32(..).to_ne_bytes();
    let (start, second) = match length {
        0..=125 => (HEADER - 6, length as u8),
        126..=65_535 => (HEADER - 8, 126),
        _ => (HEADER - 14, 127),
    };
    out[start] = 0x80 | kind;
    out[start + 1] = 0x80 | second;
    match second {
        126 => out[start + 2..start + 4].copy_from_slice(&(length as u16).to_be_bytes()),
        127 => out[start + 2..start + 10].copy_from_slice(&(length as u64).to_be_bytes()),
        _ => {}
    }
    out[HEADER - 4..HEADER].copy_from_slice(&mask);
    for chunk in out[HEADER..].chunks_mut(4) { for (byte, key) in chunk.iter_mut().zip(mask) { *byte ^= key; } }
    start
}

struct Frame { last: bool, kind: u8, start: usize, end: usize }

/// The first frame in `data`, or None when it is not complete.
fn frame(data: &[u8]) -> io::Result<Option<Frame>> {
    let [first, second, ..] = *data else { return Ok(None) };
    if first & 0x70 != 0 { return Err(invalid("the CSMS uses a WebSocket extension that was not agreed")); }
    if second & 0x80 != 0 { return Err(invalid("the CSMS sent a masked WebSocket frame")); }
    let (length, start) = match second {
        126 => match data.get(2..4) { Some(b) => (u64::from(u16::from_be_bytes([b[0], b[1]])), 4), None => return Ok(None) },
        127 => match data.get(2..10) { Some(b) => (u64::from_be_bytes(b.try_into().unwrap()), 10), None => return Ok(None) },
        length => (u64::from(length), 2),
    };
    if length > MAX_MESSAGE as u64 { return Err(invalid("the CSMS sent a message of more than 16 MB")); }
    let end = start + length as usize;
    Ok((data.len() >= end).then_some(Frame { last: first & 0x80 != 0, kind: first & 0x0f, start, end }))
}

impl<S: AsyncRead + AsyncWrite + Unpin> WebSocket<S> {
    /// `headers` are extra lines for the request, each with \r\n at the end.
    pub async fn connect(mut stream: S, host: &str, path: &str, headers: &str) -> Result<Self, String> {
        let key = data_encoding::BASE64.encode(&fastrand::u128(..).to_ne_bytes());
        let request = format!("GET {path} HTTP/1.1\r\nHost: {host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\
            Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Protocol: ocpp1.6\r\n{headers}\r\n");
        stream.write_all(request.as_bytes()).await.map_err(|e| e.to_string())?;
        stream.flush().await.map_err(|e| e.to_string())?;
        let mut response = Vec::with_capacity(512);
        let end = loop {
            if stream.read_buf(&mut response).await.map_err(|e| e.to_string())? == 0 { return Err("closed by the CSMS during the handshake".into()); }
            if let Some(end) = response.windows(4).position(|window| window == b"\r\n\r\n") { break end; }
            if response.len() > MAX_RESPONSE { return Err("the CSMS sent an invalid WebSocket handshake".into()); }
        };
        check_response(&String::from_utf8_lossy(&response[..end]), &key)?;
        let partial = response[end + 4..].to_vec();
        Ok(Self { stream, unread: !partial.is_empty(), partial, fragments: None, unsent: Vec::new() })
    }

    /// Sends what `write` adds to the buffer as one text message.
    pub async fn send(&mut self, write: impl FnOnce(&mut Vec<u8>)) -> io::Result<()> {
        self.queue(TEXT, write);
        self.flush().await
    }

    /// Only a message that the network does not accept at once is copied.
    fn queue(&mut self, kind: u8, write: impl FnOnce(&mut Vec<u8>)) {
        OUTPUT.with_borrow_mut(|out| {
            out.clear();
            out.resize(HEADER, 0);
            write(out);
            let start = enclose(out, kind);
            let mut rest = &out[start..];
            if self.unsent.is_empty() {
                // Without a waker: flush() registers one if anything is left
                let mut cx = Context::from_waker(std::task::Waker::noop());
                if let Poll::Ready(Ok(sent)) = Pin::new(&mut self.stream).poll_write(&mut cx, rest) { rest = &rest[sent..]; }
            }
            self.unsent.extend_from_slice(rest);
        });
    }

    async fn flush(&mut self) -> io::Result<()> {
        if !self.unsent.is_empty() { poll_fn(|cx| self.poll_unsent(cx)).await?; }
        self.stream.flush().await
    }

    fn poll_unsent(&mut self, cx: &mut Context) -> Poll<io::Result<()>> {
        while !self.unsent.is_empty() {
            let sent = ready!(Pin::new(&mut self.stream).poll_write(cx, &self.unsent))?;
            if sent == 0 { return Poll::Ready(Err(io::ErrorKind::WriteZero.into())); }
            self.unsent.drain(..sent);
        }
        self.unsent = Vec::new();
        Poll::Ready(Ok(()))
    }

    /// Waits for data, and gives every complete message in it to `on_text`. May be cancelled without losing anything.
    pub async fn receive(&mut self, mut on_text: impl FnMut(&str)) -> io::Result<()> {
        poll_fn(|cx| self.poll_receive(cx, &mut on_text)).await?;
        if self.unsent.is_empty() { Ok(()) } else { self.flush().await }
    }

    fn poll_receive(&mut self, cx: &mut Context, on_text: &mut impl FnMut(&str)) -> Poll<io::Result<()>> {
        if self.unread {
            self.unread = false;
            return Poll::Ready(self.take_partial(on_text));
        }
        INPUT.with_borrow_mut(|input| {
            let mut buffer = ReadBuf::new(input);
            ready!(Pin::new(&mut self.stream).poll_read(cx, &mut buffer))?;
            let data = buffer.filled();
            if data.is_empty() { return Poll::Ready(Err(io::Error::new(io::ErrorKind::UnexpectedEof, "closed by the CSMS"))); }
            if self.partial.is_empty() {
                let used = self.frames(data, on_text)?;
                self.partial.extend_from_slice(&data[used..]);
            } else {
                self.partial.extend_from_slice(data);
                self.take_partial(on_text)?;
            }
            Poll::Ready(Ok(()))
        })
    }

    fn take_partial(&mut self, on_text: &mut impl FnMut(&str)) -> io::Result<()> {
        let mut data = std::mem::take(&mut self.partial);
        let used = self.frames(&data, on_text)?;
        if used < data.len() {
            data.drain(..used);
            self.partial = data;
        }
        Ok(())
    }

    /// Handles all complete frames and returns how many bytes that were.
    fn frames(&mut self, data: &[u8], on_text: &mut impl FnMut(&str)) -> io::Result<usize> {
        let mut used = 0;
        while let Some(Frame { last, kind, start, end }) = frame(&data[used..])? {
            let payload = &data[used + start..used + end];
            used += end;
            let mut complete = |message: &[u8]| -> io::Result<()> {
                on_text(std::str::from_utf8(message).map_err(|_| invalid("the CSMS sent text that is not UTF-8"))?);
                Ok(())
            };
            match (kind, &mut self.fragments) {
                (TEXT | BINARY, None) if last => complete(payload)?,
                (TEXT | BINARY, None) => self.fragments = Some(payload.to_vec()),
                (CONTINUATION, Some(fragments)) => {
                    if fragments.len() + payload.len() > MAX_MESSAGE { return Err(invalid("the CSMS sent a message of more than 16 MB")); }
                    fragments.extend_from_slice(payload);
                    if last { complete(&self.fragments.take().unwrap_or_default())?; }
                }
                (PING, _) => self.queue(PONG, |out| out.extend_from_slice(payload)),
                (PONG, _) => {}
                (CLOSE, _) => {
                    self.queue(CLOSE, |out| out.extend_from_slice(&payload[..payload.len().min(2)]));
                    return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "closed by the CSMS"));
                }
                _ => return Err(invalid("the CSMS sent an invalid WebSocket frame")),
            }
        }
        Ok(used)
    }

    /// Says goodbye, and waits until the CSMS does as well.
    pub fn stream(&self) -> &S { &self.stream }

    pub async fn close(mut self) {
        self.queue(CLOSE, |out| out.extend_from_slice(&1000u16.to_be_bytes()));
        if self.flush().await.is_err() { return; }
        while self.receive(|_| {}).await.is_ok() {}
        let _ = self.stream.shutdown().await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{duplex, DuplexStream};

    fn pair() -> (WebSocket<DuplexStream>, DuplexStream) {
        let (ours, theirs) = duplex(1 << 20);
        (WebSocket { stream: ours, partial: Vec::new(), fragments: None, unsent: Vec::new(), unread: false }, theirs)
    }

    fn from_server(first: u8, payload: &[u8]) -> Vec<u8> {
        let mut frame = vec![first];
        match payload.len() {
            n @ 0..=125 => frame.push(n as u8),
            n @ 126..=65_535 => { frame.push(126); frame.extend((n as u16).to_be_bytes()); }
            n => { frame.push(127); frame.extend((n as u64).to_be_bytes()); }
        }
        frame.extend(payload);
        frame
    }

    async fn messages(socket: &mut WebSocket<DuplexStream>, count: usize) -> Vec<String> {
        let mut found = Vec::new();
        while found.len() < count { socket.receive(|text| found.push(text.to_string())).await.unwrap(); }
        found
    }

    #[test]
    fn computes_the_key_of_the_rfc() { assert_eq!(accept_key("dGhlIHNhbXBsZSBub25jZQ=="), "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="); }

    #[tokio::test]
    async fn reads_frames_however_they_arrive() {
        let long = "x".repeat(300);
        let huge = "y".repeat(200_000);
        let mut data = from_server(0x81, b"one");
        data.extend(from_server(0x01, b"tw"));
        data.extend(from_server(0x89, b"ping in between"));
        data.extend(from_server(0x80, b"o"));
        data.extend(from_server(0x81, long.as_bytes()));
        for step in [1, 2, 7, data.len()] {
            let (mut socket, mut server) = pair();
            let sending = async { for part in data.chunks(step) { server.write_all(part).await.unwrap(); tokio::task::yield_now().await; } };
            let (found, ()) = tokio::join!(messages(&mut socket, 3), sending);
            assert_eq!(found, ["one", "two", &long], "in parts of {step}");
            assert!(socket.partial.is_empty());
        }
        let (mut socket, mut server) = pair();
        server.write_all(&from_server(0x81, huge.as_bytes())).await.unwrap();
        assert_eq!(messages(&mut socket, 1).await, [huge]);
    }

    #[tokio::test]
    async fn sends_masked_frames_of_every_size() {
        for length in [0usize, 125, 126, 65_535, 65_536, 300_000] {
            let (mut socket, mut server) = pair();
            let text: Vec<u8> = (0..length).map(|i| b'a' + (i % 26) as u8).collect();
            socket.send(|out| out.extend_from_slice(&text)).await.unwrap();
            let mut head = [0; 2];
            server.read_exact(&mut head).await.unwrap();
            assert_eq!((head[0], head[1] & 0x80), (0x81, 0x80));
            let size = match head[1] & 0x7f {
                126 => server.read_u16().await.unwrap().into(),
                127 => server.read_u64().await.unwrap(),
                size => size.into(),
            } as usize;
            let mut mask = [0; 4];
            server.read_exact(&mut mask).await.unwrap();
            let mut payload = vec![0; size];
            server.read_exact(&mut payload).await.unwrap();
            for (i, byte) in payload.iter_mut().enumerate() { *byte ^= mask[i % 4]; }
            assert!(payload == text, "{length} bytes");
        }
    }

    #[tokio::test]
    async fn sends_everything_when_the_network_is_slow() {
        let (ours, mut theirs) = duplex(10);
        let mut socket = WebSocket { stream: ours, partial: Vec::new(), fragments: None, unsent: Vec::new(), unread: false };
        let reading = async { let mut all = vec![0; 1008]; theirs.read_exact(&mut all).await.unwrap(); all };
        let (sent, all) = tokio::join!(socket.send(|out| out.extend_from_slice(&[b'z'; 1000])), reading);
        sent.unwrap();
        assert!(all[8..].iter().enumerate().all(|(i, byte)| byte ^ all[4 + i % 4] == b'z'));
    }

    #[tokio::test]
    async fn answers_a_ping_and_refuses_nonsense() {
        let (mut socket, mut server) = pair();
        server.write_all(&from_server(0x89, b"hi")).await.unwrap();
        socket.receive(|_| {}).await.unwrap();
        let mut pong = [0; 8];
        server.read_exact(&mut pong).await.unwrap();
        assert_eq!((pong[0], pong[1], pong[6] ^ pong[2], pong[7] ^ pong[3]), (0x8a, 0x82, b'h', b'i'));
        for bad in [from_server(0x80, b"x"), from_server(0xc1, b"x"), from_server(0x81, &[0xff]), from_server(0x88, b""), vec![0x81, 127, 1, 0, 0, 0, 0, 0, 0, 0]] {
            let (mut socket, mut server) = pair();
            server.write_all(&bad).await.unwrap();
            assert!(socket.receive(|_| {}).await.is_err(), "{bad:?}");
        }
    }

    #[test]
    fn checks_the_handshake() {
        let key = "dGhlIHNhbXBsZSBub25jZQ==";
        let good = "HTTP/1.1 101 Switching Protocols\r\nsec-websocket-accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\nSec-WebSocket-Protocol: ocpp1.6";
        assert_eq!(check_response(good, key), Ok(()));
        for (bad, problem) in [
            ("HTTP/1.1 401 Unauthorized".to_string(), "HTTP 401"), (good.replace("s3p", "abc"), "invalid"), (good.replace("ocpp1.6", "ocpp2.0"), "protocol"),
        ] { assert!(check_response(&bad, key).unwrap_err().contains(problem)); }
    }
}
