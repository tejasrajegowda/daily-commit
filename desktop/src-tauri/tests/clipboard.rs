//! The clipboard, on a window station beside the one in use: each has a clipboard of its own. Windows gives a program that
//! may not name one the same one every time, so what an earlier run left there may still be in it.

#[path = "../src/clipboard.rs"]
mod clipboard;

use clipboard::Copies;
use std::time::{Duration, Instant};
use windows_sys::Win32::Foundation::HWND;
use windows_sys::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, GetClipboardData, IsClipboardFormatAvailable, OpenClipboard, RegisterClipboardFormatW, SetClipboardData,
};
use windows_sys::Win32::System::Memory::{GMEM_MOVEABLE, GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock};
use windows_sys::Win32::System::StationsAndDesktops::{
    CreateDesktopW, CreateWindowStationW, GetProcessWindowStation, GetUserObjectInformationW, SetProcessWindowStation, SetThreadDesktop, UOI_NAME,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{CreateWindowExW, HWND_MESSAGE};

const TEXT: u32 = 13;
const ALL: u32 = 0x1000_0000;

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain([0]).collect()
}

fn window() -> HWND {
    // SAFETY: a plain window of a class Windows has, on this thread.
    let hwnd = unsafe {
        CreateWindowExW(0, wide("STATIC").as_ptr(), std::ptr::null(), 0, 0, 0, 0, 0, HWND_MESSAGE, std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null())
    };
    assert!(!hwnd.is_null());
    hwnd
}

/// What the clipboard holds under a format.
fn held(format: u32) -> Option<Vec<u8>> {
    // SAFETY: opened and closed here; a block of the size Windows says it has.
    unsafe {
        assert_ne!(OpenClipboard(std::ptr::null_mut()), 0);
        let block = GetClipboardData(format);
        let bytes = (!block.is_null()).then(|| {
            let at = GlobalLock(block).cast::<u8>();
            let bytes = std::slice::from_raw_parts(at, GlobalSize(block)).to_vec();
            GlobalUnlock(block);
            bytes
        });
        CloseClipboard();
        bytes
    }
}

fn text() -> Option<String> {
    held(TEXT).map(|b| String::from_utf16(&b.chunks_exact(2).map(|c| u16::from_ne_bytes([c[0], c[1]])).take_while(|c| *c != 0).collect::<Vec<_>>()).unwrap())
}

/// The name of the window station this test is on: the one in use, with the person's own clipboard, is WinSta0.
fn station() -> String {
    let (mut name, mut bytes) = ([0u16; 128], 0u32);
    // SAFETY: a buffer of the size it is said to have.
    let read = unsafe { GetUserObjectInformationW(GetProcessWindowStation(), UOI_NAME, name.as_mut_ptr().cast(), size_of_val(&name) as u32, &mut bytes) };
    assert_ne!(read, 0);
    String::from_utf16_lossy(&name[..(bytes as usize / 2).saturating_sub(1)])
}

/// Another program copies.
fn other_copies(hwnd: HWND) {
    // SAFETY: opened and closed here.
    unsafe {
        assert_ne!(OpenClipboard(hwnd), 0);
        EmptyClipboard();
        let block = GlobalAlloc(GMEM_MOVEABLE, 4);
        GlobalLock(block).cast::<[u16; 2]>().write([u16::from(b'x'), 0]);
        GlobalUnlock(block);
        assert!(!SetClipboardData(TEXT, block).is_null());
        CloseClipboard();
    }
}

#[test]
fn a_copy_is_marked_and_cleared_and_never_anybody_elses() {
    // SAFETY: another window station and a desktop on it, before this test has any window.
    unsafe {
        let before = GetProcessWindowStation();
        let station = CreateWindowStationW(std::ptr::null(), 0, ALL, std::ptr::null());
        assert!(!station.is_null() && SetProcessWindowStation(station) != 0 && !std::ptr::eq(GetProcessWindowStation(), before));
        let desktop = CreateDesktopW(wide("own").as_ptr(), std::ptr::null(), std::ptr::null(), 0, ALL, std::ptr::null());
        assert!(!desktop.is_null() && SetThreadDesktop(desktop) != 0);
    }
    assert!(station().starts_with("Service-"), "{} may be the one in use: nothing is copied there", station());
    let (ours, theirs) = (window(), window());
    // SAFETY: opened and closed here.
    unsafe { assert!(OpenClipboard(theirs) != 0 && EmptyClipboard() != 0 && CloseClipboard() != 0) };
    assert_eq!(text(), None);
    let copies = Copies::default();

    assert!(!copies.clear_any(ours), "nothing was copied");
    let one = copies.copy(ours, "CANARY-TEST one\ntwo ä €").unwrap();
    assert_eq!(text().as_deref(), Some("CANARY-TEST one\r\ntwo ä €"));
    for (name, no) in [("ExcludeClipboardContentFromMonitorProcessing", false), ("CanIncludeInClipboardHistory", true), ("CanUploadToCloudClipboard", true)] {
        // SAFETY: a text that outlives the call.
        let format = unsafe { RegisterClipboardFormatW(wide(name).as_ptr()) };
        assert_ne!(unsafe { IsClipboardFormatAvailable(format) }, 0, "{name}");
        assert!(!no || held(format).unwrap()[..4] == [0; 4], "{name} says no");
    }

    let two = copies.copy(ours, "CANARY-TEST two").unwrap();
    assert!(!copies.clear(ours, one), "the first copy's time is up, and the second is there");
    assert_eq!(text().as_deref(), Some("CANARY-TEST two"));
    assert!(copies.clear(ours, two));
    assert_eq!(text(), None);

    let three = copies.copy(ours, "CANARY-TEST three").unwrap();
    other_copies(theirs);
    assert!(!copies.clear(ours, three) && !copies.clear_any(ours), "somebody else's copy stays");
    assert_eq!(text().as_deref(), Some("x"));

    copies.copy(ours, "CANARY-TEST four").unwrap();
    assert!(copies.clear_any(ours), "at the app's end");
    assert_eq!(text(), None);

    // another program holds the clipboard open: no copy, no waiting for ever, and what was there stays
    other_copies(theirs);
    let (held_open, is_open) = std::sync::mpsc::channel();
    let (go, wait) = std::sync::mpsc::channel::<()>();
    let other = std::thread::spawn(move || {
        // SAFETY: opened and closed on this thread.
        unsafe { assert_ne!(OpenClipboard(std::ptr::null_mut()), 0) };
        held_open.send(()).unwrap();
        let _ = wait.recv_timeout(Duration::from_secs(20));
        unsafe { CloseClipboard() };
    });
    is_open.recv_timeout(Duration::from_secs(5)).unwrap();
    let since = Instant::now();
    assert_eq!(copies.copy(ours, "CANARY-TEST five"), None);
    assert!(since.elapsed() < Duration::from_secs(3));
    go.send(()).unwrap();
    other.join().unwrap();
    assert_eq!(text().as_deref(), Some("x"));
}
