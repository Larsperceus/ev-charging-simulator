//! Finding the CSMS and opening a connection to it.

use crate::{config::ChargerConfig, websocket::WebSocket};
use std::{fmt::Write, io, net::{IpAddr, SocketAddr}, pin::Pin, task::{Context, Poll}, time::Duration};
use tokio::{io::{AsyncRead, AsyncWrite, ReadBuf}, net::{TcpSocket, TcpStream}};

pub type Socket = WebSocket<Stream>;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(30);

pub enum Stream {
    Plain(TcpStream),
    #[cfg(feature = "tls")]
    Secure(Box<tokio_rustls::client::TlsStream<TcpStream>>),
}

/// Calls the same function on whichever stream it is.
macro_rules! on_stream {
    ($self:ident, $stream:ident => $call:expr) => {
        match $self.get_mut() {
            Stream::Plain($stream) => { let $stream = Pin::new($stream); $call }
            #[cfg(feature = "tls")]
            Stream::Secure($stream) => { let $stream = Pin::new($stream.as_mut()); $call }
        }
    };
}

impl AsyncRead for Stream {
    fn poll_read(self: Pin<&mut Self>, cx: &mut Context, buffer: &mut ReadBuf) -> Poll<io::Result<()>> { on_stream!(self, s => s.poll_read(cx, buffer)) }
}
impl AsyncWrite for Stream {
    fn poll_write(self: Pin<&mut Self>, cx: &mut Context, data: &[u8]) -> Poll<io::Result<usize>> { on_stream!(self, s => s.poll_write(cx, data)) }
    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context) -> Poll<io::Result<()>> { on_stream!(self, s => s.poll_flush(cx)) }
    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context) -> Poll<io::Result<()>> { on_stream!(self, s => s.poll_shutdown(cx)) }
}

/// Cuts the connection without a goodbye. Its port can be used again at once, which many chargers coming back need.
pub fn cut(socket: Socket) {
    let _ = match socket.stream() {
        Stream::Plain(stream) => stream.set_zero_linger(),
        #[cfg(feature = "tls")]
        Stream::Secure(stream) => stream.get_ref().0.set_zero_linger(),
    };
}

/// A CSMS, looked up once instead of once per charger.
pub struct Target {
    secure: bool,
    /// With the port, as in the URL.
    host: String,
    name: String,
    path: String,
    addresses: Vec<SocketAddr>,
}

fn parse(url: &str) -> Result<(Target, u16), String> {
    let invalid = || format!("Invalid csmsUrl \"{url}\". Use for example \"ws://localhost:9000/ocpp1.6\"");
    let (secure, rest) = match url.split_once("://") {
        Some(("ws", rest)) => (false, rest),
        Some(("wss", rest)) => (true, rest),
        _ => return Err(format!("csmsUrl must start with ws:// or wss://, not \"{url}\"")),
    };
    if rest.contains('@') { return Err("Put the username and password in auth, not in csmsUrl".into()); }
    if rest.contains(|c: char| c.is_whitespace() || c.is_control()) { return Err(invalid()); }
    let (host, path) = rest.split_at(rest.find('/').unwrap_or(rest.len()));
    // The colons in an IPv6 address such as [::1] are not the port
    let (name, port) = match host.rsplit_once(':') {
        Some((name, port)) if !port.ends_with(']') => (name, port.parse().map_err(|_| invalid())?),
        _ => (host, if secure { 443 } else { 80 }),
    };
    let name = name.trim_matches(['[', ']']).to_string();
    if name.is_empty() { return Err(invalid()); }
    Ok((Target { secure, host: host.into(), name, path: path.trim_end_matches('/').into(), addresses: Vec::new() }, port))
}

pub async fn resolve(url: &str) -> Result<Target, String> {
    let (mut target, port) = parse(url)?;
    if target.secure && cfg!(not(feature = "tls")) { return Err("This build has no support for wss://".into()); }
    target.addresses = tokio::net::lookup_host((target.name.as_str(), port)).await
        .map_err(|e| format!("Cannot find {}: {e}", target.name))?.collect();
    Ok(target)
}

#[cfg(feature = "tls")]
pub type Tls = tokio_rustls::TlsConnector;
#[cfg(not(feature = "tls"))]
pub type Tls = ();

#[cfg(feature = "tls")]
pub fn tls() -> Result<Tls, String> {
    let mut roots = rustls::RootCertStore::empty();
    roots.add_parsable_certificates(rustls_native_certs::load_native_certs().certs);
    // The alternative for ring needs more tools to build, especially for a Raspberry Pi
    #[allow(deprecated)]
    let provider = std::sync::Arc::new(rustls::crypto::ring::default_provider());
    let config = rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions().map_err(|e| e.to_string())?
        .with_root_certificates(roots).with_no_client_auth();
    Ok(std::sync::Arc::new(config).into())
}
#[cfg(not(feature = "tls"))]
pub fn tls() -> Result<Tls, String> { Ok(()) }

