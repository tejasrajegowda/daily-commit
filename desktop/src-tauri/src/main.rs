//! Daily Commit for Windows (D-44): the same built page as the phone's, in WebView2, with no network for the page.
//! The walls are in `walls.rs` and `tauri.conf.json`; `scripts/desktop/release-check.ts` refuses a build that
//! loosens any of them.

// a window app: no console window in a release build
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod clipboard;
mod engine;
mod files;
mod lockwatch;
mod probe;
mod single;
mod walls;

use base64::Engine;
use drive_sync::door::Door;
use drive_sync::drive::{Drive, RealClock, RealPause};
use drive_sync::error::Kind;
use drive_sync::http::UreqHttp;
use drive_sync::oauth::{self, Client, DRIVE, Secret};
use hello_keys::hello::{self, WindowsHello};
use hello_keys::{KeyProvider, KeyStore, StoreError, wire};
use serde_json::Value;
use std::path::PathBuf;
use std::sync::mpsc::{Receiver, Sender, channel};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::webview::{NewWindowResponse, PageLoadEvent, WebviewWindowBuilder};
use tauri::{Manager, State, WindowEvent};
use zeroize::Zeroize;

/// The PC's Windows Hello key for its device copies.
const HELLO_KEY_NAME: &str = "app.dailycommit";
/// The device copies, in the app's own local folder (never roamed, never in the page's storage).
const COPIES_FILE: &str = "device-copies.json";
/// The record's private files, beside them.
const FILES_FOLDER: &str = "files";

/// The device copies (Task 7.2): one store, one call at a time, as on the phone.
struct Vault(Arc<Mutex<KeyStore<WindowsHello>>>);

/// The same copies, for the one question that is answered from the file alone: which there are. It never waits for a
/// Hello prompt that is open, which holds the store: a page that got no answer would take it for "none are here".
struct VaultStatus(Arc<KeyStore<WindowsHello>>);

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
async fn vault_status(vault: State<'_, VaultStatus>) -> Result<Value, String> {
    let store = vault.0.clone();
    tauri::async_runtime::spawn_blocking(move || store.status().map(|st| wire::status(&st)))
        .await
        .map_err(|_| wire::error(&StoreError::Io).to_string())?
        .map_err(|e| wire::error(&e).to_string())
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

/// The record's private files (`files.rs`): one call at a time, as on the phone.
struct RecordFiles(Arc<Mutex<files::Files>>);

/// Runs a file call off the window's thread (it waits for the disk itself), and answers a refusal's kind only.
async fn on_files<T: Send + 'static>(files: &RecordFiles, call: impl FnOnce(&files::Files) -> Result<T, files::Fail> + Send + 'static) -> Result<T, String> {
    let files = files.0.clone();
    tauri::async_runtime::spawn_blocking(move || call(&files.lock().unwrap_or_else(|e| e.into_inner())))
        .await
        .map_err(|_| files::Fail::Io.id().to_owned())?
        .map_err(|e| e.id().to_owned())
}

#[tauri::command]
async fn files_write(files: State<'_, RecordFiles>, path: String, data: String) -> Result<(), String> {
    let bytes = B64.decode(data).map_err(|_| files::Fail::Io.id().to_owned())?;
    on_files(&files, move |f| f.write(&path, &bytes)).await
}

#[tauri::command]
async fn files_read(files: State<'_, RecordFiles>, path: String) -> Result<Option<String>, String> {
    on_files(&files, move |f| Ok(f.read(&path)?.map(|bytes| B64.encode(bytes)))).await
}

#[tauri::command]
async fn files_rename(files: State<'_, RecordFiles>, from: String, to: String) -> Result<(), String> {
    on_files(&files, move |f| f.rename(&from, &to)).await
}

#[tauri::command]
async fn files_list(files: State<'_, RecordFiles>, dir: String) -> Result<Vec<String>, String> {
    on_files(&files, move |f| f.list(&dir)).await
}

#[tauri::command]
async fn files_remove(files: State<'_, RecordFiles>, path: String) -> Result<(), String> {
    on_files(&files, move |f| f.remove(&path)).await
}

/// The app's copies on Windows' clipboard (`clipboard.rs`).
#[derive(Default)]
struct Clipboard(Arc<clipboard::Copies>);

/// The longest a copy may stay.
const LONGEST_COPY: Duration = Duration::from_secs(5 * 60);

/// Copies a line, on the window's own thread, and clears it when its time is up.
#[tauri::command]
fn clipboard_copy(window: tauri::WebviewWindow, clipboard: State<'_, Clipboard>, mut text: String, clear_after_ms: u64) -> bool {
    let copied = window.hwnd().ok().and_then(|hwnd| clipboard.0.copy(hwnd.0, &text));
    text.zeroize();
    let Some(copy) = copied else { return false };
    let copies = clipboard.0.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(clear_after_ms).min(LONGEST_COPY));
        let there = window.clone();
        let _ = window.run_on_main_thread(move || {
            if let Ok(hwnd) = there.hwnd() {
                copies.clear(hwnd.0, copy);
            }
        });
    });
    true
}

