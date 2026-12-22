//! The start-up probe (Ruling T0-2): `scripts/desktop/build.ts release` starts the built app once with
//! `DC_DESKTOP_PROBE=<folder>`. The app then keeps its web view's data in `<folder>/webview` (never the real
//! app's), counts the page's content-policy violations from its first moment, and a few seconds after the page
//! has loaded writes `<folder>/probe.json` (counts and booleans only, never page text) and ends: exit 0 when the
//! start was clean, 1 otherwise. Without the variable none of this exists.

use crate::walls::Settled;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

pub const ENV: &str = "DC_DESKTOP_PROBE";
/// How long after the page's load the probe reads its counts: the app's first screen draws in well under this.
pub const SETTLE_MS: u64 = 3_000;

/// Counts every content-policy violation from the document's first moment, by directive only.
pub const COUNT_SCRIPT: &str = r#"(() => {
  let n = 0; const kinds = {};
  addEventListener('securitypolicyviolation', e => {
    n++; const d = String(e.effectiveDirective || e.violatedDirective || '?').split(' ')[0];
    kinds[d] = (kinds[d] || 0) + 1;
  }, true);
  Object.defineProperty(window, '__dcProbe', { configurable: false, writable: false, value: () => {
    const root = document.getElementById('root');
    return { csp: n, kinds, origin: location.origin, filled: !!root && root.childElementCount > 0 };
  } });
})();"#;
/// What the probe asks the page for.
pub const READ_SCRIPT: &str = "typeof window.__dcProbe === 'function' ? window.__dcProbe() : null";

/// The page's own counts.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct PageReport {
    pub csp: u32,
    pub kinds: std::collections::BTreeMap<String, u32>,
    pub origin: String,
    pub filled: bool,
}

/// What `probe.json` holds.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Verdict {
    pub pass: bool,
    pub csp: u32,
    pub kinds: std::collections::BTreeMap<String, u32>,
    pub origin_ok: bool,
    pub filled: bool,
    pub smartscreen_off: bool,
    pub browser_keys_off: bool,
    pub problems: Vec<String>,
}

/// The probe's folder, when this start is a probe.
pub fn folder() -> Option<PathBuf> {
    std::env::var_os(ENV).filter(|v| !v.is_empty()).map(PathBuf::from)
}

/// The verdict from the page's answer (JSON, or `null` when the page never ran the count) and the settings' read-back.
pub fn verdict(page_json: &str, settled: Settled) -> Verdict {
    let mut problems = Vec::new();
    let page: Option<PageReport> = serde_json::from_str::<Option<PageReport>>(page_json).ok().flatten();
    if page.is_none() {
        problems.push("the page gave no counts (the probe script never ran, or the page never loaded)".to_string());
    }
    let csp = page.as_ref().map_or(0, |p| p.csp);
    let kinds = page.as_ref().map(|p| p.kinds.clone()).unwrap_or_default();
    let origin_ok = page.as_ref().is_some_and(|p| p.origin == format!("https://{}", crate::walls::APP_HOST));
    let filled = page.as_ref().is_some_and(|p| p.filled);
    let Settled { smartscreen_off, browser_keys_off } = settled;
    if csp > 0 {
        problems.push(format!("{csp} content-policy violation(s) in a normal start"));
    }
    if page.is_some() && !origin_ok {
        problems.push("the page's origin is not the app's".to_string());
    }
    if page.is_some() && !filled {
        problems.push("the first screen did not draw".to_string());
    }
    if !smartscreen_off {
        problems.push("SmartScreen is not off".to_string());
    }
    if !browser_keys_off {
        problems.push("the browser's own keys (F5, Ctrl+R) are not off".to_string());
    }
    Verdict { pass: problems.is_empty(), csp, kinds, origin_ok, filled, smartscreen_off, browser_keys_off, problems }
}

#[cfg(test)]
mod tests {
    use super::*;

    const CLEAN: &str = r#"{"csp":0,"kinds":{},"origin":"https://tauri.localhost","filled":true}"#;

    const HOLDS: Settled = Settled { smartscreen_off: true, browser_keys_off: true };

    #[test]
    fn a_clean_start_passes() {
        let v = verdict(CLEAN, HOLDS);
        assert!(v.pass, "{v:?}");
        assert_eq!(v.problems, Vec::<String>::new());
        assert!(v.origin_ok && v.filled && v.smartscreen_off && v.browser_keys_off);
    }

    #[test]
    fn any_content_policy_violation_fails() {
        let v = verdict(r#"{"csp":3,"kinds":{"font-src":3},"origin":"https://tauri.localhost","filled":true}"#, HOLDS);
        assert!(!v.pass);
        assert_eq!(v.csp, 3);
        assert_eq!(v.kinds.get("font-src"), Some(&3));
        assert!(v.problems.iter().any(|p| p.contains("content-policy")));
    }

    #[test]
    fn another_origin_fails() {
        let v = verdict(r#"{"csp":0,"kinds":{},"origin":"http://tauri.localhost","filled":true}"#, HOLDS);
        assert!(!v.pass && !v.origin_ok);
    }

    #[test]
    fn a_page_that_did_not_draw_fails() {
        let v = verdict(r#"{"csp":0,"kinds":{},"origin":"https://tauri.localhost","filled":false}"#, HOLDS);
        assert!(!v.pass && !v.filled);
    }

    #[test]
    fn a_setting_left_on_or_unread_fails() {
        let v = verdict(CLEAN, Settled { smartscreen_off: false, ..HOLDS });
        assert!(!v.pass && v.problems.iter().any(|p| p.contains("SmartScreen")), "{v:?}");
        let v = verdict(CLEAN, Settled { browser_keys_off: false, ..HOLDS });
        assert!(!v.pass && v.problems.iter().any(|p| p.contains("F5")), "{v:?}");
    }

    #[test]
    fn no_answer_from_the_page_fails() {
        for answer in ["null", "", "not json", r#"{"csp":"x"}"#] {
            let v = verdict(answer, HOLDS);
            assert!(!v.pass, "{answer}");
            assert!(v.problems.iter().any(|p| p.contains("page")), "{answer}");
        }
    }

    #[test]
    fn the_verdict_carries_no_page_text() {
        let json = serde_json::to_string(&verdict(CLEAN, HOLDS)).unwrap();
        assert!(!json.contains("tauri.localhost"), "{json}");
    }
}