#[cfg(feature = "tls")]
async fn secure(stream: TcpStream, target: &Target, tls: &Tls) -> Result<Stream, String> {
    let name = rustls::pki_types::ServerName::try_from(target.name.clone()).map_err(|e| e.to_string())?;
    let stream = tls.connect(name, stream).await.map_err(|e| describe(&e))?;
    Ok(Stream::Secure(Box::new(stream)))
}
#[cfg(not(feature = "tls"))]
async fn secure(_: TcpStream, _: &Target, (): &Tls) -> Result<Stream, String> { Err("This build has no support for wss://".into()) }

async fn tcp(addresses: &[SocketAddr], local: Option<IpAddr>) -> io::Result<TcpStream> {
    let mut last = io::Error::new(io::ErrorKind::AddrNotAvailable, "the CSMS has no address of the same kind as localAddresses");
    for address in addresses.iter().filter(|a| local.is_none_or(|l| l.is_ipv4() == a.is_ipv4())) {
        let attempt = async {
            let socket = if address.is_ipv4() { TcpSocket::new_v4()? } else { TcpSocket::new_v6()? };
            if let Some(local) = local {
                choose_port_when_connecting(&socket)?;
                socket.bind((local, 0).into())?;
            }
            socket.connect(*address).await
        };
        match attempt.await {
            Ok(stream) => { stream.set_nodelay(true)?; return Ok(stream); }
            Err(error) => last = error,
        }
    }
    Err(last)
}

/// Otherwise bind() picks a port without knowing the destination, and runs out much sooner.
#[cfg(target_os = "linux")]
fn choose_port_when_connecting(socket: &TcpSocket) -> io::Result<()> {
    use std::os::fd::AsRawFd;
    let on: libc::c_int = 1;
    // SAFETY: the descriptor is open, and the pointer and size describe `on`
    let result = unsafe {
        libc::setsockopt(socket.as_raw_fd(), libc::IPPROTO_IP, libc::IP_BIND_ADDRESS_NO_PORT,
            (&raw const on).cast(), size_of_val(&on) as libc::socklen_t)
    };
    if result == 0 { Ok(()) } else { Err(io::Error::last_os_error()) }
}
#[cfg(not(target_os = "linux"))]
fn choose_port_when_connecting(_: &TcpSocket) -> io::Result<()> { Ok(()) }

fn describe(error: &io::Error) -> String {
    match error.kind() {
        io::ErrorKind::AddrNotAvailable | io::ErrorKind::AddrInUse =>
            format!("no free network port on this computer, see localAddresses ({error})"),
        _ => error.to_string(),
    }
}

pub async fn open(charger: &ChargerConfig, target: &Target, local: Option<IpAddr>, tls: &Tls) -> Result<Socket, String> {
    let mut path = format!("{}/", target.path);
    for byte in charger.id.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b':' | b'@' | b'*' | b'+' | b'=' => path.push(byte.into()),
            _ => { let _ = write!(path, "%{byte:02X}"); }
        }
    }
    let authorization = charger.auth.as_ref().map(|auth| {
        let credentials = format!("{}:{}", auth.username.as_deref().unwrap_or(&charger.id), auth.password);
        format!("Authorization: Basic {}\r\n", data_encoding::BASE64.encode(credentials.as_bytes()))
    }).unwrap_or_default();
    let connect = async {
        let stream = tcp(&target.addresses, local).await.map_err(|e| describe(&e))?;
        let stream = if target.secure { secure(stream, target, tls).await? } else { Stream::Plain(stream) };
        WebSocket::connect(stream, &target.host, &path, &authorization).await
    };
    tokio::time::timeout(CONNECT_TIMEOUT, connect).await.map_err(|_| "no connection within 30 s".to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_urls() {
        for (url, name, port, path) in [
            ("ws://csms:9000/ocpp1.6/", "csms", 9000, "/ocpp1.6"), ("wss://csms.example", "csms.example", 443, ""),
            ("ws://[::1]:90/a/b", "::1", 90, "/a/b"), ("ws://[::1]", "::1", 80, ""),
        ] {
            let (target, found) = parse(url).unwrap();
            assert_eq!((target.name.as_str(), found, target.path.as_str()), (name, port, path));
        }
        for url in ["http://csms", "csms:9000", "ws://", "ws://csms:x", "ws://a b", "ws://user:secret@csms", "ws://csms/a\r\nX: y"] { assert!(parse(url).is_err(), "{url}"); }
    }
}
