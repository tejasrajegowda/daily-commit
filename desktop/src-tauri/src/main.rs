//! Daily Commit for Windows (D-44): the same built page as the phone's, in WebView2, with no network for the page.
//! The walls are in `walls.rs` and `tauri.conf.json`; `scripts/desktop/release-check.ts` refuses a build that
//! loosens any of them.

// a window app: no console window in a release build
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod probe;
mod walls;

use base64::Engine;
use drive_sync::drive::{Drive, RealClock, RealPause};
use drive_sync::error::Kind;
use drive_sync::http::UreqHttp;
use drive_sync::oauth::{self, Client, DRIVE, Secret};
use hello_keys::hello::WindowsHello;
use hello_keys::{KeyStore, StoreError, wire};
use serde_json::Value;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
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

/// The PC's Drive (Task 7.3): the one network part, one call at a time. `generation` moves at every lock, so a sign-in
/// waiting in the browser (which holds no lock on the Drive) stops, and what it got after a lock is dropped.
struct DriveState {
    drive: Arc<Mutex<Drive>>,
    generation: Arc<AtomicU64>,
}

/// How long a sign-in waits for the browser.
const SIGN_IN_WAIT: Duration = Duration::from_secs(20 * 60);

/// Bytes cross the bridge as base64url, padded or not.
const B64: base64::engine::GeneralPurpose = base64::engine::GeneralPurpose::new(
    &base64::alphabet::URL_SAFE,
    base64::engine::GeneralPurposeConfig::new().with_encode_padding(false).with_decode_padding_mode(base64::engine::DecodePaddingMode::Indifferent),
);

/// Runs a Drive call off the window's thread (a call waits on the network); a refusal is its kind's word only.
async fn on_drive<T: Send + 'static>(state: &DriveState, call: impl FnOnce(&mut Drive) -> Result<T, Kind> + Send + 'static) -> Result<T, String> {
    let drive = state.drive.clone();
    tauri::async_runtime::spawn_blocking(move || call(&mut drive.lock().unwrap_or_else(|e| e.into_inner())))
        .await
        .map_err(|_| Kind::Refused.id().to_owned())?
        .map_err(|k| k.id().to_owned())
}

fn bytes_of(text: &str) -> Result<Vec<u8>, String> {
    B64.decode(text).map_err(|_| Kind::Refused.id().to_owned())
}

#[tauri::command]
async fn drive_status(drive: State<'_, DriveState>) -> Result<Value, String> {
    on_drive(&drive, |d| Ok(serde_json::json!({ "signedIn": d.holds(&DRIVE) }))).await
}

/// The refresh token the page opened at unlock (it keeps it sealed between unlocks).
#[tauri::command]
async fn drive_unlock(drive: State<'_, DriveState>, refresh: String) -> Result<(), String> {
    let refresh = Secret::new(refresh);
    on_drive(&drive, move |d| {
        d.unlock(&DRIVE, refresh);
        Ok(())
    })
    .await
}

/// The record locked: a waiting sign-in stops, and every token goes.
#[tauri::command]
async fn drive_lock(drive: State<'_, DriveState>) -> Result<(), String> {
    drive.generation.fetch_add(1, Ordering::SeqCst);
    on_drive(&drive, |d| {
        d.lock();
        Ok(())
    })
    .await
}

#[tauri::command]
async fn drive_authorize(drive: State<'_, DriveState>) -> Result<Value, String> {
    on_drive(&drive, |d| {
        Ok(match d.authorize(&DRIVE)? {
            Some(keep) => serde_json::json!({ "keep": keep.expose() }),
            None => serde_json::json!({}),
        })
    })
    .await
}

