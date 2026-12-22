//! One app for one record. Two open copies would each hold the record in memory and write over each other's words, so
//! the first one takes a file in the app's own folder for as long as it lives (Windows lets go of it however the app
//! ends). A second start brings the first one's window to the front and ends. One whose window is hidden is closing, or
//! still starting: it is waited for.

use std::fs::{File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::Path;
use std::time::{Duration, Instant};

const LOCK_FILE: &str = "app.lock";
/// A closing app gives its page 10 s to lock, and a page loaded anew 10 s more.
pub const WAIT: Duration = Duration::from_secs(25);
const LOOK_AGAIN: Duration = Duration::from_millis(100);

/// The hold on the record's folder: this app is the only one for as long as it is kept.
#[derive(Debug)]
pub struct Only(#[allow(dead_code)] File);

/// What a start finds.
#[derive(Debug)]
pub enum Start {
    First(Only),
    /// another app has the record, and its window is in front now
    Shown,
    /// another app has it, and no window of it can be reached from here
    Elsewhere,
}

/// Takes the folder for this app, or answers `None` while another one has it.
fn take(folder: &Path) -> io::Result<Option<Only>> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Foundation::ERROR_SHARING_VIOLATION;
    use windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ;
    std::fs::create_dir_all(folder)?;
    // others may read whose it is, and never write to it while this one is open
    match OpenOptions::new().write(true).create(true).truncate(false).share_mode(FILE_SHARE_READ).open(folder.join(LOCK_FILE)) {
        Ok(mut file) => {
            file.set_len(0)?;
            file.write_all(std::process::id().to_string().as_bytes())?;
            Ok(Some(Only(file)))
        }
        Err(e) if e.raw_os_error() == Some(ERROR_SHARING_VIOLATION as i32) => Ok(None),
        Err(e) => Err(e),
    }
}

/// The process that has the folder, as it wrote itself down.
fn holder(folder: &Path) -> Option<u32> {
    let mut text = String::new();
    File::open(folder.join(LOCK_FILE)).ok()?.take(16).read_to_string(&mut text).ok()?;
    text.parse().ok()
}

/// The first app on this folder, or what became of the one that is there. `show` brings a process's window to the
/// front, and says whether it had one to show.
pub fn start(folder: &Path, wait: Duration, show: impl Fn(u32) -> bool) -> io::Result<Start> {
    let since = Instant::now();
    loop {
        if let Some(only) = take(folder)? {
            return Ok(Start::First(only));
        }
        if holder(folder).is_some_and(&show) {
            return Ok(Start::Shown);
        }
        if since.elapsed() >= wait {
            return Ok(Start::Elsewhere);
        }
        std::thread::sleep(LOOK_AGAIN);
    }
}

/// Brings that process's window to the front, out of the taskbar if it is there. A hidden one is left alone: it is
/// closing, or not ready yet.
pub fn show(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::{HWND, LPARAM};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetClassNameW, GetWindowThreadProcessId, IsIconic, IsWindowVisible, SW_RESTORE, SetForegroundWindow, ShowWindowAsync,
    };
    struct Look {
        pid: u32,
        found: HWND,
    }
    unsafe extern "system" fn look(hwnd: HWND, data: LPARAM) -> i32 {
        // SAFETY: `data` is the caller's own `Look`, alive for the whole call; a buffer of the length it is given with.
        unsafe {
            let look = &mut *(data as *mut Look);
            let (mut pid, mut name) = (0, [0u16; 64]);
            GetWindowThreadProcessId(hwnd, &mut pid);
            let len = GetClassNameW(hwnd, name.as_mut_ptr(), name.len() as i32).max(0) as usize;
            // by its class: the framework has a helper window that nobody sees and Windows calls visible
            if pid != look.pid || IsWindowVisible(hwnd) == 0 || String::from_utf16_lossy(&name[..len]) != "Tauri Window" {
                return 1;
            }
            look.found = hwnd;
        }
        0
    }
    let mut seen = Look { pid, found: std::ptr::null_mut() };
    // SAFETY: `seen` outlives the call; the rest are plain requests about a window, which may be gone by then.
    unsafe {
        EnumWindows(Some(look), &raw mut seen as LPARAM);
        if seen.found.is_null() {
            return false;
        }
        if IsIconic(seen.found) != 0 {
            ShowWindowAsync(seen.found, SW_RESTORE);
        }
        SetForegroundWindow(seen.found);
    }
    true
}