/// The PC's Drive (Task 7.3): the one network part, one call at a time, behind a door no lock is overtaken at.
struct DriveState(Arc<Door>);

/// How long a sign-in waits for the browser.
const SIGN_IN_WAIT: Duration = Duration::from_secs(20 * 60);

/// Bytes cross the bridge as base64url, padded or not.
const B64: base64::engine::GeneralPurpose = base64::engine::GeneralPurpose::new(
    &base64::alphabet::URL_SAFE,
    base64::engine::GeneralPurposeConfig::new().with_encode_padding(false).with_decode_padding_mode(base64::engine::DecodePaddingMode::Indifferent),
);

/// Runs a Drive call off the window's thread (a call waits on the network); a refusal is its kind's word only.
async fn on_drive<T: Send + 'static>(state: &DriveState, call: impl FnOnce(&mut Drive) -> Result<T, Kind> + Send + 'static) -> Result<T, String> {
    let (door, asked) = (state.0.clone(), state.0.now());
    tauri::async_runtime::spawn_blocking(move || door.call(asked, call))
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
    let door = drive.0.clone();
    door.ask_lock(); // counted before anything asked after it, whatever is out on the network
    tauri::async_runtime::spawn_blocking(move || door.lock()).await.map_err(|_| Kind::Refused.id().to_owned())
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
    let (door, asked) = (drive.0.clone(), drive.0.now());
    tauri::async_runtime::spawn_blocking(move || -> Result<Value, Kind> {
        let keep = door.sign_in(asked, &DRIVE, SIGN_IN_WAIT, &mut |url: &str| oauth::open_browser(url))?;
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

/// When the app locks (Task 7.4): what happens to the window and to Windows goes to the watch's thread.
struct LockWatch(Sender<lockwatch::Event>);

/// The page has locked: a closing window may go now.
#[tauri::command]
fn lock_done(lock: State<'_, LockWatch>) {
    let _ = lock.0.send(lockwatch::Event::LockDone);
}

/// The page listens: from now on it must answer when the app is left.
#[tauri::command]
fn lock_ready(lock: State<'_, LockWatch>) {
    let _ = lock.0.send(lockwatch::Event::Ready);
}

/// Where the web engine keeps what it writes about a crash.
struct Crashes(PathBuf);

/// Starts the watch over the built window, on the window's own thread. A probe start has nobody at the keyboard, so
/// there the time without input counts for nothing.
fn watch_lock(window: &tauri::WebviewWindow, events: Receiver<lockwatch::Event>, probing: bool) -> tauri::Result<()> {
    let sender = window.state::<LockWatch>().0.clone();
    let end: Arc<lockwatch::End> = Arc::default();
    let helper = lockwatch::helper_window().ok_or_else(|| std::io::Error::other("the framework's helper window isn't there"))?;
    let mut registered = lockwatch::listen(window.hwnd()?.0, Some(helper), sender.clone(), end.clone()).map_err(std::io::Error::other)?;
    // an app closed by Windows or an installer ends with that message: a copy still on the clipboard goes then
    let (copies, own) = (window.state::<Clipboard>().0.clone(), window.hwnd()?.0 as usize);
    end.do_last(move || {
        let _ = copies.clear_any(own as *mut core::ffi::c_void);
    });
    let hidden = window.clone();
    window.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close(); // the page locks first; the watch ends the app
            let _ = hidden.hide();
            let _ = sender.send(lockwatch::Event::Closing);
        }
    });
    let window = window.clone();
    std::thread::spawn(move || {
        let idle = || if probing { 0 } else { lockwatch::idle_now() };
        let mut listening = false;
        let look = || listening = listening || registered();
        lockwatch::run(&events, &end, idle, look, |act| match act {
            lockwatch::Act::TellLeave => drop(window.eval(lockwatch::TELL_LEAVE)),
            lockwatch::Act::TellResume => drop(window.eval(lockwatch::TELL_RESUME)),
            lockwatch::Act::Forget => {
                // a Hello prompt still open holds the copies: it goes, and nobody is asked for a page that has locked
                let copies = window.state::<Vault>().0.clone();
                std::thread::spawn(move || {
                    hello::close_prompt();
                    copies.lock().unwrap_or_else(|e| e.into_inner()).forget_waiting();
                });
            }
            lockwatch::Act::Reload => {
                window.state::<DriveState>().0.ask_lock();
                if window.reload().is_err() {
                    window.app_handle().exit(1);
                }
            }
            lockwatch::Act::Exit => {
                // the clearing that was still to come can't come any more, so it comes now
                let (copies, there) = (window.state::<Clipboard>().0.clone(), window.clone());
                let last = window.run_on_main_thread(move || {
                    if let Ok(hwnd) = there.hwnd() {
                        copies.clear_any(hwnd.0);
                    }
                    there.app_handle().exit(0);
                });
                if last.is_err() {
                    window.app_handle().exit(0);
                }
            }
        });
    });
    Ok(())
}

