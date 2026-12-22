//! Google sign-in on the PC (design §9.3; spike 0D.3): the system browser opens Google's sign-in page with a loopback
//! redirect (127.0.0.1, a random port, one redirect request, then the listener closes), PKCE S256 (a fresh secret per
//! sign-in) and a `state` that is checked. The code is exchanged, and the refresh token used, at
//! oauth2.googleapis.com through the route table like every other request. Desktop clients are public: the client
//! id and its "secret" name the project and protect nothing. No token, code or id is ever printed.

use crate::error::Kind;
use crate::http::{Http, NetFail, Response};
use crate::routes::{OAUTH_HOST, Request};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use sha2::{Digest, Sha256};
use std::fmt;
use std::io::{ErrorKind, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::time::{Duration, Instant};
use zeroize::Zeroize;

pub const AUTH_ENDPOINT: &str = "https://accounts.google.com/o/oauth2/v2/auth";
pub const SCOPE_APPDATA: &str = "https://www.googleapis.com/auth/drive.appdata";

/// A credential held in memory: never printed, zero-filled when dropped.
pub struct Secret(String);

impl Secret {
    pub fn new(s: impl Into<String>) -> Secret {
        Secret(s.into())
    }
    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl Clone for Secret {
    fn clone(&self) -> Secret {
        Secret(self.0.clone())
    }
}

impl Drop for Secret {
    fn drop(&mut self) {
        self.0.zeroize();
    }
}

impl fmt::Debug for Secret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Secret({} chars)", self.0.len())
    }
}

/// The Desktop OAuth client, put in at build time (P9: never in the repo).
#[derive(Clone)]
pub struct Client {
    pub id: String,
    pub secret: Secret,
}

impl Client {
    pub fn new(id: &str, secret: &str) -> Client {
        Client { id: id.to_owned(), secret: Secret::new(secret) }
    }

    /// The client the build put in (`DC_OAUTH_ID`, `DC_OAUTH_SECRET`, from `.local/google-oauth.json`), or none: a
    /// build without it can't sign in.
    pub fn built() -> Option<Client> {
        match (option_env!("DC_OAUTH_ID"), option_env!("DC_OAUTH_SECRET")) {
            (Some(id), Some(secret)) if !id.is_empty() && !secret.is_empty() => Some(Client::new(id, secret)),
            _ => None,
        }
    }
}

impl fmt::Debug for Client {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Client(..)")
    }
}

/// What a grant is for: its own scopes and its own refresh token (0.3.0 ask A8: `calendar` joins in 0.3.0).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct Purpose {
    pub id: &'static str,
    pub scopes: &'static [&'static str],
}

/// Sync's grant: the app's own hidden folder in the user's Drive, nothing else.
pub const DRIVE: Purpose = Purpose { id: "drive", scopes: &[SCOPE_APPDATA] };

/// What Google's token endpoint gave.
#[derive(Debug)]
pub struct Tokens {
    pub access: Secret,
    /// seconds the access token lives
    pub expires_in: u64,
    pub refresh: Option<Secret>,
}

/// PKCE (RFC 7636): the S256 challenge of a verifier.
pub fn pkce_challenge(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

/// 32 random bytes, base64url without padding: 43 characters from the unreserved set.
pub fn random_token() -> String {
    let mut b = [0u8; 32];
    getrandom::fill(&mut b).expect("system randomness");
    let t = URL_SAFE_NO_PAD.encode(b);
    b.zeroize();
    t
}

/// The URL the system browser opens. Never `include_granted_scopes` (A8): a grant carries only its own scopes.
pub fn auth_url(client: &Client, redirect_uri: &str, challenge: &str, state: &str, purpose: &Purpose) -> String {
    let mut u = url::Url::parse(AUTH_ENDPOINT).expect("constant URL");
    u.query_pairs_mut()
        .append_pair("client_id", &client.id)
        .append_pair("redirect_uri", redirect_uri)
        .append_pair("response_type", "code")
        .append_pair("scope", &purpose.scopes.join(" "))
        .append_pair("code_challenge", challenge)
        .append_pair("code_challenge_method", "S256")
        .append_pair("state", state)
        .append_pair("access_type", "offline")
        .append_pair("prompt", "consent");
    u.into()
}

/// Whether a URL is Google's sign-in page, the only thing the app ever opens in the browser.
pub fn browser_url_ok(raw: &str) -> bool {
    url::Url::parse(raw).is_ok_and(|u| {
        u.scheme() == "https" && u.host_str() == Some("accounts.google.com") && u.port().is_none() && u.username().is_empty() && u.password().is_none()
    })
}

/// Opens Google's sign-in page in the system browser (ShellExecuteW), and nothing else.
pub fn open_browser(raw: &str) -> Result<(), Kind> {
    if !browser_url_ok(raw) {
        return Err(Kind::Refused);
    }
    shell_open(raw)
}

#[cfg(windows)]
fn shell_open(target: &str) -> Result<(), Kind> {
    use windows_sys::Win32::UI::Shell::ShellExecuteW;
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
    let wide = |s: &str| s.encode_utf16().chain(std::iter::once(0)).collect::<Vec<u16>>();
    let (verb, file) = (wide("open"), wide(target));
    // SAFETY: both strings are NUL-terminated and outlive the call; no window, parameters or directory.
    let h = unsafe { ShellExecuteW(std::ptr::null_mut(), verb.as_ptr(), file.as_ptr(), std::ptr::null(), std::ptr::null(), SW_SHOWNORMAL) };
    if h as isize > 32 { Ok(()) } else { Err(Kind::Refused) }
}

#[cfg(not(windows))]
fn shell_open(_target: &str) -> Result<(), Kind> {
    Err(Kind::Refused)
}

/// Why a sign-in did not give a code.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignInError {
    /// the redirect carried another `state` (or none): never exchanged
    StateMismatch,
    /// Google sent `error=` (the person said no)
    Denied,
    /// the redirect lacked a code
    NoCode,
    /// not finished in time
    Timeout,
    /// the app locked while waiting
    Stopped,
    Io,
}