/// Says that the record is open where this screen can't show it.
pub fn say_elsewhere() {
    use windows_sys::Win32::UI::WindowsAndMessaging::{MB_ICONINFORMATION, MB_OK, MessageBoxW};
    let wide = |s: &str| s.encode_utf16().chain([0]).collect::<Vec<u16>>();
    let (text, title) = (wide("Daily Commit is already open, and its window can't be reached from here. Close it there first."), wide("Daily Commit"));
    // SAFETY: two texts that outlive the call, and no owner window.
    unsafe { MessageBoxW(std::ptr::null_mut(), text.as_ptr(), title.as_ptr(), MB_OK | MB_ICONINFORMATION) };
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    fn folder(name: &str) -> std::path::PathBuf {
        let folder = std::env::temp_dir().join("dc-desktop-single").join(format!("{}-{name}", std::process::id()));
        std::fs::create_dir_all(&folder).unwrap();
        folder
    }

    const SOON: Duration = Duration::from_millis(250);

    #[test]
    fn the_first_has_the_folder_until_it_ends() {
        let folder = folder("first").join("not there yet");
        let one = take(&folder).unwrap().expect("nobody has it");
        assert!(take(&folder).unwrap().is_none());
        assert_eq!(holder(&folder), Some(std::process::id()), "a second one can read whose it is");
        drop(one);
        assert!(take(&folder).unwrap().is_some());
    }

    #[test]
    fn a_shorter_number_leaves_nothing_of_a_longer_one() {
        let folder = folder("number");
        std::fs::write(folder.join(LOCK_FILE), "123456789012").unwrap();
        let _one = take(&folder).unwrap().unwrap();
        assert_eq!(holder(&folder), Some(std::process::id()));
    }

    #[test]
    fn a_second_start_shows_the_first_ones_window() {
        let folder = folder("second");
        let _one = take(&folder).unwrap().unwrap();
        let asked = Cell::new(0);
        let got = start(&folder, SOON, |pid| { asked.set(pid); true }).unwrap();
        assert!(matches!(got, Start::Shown), "{got:?}");
        assert_eq!(asked.get(), std::process::id());
    }

    #[test]
    fn a_closing_one_is_waited_for_and_one_out_of_reach_is_said_to_be() {
        let folder = folder("closing");
        let mut one = Some(take(&folder).unwrap().unwrap());
        let looks = Cell::new(0);
        let one_goes = std::cell::RefCell::new(&mut one);
        let got = start(&folder, Duration::from_secs(5), |_| {
            looks.set(looks.get() + 1);
            if looks.get() == 3 {
                one_goes.borrow_mut().take();
            }
            false
        });
        assert!(matches!(got.unwrap(), Start::First(_)));
        assert_eq!(looks.get(), 3);
        let _one = take(&folder).unwrap().unwrap();
        let since = Instant::now();
        assert!(matches!(start(&folder, SOON, |_| false).unwrap(), Start::Elsewhere));
        assert!(since.elapsed() >= SOON);
    }

    #[test]
    fn a_folder_that_cannot_be_had_is_an_error_and_never_another_app() {
        let folder = folder("broken");
        std::fs::create_dir_all(folder.join(LOCK_FILE)).unwrap(); // a folder where the file belongs
        assert!(take(&folder).is_err());
    }

    #[test]
    fn only_the_apps_own_window_is_one_to_show() {
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            CreateWindowExW, DestroyWindow, IsWindowVisible, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_POPUP, WS_VISIBLE,
        };
        let me = std::process::id();
        assert!(!show(me), "no window at all");
        // like the framework's helper: nobody can see it (it has no size), and Windows calls it visible
        let class: Vec<u16> = "STATIC\0".encode_utf16().collect();
        // SAFETY: a plain window of a class Windows has, made and destroyed on this thread.
        unsafe {
            let ex = WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE;
            let hwnd = CreateWindowExW(ex, class.as_ptr(), std::ptr::null(), WS_POPUP | WS_VISIBLE, 0, 0, 0, 0, std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null());
            assert!(!hwnd.is_null() && IsWindowVisible(hwnd) != 0);
            let shown = show(me);
            DestroyWindow(hwnd);
            assert!(!shown);
        }
    }
}
