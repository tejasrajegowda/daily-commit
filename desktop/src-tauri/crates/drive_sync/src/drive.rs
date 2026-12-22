//! The Drive calls the PC makes, as the phone's `DriveCore` makes them: every request built from the route table,
//! every answer read into a result or an error kind, the same retries and the same 401 rule. It holds the tokens:
//! refresh tokens by purpose, handed in at unlock (sealed at rest by the page, never in a plain file), and access
//! tokens with the life Google gave them, in memory only. A lock drops them all. It never calls Google's revoke
//! (Ruling T0-6). It never sees a key: only sealed bytes and file names pass through it.

use crate::error::Kind;
use crate::http::{Http, Response};
use crate::oauth::{self, Client, DRIVE, Purpose, Secret, Tokens, net_kind};
use crate::routes::{APPDATA, DRIVE_HOST, LIST_FIELDS, Request, good_id, route};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

pub trait Pause: Send {
    fn sleep(&self, ms: u64);
}

pub trait Clock: Send {
    fn now_ms(&self) -> u64;
}

/// The thread's own sleep and the system clock.
pub struct RealPause;
impl Pause for RealPause {
    fn sleep(&self, ms: u64) {
        std::thread::sleep(std::time::Duration::from_millis(ms));
    }
}

pub struct RealClock(std::time::Instant);
impl RealClock {
    pub fn new() -> RealClock {
        RealClock(std::time::Instant::now())
    }
}
impl Default for RealClock {
    fn default() -> Self {
        RealClock::new()
    }
}
impl Clock for RealClock {
    fn now_ms(&self) -> u64 {
        self.0.elapsed().as_millis() as u64
    }
}