impl SignInError {
    pub fn kind(self) -> Kind {
        match self {
            SignInError::StateMismatch | SignInError::NoCode | SignInError::Io => Kind::Refused,
            SignInError::Denied | SignInError::Timeout | SignInError::Stopped => Kind::Auth,
        }
    }
}

/// What one request to the loopback listener meant.
#[derive(Debug, PartialEq, Eq)]
pub enum Redirect {
    /// not the redirect (another path, an empty or broken request): answered 404, the wait goes on
    Other,
    /// the redirect: the code, or why not. Either way the listener closes.
    Done(Result<String, SignInError>),
}

/// Reads `GET /?code=..&state=.. HTTP/1.1` against this sign-in's state.
pub fn parse_redirect(head: &str, expected_state: &str) -> Redirect {
    let line = head.lines().next().unwrap_or("");
    let mut parts = line.split(' ');
    let (Some("GET"), Some(target), Some(version)) = (parts.next(), parts.next(), parts.next()) else {
        return Redirect::Other;
    };
    if !version.starts_with("HTTP/1.") {
        return Redirect::Other;
    }
    let Ok(u) = url::Url::parse(&format!("http://127.0.0.1{target}")) else { return Redirect::Other };
    if u.path() != "/" || u.query().is_none() {
        return Redirect::Other;
    }
    let (mut state, mut code, mut error) = (None, None, None);
    for (k, v) in u.query_pairs() {
        match k.as_ref() {
            "state" => state = Some(v.into_owned()),
            "code" => code = Some(v.into_owned()),
            "error" => error = Some(v.into_owned()),
            _ => {}
        }
    }
    let state_ok = state.as_deref().is_some_and(|s| same(s.as_bytes(), expected_state.as_bytes()));
    Redirect::Done(if !state_ok {
        Err(SignInError::StateMismatch)
    } else if error.is_some() {
        Err(SignInError::Denied)
    } else if let Some(c) = code.filter(|c| !c.is_empty()) {
        Ok(c)
    } else {
        Err(SignInError::NoCode)
    })
}

/// Compares without stopping at the first difference.
fn same(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// The listener for one sign-in: 127.0.0.1 only, a port Windows picks.
pub fn bind_loopback() -> std::io::Result<TcpListener> {
    TcpListener::bind("127.0.0.1:0")
}

fn answer(stream: &mut TcpStream, status: &str, text: &str) {
    let body = format!("<!doctype html><meta charset=\"utf-8\"><title>Daily Commit</title><p>{text}</p>");
    let _ = write!(
        stream,
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.flush();
}

/// The request head (8 KiB at most, 5 s at most); empty when the peer sent nothing.
fn read_head(stream: &mut TcpStream) -> String {
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    while buf.len() < 8192 {
        match stream.read(&mut chunk) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                buf.extend_from_slice(&chunk[..n]);
                if buf.windows(4).any(|w| w == b"\r\n\r\n") {
                    break;
                }
            }
        }
    }
    String::from_utf8_lossy(&buf).into_owned()
}

