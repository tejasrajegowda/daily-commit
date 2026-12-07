// What crosses to the page: the same shapes the phone's Vault plugin answers (src/vault/plugin.ts), pinned here and
// in tests/device/desktopVault.test.ts.
use hello_keys::wire;
use hello_keys::*;
use serde_json::json;

#[test]
fn an_open_answers_in_the_plugin_shape() {
    assert_eq!(wire::opened(&Opened::Key(vec![7u8; 32].into())), json!({ "kind": "Key", "masterKey": "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc" }));
    assert_eq!(wire::opened(&Opened::Data(b"CANARY".to_vec().into())), json!({ "kind": "Data", "payload": "Q0FOQVJZ" }));
    assert_eq!(wire::opened(&Opened::Cancelled), json!({ "kind": "Cancelled" }));
    assert_eq!(wire::opened(&Opened::Missing), json!({ "kind": "Missing" }));
}

#[test]
fn status_names_modes_flavours_and_what_can_be_enrolled() {
    let s = Status { modes: vec![Mode::PhoneLock], flavours: vec![(Mode::PhoneLock, Flavour::Data)], enrollable: vec![Mode::PhoneLock] };
    assert_eq!(wire::status(&s), json!({ "modes": ["phone-lock"], "flavours": { "phone-lock": "data" }, "enrollable": ["phone-lock"] }));
    let none = Status { modes: vec![], flavours: vec![], enrollable: vec![] };
    assert_eq!(wire::status(&none), json!({ "modes": [], "flavours": {}, "enrollable": [] }));
}

#[test]
fn what_the_page_sends_is_read_strictly() {
    assert_eq!(wire::mode("phone-lock"), Ok(Mode::PhoneLock));
    assert_eq!(wire::mode("own-code"), Ok(Mode::OwnCode));
    assert_eq!(wire::mode("fingerprint"), Ok(Mode::Fingerprint));
    assert_eq!(wire::mode("Phone-Lock"), Err(StoreError::BadInput));
    assert_eq!(wire::flavour(None), Ok(Flavour::Master));
    assert_eq!(wire::flavour(Some("master")), Ok(Flavour::Master));
    assert_eq!(wire::flavour(Some("data")), Ok(Flavour::Data));
    assert_eq!(wire::flavour(Some("key")), Err(StoreError::BadInput));
    assert_eq!(wire::secret("Q0FOQVJZ").unwrap().to_vec(), b"CANARY".to_vec());
    for bad in ["Q0FOQVJZ==", "Q0FO+VJZ", "Q0FO/VJZ", "not base64!"] {
        assert_eq!(wire::secret(bad).map(|_| ()), Err(StoreError::BadInput), "{bad}");
    }
}

#[test]
fn an_error_names_its_kind_only() {
    assert_eq!(wire::error(&StoreError::NotSupported), "not-supported");
    assert_eq!(wire::error(&StoreError::ModeNotOffered), "mode-not-offered");
    assert_eq!(wire::error(&StoreError::BadSize), "bad-size");
    assert_eq!(wire::error(&StoreError::BadInput), "bad-input");
    assert_eq!(wire::error(&StoreError::Io), "io");
}
