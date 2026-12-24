//! Opening a WebSocket to the CSMS, with as little memory per connection as possible.

use crate::config::ChargerConfig;
use std::{io, net::{IpAddr, SocketAddr}, time::Duration};
use tokio::net::{TcpSocket, TcpStream};
use tokio_tungstenite::{
    client_async_with_config,
    tungstenite::{client::IntoClientRequest, http::{HeaderValue, Uri}, protocol::WebSocketConfig, Error},
    Connector, MaybeTlsStream, WebSocketStream,
};

pub type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(30);

/// Buffers of tungstenite are 128 KiB by default: far too much for 100,000 connections.
pub fn small_buffers() -> WebSocketConfig {
    WebSocketConfig::default().read_buffer_size(1024).write_buffer_size(0)
}

/// Looks a CSMS up once, instead of once per charger.
pub async fn resolve(url: &str) -> Result<Vec<SocketAddr>, String> {
    let uri: Uri = url.parse().map_err(|e| format!("Invalid csmsUrl \"{url}\": {e}"))?;
    let port = match uri.scheme_str() {
        Some("ws") => 80,
        Some("wss") if cfg!(feature = "tls") => 443,
        Some("wss") => return Err("This build has no support for wss://".into()),
        _ => return Err(format!("csmsUrl must start with ws:// or wss://, not \"{url}\"")),
    };
    let host = uri.host().unwrap_or_default().trim_matches(['[', ']']);
    let found = tokio::net::lookup_host((host, uri.port_u16().unwrap_or(port))).await
        .map_err(|e| format!("Cannot find {host}: {e}"))?;
    Ok(found.collect())
}

#[cfg(feature = "tls")]
pub fn tls() -> Result<Connector, String> {
    let mut roots = rustls::RootCertStore::empty();
    roots.add_parsable_certificates(rustls_native_certs::load_native_certs().certs);
    // The alternative for ring needs more tools to build, especially for a Raspberry Pi
    #[allow(deprecated)]
    let provider = std::sync::Arc::new(rustls::crypto::ring::default_provider());
    let config = rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions().map_err(|e| e.to_string())?
        .with_root_certificates(roots).with_no_client_auth();
    Ok(Connector::Rustls(config.into()))
}
#[cfg(not(feature = "tls"))]
pub fn tls() -> Result<Connector, String> { Ok(Connector::Plain) }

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

fn describe_handshake(error: Error) -> String {
    match error {
        Error::Http(response) => format!("the CSMS answered with HTTP {}", response.status().as_u16()),
        Error::Io(error) => describe(&error),
        error => error.to_string(),
    }
}

/// `tls` is only used for wss://.
#[cfg_attr(not(feature = "tls"), allow(unused_variables))]
pub async fn open(charger: &ChargerConfig, base: &str, addresses: &[SocketAddr], local: Option<IpAddr>, tls: &Connector) -> Result<Socket, String> {
    let id: String = charger.id.bytes().map(|b| match b {
        b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b':' | b'@' | b'*' | b'+' | b'=' => (b as char).to_string(),
        _ => format!("%{b:02X}"),
    }).collect();
    let mut request = format!("{}/{id}", base.trim_end_matches('/')).into_client_request().map_err(|e| e.to_string())?;
    let headers = request.headers_mut();
    headers.insert("Sec-WebSocket-Protocol", HeaderValue::from_static("ocpp1.6"));
    if let Some(auth) = &charger.auth {
        let credentials = format!("{}:{}", auth.username.as_deref().unwrap_or(&charger.id), auth.password);
        let value = format!("Basic {}", data_encoding::BASE64.encode(credentials.as_bytes()));
        headers.insert("Authorization", value.parse().map_err(|_| "invalid credentials")?);
    }
    let connect = async {
        let stream = tcp(addresses, local).await.map_err(|e| describe(&e))?;
        #[cfg(feature = "tls")]
        if base.starts_with("wss:") {
            return tokio_tungstenite::client_async_tls_with_config(request, stream, Some(small_buffers()), Some(tls.clone())).await
                .map(|(socket, _)| socket).map_err(describe_handshake);
        }
        client_async_with_config(request, MaybeTlsStream::Plain(stream), Some(small_buffers())).await
            .map(|(socket, _)| socket).map_err(describe_handshake)
    };
    tokio::time::timeout(CONNECT_TIMEOUT, connect).await.map_err(|_| "no connection within 30 s".to_string())?
}
