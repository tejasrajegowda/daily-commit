//! The real HTTP part against local stand-ins only (nothing leaves 127.0.0.1): a proxy that wants a password, and a
//! network that inspects secure traffic (a tunnel whose far end shows a certificate that isn't Google's).

use drive_sync::http::{Http, NetFail, UreqHttp};
use drive_sync::proxy::Way;
use drive_sync::roots::{PINS_EXPIRE_UNIX, trusted};
use drive_sync::routes::{DRIVE_HOST, Request};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

fn list() -> Request {
    Request::new(DRIVE_HOST, "GET", "/drive/v3/files", &[("spaces", "appDataFolder"), ("pageSize", "1000"), ("fields", "nextPageToken,files(id,name,size)")])
        .header("Authorization", "Bearer CANARY-TOKEN")
}

fn through(port: u16) -> UreqHttp {
    UreqHttp::new(Box::new(move |_url: &str| Way::Http { host: "127.0.0.1".into(), port }), trusted(PINS_EXPIRE_UNIX - 1))
}

/// Reads one request head; returns its first line.
fn head(s: &mut TcpStream) -> String {
    let mut r = BufReader::new(s.try_clone().unwrap());
    let mut first = String::new();
    r.read_line(&mut first).unwrap();
    loop {
        let mut l = String::new();
        if r.read_line(&mut l).unwrap() == 0 || l == "\r\n" {
            break;
        }
    }
    first
}

#[test]
fn a_proxy_that_wants_a_password_gets_none_and_the_call_says_so() {
    let proxy = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = proxy.local_addr().unwrap().port();
    let seen = std::thread::spawn(move || {
        let (mut s, _) = proxy.accept().unwrap();
        let first = head(&mut s);
        s.write_all(b"HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=\"x\"\r\nContent-Length: 0\r\n\r\n").unwrap();
        first
    });
    assert_eq!(through(port).send(&list()).err(), Some(NetFail::ProxyPassword));
    // a tunnel only: the proxy was asked for a CONNECT to the one host, never sent the request itself
    assert_eq!(seen.join().unwrap(), "CONNECT www.googleapis.com:443 HTTP/1.1\r\n");
}

#[test]
fn a_network_that_shows_another_certificate_is_told_apart_and_gets_nothing() {
    let made = rcgen::generate_simple_self_signed(vec![DRIVE_HOST.to_owned()]).unwrap();
    let cert = made.cert.der().clone();
    let key = rustls::pki_types::PrivateKeyDer::Pkcs8(made.key_pair.serialize_der().into());
    let cfg = rustls::ServerConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(vec![cert], key)
        .unwrap();
    let proxy = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = proxy.local_addr().unwrap().port();
    let server = std::thread::spawn(move || {
        let (mut s, _) = proxy.accept().unwrap();
        let first = head(&mut s);
        s.write_all(b"HTTP/1.1 200 Connection established\r\n\r\n").unwrap();
        // the inspecting box: it answers the TLS handshake itself, with its own certificate
        let mut conn = rustls::ServerConnection::new(Arc::new(cfg)).unwrap();
        let mut tls = rustls::Stream::new(&mut conn, &mut s);
        let mut got = Vec::new();
        let read = tls.read_to_end(&mut got);
        (first, read.is_err(), got.len())
    });
    assert_eq!(through(port).send(&list()).err(), Some(NetFail::NotGoogle));
    let (first, failed, plaintext) = server.join().unwrap();
    assert!(first.starts_with("CONNECT www.googleapis.com:443 "));
    assert!(failed, "the handshake must fail");
    assert_eq!(plaintext, 0, "not a byte of the request (nor its token) reached the box");
}

#[test]
fn nothing_outside_the_table_is_sent_and_no_way_out_is_offline() {
    let asked = Arc::new(AtomicUsize::new(0));
    let a = asked.clone();
    let http = UreqHttp::new(
        Box::new(move |_u: &str| {
            a.fetch_add(1, Ordering::SeqCst);
            Way::None
        }),
        trusted(PINS_EXPIRE_UNIX - 1),
    );
    let outside = Request::new("example.com", "GET", "/", &[]);
    assert_eq!(http.send(&outside).err(), Some(NetFail::Other));
    assert_eq!(asked.load(Ordering::SeqCst), 0, "a request outside the table never even looks for a way out");
    assert_eq!(http.send(&list()).err(), Some(NetFail::Offline));
    assert_eq!(asked.load(Ordering::SeqCst), 1);
}

#[test]
fn a_proxy_that_is_not_there_is_offline() {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = l.local_addr().unwrap().port();
    drop(l);
    assert_eq!(through(port).send(&list()).err(), Some(NetFail::Offline));
}
