//! The shell's walls that no config can hold (design §7.4; spike 0D.1; Rulings T0-2, T0-3).
//!
//! - Navigation: only the app's own origin, `https://tauri.localhost` (no port, no user), is ever loaded.
//! - New windows (`window.open`, links with a target) are always refused (`main.rs`).
//! - The page's peer-connection constructors are removed before any page script runs. The page removes them
//!   itself as well (`src/device/walls.ts`, the same bundle as on Android); this is the shell's own copy.
//! - SmartScreen (reputation checking) is turned off through `ICoreWebView2Settings8` and read back; the window
//!   is shown only when the read-back says off, and the app ends otherwise.

use tauri::{Manager, Url};

/// The one window's label in `tauri.conf.json`.
pub const MAIN: &str = "main";
/// The app's origin's host. With `useHttpsScheme`, the origin is `https://tauri.localhost` and never changes:
/// the stored record lives under it.
pub const APP_HOST: &str = "tauri.localhost";

/// Runs before the page's own scripts, in the main frame.
pub const STRIP_PAGE_PATHS: &str = r#"(() => {
  for (const k of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel',
                   'RTCSessionDescription', 'RTCIceCandidate', 'RTCRtpSender', 'RTCRtpReceiver']) {
    try { delete window[k]; } catch (_) {}
    try { Object.defineProperty(window, k, { value: undefined, configurable: false, writable: false }); } catch (_) {}
  }
})();"#;

/// Whether the web view may load this address: the app's own origin only.
pub fn allow_navigation(url: &Url) -> bool {
    url.scheme() == "https"
        && url.host_str() == Some(APP_HOST)
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
}

/// Whether the window may be shown, from SmartScreen's read-back value (`None` when it could not be read).
pub fn may_show(reputation_checking_after: Option<bool>) -> bool {
    reputation_checking_after == Some(false)
}

/// Turns SmartScreen off and reads it back. Runs on the web view's thread.
#[cfg(windows)]
fn smartscreen_off(webview: &tauri::webview::PlatformWebview) -> Option<bool> {
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Settings8;
    use windows_core::{BOOL, Interface};
    let outcome = (|| -> windows_core::Result<bool> {
        // SAFETY: COM calls on the web view's own controller, on its thread (with_webview runs there).
        unsafe {
            let core = webview.controller().CoreWebView2()?;
            let s8: ICoreWebView2Settings8 = core.Settings()?.cast()?;
            s8.SetIsReputationCheckingRequired(false)?;
            let mut after = BOOL::default();
            s8.IsReputationCheckingRequired(&mut after)?;
            Ok(after.as_bool())
        }
    })();
    outcome.ok()
}

#[cfg(not(windows))]
fn smartscreen_off(_webview: &tauri::webview::PlatformWebview) -> Option<bool> {
    None
}

/// Shows the window only after SmartScreen is off; ends the app if it can't be turned off.
/// `report` is told the read-back value (the start-up probe records it).
pub fn show_after_smartscreen_off(window: &tauri::WebviewWindow, report: impl FnOnce(Option<bool>) + Send + 'static) {
    let w = window.clone();
    let scheduled = window.with_webview(move |webview| {
        let after = smartscreen_off(&webview);
        report(after);
        if may_show(after) {
            let _ = w.show();
        } else {
            eprintln!("walls: SmartScreen could not be turned off; the window stays hidden and the app ends");
            w.app_handle().exit(2);
        }
    });
    if scheduled.is_err() {
        eprintln!("walls: the web view could not be reached; the app ends");
        window.app_handle().exit(2);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn allowed(s: &str) -> bool {
        allow_navigation(&Url::parse(s).expect("a URL"))
    }

    #[test]
    fn the_app_origin_is_allowed_with_any_path_or_query() {
        assert!(allowed("https://tauri.localhost/"));
        assert!(allowed("https://tauri.localhost/index.html"));
        assert!(allowed("https://tauri.localhost/assets/index.js?x=1#today"));
        assert!(allowed("https://TAURI.localhost/"));
    }

    #[test]
    fn another_scheme_on_the_app_host_is_refused() {
        assert!(!allowed("http://tauri.localhost/"));
        assert!(!allowed("tauri://localhost/"));
        assert!(!allowed("wss://tauri.localhost/"));
    }

    #[test]
    fn a_port_or_a_user_on_the_app_host_is_refused() {
        assert!(!allowed("https://tauri.localhost:8443/"));
        // 443 is https's own port: the same origin, written out
        assert!(allowed("https://tauri.localhost:443/"));
        assert!(!allowed("https://user@tauri.localhost/"));
        assert!(!allowed("https://user:pw@tauri.localhost/"));
    }

    #[test]
    fn every_other_host_is_refused() {
        for url in [
            "https://example.com/",
            "https://tauri.localhost.example.com/",
            "https://example.com/tauri.localhost",
            "https://ipc.localhost/",
            "https://localhost/",
            "https://127.0.0.1/",
            "https://accounts.google.com/",
            "https://www.googleapis.com/drive/v3/files",
        ] {
            assert!(!allowed(url), "{url}");
        }
    }

    #[test]
    fn pages_without_a_host_are_refused() {
        for url in ["about:blank", "data:text/html,hi", "javascript:alert(1)", "file:///C:/Windows/win.ini", "blob:https://tauri.localhost/1"] {
            assert!(!allowed(url), "{url}");
        }
    }

    #[test]
    fn the_window_shows_only_when_smartscreen_reads_back_off() {
        assert!(may_show(Some(false)));
        assert!(!may_show(Some(true)));
        assert!(!may_show(None));
    }

    #[test]
    fn the_strip_script_names_every_page_path_the_page_itself_removes() {
        for name in ["RTCPeerConnection", "webkitRTCPeerConnection", "RTCDataChannel"] {
            assert!(STRIP_PAGE_PATHS.contains(&format!("'{name}'")), "{name}");
        }
    }
}
