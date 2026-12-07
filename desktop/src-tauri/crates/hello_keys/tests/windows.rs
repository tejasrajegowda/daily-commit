// Checks against the real Windows Hello API on this PC that never show a prompt (as in spike 0D.2).
#![cfg(windows)]
use hello_keys::{KeyProvider, Refusal, SignOutcome};
use hello_keys::hello::WindowsHello;

#[test]
fn asking_whether_hello_is_set_up_never_prompts() {
    // IsSupportedAsync shows no UI; either answer is fine here
    let _ = WindowsHello.supported();
}

#[test]
fn opening_a_key_that_was_never_made_is_not_found_without_a_prompt() {
    match WindowsHello.open_and_sign("dc-test-never-created", &hello_keys::challenge()) {
        SignOutcome::Refused(Refusal::NotFound) => {}
        SignOutcome::Refused(r) => panic!("expected NotFound, got {r:?}"),
        SignOutcome::Signed(_) => panic!("a key that was never made signed"),
    }
}
