//! The door to the Drive under locks: a lock asked for while a call is out on the network is never overtaken by what the
//! next unlock asks, and nothing asked before a lock runs, answers or is tried again after it.
mod common;

use common::{FakeHttp, token_json};
use drive_sync::door::Door;
use drive_sync::drive::{Clock, Drive, Pause};
use drive_sync::error::Kind;
use drive_sync::http::{Http, NetFail, Response};
use drive_sync::oauth::{Client, DRIVE, Secret};
use drive_sync::routes::Request;
use std::sync::mpsc::{Receiver, Sender, channel};
use std::sync::{Arc, Mutex};
use std::time::Duration;

struct Still;
impl Clock for Still {
    fn now_ms(&self) -> u64 {
        0
    }
}
struct NoPause;
impl Pause for NoPause {
    fn sleep(&self, _ms: u64) {}
}

/// Says when a request reached the network, and holds its answer until told.
struct Held {
    inner: FakeHttp,
    reached: Mutex<Sender<()>>,
    go: Mutex<Receiver<()>>,
}
impl Http for Held {
    fn send(&self, req: &Request) -> Result<Response, NetFail> {
        self.reached.lock().unwrap().send(()).unwrap();
        self.go.lock().unwrap().recv_timeout(Duration::from_secs(10)).expect("the test lets the answer go");
        self.inner.send(req)
    }
}

fn door(http: Arc<dyn Http>) -> Door {
    Door::new(Drive::new(http, Some(Client::new("cid", "csecret")), Box::new(NoPause), Box::new(Still)))
}

/// A door over a held network, with refresh token RT-1 handed in.
fn held() -> (Arc<Door>, FakeHttp, Receiver<()>, Sender<()>) {
    let (fake, (reached, at), (go, wait)) = (FakeHttp::new(), channel(), channel());
    let d = Arc::new(door(Arc::new(Held { inner: fake.clone(), reached: Mutex::new(reached), go: Mutex::new(wait) })));
    d.call(d.now(), |x| {
        x.unlock(&DRIVE, Secret::new("RT-1"));
        Ok(())
    })
    .unwrap();
    (d, fake, at, go)
}

#[test]
fn a_lock_during_a_call_drops_the_tokens_before_the_next_unlock_is_heard() {
    let (d, fake, at, go) = held();
    fake.ok(200, &token_json("AT-1", None));
    let (one, asked) = (d.clone(), d.now());
    let call = std::thread::spawn(move || one.call(asked, |x| x.authorize(&DRIVE).map(|_| ())));
    at.recv_timeout(Duration::from_secs(10)).unwrap();
    d.ask_lock(); // at once: it never waits for the network
    let (two, asked) = (d.clone(), d.now());
    let next = std::thread::spawn(move || two.call(asked, |x| Ok(x.holds(&DRIVE))));
    go.send(()).unwrap();
    assert_eq!(call.join().unwrap(), Err(Kind::Refused), "what it got after the lock is dropped");
    assert_eq!(next.join().unwrap(), Ok(false), "the next unlock finds no token of the last one");
}

#[test]
fn a_call_asked_before_a_lock_never_runs_after_it() {
    let http = FakeHttp::new();
    let d = door(Arc::new(http.clone()));
    let asked = d.now();
    d.lock();
    assert_eq!(d.call(asked, |x| Ok(x.unlock(&DRIVE, Secret::new("RT-1")))), Err(Kind::Refused));
    assert_eq!(d.call(d.now(), |x| Ok(x.holds(&DRIVE))), Ok(false));
    assert!(http.sent().is_empty());
}

#[test]
fn a_lock_ends_the_tries_of_a_call_google_failed() {
    let (d, fake, at, go) = held();
    fake.ok(200, &token_json("AT-1", None)).ok(503, "").ok(200, r#"{"files":[]}"#);
    let (one, asked) = (d.clone(), d.now());
    let call = std::thread::spawn(move || one.call(asked, |x| x.list().map(|_| ())));
    at.recv_timeout(Duration::from_secs(10)).unwrap();
    go.send(()).unwrap(); // the token
    at.recv_timeout(Duration::from_secs(10)).unwrap();
    d.ask_lock();
    go.send(()).unwrap(); // the 503
    assert_eq!(call.join().unwrap(), Err(Kind::Refused));
    assert_eq!(fake.left(), 1, "not sent again after the lock");
}

#[test]
fn a_lock_with_no_call_out_drops_the_tokens_at_once() {
    let d = door(Arc::new(FakeHttp::new()));
    d.call(d.now(), |x| Ok(x.unlock(&DRIVE, Secret::new("RT-1")))).unwrap();
    assert_eq!(d.call(d.now(), |x| Ok(x.holds(&DRIVE))), Ok(true));
    d.lock();
    assert_eq!(d.call(d.now(), |x| Ok(x.holds(&DRIVE))), Ok(false));
}

#[test]
fn a_sign_in_a_lock_overtakes_ends_and_keeps_nothing() {
    let http = FakeHttp::new();
    let d = door(Arc::new(http.clone()));
    let got = d.sign_in(d.now(), &DRIVE, Duration::from_secs(10), &mut |_url| {
        d.ask_lock();
        Ok(())
    });
    assert_eq!(got.err(), Some(Kind::Auth));
    assert_eq!(d.call(d.now(), |x| Ok(x.holds(&DRIVE))), Ok(false));
    assert!(http.sent().is_empty());
}

#[test]
fn a_sign_in_that_a_lock_overtook_in_the_queue_never_opens_the_browser() {
    let (d, fake, at, go) = held();
    fake.ok(200, &token_json("AT-1", None));
    let (one, asked) = (d.clone(), d.now());
    let call = std::thread::spawn(move || one.call(asked, |x| x.authorize(&DRIVE).map(|_| ())));
    at.recv_timeout(Duration::from_secs(10)).unwrap(); // a call is out: the sign-in waits for its turn
    let (two, asked) = (d.clone(), d.now());
    let sign_in = std::thread::spawn(move || {
        let mut opened = 0;
        let got = two.sign_in(asked, &DRIVE, Duration::from_secs(10), &mut |_url| {
            opened += 1;
            Err(Kind::Refused)
        });
        (got.err(), opened)
    });
    std::thread::sleep(Duration::from_millis(100));
    d.ask_lock();
    go.send(()).unwrap();
    let _ = call.join();
    assert_eq!(sign_in.join().unwrap(), (Some(Kind::Refused), 0));
}
