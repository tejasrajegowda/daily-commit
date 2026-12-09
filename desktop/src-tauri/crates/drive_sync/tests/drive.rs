mod common;

use common::{FakeHttp, field, header, token_json};
use drive_sync::drive::{Clock, Drive, Pause};
use drive_sync::error::Kind;
use drive_sync::http::NetFail;
use drive_sync::oauth::{Client, DRIVE, Purpose, Secret};
use drive_sync::routes::{DRIVE_HOST, HOSTS, OAUTH_HOST, route};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

#[derive(Clone, Default)]
struct Sleeps(Arc<Mutex<Vec<u64>>>);
impl Pause for Sleeps {
    fn sleep(&self, ms: u64) {
        self.0.lock().unwrap().push(ms);
    }
}

#[derive(Clone, Default)]
struct Time(Arc<AtomicU64>);
impl Clock for Time {
    fn now_ms(&self) -> u64 {
        self.0.load(Ordering::SeqCst)
    }
}

const OTHER: Purpose = Purpose { id: "other", scopes: &["https://example.test/other"] };

fn drive(http: &FakeHttp) -> (Drive, Sleeps, Time) {
    let (sleeps, time) = (Sleeps::default(), Time::default());
    let d = Drive::new(Arc::new(http.clone()), Some(Client::new("cid", "csecret")), Box::new(sleeps.clone()), Box::new(time.clone()));
    (d, sleeps, time)
}

/// A drive holding a refresh token and a fresh access token AT-1 (one token request already answered).
fn ready(http: &FakeHttp) -> (Drive, Sleeps, Time) {
    let (mut d, s, t) = drive(http);
    d.unlock(&DRIVE, Secret::new("RT-1"));
    http.ok(200, &token_json("AT-1", None));
    assert!(d.authorize(&DRIVE).unwrap().is_none());
    (d, s, t)
}

fn bearer(r: &drive_sync::routes::Request) -> Option<&str> {
    header(r, "Authorization")
}