/// The page starts over (loaded anew): it comes back locked, with nothing of the last one, so nothing of it is held here
/// either. Off the window's thread, since a Hello prompt may hold the copies for a while, and each on its own, since the
/// door waits for a call that is out on the network and the last page's key must not.
fn page_started(app: &tauri::AppHandle) {
    let _ = app.state::<LockWatch>().0.send(lockwatch::Event::PageStarted);
    let_go(app.state::<DriveState>().0.clone(), app.state::<Vault>().0.clone());
}

/// Lets go of all that is held for a page: Drive's tokens, and a key still waiting for its first use.
fn let_go<P: KeyProvider + Send + 'static>(door: Arc<Door>, copies: Arc<Mutex<KeyStore<P>>>) {
    door.ask_lock();
    std::thread::spawn(move || copies.lock().unwrap_or_else(|e| e.into_inner()).forget_waiting());
    std::thread::spawn(move || door.lock());
}

/// The page's process, or the engine, went: the watch decides what comes next, and what the crash wrote goes too, once
/// the engine has had time to write it.
fn page_died(app: &tauri::AppHandle, what: walls::Died) {
    app.state::<DriveState>().0.ask_lock();
    let _ = app.state::<LockWatch>().0.send(match what {
        walls::Died::Page => lockwatch::Event::PageDied,
        walls::Died::Engine => lockwatch::Event::EngineDied,
    });
    let crashes = app.state::<Crashes>().0.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(5));
        engine::forget_crashes(&crashes);
    });
}

/// The two folders of this start: the app's own files', and the web engine's.
struct Folders {
    app: PathBuf,
    engine: PathBuf,
}

/// A probe start keeps both in its throwaway folder. So does any other check: it names a folder for the web engine in
/// the engine's own variable, which the engine obeys by itself, and the app's files go along. A check never touches the
/// real record, nor anything beside it.
fn folders(app: &tauri::App, probe: Option<&PathBuf>) -> tauri::Result<Folders> {
    if let Some(folder) = probe {
        return Ok(Folders { app: folder.join("vault"), engine: folder.join("webview") });
    }
    if let Some(folder) = std::env::var_os("WEBVIEW2_USER_DATA_FOLDER").filter(|v| !v.is_empty()).map(PathBuf::from) {
        return Ok(Folders { app: folder.join("app"), engine: folder });
    }
    let own = app.path().app_local_data_dir()?;
    Ok(Folders { app: own.clone(), engine: own })
}

