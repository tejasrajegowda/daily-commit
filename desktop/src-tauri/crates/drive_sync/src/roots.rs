//! Which certificates the PC trusts for Google's two hosts (P13 on the PC, Ruling T0-9): only Google's own roots,
//! GTS Root R1–R4 and GlobalSign ECC Root CA - R4, as published at pki.goog (taken 2026-12-09; their key pins equal
//! the phone's, a test reads both). Like the phone's pins they lapse on 2027-11-28, after which the ordinary
//! Mozilla roots (webpki-roots) are used instead, so an app left un-updated is never locked out. Never the Windows
//! store, so a certificate a network or a program added there is not trusted.

use sha2::{Digest, Sha256};
use ureq::tls::{Certificate, RootCerts};

const PEMS: [&[u8]; 5] = [
    include_bytes!("../roots/gtsr1.pem"),
    include_bytes!("../roots/gtsr2.pem"),
    include_bytes!("../roots/gtsr3.pem"),
    include_bytes!("../roots/gtsr4.pem"),
    include_bytes!("../roots/gsr4.pem"),
];

/// 2027-11-28T00:00:00Z, the phone's pin expiry.
pub const PINS_EXPIRE_UNIX: u64 = 1_827_360_000;

/// The five roots.
pub fn pinned_roots() -> Vec<Certificate<'static>> {
    PEMS.iter().map(|pem| Certificate::from_pem(pem).expect("a bundled root parses").to_owned()).collect()
}

/// What to trust at this time (seconds since 1970).
pub fn trusted(now_unix: u64) -> RootCerts {
    if now_unix < PINS_EXPIRE_UNIX { RootCerts::new_with_certs(&pinned_roots()) } else { RootCerts::WebPki }
}

/// What to trust now.
pub fn trusted_now() -> RootCerts {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    trusted(now)
}

/// SHA-256 of a certificate's subjectPublicKeyInfo (the pin the phone holds), read from its DER.
pub fn spki_sha256(cert: &[u8]) -> Option<[u8; 32]> {
    // Certificate ::= SEQUENCE { tbsCertificate SEQUENCE { [0] version?, serial, signature, issuer, validity,
    // subject, subjectPublicKeyInfo, ... }, ... }
    let (_, cert_body, _) = tlv(cert)?;
    let (_, mut tbs, _) = tlv(cert_body)?;
    let mut index = 0;
    loop {
        let (tag, _, rest) = tlv(tbs)?;
        let whole = &tbs[..tbs.len() - rest.len()];
        let field = if tag == 0xa0 { None } else { index += 1; Some(index) };
        if field == Some(6) {
            return Some(Sha256::digest(whole).into());
        }
        tbs = rest;
    }
}

/// One DER element: its tag, its contents, and what follows it.
fn tlv(b: &[u8]) -> Option<(u8, &[u8], &[u8])> {
    let tag = *b.first()?;
    let first = *b.get(1)? as usize;
    let (len, head) = if first < 0x80 {
        (first, 2)
    } else {
        let n = first & 0x7f;
        if n == 0 || n > 4 {
            return None;
        }
        let mut len = 0usize;
        for i in 0..n {
            len = (len << 8) | *b.get(2 + i)? as usize;
        }
        (len, 2 + n)
    };
    let end = head.checked_add(len)?;
    Some((tag, b.get(head..end)?, b.get(end..)?))
}