/// A first try, then two more after a pause: a server error, too many requests, a rate limit.
const TRIES: u32 = 3;
const MAX_PAGES: usize = 1000;
const MAX_IDS: usize = 1000;
/// An access token is treated as gone this long before Google says it is.
const MARGIN_MS: u64 = 60_000;
const RATE_LIMITS: [&str; 2] = ["rateLimitExceeded", "userRateLimitExceeded"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileInfo {
    pub id: String,
    pub name: String,
    pub size: u64,
}

struct Access {
    token: Secret,
    until_ms: u64,
}

pub struct Drive {
    http: Arc<dyn Http>,
    client: Option<Client>,
    pause: Box<dyn Pause>,
    clock: Box<dyn Clock>,
    refresh: HashMap<&'static str, Secret>,
    access: HashMap<&'static str, Access>,
    /// purposes whose refresh token Google replaced, not yet handed back to be kept
    rotated: HashSet<&'static str>,
    /// how many locks were asked for (door.rs), and how many of them the tokens were dropped for
    locks: Arc<AtomicU64>,
    dropped: u64,
}

impl Drive {
    pub fn new(http: Arc<dyn Http>, client: Option<Client>, pause: Box<dyn Pause>, clock: Box<dyn Clock>) -> Drive {
        Drive { http, client, pause, clock, refresh: HashMap::new(), access: HashMap::new(), rotated: HashSet::new(), locks: Arc::default(), dropped: 0 }
    }

    /// The count a lock moves on, for the door in front of this value.
    pub fn locks(&self) -> Arc<AtomicU64> {
        self.locks.clone()
    }

    /// Whether a lock was asked for that the tokens were not dropped for yet.
    fn locked(&self) -> bool {
        self.locks.load(Ordering::SeqCst) != self.dropped
    }

    /// Carries out any lock asked for: every token goes. Whether there was one.
    pub fn settle(&mut self) -> bool {
        let asked = self.locks.load(Ordering::SeqCst);
        if asked == self.dropped {
            return false;
        }
        self.dropped = asked;
        self.lock();
        true
    }

    /// The HTTP door, for a sign-in run outside this value's lock.
    pub fn http(&self) -> Arc<dyn Http> {
        self.http.clone()
    }

    pub fn client(&self) -> Option<Client> {
        self.client.clone()
    }

    /// Takes a purpose's refresh token (opened by the page at unlock). Its old access token goes.
    pub fn unlock(&mut self, purpose: &Purpose, refresh: Secret) {
        self.access.remove(purpose.id);
        self.rotated.remove(purpose.id);
        self.refresh.insert(purpose.id, refresh);
    }

    /// Keeps what a sign-in gave; answers the refresh token for the page to seal.
    pub fn signed_in(&mut self, purpose: &Purpose, tokens: Tokens) -> Result<Secret, Kind> {
        let refresh = tokens.refresh.ok_or(Kind::Refused)?;
        let until_ms = self.until(tokens.expires_in);
        self.access.insert(purpose.id, Access { token: tokens.access, until_ms });
        self.refresh.insert(purpose.id, refresh.clone());
        self.rotated.remove(purpose.id);
        Ok(refresh)
    }

    /// The record locked: every token goes (each is zero-filled as it drops).
    pub fn lock(&mut self) {
        self.refresh.clear();
        self.access.clear();
        self.rotated.clear();
    }

    /// Drops a purpose's tokens here. Google's grant itself stays (never revoke, T0-6).
    pub fn forget(&mut self, purpose: &Purpose) {
        self.refresh.remove(purpose.id);
        self.access.remove(purpose.id);
        self.rotated.remove(purpose.id);
    }

    pub fn holds(&self, purpose: &Purpose) -> bool {
        self.refresh.contains_key(purpose.id)
    }

    /// Makes sure a live access token is held, refreshing when there is none; answers a refresh token Google
    /// replaced, once, for the page to keep instead of the old one.
    pub fn authorize(&mut self, purpose: &Purpose) -> Result<Option<Secret>, Kind> {
        self.access_token(purpose)?;
        Ok(self.take_rotated(purpose))
    }

    fn take_rotated(&mut self, purpose: &Purpose) -> Option<Secret> {
        if self.rotated.remove(purpose.id) { self.refresh.get(purpose.id).cloned() } else { None }
    }

    fn until(&self, expires_in: u64) -> u64 {
        (self.clock.now_ms() + expires_in.saturating_mul(1000)).saturating_sub(MARGIN_MS)
    }

    fn access_token(&mut self, purpose: &Purpose) -> Result<String, Kind> {
        let now = self.clock.now_ms();
        if let Some(a) = self.access.get(purpose.id)
            && now < a.until_ms
        {
            return Ok(a.token.expose().to_owned());
        }
        self.access.remove(purpose.id);
        let refresh = self.refresh.get(purpose.id).ok_or(Kind::Auth)?;
        let client = self.client.as_ref().ok_or(Kind::Refused)?;
        let tokens = oauth::refresh(self.http.as_ref(), client, refresh)?;
        if let Some(new) = tokens.refresh
            && new.expose() != refresh.expose()
        {
            self.refresh.insert(purpose.id, new);
            self.rotated.insert(purpose.id);
        }
        let token = tokens.access.expose().to_owned();
        let until_ms = self.until(tokens.expires_in);
        self.access.insert(purpose.id, Access { token: tokens.access, until_ms });
        Ok(token)
    }

    // ---- the calls ----

    /// Every file in the app's folder, following nextPageToken to the end.
    pub fn list(&mut self) -> Result<Vec<FileInfo>, Kind> {
        let mut out = Vec::new();
        let mut pages = HashSet::new();
        let mut page: Option<String> = None;
        for _ in 0..MAX_PAGES {
            let mut q = vec![("spaces", APPDATA), ("pageSize", "1000"), ("fields", LIST_FIELDS)];
            if let Some(p) = page.as_deref() {
                q.push(("pageToken", p));
            }
            let r = self.send(Request::new(DRIVE_HOST, "GET", "/drive/v3/files", &q))?;
            ok(&r)?;
            let v = json(&r)?;
            for f in v.get("files").and_then(|f| f.as_array()).ok_or(Kind::Refused)? {
                let text = |k: &str| f.get(k).and_then(|x| x.as_str()).ok_or(Kind::Refused);
                let (id, name, size) = (text("id")?, text("name")?, text("size")?);
                if !good_id(id) || size.is_empty() || size.len() > 18 || !size.bytes().all(|c| c.is_ascii_digit()) {
                    return Err(Kind::Refused);
                }
                out.push(FileInfo { id: id.to_owned(), name: name.to_owned(), size: size.parse().map_err(|_| Kind::Refused)? });
            }
            match v.get("nextPageToken") {
                None | Some(serde_json::Value::Null) => return Ok(out),
                Some(serde_json::Value::String(s)) if s.is_empty() => return Ok(out),
                Some(serde_json::Value::String(s)) => {
                    if !pages.insert(s.clone()) {
                        return Err(Kind::Refused);
                    }
                    page = Some(s.clone());
                }
                _ => return Err(Kind::Refused),
            }
        }
        Err(Kind::Refused)
    }

    /// `count` new file ids in the app's space, for creates that can be retried safely.
    pub fn generate_ids(&mut self, count: usize) -> Result<Vec<String>, Kind> {
        if !(1..=MAX_IDS).contains(&count) {
            return Err(Kind::Refused);
        }
        let n = count.to_string();
        let r = self.send(Request::new(DRIVE_HOST, "GET", "/drive/v3/files/generateIds", &[("count", &n), ("space", APPDATA), ("type", "files")]))?;
        ok(&r)?;
        let ids: Vec<String> = json(&r)?
            .get("ids")
            .and_then(|i| i.as_array())
            .ok_or(Kind::Refused)?
            .iter()
            .map(|i| i.as_str().filter(|s| good_id(s)).map(str::to_owned).ok_or(Kind::Refused))
            .collect::<Result<_, _>>()?;
        if ids.len() != count {
            return Err(Kind::Refused);
        }
        Ok(ids)
    }

    /// A new file under the given id in the app's folder; false when the id is already taken (409: a create retried
    /// after a lost answer).
    pub fn create(&mut self, id: &str, name: &str, bytes: &[u8]) -> Result<bool, Kind> {
        check_id(id)?;
        if name.is_empty() || name.len() > 255 || !name.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-')) {
            return Err(Kind::Refused);
        }
        let boundary = boundary(bytes);
        let meta = serde_json::json!({ "id": id, "name": name, "parents": [APPDATA] }).to_string();
        let mut body = format!("--{boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n{meta}\r\n--{boundary}\r\nContent-Type: application/octet-stream\r\n\r\n").into_bytes();
        body.extend_from_slice(bytes);
        body.extend_from_slice(format!("\r\n--{boundary}--").as_bytes());
        let req = Request::new(DRIVE_HOST, "POST", "/upload/drive/v3/files", &[("uploadType", "multipart"), ("fields", "id")])
            .header("Content-Type", format!("multipart/related; boundary={boundary}"))
            .body(body);
        let r = self.send(req)?;
        if r.status == 409 {
            return Ok(false);
        }
        ok(&r)?;
        if json(&r)?.get("id").and_then(|x| x.as_str()) != Some(id) {
            return Err(Kind::Refused);
        }
        Ok(true)
    }

    /// Replaces a file's bytes.
    pub fn update(&mut self, id: &str, bytes: &[u8]) -> Result<(), Kind> {
        check_id(id)?;
        let req = Request::new(DRIVE_HOST, "PATCH", format!("/upload/drive/v3/files/{id}"), &[("uploadType", "media"), ("fields", "id")])
            .header("Content-Type", "application/octet-stream")
            .body(bytes.to_vec());
        let r = self.send(req)?;
        ok(&r)
    }

    /// The file's bytes, or none when Drive no longer has it.
    pub fn read(&mut self, id: &str) -> Result<Option<Vec<u8>>, Kind> {
        check_id(id)?;
        let r = self.send(Request::new(DRIVE_HOST, "GET", format!("/drive/v3/files/{id}"), &[("alt", "media")]))?;
        if r.status == 404 {
            return Ok(None);
        }
        ok(&r)?;
        Ok(Some(r.body))
    }

    /// Deletes for good (app-folder files never go to the bin); one already gone is done.
    pub fn remove(&mut self, id: &str) -> Result<(), Kind> {
        check_id(id)?;
        let r = self.send(Request::new(DRIVE_HOST, "DELETE", format!("/drive/v3/files/{id}"), &[]))?;
        if r.status == 404 {
            return Ok(());
        }
        ok(&r)
    }

    // ---- one request, with the token, the 401 rule and the retries ----

    /// A 401: the token is dropped, a fresh one got from the refresh token, and the request sent once more; a
    /// second 401 is auth. A server error, 429 or a rate-limit 403: up to three sends with a growing pause between,
    /// then server. A network failure carries its own kind at once (the network won't change between tries). Once a
    /// lock was asked for nothing more is sent.
    fn send(&mut self, request: Request) -> Result<Response, Kind> {
        if route(&request).is_none() {
            return Err(Kind::Refused);
        }
        let mut fresh = false;
        let mut tried = 0;
        loop {
            if self.locked() {
                return Err(Kind::Refused);
            }
            let token = self.access_token(&DRIVE)?;
            if self.locked() {
                return Err(Kind::Refused); // it came while the token was being got
            }
            let r = self.http.send(&request.clone().header("Authorization", format!("Bearer {token}"))).map_err(net_kind)?;
            if r.status == 401 {
                self.access.remove(DRIVE.id);
                if fresh {
                    return Err(Kind::Auth);
                }
                fresh = true;
                continue;
            }
            if !retried(&r) {
                return Ok(r);
            }
            tried += 1;
            if tried >= TRIES {
                return Err(Kind::Server);
            }
            self.pause.sleep((1000u64 << (tried - 1)) + jitter());
        }
    }
}