fn main() {
    let probe_folder = probe::folder();
    tauri::Builder::default()
        .setup(move |app| {
            let folders = folders(app, probe_folder.as_ref())?;
            match single::start(&folders.app, single::WAIT, single::show)? {
                single::Start::First(only) => app.manage(only),
                single::Start::Shown => std::process::exit(0),
                single::Start::Elsewhere => {
                    single::say_elsewhere();
                    std::process::exit(0);
                }
            };
            let copies = || KeyStore::new(WindowsHello, folders.app.join(COPIES_FILE), HELLO_KEY_NAME);
            app.manage(Vault(Arc::new(Mutex::new(copies()))));
            app.manage(VaultStatus(Arc::new(copies())));
            app.manage(RecordFiles(Arc::new(Mutex::new(files::Files::new(folders.app.join(FILES_FOLDER))))));
            app.manage(Clipboard::default());
            let drive = Drive::new(Arc::new(UreqHttp::system()), Client::built(), Box::new(RealPause), Box::new(RealClock::new()));
            app.manage(DriveState(Arc::new(Door::new(drive))));
            let (events, watched) = channel();
            app.manage(LockWatch(events));
            let cfg = app
                .config()
                .app
                .windows
                .iter()
                .find(|w| w.label == walls::MAIN)
                .cloned()
                .ok_or("tauri.conf.json has no main window")?;
            let args = cfg.additional_browser_args.as_deref().ok_or("tauri.conf.json has no browser arguments")?;
            let environment = engine::environment(&folders.engine, args)?;
            let crashes = engine::crash_folder(&environment)?;
            engine::forget_crashes(&crashes);
            app.manage(Crashes(crashes));
            let mut builder = WebviewWindowBuilder::from_config(app.handle(), &cfg)?
                .with_environment(environment)
                .data_directory(folders.engine)
                .general_autofill_enabled(false) // or the engine keeps what was typed, outside the record
                .initialization_script(walls::STRIP_PAGE_PATHS)
                .on_navigation(|url| walls::allow_navigation(url))
                .on_new_window(|_url, _features| NewWindowResponse::Deny);

            let settled: Arc<Mutex<walls::Settled>> = Arc::default();
            if probe_folder.is_some() {
                builder = builder.initialization_script(probe::COUNT_SCRIPT);
            }
            let (probing, seen) = (probe_folder.clone(), settled.clone());
            builder = builder.on_page_load(move |window, payload| {
                if payload.event() == PageLoadEvent::Started {
                    page_started(window.app_handle());
                    return;
                }
                let Some(folder) = probing.clone().filter(|_| walls::allow_navigation(payload.url())) else { return };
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

            let window = builder.build()?;
            watch_lock(&window, watched, probe_folder.is_some())?;
            let handle = app.handle().clone();
            walls::show_once_settled(
                &window,
                move |after| *settled.lock().unwrap_or_else(|e| e.into_inner()) = after,
                move |what| page_died(&handle, what),
            );
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            vault_status, vault_enrol, vault_unwrap, vault_verify_code, vault_remove, drive_status, drive_unlock, drive_lock, drive_authorize,
            drive_sign_in, drive_list, drive_generate_ids, drive_create, drive_update, drive_read, drive_remove, drive_forget, lock_ready, lock_done,
            files_write, files_read, files_rename, files_list, files_remove, clipboard_copy
        ])
        .run(tauri::generate_context!())
        .expect("the Windows app failed to start");
}

#[cfg(test)]
mod tests {
    use super::*;
    use drive_sync::drive::{Clock, Pause};
    use drive_sync::http::{Http, NetFail, Response};
    use drive_sync::routes::Request;
    use hello_keys::{Flavour, MASTER_BYTES, Mode, Opened, SignOutcome};

    /// A network that holds its one call until told.
    struct Held {
        reached: Mutex<Sender<()>>,
        go: Mutex<Receiver<()>>,
    }
    impl Http for Held {
        fn send(&self, _request: &Request) -> Result<Response, NetFail> {
            self.reached.lock().unwrap().send(()).unwrap();
            self.go.lock().unwrap().recv_timeout(Duration::from_secs(20)).unwrap();
            Ok(Response { status: 500, body: Vec::new() })
        }
    }
    struct Still;
    impl Clock for Still {
        fn now_ms(&self) -> u64 {
            0
        }
    }
    impl Pause for Still {
        fn sleep(&self, _ms: u64) {}
    }
    /// A Hello that always agrees.
    struct Agrees;
    impl KeyProvider for Agrees {
        fn supported(&self) -> bool {
            true
        }
        fn open_or_create_and_sign(&self, _name: &str, challenge: &[u8; 32]) -> SignOutcome {
            SignOutcome::Signed(challenge.repeat(8).into())
        }
        fn open_and_sign(&self, name: &str, challenge: &[u8; 32]) -> SignOutcome {
            self.open_or_create_and_sign(name, challenge)
        }
        fn delete(&self, _name: &str) {}
    }

    #[test]
    fn a_page_that_starts_over_finds_no_key_waiting_even_while_a_call_is_out() {
        let ((reached, at), (go, wait)) = (channel(), channel());
        let http = Arc::new(Held { reached: Mutex::new(reached), go: Mutex::new(wait) });
        let door = Arc::new(Door::new(Drive::new(http, Some(Client::new("cid", "csecret")), Box::new(Still), Box::new(Still))));
        door.call(door.now(), |d| {
            d.unlock(&DRIVE, Secret::new("RT-1"));
            Ok(())
        })
        .unwrap();
        let (one, asked) = (door.clone(), door.now());
        let call = std::thread::spawn(move || one.call(asked, |d| d.authorize(&DRIVE).map(|_| ())));
        at.recv_timeout(Duration::from_secs(5)).unwrap(); // out on the network, holding the door
        let folder = std::env::temp_dir().join("dc-desktop-shell").join(std::process::id().to_string());
        let copies = Arc::new(Mutex::new(KeyStore::new(Agrees, folder.join(COPIES_FILE), "dc-test")));
        copies.lock().unwrap().enrol(Mode::PhoneLock, Flavour::Master, &mut vec![7; MASTER_BYTES]).unwrap();
        let_go(door, copies.clone());
        std::thread::sleep(Duration::from_millis(300));
        // the copy itself is written only once it has opened, so only a key still waiting could come back
        let got = copies.lock().unwrap().unwrap(Mode::PhoneLock);
        go.send(()).unwrap();
        let _ = call.join();
        assert!(!matches!(got, Ok(Opened::Key(_))), "the last page's key was still there");
    }
}