#[test]
fn every_request_is_a_row_of_the_table_on_one_of_the_two_hosts() {
    let http = FakeHttp::new();
    let (mut d, ..) = ready(&http);
    http.ok(200, r#"{"files":[]}"#)
        .ok(200, r#"{"ids":["a1","a2"]}"#)
        .ok(200, r#"{"id":"a1"}"#)
        .ok(200, r#"{"id":"a1"}"#)
        .ok(200, "bytes")
        .ok(204, "");
    d.list().unwrap();
    d.generate_ids(2).unwrap();
    assert!(d.create("a1", "dc1.x", b"sealed").unwrap());
    d.update("a1", b"sealed2").unwrap();
    assert_eq!(d.read("a1").unwrap().as_deref(), Some(&b"bytes"[..]));
    d.remove("a1").unwrap();
    for r in http.sent() {
        assert!(HOSTS.contains(&r.host.as_str()));
        assert!(route(&r).is_some());
        if r.host == DRIVE_HOST {
            assert_eq!(bearer(&r), Some("Bearer AT-1"));
        }
    }
    assert_eq!(http.left(), 0);
}

#[test]
fn without_a_refresh_token_nothing_is_sent_and_the_answer_is_auth() {
    let http = FakeHttp::new();
    let (mut d, ..) = drive(&http);
    assert!(!d.holds(&DRIVE));
    assert_eq!(d.authorize(&DRIVE).err(), Some(Kind::Auth));
    assert_eq!(d.list().err(), Some(Kind::Auth));
    assert!(http.sent().is_empty());
}

#[test]
fn without_a_client_in_the_build_sign_in_and_refresh_are_refused() {
    let http = FakeHttp::new();
    let mut d = Drive::new(Arc::new(http.clone()), None, Box::new(Sleeps::default()), Box::new(Time::default()));
    d.unlock(&DRIVE, Secret::new("RT-1"));
    assert_eq!(d.authorize(&DRIVE).err(), Some(Kind::Refused));
    assert!(http.sent().is_empty());
}

#[test]
fn a_401_refreshes_once_and_retries_once_and_a_second_401_is_auth() {
    let http = FakeHttp::new();
    let (mut d, ..) = ready(&http);
    http.ok(401, "").ok(200, &token_json("AT-2", None)).ok(200, r#"{"files":[]}"#);
    d.list().unwrap();
    let sent = http.sent();
    assert_eq!(bearer(&sent[1]), Some("Bearer AT-1"));
    assert_eq!(sent[2].host, OAUTH_HOST);
    assert_eq!(field(&sent[2], "refresh_token").as_deref(), Some("RT-1"));
    assert_eq!(bearer(&sent[3]), Some("Bearer AT-2"));

    http.ok(401, "").ok(200, &token_json("AT-3", None)).ok(401, "");
    assert_eq!(d.list().err(), Some(Kind::Auth));
    assert_eq!(http.left(), 0);
}

#[test]
fn a_refresh_token_google_no_longer_honours_is_auth() {
    let http = FakeHttp::new();
    let (mut d, ..) = drive(&http);
    d.unlock(&DRIVE, Secret::new("RT-dead"));
    http.ok(400, r#"{"error":"invalid_grant"}"#);
    assert_eq!(d.authorize(&DRIVE).err(), Some(Kind::Auth));
}

#[test]
fn the_access_token_is_reused_until_its_life_from_expires_in_runs_out() {
    let http = FakeHttp::new();
    let (mut d, _, time) = ready(&http);
    http.ok(200, r#"{"files":[]}"#);
    assert!(d.authorize(&DRIVE).unwrap().is_none()); // still fresh: no request
    d.list().unwrap();
    assert_eq!(http.sent().len(), 2);
    // 3599 s, less a minute's margin
    time.0.store(3_539_000, Ordering::SeqCst);
    http.ok(200, &token_json("AT-2", None)).ok(200, r#"{"files":[]}"#);
    d.list().unwrap();
    let sent = http.sent();
    assert_eq!(sent[2].host, OAUTH_HOST);
    assert_eq!(bearer(&sent[3]), Some("Bearer AT-2"));
}

#[test]
fn a_new_refresh_token_from_google_is_handed_back_once_to_be_kept() {
    let http = FakeHttp::new();
    let (mut d, _, time) = ready(&http);
    time.0.store(10_000_000, Ordering::SeqCst);
    http.ok(200, &token_json("AT-2", Some("RT-2")));
    let kept = d.authorize(&DRIVE).unwrap();
    assert_eq!(kept.as_ref().map(Secret::expose), Some("RT-2"));
    assert!(d.authorize(&DRIVE).unwrap().is_none());
    time.0.store(20_000_000, Ordering::SeqCst);
    http.ok(200, &token_json("AT-3", None));
    d.authorize(&DRIVE).unwrap();
    assert_eq!(field(http.sent().last().unwrap(), "refresh_token").as_deref(), Some("RT-2"));
}

#[test]
fn two_purposes_tokens_are_kept_apart() {
    let http = FakeHttp::new();
    let (mut d, ..) = drive(&http);
    d.unlock(&DRIVE, Secret::new("RT-drive"));
    d.unlock(&OTHER, Secret::new("RT-other"));
    http.ok(200, &token_json("AT-other", None)).ok(200, &token_json("AT-drive", None));
    d.authorize(&OTHER).unwrap();
    d.authorize(&DRIVE).unwrap();
    let sent = http.sent();
    assert_eq!(field(&sent[0], "refresh_token").as_deref(), Some("RT-other"));
    assert_eq!(field(&sent[1], "refresh_token").as_deref(), Some("RT-drive"));
    http.ok(200, r#"{"files":[]}"#);
    d.list().unwrap();
    assert_eq!(bearer(http.sent().last().unwrap()), Some("Bearer AT-drive"));
    d.forget(&OTHER);
    assert!(d.holds(&DRIVE) && !d.holds(&OTHER));
}

#[test]
fn a_lock_drops_every_token_and_forget_calls_nobody() {
    let http = FakeHttp::new();
    let (mut d, ..) = ready(&http);
    d.unlock(&OTHER, Secret::new("RT-other"));
    d.lock();
    assert!(!d.holds(&DRIVE) && !d.holds(&OTHER));
    assert_eq!(d.list().err(), Some(Kind::Auth));
    let n = http.sent().len();
    let (mut d2, ..) = ready(&http);
    d2.forget(&DRIVE);
    assert!(!d2.holds(&DRIVE));
    assert_eq!(http.sent().len(), n + 1); // only ready()'s own token request
}

#[test]
fn errors_map_as_on_the_phone() {
    let http = FakeHttp::new();
    let (mut d, sleeps, _) = ready(&http);
    http.ok(409, "{}");
    assert!(!d.create("a1", "dc1.x", b"x").unwrap());
    http.ok(404, "{}");
    assert_eq!(d.read("a1").unwrap(), None);
    http.ok(404, "{}");
    d.remove("a1").unwrap();
    http.ok(404, "{}");
    assert_eq!(d.update("a1", b"x").err(), Some(Kind::Missing));
    http.ok(403, r#"{"error":{"errors":[{"reason":"storageQuotaExceeded"}]}}"#);
    assert_eq!(d.create("a2", "dc1.y", b"x").err(), Some(Kind::Quota));
    http.ok(403, r#"{"error":{"errors":[{"reason":"insufficientPermissions"}]}}"#);
    assert_eq!(d.list().err(), Some(Kind::Refused));
    http.ok(409, "{}");
    assert_eq!(d.update("a1", b"x").err(), Some(Kind::Refused));
    http.ok(302, "");
    assert_eq!(d.list().err(), Some(Kind::Refused));
    assert!(sleeps.0.lock().unwrap().is_empty());
    // a rate limit is tried again; then it lands
    http.ok(403, r#"{"error":{"errors":[{"reason":"userRateLimitExceeded"}]}}"#).ok(429, "").ok(200, r#"{"files":[]}"#);
    d.list().unwrap();
    assert_eq!(sleeps.0.lock().unwrap().len(), 2);
    // Google's side failing three times is server
    http.ok(500, "").ok(502, "").ok(503, "");
    assert_eq!(d.list().err(), Some(Kind::Server));
    let s = sleeps.0.lock().unwrap().clone();
    assert!(s[0] >= 1000 && s[0] < 2000 && s[1] >= 2000 && s[1] < 3000, "{s:?}");
}

#[test]
fn network_failures_carry_their_kind_and_are_not_tried_again() {
    let http = FakeHttp::new();
    let (mut d, sleeps, _) = ready(&http);
    http.then(Err(NetFail::NotGoogle)).then(Err(NetFail::ProxyPassword)).then(Err(NetFail::Offline)).then(Err(NetFail::Other));
    assert_eq!(d.list().err(), Some(Kind::Inspected));
    assert_eq!(d.list().err(), Some(Kind::ProxyPassword));
    assert_eq!(d.list().err(), Some(Kind::Offline));
    assert_eq!(d.list().err(), Some(Kind::Refused));
    assert!(sleeps.0.lock().unwrap().is_empty());
    // the token request is behind the same wall
    let (mut d2, ..) = drive(&http);
    d2.unlock(&DRIVE, Secret::new("RT-1"));
    http.then(Err(NetFail::NotGoogle));
    assert_eq!(d2.authorize(&DRIVE).err(), Some(Kind::Inspected));
}

#[test]
fn the_listing_follows_every_page_and_refuses_a_loop_or_a_bad_answer() {
    let http = FakeHttp::new();
    let (mut d, ..) = ready(&http);
    http.ok(200, r#"{"nextPageToken":"p2","files":[{"id":"a1","name":"dc1.a","size":"12"}]}"#)
        .ok(200, r#"{"files":[{"id":"a2","name":"dc1.b","size":"0"}]}"#);
    let files = d.list().unwrap();
    assert_eq!(files.iter().map(|f| (f.id.as_str(), f.name.as_str(), f.size)).collect::<Vec<_>>(), vec![("a1", "dc1.a", 12), ("a2", "dc1.b", 0)]);
    let sent = http.sent();
    assert!(sent[2].query.iter().any(|(k, v)| k == "pageToken" && v == "p2"));
    http.ok(200, r#"{"nextPageToken":"p2","files":[]}"#).ok(200, r#"{"nextPageToken":"p2","files":[]}"#);
    assert_eq!(d.list().err(), Some(Kind::Refused));
    for bad in [r#"{"files":[{"id":"a/1","name":"n","size":"1"}]}"#, r#"{"files":[{"id":"a1","name":"n","size":12}]}"#, r#"{"files":{}}"#, "not json"] {
        http.ok(200, bad);
        assert_eq!(d.list().err(), Some(Kind::Refused), "{bad}");
    }
}

#[test]
fn calls_check_what_they_are_given_and_what_comes_back() {
    let http = FakeHttp::new();
    let (mut d, ..) = ready(&http);
    assert_eq!(d.generate_ids(0).err(), Some(Kind::Refused));
    assert_eq!(d.generate_ids(1001).err(), Some(Kind::Refused));
    assert_eq!(d.create("a/1", "n", b"x").err(), Some(Kind::Refused));
    assert_eq!(d.create("a1", "bad name", b"x").err(), Some(Kind::Refused));
    assert_eq!(d.read("..").err(), Some(Kind::Refused));
    assert_eq!(d.remove("").err(), Some(Kind::Refused));
    http.ok(200, r#"{"ids":["a1"]}"#);
    assert_eq!(d.generate_ids(2).err(), Some(Kind::Refused));
    http.ok(200, r#"{"id":"other"}"#);
    assert_eq!(d.create("a1", "dc1.x", b"x").err(), Some(Kind::Refused));
}

#[test]
fn a_create_is_one_multipart_upload_into_the_app_folder_under_the_given_id() {
    let http = FakeHttp::new();
    let (mut d, ..) = ready(&http);
    http.ok(200, r#"{"id":"a1"}"#).ok(200, r#"{"id":"a1"}"#);
    let bytes = b"\x00\x01sealed\xff".to_vec();
    d.create("a1", "dc1.x", &bytes).unwrap();
    d.update("a1", &bytes).unwrap();
    let sent = http.sent();
    let c = &sent[1];
    let ct = header(c, "Content-Type").unwrap();
    let boundary = ct.strip_prefix("multipart/related; boundary=").unwrap();
    let body = &c.body;
    let text = String::from_utf8_lossy(body);
    assert!(text.contains(r#"{"id":"a1","name":"dc1.x","parents":["appDataFolder"]}"#));
    assert!(body.windows(bytes.len()).any(|w| w == bytes.as_slice()));
    assert!(text.ends_with(&format!("--{boundary}--")));
    let u = &sent[2];
    assert_eq!(u.method, "PATCH");
    assert_eq!(u.body, bytes);
    assert_eq!(header(u, "Content-Type"), Some("application/octet-stream"));
}