fn jitter() -> u64 {
    let mut b = [0u8; 2];
    getrandom::fill(&mut b).expect("system randomness");
    u64::from(u16::from_le_bytes(b)) % 1000
}

fn retried(r: &Response) -> bool {
    match r.status {
        500..=599 | 429 => true,
        403 => reasons(r).iter().any(|x| RATE_LIMITS.contains(&x.as_str())),
        _ => false,
    }
}

/// A final answer that isn't a success: a full Drive, a missing file, or refused (a redirect, a 409, anything else).
fn ok(r: &Response) -> Result<(), Kind> {
    match r.status {
        200..=299 => Ok(()),
        403 if reasons(r).iter().any(|x| x == "storageQuotaExceeded") => Err(Kind::Quota),
        404 => Err(Kind::Missing),
        _ => Err(Kind::Refused),
    }
}

/// The reasons in a Google error answer (error.errors[].reason and error.details[].reason).
fn reasons(r: &Response) -> Vec<String> {
    let v: serde_json::Value = serde_json::from_slice(&r.body).unwrap_or(serde_json::Value::Null);
    let Some(e) = v.get("error") else { return Vec::new() };
    ["errors", "details"]
        .iter()
        .filter_map(|k| e.get(*k).and_then(|x| x.as_array()))
        .flatten()
        .filter_map(|i| i.get("reason").and_then(|x| x.as_str()).map(str::to_owned))
        .collect()
}

fn json(r: &Response) -> Result<serde_json::Value, Kind> {
    serde_json::from_slice::<serde_json::Value>(&r.body).ok().filter(|v| v.is_object()).ok_or(Kind::Refused)
}

fn check_id(id: &str) -> Result<(), Kind> {
    if good_id(id) { Ok(()) } else { Err(Kind::Refused) }
}

/// A multipart boundary that does not occur in the bytes.
fn boundary(bytes: &[u8]) -> String {
    loop {
        let mut b = [0u8; 16];
        getrandom::fill(&mut b).expect("system randomness");
        let s: String = std::iter::once("dc".to_owned()).chain(b.iter().map(|x| format!("{x:02x}"))).collect();
        if !bytes.windows(s.len()).any(|w| w == s.as_bytes()) {
            return s;
        }
    }
}
