//! Windows Hello through `KeyCredentialManager` (WinRT), from the app's own process (route of spike 0D.2).
//!
//! The Hello dialog belongs to another process. From a desktop app Windows can open it behind other windows, and
//! `KeyCredentialManager` takes no owner window, so while a request is open the dialog is brought to the front
//! whenever a new one appears (as Chromium's Hello code does). Nothing here ever logs a signature or a key.
use crate::{KeyProvider, Refusal, SignOutcome, refusal_of};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use windows::Security::Credentials::{KeyCredential, KeyCredentialCreationOption, KeyCredentialManager, KeyCredentialStatus};
use windows::Security::Cryptography::CryptographicBuffer;
use windows::core::{Array, HSTRING};
use zeroize::Zeroizing;

pub struct WindowsHello;

/// The longest a request keeps bringing the dialog forward.
const PROMPT_FORWARD_SECS: u64 = 120;

/// How the dialog that is open now is closed.
static OPEN: Mutex<Option<Box<dyn Fn() + Send>>> = Mutex::new(None);

/// Closes the Hello dialog, if this app has one open: it is answered as backed out. For the lock, which must not leave a
/// question behind that the last page asked.
pub fn close_prompt() {
    if let Some(close) = OPEN.lock().unwrap_or_else(|e| e.into_inner()).take() {
        close();
    }
}

/// Waits for a request that asks the person, which `close_prompt` can end meanwhile.
macro_rules! asked {
    ($request:expr) => {
        $request.and_then(|op| {
            let open = op.clone();
            *OPEN.lock().unwrap_or_else(|e| e.into_inner()) = Some(Box::new(move || drop(open.Cancel())));
            let answer = op.join();
            *OPEN.lock().unwrap_or_else(|e| e.into_inner()) = None;
            answer
        })
    };
}

/// Brings the Hello dialog forward while it lives; stops when dropped.
struct PromptForward(Arc<AtomicBool>);

impl PromptForward {
    fn start() -> Self {
        use windows_sys::Win32::UI::WindowsAndMessaging::{FindWindowW, SetForegroundWindow};
        let stop = Arc::new(AtomicBool::new(false));
        let seen = stop.clone();
        std::thread::spawn(move || {
            let class: Vec<u16> = "Credential Dialog Xaml Host\0".encode_utf16().collect();
            let mut last = 0usize;
            let end = std::time::Instant::now() + std::time::Duration::from_secs(PROMPT_FORWARD_SECS);
            while !seen.load(Ordering::Relaxed) && std::time::Instant::now() < end {
                let h = unsafe { FindWindowW(class.as_ptr(), std::ptr::null()) };
                if !h.is_null() && h as usize != last {
                    unsafe { SetForegroundWindow(h) };
                    last = h as usize;
                }
                std::thread::sleep(std::time::Duration::from_millis(200));
            }
        });
        PromptForward(stop)
    }
}

impl Drop for PromptForward {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Relaxed);
    }
}

fn credential(r: windows::core::Result<windows::Security::Credentials::KeyCredentialRetrievalResult>) -> Result<KeyCredential, Refusal> {
    let r = r.map_err(|_| Refusal::Failed)?;
    let status = r.Status().map_err(|_| Refusal::Failed)?;
    if status != KeyCredentialStatus::Success {
        return Err(refusal_of(status.0));
    }
    r.Credential().map_err(|_| Refusal::Failed)
}

fn open(name: &str) -> Result<KeyCredential, Refusal> {
    credential(KeyCredentialManager::OpenAsync(&HSTRING::from(name)).and_then(|op| op.join()))
}

fn create(name: &str) -> Result<KeyCredential, Refusal> {
    credential(asked!(KeyCredentialManager::RequestCreateAsync(&HSTRING::from(name), KeyCredentialCreationOption::ReplaceExisting)))
}

fn sign(cred: &KeyCredential, challenge: &[u8; 32]) -> SignOutcome {
    let run = || -> windows::core::Result<SignOutcome> {
        let buf = CryptographicBuffer::CreateFromByteArray(challenge)?;
        let r = asked!(cred.RequestSignAsync(&buf))?;
        let status = r.Status()?;
        if status != KeyCredentialStatus::Success {
            return Ok(SignOutcome::Refused(refusal_of(status.0)));
        }
        let mut out = Array::<u8>::new();
        CryptographicBuffer::CopyToByteArray(&r.Result()?, &mut out)?;
        let signature = Zeroizing::new(out.to_vec());
        out.iter_mut().for_each(|b| *b = 0);
        Ok(SignOutcome::Signed(signature))
    };
    run().unwrap_or(SignOutcome::Refused(Refusal::Failed))
}

impl KeyProvider for WindowsHello {
    fn supported(&self) -> bool {
        KeyCredentialManager::IsSupportedAsync().and_then(|op| op.join()).unwrap_or(false)
    }

    fn open_or_create_and_sign(&self, name: &str, challenge: &[u8; 32]) -> SignOutcome {
        let _forward = PromptForward::start();
        // an existing key is kept, so the copy it already seals keeps opening until the new one opens back
        let cred = match open(name) {
            Ok(c) => c,
            Err(Refusal::NotFound) => match create(name) {
                Ok(c) => c,
                Err(r) => return SignOutcome::Refused(r),
            },
            Err(r) => return SignOutcome::Refused(r),
        };
        sign(&cred, challenge)
    }

    fn open_and_sign(&self, name: &str, challenge: &[u8; 32]) -> SignOutcome {
        let cred = match open(name) {
            Ok(c) => c,
            Err(r) => return SignOutcome::Refused(r),
        };
        let _forward = PromptForward::start();
        sign(&cred, challenge)
    }

    fn delete(&self, name: &str) {
        let _ = KeyCredentialManager::DeleteAsync(&HSTRING::from(name)).and_then(|op| op.join());
    }
}