/// Google's sign-in page in the system browser, then the code exchanged; answers the refresh token to be kept sealed.
#[tauri::command]
async fn drive_sign_in(drive: State<'_, DriveState>) -> Result<Value, String> {
    let (store, generation) = (drive.drive.clone(), drive.generation.clone());
    let started = generation.load(Ordering::SeqCst);
    tauri::async_runtime::spawn_blocking(move || -> Result<Value, Kind> {
        let (http, client): (_, Option<Client>) = {
            let d = store.lock().unwrap_or_else(|e| e.into_inner());
            (d.http(), d.client())
        };
        let client = client.ok_or(Kind::Refused)?;
        let stopped = || generation.load(Ordering::SeqCst) != started;
        let tokens = oauth::sign_in_with(http.as_ref(), &client, &DRIVE, SIGN_IN_WAIT, &stopped, &mut |url: &str| oauth::open_browser(url))?;
        let mut d = store.lock().unwrap_or_else(|e| e.into_inner());
        if stopped() {
            return Err(Kind::Auth); // locked meanwhile: what it got is dropped here
        }
        let keep = d.signed_in(&DRIVE, tokens)?;
        Ok(serde_json::json!({ "keep": keep.expose() }))
    })
    .await
    .map_err(|_| Kind::Refused.id().to_owned())?
    .map_err(|k| k.id().to_owned())
}

#[tauri::command]
async fn drive_list(drive: State<'_, DriveState>) -> Result<Value, String> {
    on_drive(&drive, |d| {
        let files: Vec<Value> = d.list()?.into_iter().map(|f| serde_json::json!({ "id": f.id, "name": f.name, "size": f.size })).collect();
        Ok(serde_json::json!({ "files": files }))
    })
    .await
}

#[tauri::command]
async fn drive_generate_ids(drive: State<'_, DriveState>, count: usize) -> Result<Value, String> {
    on_drive(&drive, move |d| Ok(serde_json::json!({ "ids": d.generate_ids(count)? }))).await
}

#[tauri::command]
async fn drive_create(drive: State<'_, DriveState>, id: String, name: String, bytes: String) -> Result<Value, String> {
    let bytes = bytes_of(&bytes)?;
    on_drive(&drive, move |d| Ok(serde_json::json!({ "result": if d.create(&id, &name, &bytes)? { "created" } else { "exists" } }))).await
}

#[tauri::command]
async fn drive_update(drive: State<'_, DriveState>, id: String, bytes: String) -> Result<(), String> {
    let bytes = bytes_of(&bytes)?;
    on_drive(&drive, move |d| d.update(&id, &bytes)).await
}

/// A file Drive no longer has is refused as `missing`, as the phone's plugin does.
#[tauri::command]
async fn drive_read(drive: State<'_, DriveState>, id: String) -> Result<Value, String> {
    on_drive(&drive, move |d| match d.read(&id)? {
        Some(bytes) => Ok(serde_json::json!({ "bytes": B64.encode(bytes) })),
        None => Err(Kind::Missing),
    })
    .await
}

#[tauri::command]
async fn drive_remove(drive: State<'_, DriveState>, id: String) -> Result<(), String> {
    on_drive(&drive, move |d| d.remove(&id)).await
}

/// Sync forgets the account here: the tokens go. Google's grant itself is never revoked (T0-6).
#[tauri::command]
async fn drive_forget(drive: State<'_, DriveState>) -> Result<(), String> {
    on_drive(&drive, |d| {
        d.forget(&DRIVE);
        Ok(())
    })
    .await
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
            app.manage(DriveState {
                drive: Arc::new(Mutex::new(Drive::new(Arc::new(UreqHttp::system()), Client::built(), Box::new(RealPause), Box::new(RealClock::new())))),
                generation: Arc::new(AtomicU64::new(0)),
            });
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
        .invoke_handler(tauri::generate_handler![
            vault_status, vault_enrol, vault_unwrap, vault_verify_code, vault_remove, drive_status, drive_unlock, drive_lock, drive_authorize,
            drive_sign_in, drive_list, drive_generate_ids, drive_create, drive_update, drive_read, drive_remove, drive_forget
        ])
        .run(tauri::generate_context!())
        .expect("the Windows app failed to start");
}
