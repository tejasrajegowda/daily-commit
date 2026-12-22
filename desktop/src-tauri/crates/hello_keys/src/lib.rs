//! The PC's device copies (Task 7.2; Rulings T0-4, T0-5). A copy holds the vault's master key (a full PC) or a
//! words-off PC's data payload, sealed with AES-256-GCM under a key that only a Windows Hello gesture gives back:
//! Hello's own key (`KeyCredentialManager`, in the TPM where the PC has one) signs a fixed challenge, and
//! HKDF-SHA256 turns the signature into the wrapping key. Windows Hello is the PC's own lock (PIN, fingerprint or
//! face), so its copy is the `phone-lock` mode; the PC offers no other.
//!
//! The same promises as the phone's vault plugin: one copy per mode; a new copy waits beside the current one and is
//! written only once it opened back; a restart drops a copy not opened back yet; a copy whose Hello key is gone, or
//! that doesn't open under it, is `Missing`. Every payload handed in is zero-filled whatever happens, and the copy
//! file holds only sealed bytes.

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::path::PathBuf;
use zeroize::{Zeroize, Zeroizing};

#[cfg(windows)]
pub mod hello;
pub mod wire;

/// HKDF info for the wrapping key (`PURPOSES.winhello` in src/vault/purposes.ts).
pub const INFO: &[u8] = b"dc/winhello/v1";
/// The challenge Hello signs is SHA-256 of this (`PURPOSES.winhelloChallenge`).
pub const CHALLENGE_LABEL: &[u8] = b"dc/winhello/challenge/v1";
/// The master key's length.
pub const MASTER_BYTES: usize = 32;
/// The largest data payload (`MAX_DATA_BYTES` in src/vault/plugin.ts).
pub const MAX_DATA_BYTES: usize = 4096;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    PhoneLock,
    OwnCode,
    Fingerprint,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Flavour {
    Master,
    Data,
}

/// Why a gesture gave no signature.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
    /// the Hello key isn't there
    NotFound,
    /// the person backed out, or chose another way in
    Cancelled,
    /// anything else (Hello locked after too many tries, an error)
    Failed,
}

pub enum SignOutcome {
    Signed(Zeroizing<Vec<u8>>),
    Refused(Refusal),
}

/// Windows Hello as the store needs it; a fake stands in for it in tests.
pub trait KeyProvider {
    /// whether a Hello gesture is set up for this Windows user (never prompts)
    fn supported(&self) -> bool;
    /// opens the named key, or makes it if there is none, and signs `challenge`: one gesture
    fn open_or_create_and_sign(&self, name: &str, challenge: &[u8; 32]) -> SignOutcome;
    /// opens the named key (`NotFound` if it isn't there, without a prompt) and signs `challenge`
    fn open_and_sign(&self, name: &str, challenge: &[u8; 32]) -> SignOutcome;
    /// deletes the named key; deleting one that isn't there does nothing
    fn delete(&self, name: &str);
}

/// What an open gave back.
pub enum Opened {
    Key(Zeroizing<Vec<u8>>),
    Data(Zeroizing<Vec<u8>>),
    Cancelled,
    Missing,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StoreError {
    /// no Windows Hello set up for this user
    NotSupported,
    /// the PC makes only a phone-lock (Windows Hello) copy
    ModeNotOffered,
    /// a master key that isn't 32 bytes, or a payload outside 1 to 4096 bytes
    BadSize,
    /// what the page sent can't be read
    BadInput,
    /// the copy file couldn't be written, or is there and couldn't be read now
    Io,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Status {
    /// the copies that exist now
    pub modes: Vec<Mode>,
    pub flavours: Vec<(Mode, Flavour)>,
    /// the modes a copy can be made for now: phone-lock where Hello is set up, else none
    pub enrollable: Vec<Mode>,
}

impl Mode {
    pub const ALL: [Mode; 3] = [Mode::PhoneLock, Mode::OwnCode, Mode::Fingerprint];
    pub fn name(self) -> &'static str {
        match self {
            Mode::PhoneLock => "phone-lock",
            Mode::OwnCode => "own-code",
            Mode::Fingerprint => "fingerprint",
        }
    }
}

impl Flavour {
    pub fn name(self) -> &'static str {
        match self {
            Flavour::Master => "master",
            Flavour::Data => "data",
        }
    }
    pub fn from_name(s: &str) -> Option<Flavour> {
        match s {
            "master" => Some(Flavour::Master),
            "data" => Some(Flavour::Data),
            _ => None,
        }
    }
}

/// The fixed challenge: SHA-256 of its label, so every run asks Hello for the same signature.
pub fn challenge() -> [u8; 32] {
    Sha256::digest(CHALLENGE_LABEL).into()
}

/// HKDF-SHA256(signature, no salt, `dc/winhello/v1`) → 32 bytes.
pub fn wrapping_key(signature: &[u8]) -> Zeroizing<[u8; 32]> {
    let mut k = Zeroizing::new([0u8; 32]);
    hkdf::Hkdf::<Sha256>::new(None, signature).expand(INFO, &mut *k).expect("32 bytes is a valid HKDF length");
    k
}