/// Waits for the one redirect, answers it, then drops the listener (the port closes). `stop` ends the wait early.
pub fn wait_for_redirect(listener: TcpListener, expected_state: &str, timeout: Duration, stop: &dyn Fn() -> bool) -> Result<String, SignInError> {
    let deadline = Instant::now() + timeout;
    listener.set_nonblocking(true).map_err(|_| SignInError::Io)?;
    loop {
        if stop() {
            return Err(SignInError::Stopped);
        }
        match listener.accept() {
            Ok((mut stream, peer)) => {
                if !peer.ip().is_loopback() {
                    continue;
                }
                let head = read_head(&mut stream);
                match parse_redirect(&head, expected_state) {
                    Redirect::Other => {
                        if !head.is_empty() {
                            answer(&mut stream, "404 Not Found", "Not here.");
                        }
                    }
                    Redirect::Done(result) => {
                        let text = if result.is_ok() { "Signed in. You can close this window." } else { "Sign-in did not finish. You can close this window." };
                        answer(&mut stream, "200 OK", text);
                        drop(stream);
                        drop(listener);
                        return result;
                    }
                }
            }
            Err(e) if e.kind() == ErrorKind::WouldBlock => {
                if Instant::now() >= deadline {
                    return Err(SignInError::Timeout);
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(_) => return Err(SignInError::Io),
        }
    }
}

/// A form POST to the token row.
fn token_request(fields: &[(&str, &str)]) -> Request {
    let body = url::form_urlencoded::Serializer::new(String::new()).extend_pairs(fields.iter().copied()).finish();
    Request::new(OAUTH_HOST, "POST", "/token", &[])
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body(body.into_bytes())
}

/// A network failure as the page names it (the token endpoint is behind the same wall as Drive).
pub fn net_kind(f: NetFail) -> Kind {
    match f {
        NetFail::Offline => Kind::Offline,
        NetFail::NotGoogle => Kind::Inspected,
        NetFail::ProxyPassword => Kind::ProxyPassword,
        NetFail::Other => Kind::Refused,
    }
}

fn tokens_from(r: Response) -> Result<Tokens, Kind> {
    let v: serde_json::Value = serde_json::from_slice(&r.body).unwrap_or(serde_json::Value::Null);
    if r.status != 200 {
        let code = v.get("error").and_then(|e| e.as_str()).unwrap_or("");
        return Err(match (r.status, code) {
            (400 | 401, "invalid_grant") => Kind::Auth,
            (429, _) | (500..=599, _) => Kind::Server,
            _ => Kind::Refused,
        });
    }
    let text = |k: &str| v.get(k).and_then(|x| x.as_str()).filter(|s| !s.is_empty()).map(Secret::new);
    let access = text("access_token").ok_or(Kind::Refused)?;
    Ok(Tokens { access, expires_in: v.get("expires_in").and_then(|x| x.as_u64()).unwrap_or(0), refresh: text("refresh_token") })
}

fn post(http: &dyn Http, fields: &[(&str, &str)]) -> Result<Tokens, Kind> {
    let mut req = token_request(fields);
    let r = http.send(&req).map_err(net_kind);
    req.body.zeroize();
    tokens_from(r?)
}

/// The code exchanged for tokens.
pub fn exchange(http: &dyn Http, client: &Client, code: &str, redirect: &str, verifier: &str) -> Result<Tokens, Kind> {
    post(
        http,
        &[
            ("code", code),
            ("client_id", &client.id),
            ("client_secret", client.secret.expose()),
            ("redirect_uri", redirect),
            ("grant_type", "authorization_code"),
            ("code_verifier", verifier),
        ],
    )
}

/// A fresh access token from a refresh token (Ruling T0-9's `refresh(agent, client, refresh_token)`).
pub fn refresh(http: &dyn Http, client: &Client, refresh_token: &Secret) -> Result<Tokens, Kind> {
    post(
        http,
        &[
            ("client_id", &client.id),
            ("client_secret", client.secret.expose()),
            ("refresh_token", refresh_token.expose()),
            ("grant_type", "refresh_token"),
        ],
    )
}

/// The whole sign-in: binds the listener, hands `open` the URL (the system browser, in the app), waits for the
/// redirect (until `timeout`, or `stop`), and exchanges the code.
pub fn sign_in_with(
    http: &dyn Http,
    client: &Client,
    purpose: &Purpose,
    timeout: Duration,
    stop: &dyn Fn() -> bool,
    open: &mut dyn FnMut(&str) -> Result<(), Kind>,
) -> Result<Tokens, Kind> {
    let listener = bind_loopback().map_err(|_| Kind::Refused)?;
    let redirect = format!("http://127.0.0.1:{}", listener.local_addr().map_err(|_| Kind::Refused)?.port());
    let mut verifier = random_token();
    let state = random_token();
    let result = (|| {
        if stop() {
            return Err(Kind::Refused);
        }
        open(&auth_url(client, &redirect, &pkce_challenge(&verifier), &state, purpose))?;
        let mut code = wait_for_redirect(listener, &state, timeout, stop).map_err(SignInError::kind)?;
        let tokens = exchange(http, client, &code, &redirect, &verifier);
        code.zeroize();
        tokens
    })();
    verifier.zeroize();
    result
}
