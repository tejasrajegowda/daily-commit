//! The shell's walls that no config can hold (design §7.4; spike 0D.1; Rulings T0-2, T0-3).
//!
//! - Navigation: only the app's own origin, `https://tauri.localhost` (no port, no user), is ever loaded.
//! - New windows (`window.open`, links with a target) are always refused (`main.rs`).
//! - The page's peer-connection constructors are removed before any page script runs. The page removes them
//!   itself as well (`src/device/walls.ts`, the same bundle as on Android); this is the shell's own copy.
//! - SmartScreen (reputation checking) is turned off through `ICoreWebView2Settings8` and read back, and so are the
//!   browser's own keys through `ICoreWebView2Settings3`: F5 or Ctrl+R would load the page anew under what is being
//!   typed. The window is shown only when both read back off, and the app ends otherwise.
//! - A page whose process goes is told of (`Died`), so that nothing the shell holds for it outlives it.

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

/// What the web view's own settings read back, once the shell has set them. One that can't be read is not off.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct Settled {
    pub smartscreen_off: bool,
    pub browser_keys_off: bool,
}

impl Settled {
    /// Whether the window may be shown.
    pub fn may_show(self) -> bool {
        self.smartscreen_off && self.browser_keys_off
    }
}

/// What of the web engine is gone.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Died {
    /// the page's own process: the page can be loaded anew
    Page,
    /// the engine itself, and every page with it
    Engine,
}

#[cfg(windows)]
mod on_windows {
    use super::{Died, Settled};
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_PROCESS_FAILED_KIND, COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED, COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED,
        ICoreWebView2, ICoreWebView2Settings3, ICoreWebView2Settings8,
    };
    use webview2_com::ProcessFailedEventHandler;
    use windows_core::{BOOL, Interface, Result};

    /// What a failed process of the engine means here. A page that is merely slow, and the engine's helpers, which it
    /// starts again by itself, mean nothing.
    pub(super) fn died(kind: COREWEBVIEW2_PROCESS_FAILED_KIND) -> Option<Died> {
        match kind {
            COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED => Some(Died::Page),
            COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED => Some(Died::Engine),
            _ => None,
        }
    }

    fn core(webview: &tauri::webview::PlatformWebview) -> Result<ICoreWebView2> {
        // SAFETY: the web view's own controller, on its thread (`with_webview` runs there).
        unsafe { webview.controller().CoreWebView2() }
    }

    /// Turns SmartScreen and the browser's own keys off, and reads both back. Runs on the web view's thread.
    pub(super) fn settle(webview: &tauri::webview::PlatformWebview) -> Settled {
        // SAFETY: COM calls on the web view's own settings, on its thread.
        let smartscreen = || -> Result<bool> {
            unsafe {
                let s8: ICoreWebView2Settings8 = core(webview)?.Settings()?.cast()?;
                s8.SetIsReputationCheckingRequired(false)?;
                let mut after = BOOL(1);
                s8.IsReputationCheckingRequired(&mut after)?;
                Ok(after.as_bool())
            }
        };
        // SAFETY: as above.
        let keys = || -> Result<bool> {
            unsafe {
                let s3: ICoreWebView2Settings3 = core(webview)?.Settings()?.cast()?;
                s3.SetAreBrowserAcceleratorKeysEnabled(false)?;
                let mut after = BOOL(1);
                s3.AreBrowserAcceleratorKeysEnabled(&mut after)?;
                Ok(after.as_bool())
            }
        };
        Settled { smartscreen_off: smartscreen() == Ok(false), browser_keys_off: keys() == Ok(false) }
    }

    /// Hears of the page's process, and the engine, going. Runs on the web view's thread.
    pub(super) fn hear_of_death(webview: &tauri::webview::PlatformWebview, tell: impl Fn(Died) + 'static) -> Result<()> {
        let handler = ProcessFailedEventHandler::create(Box::new(move |_, args| {
            let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
            if let Some(args) = args {
                // SAFETY: a read into a variable of our own.
                unsafe { args.ProcessFailedKind(&mut kind)? };
                if let Some(what) = died(kind) {
                    tell(what);
                }
            }
            Ok(())
        }));
        let mut token = 0;
        // SAFETY: the web view keeps the handler for as long as it lives.
        unsafe { core(webview)?.add_ProcessFailed(&handler, &mut token) }
    }
}

/// Shows the window only once its settings hold, and ends the app if they can't be made to. `report` is told what they
/// read back (the start-up probe records it), `tell` of any death.
pub fn show_once_settled(window: &tauri::WebviewWindow, report: impl FnOnce(Settled) + Send + 'static, tell: impl Fn(Died) + Send + 'static) {
    let w = window.clone();
    let scheduled = window.with_webview(move |webview| {
        let settled = on_windows::settle(&webview);
        report(settled);
        if settled.may_show() && on_windows::hear_of_death(&webview, tell).is_ok() {
            let _ = w.show();
        } else {
            eprintln!("walls: the web view's settings don't hold; the window stays hidden and the app ends");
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
    fn the_window_shows_only_when_every_setting_reads_back_off() {
        assert!(Settled { smartscreen_off: true, browser_keys_off: true }.may_show());
        assert!(!Settled { smartscreen_off: true, browser_keys_off: false }.may_show());
        assert!(!Settled { smartscreen_off: false, browser_keys_off: true }.may_show());
        assert!(!Settled::default().may_show());
    }

    #[test]
    fn only_the_page_or_the_engine_itself_going_is_a_death() {
        use webview2_com::Microsoft::Web::WebView2::Win32::COREWEBVIEW2_PROCESS_FAILED_KIND as Kind;
        let of = |k| on_windows::died(Kind(k));
        assert_eq!(of(0), Some(Died::Engine));
        assert_eq!(of(1), Some(Died::Page));
        for other in 2..12 {
            assert_eq!(of(other), None, "{other}");
        }
    }

    #[test]
    fn the_strip_script_names_every_page_path_the_page_itself_removes() {
        for name in ["RTCPeerConnection", "webkitRTCPeerConnection", "RTCDataChannel"] {
            assert!(STRIP_PAGE_PATHS.contains(&format!("'{name}'")), "{name}");
        }
    }
}