const IV_BYTES: usize = 12;
const TAG_BYTES: usize = 16;

/// `iv(12) | AES-256-GCM(key, payload, aad)`, with a fresh IV.
pub fn seal(key: &[u8; 32], payload: &[u8], aad: &[u8]) -> Vec<u8> {
    let mut iv = [0u8; IV_BYTES];
    getrandom::fill(&mut iv).expect("the system's random source");
    let mut out = iv.to_vec();
    out.extend(Aes256Gcm::new(key.into()).encrypt(Nonce::from_slice(&iv), Payload { msg: payload, aad }).expect("AES-GCM seal"));
    out
}

/// Opens `seal`'s output; `None` for any other key, slot or a damaged blob.
pub fn open(key: &[u8; 32], blob: &[u8], aad: &[u8]) -> Option<Zeroizing<Vec<u8>>> {
    if blob.len() < IV_BYTES + TAG_BYTES {
        return None;
    }
    Aes256Gcm::new(key.into())
        .decrypt(Nonce::from_slice(&blob[..IV_BYTES]), Payload { msg: &blob[IV_BYTES..], aad })
        .ok()
        .map(Zeroizing::new)
}

/// A Hello `KeyCredentialStatus` other than Success, as the store reads it.
pub fn refusal_of(status: i32) -> Refusal {
    match status {
        2 => Refusal::NotFound,
        3 | 4 => Refusal::Cancelled, // backed out, or chose the password instead
        _ => Refusal::Failed,
    }
}

/// What a sealed copy is bound to: moved to another mode or relabelled, it no longer opens.
fn slot(mode: Mode, flavour: Flavour) -> Vec<u8> {
    format!("{}|{}", mode.name(), flavour.name()).into_bytes()
}

/// The copy file: one sealed copy per mode, nothing else.
#[derive(Serialize, Deserialize, Default)]
struct CopyFile {
    format: u32,
    copies: BTreeMap<String, SavedCopy>,
}

#[derive(Serialize, Deserialize, Clone)]
struct SavedCopy {
    flavour: String,
    /// base64url of `seal`'s output
    blob: String,
}

const FILE_FORMAT: u32 = 1;

fn b64(bytes: &[u8]) -> String {
    base64::Engine::encode(&base64::engine::general_purpose::URL_SAFE_NO_PAD, bytes)
}

fn from_b64(text: &str) -> Option<Vec<u8>> {
    base64::Engine::decode(&base64::engine::general_purpose::URL_SAFE_NO_PAD, text).ok()
}

/// A new copy made at enrol, kept in memory only until it opens back.
enum Waiting {
    Copy { mode: Mode, flavour: Flavour, blob: Vec<u8>, key: Zeroizing<[u8; 32]> },
    /// the gesture at enrol gave no signature: the open back answers this, with no second prompt
    Refused { mode: Mode, cancelled: bool },
}

impl Waiting {
    fn mode(&self) -> Mode {
        match self {
            Waiting::Copy { mode, .. } | Waiting::Refused { mode, .. } => *mode,
        }
    }
}

pub struct KeyStore<P: KeyProvider> {
    provider: P,
    file: PathBuf,
    key_name: String,
    waiting: Option<Waiting>,
}

impl<P: KeyProvider> KeyStore<P> {
    pub fn new(provider: P, file: PathBuf, key_name: &str) -> Self {
        KeyStore { provider, file, key_name: key_name.to_string(), waiting: None }
    }

