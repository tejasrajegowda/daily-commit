//! What crosses to the page, in the phone's Vault plugin shapes (src/vault/plugin.ts). A key or payload crosses as
//! base64url text, for a moment, as it does over the phone's bridge.
use crate::{Flavour, Mode, Opened, Status, StoreError};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde_json::{Map, Value, json};
use zeroize::Zeroizing;

pub fn opened(o: &Opened) -> Value {
    match o {
        Opened::Key(k) => json!({ "kind": "Key", "masterKey": URL_SAFE_NO_PAD.encode(&**k) }),
        Opened::Data(p) => json!({ "kind": "Data", "payload": URL_SAFE_NO_PAD.encode(&**p) }),
        Opened::Cancelled => json!({ "kind": "Cancelled" }),
        Opened::Missing => json!({ "kind": "Missing" }),
    }
}

pub fn status(s: &Status) -> Value {
    let names = |modes: &[Mode]| modes.iter().map(|m| Value::from(m.name())).collect::<Vec<_>>();
    let flavours: Map<String, Value> = s.flavours.iter().map(|(m, f)| (m.name().to_string(), Value::from(f.name()))).collect();
    json!({ "modes": names(&s.modes), "flavours": flavours, "enrollable": names(&s.enrollable) })
}

pub fn mode(text: &str) -> Result<Mode, StoreError> {
    Mode::ALL.into_iter().find(|m| m.name() == text).ok_or(StoreError::BadInput)
}

/// A missing flavour is a master copy, as on the phone.
pub fn flavour(text: Option<&str>) -> Result<Flavour, StoreError> {
    match text {
        None => Ok(Flavour::Master),
        Some(t) => Flavour::from_name(t).ok_or(StoreError::BadInput),
    }
}

/// The key or payload the page sends: base64url without padding, nothing else.
pub fn secret(text: &str) -> Result<Zeroizing<Vec<u8>>, StoreError> {
    URL_SAFE_NO_PAD.decode(text).map(Zeroizing::new).map_err(|_| StoreError::BadInput)
}

/// What a refusal tells the page: its kind, never anything it was about.
pub fn error(e: &StoreError) -> &'static str {
    match e {
        StoreError::NotSupported => "not-supported",
        StoreError::ModeNotOffered => "mode-not-offered",
        StoreError::BadSize => "bad-size",
        StoreError::BadInput => "bad-input",
        StoreError::Io => "io",
    }
}
