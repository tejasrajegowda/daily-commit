use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use drive_sync::roots::{PINS_EXPIRE_UNIX, pinned_roots, spki_sha256, trusted};
use ureq::tls::RootCerts;

/// The pins the phone holds (android/.../res/xml/network_security_config.xml), read from that file.
fn phone_pins() -> (Vec<String>, String) {
    let xml = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../../android/app/src/main/res/xml/network_security_config.xml")).unwrap();
    let pins = xml
        .split("<pin digest=\"SHA-256\">")
        .skip(1)
        .map(|s| s.split("</pin>").next().unwrap().trim().to_owned())
        .collect();
    let expiry = xml.split("expiration=\"").nth(1).unwrap().split('"').next().unwrap().to_owned();
    (pins, expiry)
}

#[test]
fn the_pc_trusts_exactly_the_five_google_roots_the_phone_pins() {
    let roots = pinned_roots();
    assert_eq!(roots.len(), 5);
    let mut ours: Vec<String> = roots.iter().map(|c| STANDARD.encode(spki_sha256(c.der()).unwrap())).collect();
    let (mut phone, _) = phone_pins();
    ours.sort();
    phone.sort();
    assert_eq!(ours, phone);
}

#[test]
fn the_pins_lapse_on_the_phones_date_to_the_ordinary_roots() {
    let (_, expiry) = phone_pins();
    assert_eq!(expiry, "2027-11-28");
    assert_eq!(PINS_EXPIRE_UNIX, 1_827_360_000); // 2027-11-28T00:00:00Z
    assert!(matches!(trusted(PINS_EXPIRE_UNIX - 1), RootCerts::Specific(c) if c.len() == 5));
    assert!(matches!(trusted(PINS_EXPIRE_UNIX), RootCerts::WebPki));
}
