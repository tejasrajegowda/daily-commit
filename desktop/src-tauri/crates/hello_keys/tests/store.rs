// The PC's device copies over a fake Windows Hello: the same promises the phone's vault plugin keeps (one copy per
// mode, a new copy kept only once it opened back, a restart drops a copy not opened back yet), plus the PC's own:
// only phone-lock (any Hello gesture), every payload buffer zero-filled, the copy file holding neither key nor payload.
use hello_keys::*;
use std::cell::RefCell;
use std::path::PathBuf;
use std::rc::Rc;

#[derive(Default)]
struct FakeHello {
    supported: bool,
    /// the Hello key that exists now, by generation; a signature is made from it
    key: Option<u8>,
    generation: u8,
    /// what the next gesture does instead of signing
    next: Vec<Refusal>,
    log: Vec<String>,
}

#[derive(Clone)]
struct Fake(Rc<RefCell<FakeHello>>);

fn signature(key: u8, challenge: &[u8; 32]) -> Vec<u8> {
    (0..256).map(|i| challenge[i % 32] ^ key ^ (i as u8)).collect()
}

impl Fake {
    fn new() -> Self {
        Fake(Rc::new(RefCell::new(FakeHello { supported: true, ..Default::default() })))
    }
    fn refuse_next(&self, r: Refusal) {
        self.0.borrow_mut().next.push(r);
    }
    fn log(&self) -> Vec<String> {
        self.0.borrow().log.clone()
    }
    /// a Hello reset: the key is gone (and a later enrol makes a new one)
    fn reset(&self) {
        self.0.borrow_mut().key = None;
    }
    fn gesture(&self, s: &mut FakeHello) -> Option<SignOutcome> {
        s.next.pop().map(SignOutcome::Refused)
    }
}

impl KeyProvider for Fake {
    fn supported(&self) -> bool {
        self.0.borrow().supported
    }
    fn open_or_create_and_sign(&self, name: &str, challenge: &[u8; 32]) -> SignOutcome {
        let mut s = self.0.borrow_mut();
        s.log.push(format!("open-or-create-sign {name}"));
        if let Some(r) = self.gesture(&mut s) {
            return r;
        }
        if s.key.is_none() {
            s.generation += 1;
            s.key = Some(s.generation);
        }
        SignOutcome::Signed(signature(s.key.unwrap(), challenge).into())
    }
    fn open_and_sign(&self, name: &str, challenge: &[u8; 32]) -> SignOutcome {
        let mut s = self.0.borrow_mut();
        s.log.push(format!("open-sign {name}"));
        let Some(key) = s.key else { return SignOutcome::Refused(Refusal::NotFound) };
        if let Some(r) = self.gesture(&mut s) {
            return r;
        }
        SignOutcome::Signed(signature(key, challenge).into())
    }
    fn delete(&self, name: &str) {
        let mut s = self.0.borrow_mut();
        s.log.push(format!("delete {name}"));
        s.key = None;
    }
}

