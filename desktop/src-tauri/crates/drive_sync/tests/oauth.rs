mod common;

use common::{FakeHttp, field, token_json};
use drive_sync::error::Kind;
use drive_sync::oauth::{
    self, AUTH_ENDPOINT, Client, DRIVE, Purpose, Redirect, SCOPE_APPDATA, Secret, SignInError, auth_url, bind_loopback, browser_url_ok,
    parse_redirect, pkce_challenge, random_token, sign_in_with, wait_for_redirect,
};
use drive_sync::routes::{OAUTH_HOST, route};
use std::io::{Read, Write};
use std::net::{IpAddr, Ipv4Addr, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

fn client() -> Client {
    Client::new("test-client.apps.example", "test-secret")
}

fn query(url: &str) -> Vec<(String, String)> {
    url::Url::parse(url).unwrap().query_pairs().into_owned().collect()
}

fn param(url: &str, k: &str) -> Option<String> {
    query(url).into_iter().find(|(name, _)| name == k).map(|(_, v)| v)
}

#[test]
fn pkce_matches_rfc7636_appendix_b() {
    assert_eq!(pkce_challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"), "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
}

#[test]
fn random_tokens_are_43_unreserved_characters_and_differ() {
    let (a, b) = (random_token(), random_token());
    assert_eq!(a.len(), 43);
    assert!(a.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_'));
    assert_ne!(a, b);
}

#[test]
fn the_authorize_url_is_googles_with_pkce_state_offline_and_only_the_purposes_scopes() {
    let u = auth_url(&client(), "http://127.0.0.1:5555", "CHAL", "STATE-1", &DRIVE);
    assert!(u.starts_with(AUTH_ENDPOINT));
    assert!(browser_url_ok(&u));
    let pairs = query(&u);
    let get = |k: &str| param(&u, k);
    assert_eq!(get("client_id").as_deref(), Some("test-client.apps.example"));
    assert_eq!(get("redirect_uri").as_deref(), Some("http://127.0.0.1:5555"));
    assert_eq!(get("response_type").as_deref(), Some("code"));
    assert_eq!(get("scope").as_deref(), Some(SCOPE_APPDATA));
    assert_eq!(get("code_challenge").as_deref(), Some("CHAL"));
    assert_eq!(get("code_challenge_method").as_deref(), Some("S256"));
    assert_eq!(get("state").as_deref(), Some("STATE-1"));
    assert_eq!(get("access_type").as_deref(), Some("offline"));
    assert_eq!(get("prompt").as_deref(), Some("consent"));
    // earlier grants never ride along (0.3.0 ask A8), and the secret never goes to the browser
    assert!(pairs.iter().all(|(k, _)| k != "include_granted_scopes"));
    assert!(!u.contains("include_granted_scopes"));
    assert!(!u.contains("test-secret"));
    let other = Purpose { id: "other", scopes: &["https://example.test/a", "https://example.test/b"] };
    let u2 = auth_url(&client(), "http://127.0.0.1:1", "C", "S", &other);
    assert_eq!(param(&u2, "scope").as_deref(), Some("https://example.test/a https://example.test/b"));
}

#[test]
fn only_googles_sign_in_page_may_be_opened_in_the_browser() {
    assert!(browser_url_ok("https://accounts.google.com/o/oauth2/v2/auth?x=1"));
    for bad in [
        "http://accounts.google.com/o/oauth2/v2/auth",
        "https://accounts.google.com.example.com/",
        "https://accounts.google.com@example.com/",
        "https://accounts.google.com:444/",
        "https://example.com/",
        "file:///C:/Windows/notepad.exe",
        "C:\\Windows\\notepad.exe",
        "ms-settings:privacy",
        "not a url",
    ] {
        assert!(!browser_url_ok(bad), "{bad}");
        assert_eq!(oauth::open_browser(bad), Err(Kind::Refused), "{bad}");
    }
}

#[test]
fn the_redirect_is_read_against_this_sign_ins_state() {
    let done = |head: &str| match parse_redirect(head, "S-1") {
        Redirect::Done(r) => r,
        Redirect::Other => panic!("{head} should end the wait"),
    };
    assert_eq!(done("GET /?state=S-1&code=C-1 HTTP/1.1\r\nHost: x\r\n\r\n"), Ok("C-1".to_owned()));
    assert_eq!(done("GET /?code=C-1&state=S-2 HTTP/1.1\r\n\r\n"), Err(SignInError::StateMismatch));
    assert_eq!(done("GET /?code=C-1 HTTP/1.1\r\n\r\n"), Err(SignInError::StateMismatch));
    assert_eq!(done("GET /?code=C-1&state=S-1x HTTP/1.1\r\n\r\n"), Err(SignInError::StateMismatch));
    assert_eq!(done("GET /?state=S-1&error=access_denied HTTP/1.1\r\n\r\n"), Err(SignInError::Denied));
    assert_eq!(done("GET /?state=S-1 HTTP/1.1\r\n\r\n"), Err(SignInError::NoCode));
    // a wrong state wins over a code: a reply made for another sign-in is never exchanged
    assert_eq!(done("GET /?state=EVIL&code=C-1 HTTP/1.1\r\n\r\n"), Err(SignInError::StateMismatch));
    for other in ["", "GET /favicon.ico HTTP/1.1\r\n\r\n", "POST /?state=S-1&code=C HTTP/1.1\r\n\r\n", "GET / HTTP/1.1\r\n\r\n", "garbage"] {
        assert_eq!(parse_redirect(other, "S-1"), Redirect::Other, "{other:?}");
    }
    assert_eq!(SignInError::StateMismatch.kind(), Kind::Refused);
    assert_eq!(SignInError::Denied.kind(), Kind::Auth);
}

fn send(port: u16, text: &str) -> String {
    let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
    s.write_all(text.as_bytes()).unwrap();
    let mut out = String::new();
    let _ = s.read_to_string(&mut out);
    out
}

#[test]
fn the_listener_binds_only_127_0_0_1_on_a_random_port_and_closes_after_the_one_redirect() {
    let listener = bind_loopback().unwrap();
    let addr = listener.local_addr().unwrap();
    assert_eq!(addr.ip(), IpAddr::V4(Ipv4Addr::LOCALHOST));
    assert_ne!(addr.port(), 0);
    let port = addr.port();
    let browser = std::thread::spawn(move || {
        // an empty preconnect is dropped, another path is answered 404, then the redirect ends the wait
        drop(TcpStream::connect(("127.0.0.1", port)).unwrap());
        let other = send(port, "GET /favicon.ico HTTP/1.1\r\nHost: x\r\n\r\n");
        let done = send(port, "GET /?state=S-1&code=C-1 HTTP/1.1\r\nHost: x\r\n\r\n");
        (other, done)
    });
    let code = wait_for_redirect(listener, "S-1", Duration::from_secs(20), &|| false);
    let (other, done) = browser.join().unwrap();
    assert_eq!(code, Ok("C-1".to_owned()));
    assert!(other.starts_with("HTTP/1.1 404"), "{other}");
    assert!(done.starts_with("HTTP/1.1 200"), "{done}");
    assert!(done.contains("Cache-Control: no-store") && done.contains("Referrer-Policy: no-referrer"));
    // the port is closed: nothing listens there any more
    assert!(TcpStream::connect_timeout(&addr, Duration::from_millis(500)).is_err());
}

#[test]
fn the_wait_ends_when_asked_to_stop_and_at_its_deadline() {
    let stop = AtomicBool::new(false);
    let listener = bind_loopback().unwrap();
    let stopper = std::thread::scope(|s| {
        s.spawn(|| {
            std::thread::sleep(Duration::from_millis(150));
            stop.store(true, Ordering::SeqCst);
        });
        wait_for_redirect(listener, "S", Duration::from_secs(60), &|| stop.load(Ordering::SeqCst))
    });
    assert_eq!(stopper, Err(SignInError::Stopped));
    assert_eq!(wait_for_redirect(bind_loopback().unwrap(), "S", Duration::from_millis(100), &|| false), Err(SignInError::Timeout));
    assert_eq!(SignInError::Stopped.kind(), Kind::Auth);
}

#[test]
fn a_sign_in_exchanges_the_code_with_the_verifier_whose_challenge_the_browser_carried() {
    let http = FakeHttp::new();
    http.ok(200, &token_json("AT-1", Some("RT-1")));
    let mut opened = None;
    let tokens = sign_in_with(&http, &client(), &DRIVE, Duration::from_secs(20), &|| false, &mut |url: &str| {
        assert!(browser_url_ok(url));
        let (redirect, state) = (param(url, "redirect_uri").unwrap(), param(url, "state").unwrap());
        opened = Some(url.to_owned());
        let port: u16 = redirect.rsplit(':').next().unwrap().parse().unwrap();
        std::thread::spawn(move || send(port, &format!("GET /?state={state}&code=CODE-1 HTTP/1.1\r\n\r\n")));
        Ok(())
    })
    .unwrap();
    assert_eq!(tokens.access.expose(), "AT-1");
    assert_eq!(tokens.refresh.as_ref().map(Secret::expose), Some("RT-1"));
    assert_eq!(tokens.expires_in, 3599);
    let url = opened.unwrap();
    let sent = http.sent();
    assert_eq!(sent.len(), 1);
    let t = &sent[0];
    assert_eq!((t.host.as_str(), t.method.as_str(), t.path.as_str()), (OAUTH_HOST, "POST", "/token"));
    assert!(route(t).is_some());
    assert_eq!(field(t, "grant_type").as_deref(), Some("authorization_code"));
    assert_eq!(field(t, "code").as_deref(), Some("CODE-1"));
    assert_eq!(field(t, "redirect_uri"), param(&url, "redirect_uri"));
    let verifier = field(t, "code_verifier").unwrap();
    assert_eq!(Some(pkce_challenge(&verifier)), param(&url, "code_challenge"));
    assert_eq!(field(t, "client_id").as_deref(), Some("test-client.apps.example"));
}

#[test]
fn a_redirect_with_another_state_is_never_exchanged() {
    let http = FakeHttp::new();
    let r = sign_in_with(&http, &client(), &DRIVE, Duration::from_secs(20), &|| false, &mut |url: &str| {
        let port: u16 = param(url, "redirect_uri").unwrap().rsplit(':').next().unwrap().parse().unwrap();
        std::thread::spawn(move || send(port, "GET /?state=FORGED&code=CODE-1 HTTP/1.1\r\n\r\n"));
        Ok(())
    });
    assert!(matches!(r, Err(Kind::Refused)));
    assert!(http.sent().is_empty());
}

#[test]
fn token_answers_map_to_the_error_kinds() {
    let http = FakeHttp::new();
    http.ok(400, r#"{"error":"invalid_grant","error_description":"Token has been expired or revoked."}"#)
        .ok(401, r#"{"error":"invalid_client"}"#)
        .ok(503, "")
        .ok(200, r#"{"token_type":"Bearer"}"#)
        .ok(200, &token_json("AT-2", None));
    let rt = Secret::new("RT-1");
    assert!(matches!(oauth::refresh(&http, &client(), &rt), Err(Kind::Auth)));
    assert!(matches!(oauth::refresh(&http, &client(), &rt), Err(Kind::Refused)));
    assert!(matches!(oauth::refresh(&http, &client(), &rt), Err(Kind::Server)));
    assert!(matches!(oauth::refresh(&http, &client(), &rt), Err(Kind::Refused)));
    let t = oauth::refresh(&http, &client(), &rt).unwrap();
    assert_eq!(t.access.expose(), "AT-2");
    assert!(t.refresh.is_none());
    let sent = http.sent();
    assert_eq!(field(&sent[0], "grant_type").as_deref(), Some("refresh_token"));
    assert_eq!(field(&sent[0], "refresh_token").as_deref(), Some("RT-1"));
}

#[test]
fn secrets_never_print() {
    let s = Secret::new("RT-very-secret");
    assert!(!format!("{s:?}").contains("very"));
    assert!(!format!("{:?}", client()).contains("test-secret"));
}

#[test]
fn a_sign_in_stopped_before_it_began_never_opens_the_browser() {
    let mut opened = 0;
    let got = sign_in_with(&FakeHttp::new(), &client(), &DRIVE, Duration::from_secs(10), &|| true, &mut |_url: &str| {
        opened += 1;
        Ok(())
    });
    assert_eq!((got.err(), opened), (Some(Kind::Refused), 0));
}
