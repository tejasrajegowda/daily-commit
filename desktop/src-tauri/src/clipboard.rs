//! The clipboard, for the copy button of a Back Pocket line. Windows can keep a history of what was copied, and carry it
//! to other devices: a copy made here is marked to stay out of both, always, since the app promises that it is forgotten.
//! It is cleared when its time is up, and when the app ends, unless something else has been copied since.

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use windows_sys::Win32::Foundation::{GlobalFree, HWND};
use windows_sys::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, GetClipboardOwner, OpenClipboard, RegisterClipboardFormatW, SetClipboardData,
};
use windows_sys::Win32::System::Memory::{GMEM_MOVEABLE, GlobalAlloc, GlobalLock, GlobalUnlock};

const CF_UNICODETEXT: u32 = 13;
/// Windows' own marks (Microsoft, "Clipboard Formats", Cloud Clipboard and Clipboard History Formats). The first one's
/// being there is enough; the other two hold a number, and 0 says no.
const KEPT_OUT: [&str; 3] = ["ExcludeClipboardContentFromMonitorProcessing", "CanIncludeInClipboardHistory", "CanUploadToCloudClipboard"];
/// Another program may have the clipboard open for a moment.
const TRIES: u32 = 10;
const BETWEEN: Duration = Duration::from_millis(20);

/// The open clipboard, closed again whatever happens.
struct Opened;

impl Opened {
    fn by(hwnd: HWND) -> Option<Opened> {
        for left in (0..TRIES).rev() {
            // SAFETY: a plain request; `Opened` closes it.
            if unsafe { OpenClipboard(hwnd) } != 0 {
                return Some(Opened);
            }
            if left > 0 {
                std::thread::sleep(BETWEEN);
            }
        }
        None
    }
}

impl Drop for Opened {
    fn drop(&mut self) {
        // SAFETY: this thread opened it.
        unsafe { CloseClipboard() };
    }
}

/// Hands bytes to the open clipboard, which owns them from then on.
fn put(_open: &Opened, format: u32, bytes: &[u8]) -> bool {
    // SAFETY: a block of the length that is written into it; it is ours to free only if the clipboard didn't take it.
    unsafe {
        let block = GlobalAlloc(GMEM_MOVEABLE, bytes.len());
        if block.is_null() {
            return false;
        }
        let at = GlobalLock(block).cast::<u8>();
        if !at.is_null() {
            std::ptr::copy_nonoverlapping(bytes.as_ptr(), at, bytes.len());
            GlobalUnlock(block);
            if !SetClipboardData(format, block).is_null() {
                return true;
            }
        }
        GlobalFree(block);
        false
    }
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain([0]).collect()
}

/// The app's copies: which one is the latest.
#[derive(Default)]
pub struct Copies(AtomicU64);

impl Copies {
    /// Puts the words on the clipboard, in the name of the app's window. Answers the copy's number, or none if the
    /// clipboard couldn't be had: then whatever was there is untouched, or nothing is.
    pub fn copy(&self, hwnd: *mut core::ffi::c_void, words: &str) -> Option<u64> {
        let open = Opened::by(hwnd)?;
        // SAFETY: the clipboard is open, by this thread.
        if unsafe { EmptyClipboard() } == 0 {
            return None;
        }
        // the marks go first: a copy that can't be marked is not made
        let marked = KEPT_OUT.iter().all(|name| {
            // SAFETY: a text that outlives the call.
            let format = unsafe { RegisterClipboardFormatW(wide(name).as_ptr()) };
            format != 0 && put(&open, format, &0u32.to_ne_bytes())
        });
        let text: Vec<u8> = wide(&words.replace("\r\n", "\n").replace('\n', "\r\n")).iter().flat_map(|c| c.to_ne_bytes()).collect();
        if !marked || !put(&open, CF_UNICODETEXT, &text) {
            // SAFETY: as above. No half a copy stays.
            unsafe { EmptyClipboard() };
            return None;
        }
        Some(self.0.fetch_add(1, Ordering::SeqCst) + 1)
    }

    /// Clears that copy, if it is the app's latest and nothing else has been copied since.
    pub fn clear(&self, hwnd: *mut core::ffi::c_void, copy: u64) -> bool {
        self.0.load(Ordering::SeqCst) == copy && self.clear_any(hwnd)
    }

    /// Clears the app's copy, whichever it is, if it is still there.
    pub fn clear_any(&self, hwnd: *mut core::ffi::c_void) -> bool {
        // SAFETY: a plain reading. What the window owns is the app's own copy: a copy made by hand on the page belongs
        // to the web engine's window.
        let ours = || self.0.load(Ordering::SeqCst) > 0 && std::ptr::eq(unsafe { GetClipboardOwner() }, hwnd);
        // looked at before opening it, which would disturb others for nothing, and again once nobody can change it
        if !ours() {
            return false;
        }
        let Some(_open) = Opened::by(hwnd) else { return false };
        // SAFETY: the clipboard is open, by this thread.
        ours() && unsafe { EmptyClipboard() } != 0
    }
}