struct Dir(PathBuf);
impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn dir(test: &str) -> Dir {
    let d = std::env::temp_dir().join(format!("dc-hello-keys-{test}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    Dir(d)
}

fn store(fake: &Fake, d: &Dir) -> KeyStore<Fake> {
    KeyStore::new(fake.clone(), d.0.join("device-copies.json"), "dc-test-key")
}

fn key_bytes(o: Opened) -> Vec<u8> {
    match o {
        Opened::Key(k) => k.to_vec(),
        other => panic!("expected Key, got {}", kind(&other)),
    }
}

fn kind(o: &Opened) -> &'static str {
    match o {
        Opened::Key(_) => "Key",
        Opened::Data(_) => "Data",
        Opened::Cancelled => "Cancelled",
        Opened::Missing => "Missing",
    }
}

fn master(b: u8) -> Vec<u8> {
    vec![b; MASTER_BYTES]
}

#[test]
fn a_master_copy_round_trips_and_opens_again_after_a_restart() {
    let (fake, d) = (Fake::new(), dir("master"));
    let mut s = store(&fake, &d);
    s.enrol(Mode::PhoneLock, Flavour::Master, &mut master(7)).unwrap();
    assert_eq!(key_bytes(s.unwrap(Mode::PhoneLock).unwrap()), master(7));
    let st = s.status().unwrap();
    assert_eq!(st.modes, vec![Mode::PhoneLock]);
    assert_eq!(st.flavours, vec![(Mode::PhoneLock, Flavour::Master)]);
    // one gesture at enrol; the open back after it needs none
    assert_eq!(fake.log(), vec!["open-or-create-sign dc-test-key"]);

    let mut again = store(&fake, &d);
    assert_eq!(key_bytes(again.unwrap(Mode::PhoneLock).unwrap()), master(7));
    assert_eq!(fake.log().last().unwrap(), "open-sign dc-test-key");
}

#[test]
fn a_data_copy_round_trips_as_data() {
    let (fake, d) = (Fake::new(), dir("data"));
    let payload = b"CANARY-TEST words-off payload".repeat(10);
    let mut s = store(&fake, &d);
    s.enrol(Mode::PhoneLock, Flavour::Data, &mut payload.clone()).unwrap();
    match s.unwrap(Mode::PhoneLock).unwrap() {
        Opened::Data(p) => assert_eq!(p.to_vec(), payload),
        other => panic!("expected Data, got {}", kind(&other)),
    }
    assert_eq!(s.status().unwrap().flavours, vec![(Mode::PhoneLock, Flavour::Data)]);
    match store(&fake, &d).unwrap(Mode::PhoneLock).unwrap() {
        Opened::Data(p) => assert_eq!(p.to_vec(), payload),
        other => panic!("expected Data, got {}", kind(&other)),
    }
}

#[test]
fn a_missing_copy_or_key_is_missing() {
    let (fake, d) = (Fake::new(), dir("missing"));
    let mut s = store(&fake, &d);
    assert_eq!(kind(&s.unwrap(Mode::PhoneLock).unwrap()), "Missing");
    assert!(fake.log().is_empty(), "no copy: no prompt");

    s.enrol(Mode::PhoneLock, Flavour::Master, &mut master(1)).unwrap();
    s.unwrap(Mode::PhoneLock).unwrap();
    fake.reset(); // the Hello key is gone (a PIN reset)
    assert_eq!(kind(&store(&fake, &d).unwrap(Mode::PhoneLock).unwrap()), "Missing");

    // a new Hello key gives another signature: the old copy doesn't open under it
    let mut other = store(&fake, &d);
    other.enrol(Mode::PhoneLock, Flavour::Master, &mut master(2)).unwrap(); // makes generation 2, copy not kept yet
    drop(other);
    assert_eq!(kind(&store(&fake, &d).unwrap(Mode::PhoneLock).unwrap()), "Missing");
}

#[test]
fn the_payload_buffer_is_zero_filled_after_enrol_whatever_happens() {
    let (fake, d) = (Fake::new(), dir("zero"));
    let mut s = store(&fake, &d);
    let mut ok = master(9);
    s.enrol(Mode::PhoneLock, Flavour::Master, &mut ok).unwrap();
    assert!(ok.iter().all(|&b| b == 0), "after a copy is made");

    let mut wrong_mode = master(9);
    assert_eq!(s.enrol(Mode::OwnCode, Flavour::Master, &mut wrong_mode), Err(StoreError::ModeNotOffered));
    assert!(wrong_mode.iter().all(|&b| b == 0), "after a refused mode");

    let mut short = vec![9u8; 31];
    assert_eq!(s.enrol(Mode::PhoneLock, Flavour::Master, &mut short), Err(StoreError::BadSize));
    assert!(short.iter().all(|&b| b == 0), "after a wrong size");

    fake.refuse_next(Refusal::Cancelled);
    let mut cancelled = master(9);
    s.enrol(Mode::PhoneLock, Flavour::Master, &mut cancelled).unwrap();
    assert!(cancelled.iter().all(|&b| b == 0), "after a cancelled gesture");

    fake.0.borrow_mut().supported = false;
    let mut unsupported = master(9);
    assert_eq!(s.enrol(Mode::PhoneLock, Flavour::Master, &mut unsupported), Err(StoreError::NotSupported));
    assert!(unsupported.iter().all(|&b| b == 0), "with no Hello set up");
}

#[test]
fn a_gesture_backed_out_of_at_enrol_answers_cancelled_and_keeps_nothing() {
    let (fake, d) = (Fake::new(), dir("cancel-enrol"));
    let mut s = store(&fake, &d);
    fake.refuse_next(Refusal::Cancelled);
    s.enrol(Mode::PhoneLock, Flavour::Master, &mut master(3)).unwrap();
    assert_eq!(kind(&s.unwrap(Mode::PhoneLock).unwrap()), "Cancelled");
    assert!(s.status().unwrap().modes.is_empty());
    assert_eq!(fake.log().len(), 1, "the open back after a backed-out enrol asks no second gesture");

    fake.refuse_next(Refusal::Failed);
    s.enrol(Mode::PhoneLock, Flavour::Master, &mut master(3)).unwrap();
    assert_eq!(kind(&s.unwrap(Mode::PhoneLock).unwrap()), "Missing", "a gesture that failed: the copy never took");
    assert!(s.status().unwrap().modes.is_empty());
}

#[test]
fn a_gesture_backed_out_of_at_unlock_keeps_the_copy() {
    let (fake, d) = (Fake::new(), dir("cancel-unwrap"));
    let mut s = store(&fake, &d);
    s.enrol(Mode::PhoneLock, Flavour::Master, &mut master(4)).unwrap();
    s.unwrap(Mode::PhoneLock).unwrap();
    for r in [Refusal::Cancelled, Refusal::Failed] {
        fake.refuse_next(r);
        assert_eq!(kind(&s.unwrap(Mode::PhoneLock).unwrap()), "Cancelled");
    }
    assert_eq!(key_bytes(s.unwrap(Mode::PhoneLock).unwrap()), master(4));
}

#[test]
fn a_restart_drops_a_copy_not_opened_back_and_set_up_again_keeps_the_old_one_until_then() {
    let (fake, d) = (Fake::new(), dir("restart"));
    let mut s = store(&fake, &d);
    s.enrol(Mode::PhoneLock, Flavour::Master, &mut master(5)).unwrap();
    drop(s);
    let mut s = store(&fake, &d);
    assert!(s.status().unwrap().modes.is_empty(), "never opened back: never kept");
    assert_eq!(kind(&s.unwrap(Mode::PhoneLock).unwrap()), "Missing");

    s.enrol(Mode::PhoneLock, Flavour::Master, &mut master(5)).unwrap();
    s.unwrap(Mode::PhoneLock).unwrap();
    s.enrol(Mode::PhoneLock, Flavour::Master, &mut master(6)).unwrap();
    drop(s);
    assert_eq!(key_bytes(store(&fake, &d).unwrap(Mode::PhoneLock).unwrap()), master(5), "the old copy until the new one opens back");

    let mut s = store(&fake, &d);
    fake.refuse_next(Refusal::Cancelled);
    s.enrol(Mode::PhoneLock, Flavour::Master, &mut master(6)).unwrap();
    assert_eq!(kind(&s.unwrap(Mode::PhoneLock).unwrap()), "Cancelled");
    assert_eq!(key_bytes(s.unwrap(Mode::PhoneLock).unwrap()), master(5), "a set-up backed out of leaves the old copy working");

    s.enrol(Mode::PhoneLock, Flavour::Master, &mut master(6)).unwrap();
    assert_eq!(key_bytes(s.unwrap(Mode::PhoneLock).unwrap()), master(6));
    assert_eq!(key_bytes(store(&fake, &d).unwrap(Mode::PhoneLock).unwrap()), master(6));
}

#[test]
fn forgetting_the_waiting_copy_drops_it() {
    let (fake, d) = (Fake::new(), dir("forget"));
    let mut s = store(&fake, &d);
    s.enrol(Mode::PhoneLock, Flavour::Master, &mut master(8)).unwrap();
    s.forget_waiting();
    assert_eq!(kind(&s.unwrap(Mode::PhoneLock).unwrap()), "Missing");
}

#[test]
fn only_phone_lock_is_offered_on_the_pc() {
    let (fake, d) = (Fake::new(), dir("modes"));
    let mut s = store(&fake, &d);
    for m in [Mode::OwnCode, Mode::Fingerprint] {
        assert_eq!(s.enrol(m, Flavour::Master, &mut master(1)), Err(StoreError::ModeNotOffered));
        assert_eq!(kind(&s.unwrap(m).unwrap()), "Missing");
    }
    assert_eq!(kind(&s.verify_code()), "Missing");
    assert!(fake.log().is_empty(), "no prompt for a mode the PC never offers");
    assert_eq!(s.status().unwrap().enrollable, vec![Mode::PhoneLock]);
    fake.0.borrow_mut().supported = false;
    assert!(s.status().unwrap().enrollable.is_empty(), "no Hello set up: nothing can be enrolled");
    assert_eq!(s.enrol(Mode::PhoneLock, Flavour::Master, &mut master(1)), Err(StoreError::NotSupported));
}

#[test]
fn sizes_master_exactly_32_and_data_1_to_4096() {
    let (fake, d) = (Fake::new(), dir("sizes"));
    let mut s = store(&fake, &d);
    for (flavour, len, ok) in [
        (Flavour::Master, 31, false),
        (Flavour::Master, 33, false),
        (Flavour::Master, 32, true),
        (Flavour::Data, 0, false),
        (Flavour::Data, 4097, false),
        (Flavour::Data, 1, true),
        (Flavour::Data, MAX_DATA_BYTES, true),
    ] {
        let got = s.enrol(Mode::PhoneLock, flavour, &mut vec![1u8; len]);
        assert_eq!(got.is_ok(), ok, "{flavour:?} {len}");
        if !ok {
            assert_eq!(got, Err(StoreError::BadSize));
        }
    }
}

#[test]
fn removing_the_last_copy_deletes_the_hello_key() {
    let (fake, d) = (Fake::new(), dir("remove"));
    let mut s = store(&fake, &d);
    s.remove(Mode::OwnCode).unwrap(); // a mode that isn't there: nothing to do
    s.enrol(Mode::PhoneLock, Flavour::Master, &mut master(2)).unwrap();
    s.unwrap(Mode::PhoneLock).unwrap();
    s.remove(Mode::Fingerprint).unwrap();
    assert_eq!(s.status().unwrap().modes, vec![Mode::PhoneLock], "removing another mode leaves this copy");
    assert!(!fake.log().iter().any(|l| l.starts_with("delete")), "the key stays while a copy needs it");
    s.remove(Mode::PhoneLock).unwrap();
    assert!(s.status().unwrap().modes.is_empty());
    assert_eq!(fake.log().last().unwrap(), "delete dc-test-key");
    assert_eq!(kind(&store(&fake, &d).unwrap(Mode::PhoneLock).unwrap()), "Missing");

    // a waiting copy goes with remove
    s.enrol(Mode::PhoneLock, Flavour::Master, &mut master(2)).unwrap();
    s.remove(Mode::PhoneLock).unwrap();
    assert_eq!(kind(&s.unwrap(Mode::PhoneLock).unwrap()), "Missing");

    // removing another mode while a first copy waits keeps the key that copy is sealed under
    s.enrol(Mode::PhoneLock, Flavour::Master, &mut master(3)).unwrap();
    let deletes = fake.log().iter().filter(|l| l.starts_with("delete")).count();
    s.remove(Mode::OwnCode).unwrap();
    assert_eq!(fake.log().iter().filter(|l| l.starts_with("delete")).count(), deletes);
    assert_eq!(key_bytes(s.unwrap(Mode::PhoneLock).unwrap()), master(3));
    assert_eq!(key_bytes(store(&fake, &d).unwrap(Mode::PhoneLock).unwrap()), master(3));
}

#[test]
fn a_sealed_copy_is_bound_to_its_mode_and_flavour_and_the_file_holds_neither_key_nor_payload() {
    let (fake, d) = (Fake::new(), dir("bound"));
    let payload = master(0x5c);
    let mut s = store(&fake, &d);
    s.enrol(Mode::PhoneLock, Flavour::Master, &mut payload.clone()).unwrap();
    s.unwrap(Mode::PhoneLock).unwrap();
    let path = d.0.join("device-copies.json");
    let text = std::fs::read_to_string(&path).unwrap();
    let b64 = |b: &[u8]| base64::Engine::encode(&base64::engine::general_purpose::URL_SAFE_NO_PAD, b);
    assert!(!text.contains(&b64(&payload)[..20]), "payload in the file");
    let sig = signature(1, &challenge());
    assert!(!text.contains(&b64(&*wrapping_key(&sig))[..20]), "key in the file");
    assert!(!text.contains(&b64(&sig)[..20]), "signature in the file");

    // the same sealed bytes relabelled as data no longer open
    std::fs::write(&path, text.replace("\"master\"", "\"data\"")).unwrap();
    assert_eq!(kind(&store(&fake, &d).unwrap(Mode::PhoneLock).unwrap()), "Missing");
    // a file that isn't one holds no copy, never a crash; enrolling again writes a good one
    std::fs::write(&path, "not json").unwrap();
    assert!(store(&fake, &d).status().unwrap().modes.is_empty());
    assert_eq!(kind(&store(&fake, &d).unwrap(Mode::PhoneLock).unwrap()), "Missing");
    let mut s = store(&fake, &d);
    s.enrol(Mode::PhoneLock, Flavour::Master, &mut master(1)).unwrap();
    assert_eq!(key_bytes(s.unwrap(Mode::PhoneLock).unwrap()), master(1));
}

#[test]
fn the_challenge_and_wrapping_key_are_the_spike_proven_ones() {
    let hex = |b: &[u8]| b.iter().map(|x| format!("{x:02x}")).collect::<String>();
    assert_eq!(CHALLENGE_LABEL, b"dc/winhello/challenge/v1");
    assert_eq!(INFO, b"dc/winhello/v1");
    // vectors computed independently in spike 0D.2 (Python hashlib/hmac)
    assert_eq!(hex(&challenge()), "25d8d0bcb94bb0005feb53e18e11b648c0d22e67049264abf84b7364d2dba011");
    assert_eq!(hex(&*wrapping_key(&[0x5a; 256])), "ef77131a6ccb67e6686a54fa7e396599a6b31067aaa45f13a7a2d12a0e5c16ce");
}

#[test]
fn two_seals_of_one_payload_differ_and_each_opens_only_in_its_slot() {
    let key = wrapping_key(&[3; 256]);
    let a = seal(&key, b"CANARY-TEST", b"phone-lock|master");
    let b = seal(&key, b"CANARY-TEST", b"phone-lock|master");
    assert_ne!(a, b, "a fresh IV each time");
    assert_eq!(open(&key, &a, b"phone-lock|master").unwrap().to_vec(), b"CANARY-TEST".to_vec());
    assert!(open(&key, &a, b"phone-lock|data").is_none());
    assert!(open(&wrapping_key(&[4; 256]), &a, b"phone-lock|master").is_none());
    assert!(open(&key, &a[..20], b"phone-lock|master").is_none());
}

#[test]
fn hello_answers_map_to_what_the_app_knows() {
    // KeyCredentialStatus: 0 Success, 1 UnknownError, 2 NotFound, 3 UserCanceled, 4 UserPrefersPassword,
    // 5 CredentialAlreadyExists, 6 SecurityDeviceLocked
    assert_eq!(refusal_of(2), Refusal::NotFound);
    assert_eq!(refusal_of(3), Refusal::Cancelled);
    assert_eq!(refusal_of(4), Refusal::Cancelled);
    for code in [1, 5, 6, 99, -1] {
        assert_eq!(refusal_of(code), Refusal::Failed, "{code}");
    }
}

#[test]
fn a_copy_file_that_can_not_be_read_now_is_an_error_never_no_copies() {
    let (fake, d) = (Fake::new(), dir("unreadable"));
    // a folder in the file's place: there, but not readable as a file, as one another program holds open is
    std::fs::create_dir(d.0.join("device-copies.json")).unwrap();
    let mut s = store(&fake, &d);
    assert_eq!(s.status().err(), Some(StoreError::Io));
    assert_eq!(s.unwrap(Mode::PhoneLock).err(), Some(StoreError::Io));
    assert_eq!(s.remove(Mode::PhoneLock), Err(StoreError::Io));
    assert!(fake.log().is_empty(), "no prompt, and the Hello key is left alone");
}
