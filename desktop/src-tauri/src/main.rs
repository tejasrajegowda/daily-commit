//! Daily Commit for Windows (D-44): the same built page as the phone's, in WebView2, with no network for the page.
//! The walls are in `walls.rs` and `tauri.conf.json`; `scripts/desktop/release-check.ts` refuses a build that
//! loosens any of them.

// a window app: no console window in a release build
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod probe;
mod walls;

use hello_keys::hello::WindowsHello;
use hello_keys::{KeyStore, StoreError, wire};
use serde_json::Value;
use std::sync::{Arc, Mutex};
use tauri::webview::{NewWindowResponse, PageLoadEvent, WebviewWindowBuilder};
use tauri::{Manager, State};
use zeroize::Zeroize;

/// The PC's Windows Hello key for its device copies.
const HELLO_KEY_NAME: &str = "app.dailycommit";
/// The device copies, in the app's own local folder (never roamed, never in the page's storage).
const COPIES_FILE: &str = "device-copies.json";

/// The device copies (Task 7.2): one store, one call at a time, as on the phone.
struct Vault(Arc<Mutex<KeyStore<WindowsHello>>>);

/// Runs a store call off the window's thread (a Hello prompt waits for the person), and answers the page with a
/// refusal's kind only.
async fn on_store<T: Send + 'static>(
    vault: &Vault,
    call: impl FnOnce(&mut KeyStore<WindowsHello>) -> Result<T, StoreError> + Send + 'static,
) -> Result<T, String> {
    let store = vault.0.clone();
    tauri::async_runtime::spawn_blocking(move || call(&mut store.lock().unwrap_or_else(|e| e.into_inner())))
        .await
        .map_err(|_| wire::error(&StoreError::Io).to_string())?
        .map_err(|e| wire::error(&e).to_string())
}

fn read<T>(r: Result<T, StoreError>) -> Result<T, String> {
    r.map_err(|e| wire::error(&e).to_string())
}

#[tauri::command]
async fn vault_status(vault: State<'_, Vault>) -> Result<Value, String> {
    on_store(&vault, |s| s.status().map(|st| wire::status(&st))).await
}

/// The PC has no own code, so `code` is never used.
#[tauri::command]
async fn vault_enrol(vault: State<'_, Vault>, mode: String, mut secret: String, code: Option<String>, flavour: Option<String>) -> Result<(), String> {
    drop(code);
    let payload = wire::secret(&secret);
    secret.zeroize();
    let (mode, flavour, mut payload) = (read(wire::mode(&mode))?, read(wire::flavour(flavour.as_deref()))?, read(payload)?);
    on_store(&vault, move |s| s.enrol(mode, flavour, &mut payload)).await
}

#[tauri::command]
async fn vault_unwrap(vault: State<'_, Vault>, mode: String) -> Result<Value, String> {
    let mode = read(wire::mode(&mode))?;
    on_store(&vault, move |s| s.unwrap(mode).map(|o| wire::opened(&o))).await
}

#[tauri::command]
async fn vault_verify_code(vault: State<'_, Vault>, mut code: String) -> Result<Value, String> {
    code.zeroize();
    on_store(&vault, |s| Ok(wire::opened(&s.verify_code()))).await
}

#[tauri::command]
async fn vault_remove(vault: State<'_, Vault>, mode: String) -> Result<(), String> {
    let mode = read(wire::mode(&mode))?;
    on_store(&vault, move |s| s.remove(mode)).await
}

fn main() {
    let probe_folder = probe::folder();
    tauri::Builder::default()
        .setup(move |app| {
            // a probe start keeps even its (unused) copy file in its throwaway folder
            let copies = match &probe_folder {
                Some(folder) => folder.join("vault"),
                None => app.path().app_local_data_dir()?,
            };
            app.manage(Vault(Arc::new(Mutex::new(KeyStore::new(WindowsHello, copies.join(COPIES_FILE), HELLO_KEY_NAME)))));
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
        .invoke_handler(tauri::generate_handler![vault_status, vault_enrol, vault_unwrap, vault_verify_code, vault_remove])
        .run(tauri::generate_context!())
        .expect("the Windows app failed to start");
}
