//! Daily Commit for Windows (D-44): the same built page as the phone's, in WebView2, with no network for the page.
//! The walls are in `walls.rs` and `tauri.conf.json`; `scripts/desktop/release-check.ts` refuses a build that
//! loosens any of them.

// a window app: no console window in a release build
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod probe;
mod walls;

use std::sync::{Arc, Mutex};
use tauri::Manager;
use tauri::webview::{NewWindowResponse, PageLoadEvent, WebviewWindowBuilder};

fn main() {
    let probe_folder = probe::folder();
    tauri::Builder::default()
        .setup(move |app| {
            let cfg = app
                .config()
                .app
                .windows
                .iter()
                .find(|w| w.label == walls::MAIN)
                .cloned()
                .ok_or("tauri.conf.json has no main window")?;
            let mut builder = WebviewWindowBuilder::from_config(app.handle(), &cfg)?
                .initialization_script(walls::STRIP_PAGE_PATHS)
                .on_navigation(|url| walls::allow_navigation(url))
                .on_new_window(|_url, _features| NewWindowResponse::Deny);

            let smartscreen: Arc<Mutex<Option<bool>>> = Arc::new(Mutex::new(None));
            if let Some(folder) = probe_folder.clone() {
                let seen = smartscreen.clone();
                builder = builder
                    .data_directory(folder.join("webview"))
                    .initialization_script(probe::COUNT_SCRIPT)
                    .on_page_load(move |window, payload| {
                        if payload.event() != PageLoadEvent::Finished || !walls::allow_navigation(payload.url()) {
                            return;
                        }
                        let folder = folder.clone();
                        let seen = seen.clone();
                        std::thread::spawn(move || {
                            std::thread::sleep(std::time::Duration::from_millis(probe::SETTLE_MS));
                            let app = window.app_handle().clone();
                            let read = window.eval_with_callback(probe::READ_SCRIPT, move |answer| {
                                let after = *seen.lock().unwrap_or_else(|e| e.into_inner());
                                let verdict = probe::verdict(&answer, after);
                                let written = serde_json::to_vec_pretty(&verdict)
                                    .map_err(|e| e.to_string())
                                    .and_then(|bytes| std::fs::write(folder.join("probe.json"), bytes).map_err(|e| e.to_string()));
                                app.exit(if verdict.pass && written.is_ok() { 0 } else { 1 });
                            });
                            if read.is_err() {
                                window.app_handle().exit(1);
                            }
                        });
                    });
            }

            let window = builder.build()?;
            walls::show_after_smartscreen_off(&window, move |after| {
                *smartscreen.lock().unwrap_or_else(|e| e.into_inner()) = after;
            });
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("the Windows app failed to start");
}