    /// The copies on disk; a file that is missing or isn't one holds none (its copies are gone, as a lost key's are). One
    /// that is there but can't be read now (another program holds it) is `Io`, never "no copies".
    fn read(&self) -> Result<CopyFile, StoreError> {
        let none = || CopyFile { format: FILE_FORMAT, copies: BTreeMap::new() };
        match std::fs::read(&self.file) {
            Ok(bytes) => Ok(serde_json::from_slice::<CopyFile>(&bytes).ok().filter(|f| f.format == FILE_FORMAT).unwrap_or_else(none)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(none()),
            Err(_) => Err(StoreError::Io),
        }
    }

    /// Writes the copy file whole: a new file beside it, on the disk itself, then renamed over it, so a power cut
    /// leaves the old file or the new one, never a part.
    fn write(&self, f: &CopyFile) -> Result<(), StoreError> {
        let bytes = serde_json::to_vec(f).map_err(|_| StoreError::Io)?;
        if let Some(dir) = self.file.parent() {
            std::fs::create_dir_all(dir).map_err(|_| StoreError::Io)?;
        }
        let next = self.file.with_extension("next");
        std::fs::File::create(&next)
            .and_then(|mut file| std::io::Write::write_all(&mut file, &bytes).and_then(|()| file.sync_all()))
            .map_err(|_| StoreError::Io)?;
        std::fs::rename(&next, &self.file).map_err(|_| StoreError::Io)
    }

    pub fn status(&self) -> Result<Status, StoreError> {
        let f = self.read()?;
        let mut modes = Vec::new();
        let mut flavours = Vec::new();
        for mode in Mode::ALL {
            if let Some(c) = f.copies.get(mode.name()) {
                modes.push(mode);
                flavours.push((mode, Flavour::from_name(&c.flavour).unwrap_or(Flavour::Master)));
            }
        }
        let enrollable = if self.provider.supported() { vec![Mode::PhoneLock] } else { vec![] };
        Ok(Status { modes, flavours, enrollable })
    }

    /// Makes a new copy of `payload` for a mode: one Hello gesture, which opens the PC's Hello key (or makes it, if
    /// there is none) and signs the challenge. The copy waits, in memory, until `unwrap` opens it back; the copy it
    /// replaces keeps working until then. `payload` is zero-filled whatever happens.
    pub fn enrol(&mut self, mode: Mode, flavour: Flavour, payload: &mut [u8]) -> Result<(), StoreError> {
        let result = self.enrol_inner(mode, flavour, payload);
        payload.zeroize();
        result
    }

    fn enrol_inner(&mut self, mode: Mode, flavour: Flavour, payload: &[u8]) -> Result<(), StoreError> {
        if mode != Mode::PhoneLock {
            return Err(StoreError::ModeNotOffered);
        }
        let size_ok = match flavour {
            Flavour::Master => payload.len() == MASTER_BYTES,
            Flavour::Data => (1..=MAX_DATA_BYTES).contains(&payload.len()),
        };
        if !size_ok {
            return Err(StoreError::BadSize);
        }
        if !self.provider.supported() {
            return Err(StoreError::NotSupported);
        }
        self.waiting = None;
        self.waiting = Some(match self.provider.open_or_create_and_sign(&self.key_name, &challenge()) {
            SignOutcome::Signed(signature) => {
                let key = wrapping_key(&signature);
                let blob = seal(&key, payload, &slot(mode, flavour));
                Waiting::Copy { mode, flavour, blob, key }
            }
            SignOutcome::Refused(r) => Waiting::Refused { mode, cancelled: r == Refusal::Cancelled },
        });
        Ok(())
    }

    /// Opens a mode's copy. A copy waiting since enrol opens back under the key that gesture gave (no second
    /// prompt), and only then is written, replacing the mode's old copy; otherwise the stored copy, after one gesture.
    pub fn unwrap(&mut self, mode: Mode) -> Result<Opened, StoreError> {
        if self.waiting.as_ref().is_some_and(|w| w.mode() == mode) {
            return match self.waiting.take() {
                Some(Waiting::Copy { mode, flavour, blob, key }) => {
                    let Some(plain) = open(&key, &blob, &slot(mode, flavour)) else { return Ok(Opened::Missing) };
                    let mut f = self.read()?;
                    f.copies.insert(mode.name().to_string(), SavedCopy { flavour: flavour.name().to_string(), blob: b64(&blob) });
                    self.write(&f)?;
                    Ok(answer(flavour, plain))
                }
                Some(Waiting::Refused { cancelled, .. }) => Ok(if cancelled { Opened::Cancelled } else { Opened::Missing }),
                None => Ok(Opened::Missing),
            };
        }
        let f = self.read()?;
        let Some(saved) = f.copies.get(mode.name()) else { return Ok(Opened::Missing) };
        let (Some(flavour), Some(blob)) = (Flavour::from_name(&saved.flavour), from_b64(&saved.blob)) else { return Ok(Opened::Missing) };
        match self.provider.open_and_sign(&self.key_name, &challenge()) {
            SignOutcome::Signed(signature) => {
                let key = wrapping_key(&signature);
                Ok(open(&key, &blob, &slot(mode, flavour)).map_or(Opened::Missing, |plain| answer(flavour, plain)))
            }
            SignOutcome::Refused(Refusal::NotFound) => Ok(Opened::Missing),
            // backed out, or Hello couldn't ask now: the copy stays, and the passphrase is the way in
            SignOutcome::Refused(_) => Ok(Opened::Cancelled),
        }
    }

    /// The PC has no own code.
    pub fn verify_code(&mut self) -> Opened {
        Opened::Missing
    }

    /// Deletes a mode's copy (and a copy of it waiting). When that took the last copy and none is waiting, the Hello
    /// key goes too; removing a mode that isn't there touches nothing, so a copy waiting under the key keeps it.
    pub fn remove(&mut self, mode: Mode) -> Result<(), StoreError> {
        let dropped = self.waiting.as_ref().is_some_and(|w| w.mode() == mode);
        if dropped {
            self.waiting = None;
        }
        let mut f = self.read()?;
        let removed = f.copies.remove(mode.name()).is_some();
        if removed {
            self.write(&f)?;
        }
        if (removed || dropped) && f.copies.is_empty() && self.waiting.is_none() {
            self.provider.delete(&self.key_name);
        }
        Ok(())
    }

    /// Drops a copy waiting since enrol, and the key it was sealed under.
    pub fn forget_waiting(&mut self) {
        self.waiting = None;
    }
}

fn answer(flavour: Flavour, plain: Zeroizing<Vec<u8>>) -> Opened {
    match flavour {
        Flavour::Master => Opened::Key(plain),
        Flavour::Data => Opened::Data(plain),
    }
}
