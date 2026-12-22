//! The web engine's environment, made here for the one setting neither Tauri nor wry offers: a crash of the web engine is
//! never reported to Microsoft (design §7: no crash reporting, ever). It then keeps what it wrote about the crash in its
//! own folder. That can hold pieces of the page that was open, so it is removed at every start and after every crash.

use std::path::{Path, PathBuf};
use std::sync::mpsc;
use webview2_com::CoreWebView2EnvironmentOptions;
use webview2_com::CreateCoreWebView2EnvironmentCompletedHandler;
use webview2_com::Microsoft::Web::WebView2::Win32::{
    CreateCoreWebView2EnvironmentWithOptions, ICoreWebView2Environment, ICoreWebView2Environment11, ICoreWebView2EnvironmentOptions,
};
use windows_core::{HSTRING, Interface, PCWSTR, PWSTR};
use windows_sys::Win32::Globalization::{GetUserDefaultUILanguage, LCIDToLocaleName};
use windows_sys::Win32::System::Com::{COINIT_APARTMENTTHREADED, CoInitializeEx};

/// What the shell asks of the web engine. `args` are the window's own browser arguments (`tauri.conf.json`), which an
/// environment made here would otherwise go without.
fn options(args: &str, language: &str) -> CoreWebView2EnvironmentOptions {
    let options = CoreWebView2EnvironmentOptions::default();
    // SAFETY: plain writes to a value nobody else has yet.
    unsafe {
        options.set_additional_browser_arguments(args.to_owned());
        options.set_language(language.to_owned());
        options.set_is_custom_crash_reporting_enabled(true);
    }
    options
}

/// The language Windows shows itself in, as wry gives it to the engine; empty for the engine's own choice.
fn windows_language() -> String {
    let mut name = [0u16; 85];
    // SAFETY: a buffer of the length it is given with.
    let len = unsafe { LCIDToLocaleName(u32::from(GetUserDefaultUILanguage()), name.as_mut_ptr(), name.len() as i32, 0) };
    String::from_utf16_lossy(&name[..usize::try_from(len - 1).unwrap_or(0)])
}

/// Makes the environment on `folder`. On the window's thread, whose messages run meanwhile.
pub fn environment(folder: &Path, args: &str) -> Result<ICoreWebView2Environment, String> {
    // the framework starts COM on this thread only with the first window, which is made after this; once more is no harm
    // SAFETY: a plain request about this thread, in the kind the framework asks for too.
    let com = unsafe { CoInitializeEx(std::ptr::null(), COINIT_APARTMENTTHREADED as u32) };
    if com < 0 {
        return Err(format!("COM can't be started here ({com:#x})"));
    }
    let (tx, rx) = mpsc::channel();
    let handler = CreateCoreWebView2EnvironmentCompletedHandler::create(Box::new(move |code, environment| {
        let _ = tx.send(code.map_err(|e| e.to_string()).and_then(|()| environment.ok_or_else(|| "no environment came".to_owned())));
        Ok(())
    }));
    let options = ICoreWebView2EnvironmentOptions::from(options(args, &windows_language()));
    // SAFETY: a call on this thread, with values that outlive it.
    unsafe { CreateCoreWebView2EnvironmentWithOptions(PCWSTR::null(), &HSTRING::from(folder), &options, &handler) }.map_err(|e| e.to_string())?;
    webview2_com::wait_with_pump(rx).map_err(|e| format!("{e:?}"))?
}

/// Where the engine keeps what it writes about a crash.
pub fn crash_folder(environment: &ICoreWebView2Environment) -> Result<PathBuf, String> {
    let mut path = PWSTR::null();
    // SAFETY: a text the engine allocates and `take_pwstr` frees.
    unsafe {
        let eleven: ICoreWebView2Environment11 = environment.cast().map_err(|e: windows_core::Error| e.to_string())?;
        eleven.FailureReportFolderPath(&mut path).map_err(|e| e.to_string())?;
    }
    Ok(PathBuf::from(webview2_com::take_pwstr(path)))
}

/// Removes what the engine wrote about crashes: the files in its folder, never another folder. Answers how many are left.
pub fn forget_crashes(folder: &Path) -> usize {
    let Ok(all) = std::fs::read_dir(folder) else { return 0 };
    all.flatten().filter(|e| e.file_type().is_ok_and(|t| t.is_file())).filter(|e| std::fs::remove_file(e.path()).is_err()).count()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_crash_is_never_reported_and_the_windows_own_arguments_go_along() {
        let options = options("--proxy-server=http://127.0.0.1:9", "en-GB");
        // SAFETY: plain reads of the test's own value.
        unsafe {
            assert!(options.is_custom_crash_reporting_enabled());
            assert_eq!(options.additional_browser_arguments(), "--proxy-server=http://127.0.0.1:9");
            assert_eq!(options.language(), "en-GB");
        }
    }

    #[test]
    fn the_real_engine_starts_on_a_thread_that_has_nothing_ready() {
        let folder = std::env::temp_dir().join("dc-desktop-engine").join(std::process::id().to_string());
        let own = folder.clone();
        // no page and no process of the engine is started by this: only what every window of the app would use
        let crashes = std::thread::spawn(move || environment(&own, "--proxy-server=http://127.0.0.1:9").and_then(|e| crash_folder(&e))).join().unwrap().unwrap();
        assert!(crashes.starts_with(&folder), "{crashes:?} is not in {folder:?}");
    }

    #[test]
    fn windows_has_a_language() {
        let name = windows_language();
        assert!(name.len() >= 2 && !name.contains('\0'), "{name:?}");
    }

    #[test]
    fn what_a_crash_left_goes_and_nothing_beside_it() {
        let folder = std::env::temp_dir().join("dc-desktop-crashes").join(std::process::id().to_string());
        std::fs::create_dir_all(folder.join("kept")).unwrap();
        for name in ["a.dmp", "b.dmp", "a.meta", "kept/c.txt"] {
            std::fs::write(folder.join(name), "CANARY-TEST").unwrap();
        }
        assert_eq!(forget_crashes(&folder), 0);
        assert_eq!(std::fs::read_dir(&folder).unwrap().count(), 1);
        assert!(folder.join("kept/c.txt").exists());
        assert_eq!(forget_crashes(&folder.join("never made")), 0);
    }
}
