// The Windows app's release check (Task 7.1): every wall of the shell is read from its files and refused
// when it is missing or loosened. Fixtures are built here from one good shape, then broken one way each.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ALLOWED_PERMISSIONS, BROWSER_ARGS, PAGE_IPC, PINNED_CRATES, REFUSED_PLUGINS, TAURI_CSP,
  ALLOWED_FEATURES, NETWORK_CRATE, NETWORK_CRATES, clientProblems, configProblems, crateListProblems, desktopPageProblems, featureProblems, installerProblems,
  lockProblems, networkCrateProblems, readRust, rustCode, sourceProblems, wayOutProblems, withIpc, wryDefaultFeatures, type CargoMetadata, type ShellFiles,
} from '../../scripts/desktop/release-check.ts';
import { cargoTestSummary, checksumLine, clientEnv, installerName } from '../../scripts/desktop/build.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const WRY_DEFAULTS = ['msWebOOUI', 'msPdfOOUI', 'msSmartScreenProtection'];
const GOOD_ARGS = '--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --force-webrtc-ip-handling-policy=disable_non_proxied_udp --proxy-server=http://127.0.0.1:9';

type Json = Record<string, unknown>;
function goodConf(): Json {
  return {
    identifier: 'app.dailycommit',
    build: { frontendDist: '../dist' },
    app: {
      withGlobalTauri: false,
      windows: [{ label: 'main', create: false, visible: false, useHttpsScheme: true, additionalBrowserArgs: GOOD_ARGS }],
      security: { csp: TAURI_CSP, capabilities: ['main'] },
    },
    bundle: { active: true, targets: ['nsis'], windows: { nsis: { installMode: 'currentUser', template: 'installer.nsi' }, webviewInstallMode: { type: 'skip' }, allowDowngrades: false } },
  };
}
function goodFiles(change: (f: { conf: Json; caps: Map<string, Json>; cargo: string; pkg: Json }) => void = () => {}): ShellFiles {
  const conf = goodConf();
  const caps = new Map<string, Json>([['main.json', { identifier: 'main', windows: ['main'], permissions: [] }]]);
  let cargo = '[package]\nname = "daily-commit-desktop"\n\n[dependencies]\ntauri = { version = "=2.12.7" }\nserde_json = "1"\n';
  const pkg: Json = { dependencies: { '@tauri-apps/api': '2.12.5' }, devDependencies: { '@tauri-apps/cli': '2.12.6' } };
  const holder = { conf, caps, cargo, pkg };
  change(holder);
  cargo = holder.cargo;
  return { conf: holder.conf, capabilities: holder.caps, cargoToml: cargo, packageJson: holder.pkg, wryFeatures: WRY_DEFAULTS };
}
const win = (conf: Json): Json => ((conf.app as Json).windows as Json[])[0] as Json;
const security = (conf: Json): Json => (conf.app as Json).security as Json;
const has = (problems: readonly string[], part: string) => problems.some(p => p.includes(part));

test('the good shell passes, and the constants are the rulings\' (T0-2, T0-3)', () => {
  assert.deepEqual(configProblems(goodFiles()), []);
  assert.equal(TAURI_CSP, "default-src 'self'; script-src 'self'; style-src 'self'; font-src 'self' data:; img-src 'self' data:; connect-src 'self' ipc: https://ipc.localhost; object-src 'none'; base-uri 'none'; form-action 'none'");
  assert.equal(PAGE_IPC, 'ipc: https://ipc.localhost');
  assert.deepEqual([...REFUSED_PLUGINS].sort(), ['http', 'opener', 'shell', 'updater']);
  assert.deepEqual(BROWSER_ARGS, ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp', '--proxy-server=http://127.0.0.1:9']);
  // the vault's commands (Task 7.2), the Drive's (Task 7.3) and the lock's answer (Task 7.4), each allowed by name, nothing more
  assert.deepEqual(ALLOWED_PERMISSIONS, [
    'allow-vault-status', 'allow-vault-enrol', 'allow-vault-unwrap', 'allow-vault-verify-code', 'allow-vault-remove',
    'allow-drive-status', 'allow-drive-unlock', 'allow-drive-lock', 'allow-drive-authorize', 'allow-drive-sign-in', 'allow-drive-list',
    'allow-drive-generate-ids', 'allow-drive-create', 'allow-drive-update', 'allow-drive-read', 'allow-drive-remove', 'allow-drive-forget', 'allow-lock-ready', 'allow-lock-done',
    'allow-files-write', 'allow-files-read', 'allow-files-rename', 'allow-files-list', 'allow-files-remove', 'allow-clipboard-copy',
  ]);
  assert.deepEqual(PINNED_CRATES, [['tauri', '2.12.7'], ['wry', '0.57.4']]);
});

test('the app\'s identity is held: another id would look for the record in another folder', () => {
  for (const id of ['app.other', undefined]) assert.ok(has(configProblems(goodFiles(f => { f.conf.identifier = id; })), 'app.dailycommit'));
  for (const on of [true, undefined]) assert.ok(has(configProblems(goodFiles(f => { (f.conf.app as Json).withGlobalTauri = on; })), 'withGlobalTauri'));
});

test('useHttpsScheme false or missing is refused (the origin https://tauri.localhost is permanent)', () => {
  assert.ok(has(configProblems(goodFiles(f => { win(f.conf).useHttpsScheme = false; })), 'useHttpsScheme'));
  assert.ok(has(configProblems(goodFiles(f => { delete win(f.conf).useHttpsScheme; })), 'useHttpsScheme'));
  assert.ok(has(configProblems(goodFiles(f => { (f.conf.app as Json).windows = []; })), 'no main window'));
});

test('the window is built by the shell\'s code (create false), and hidden until SmartScreen is off', () => {
  assert.ok(has(configProblems(goodFiles(f => { win(f.conf).create = true; })), 'create'));
  assert.ok(has(configProblems(goodFiles(f => { delete win(f.conf).create; })), 'create'));
  assert.ok(has(configProblems(goodFiles(f => { win(f.conf).visible = true; })), 'visible'));
  assert.ok(has(configProblems(goodFiles(f => { delete win(f.conf).visible; })), 'visible'));
  // a second window would be made by Tauri itself, with none of the walls
  assert.ok(has(configProblems(goodFiles(f => { ((f.conf.app as Json).windows as Json[]).push({ label: 'other', useHttpsScheme: true }); })), 'one window'));
});

test('any plugin from the list is refused, in Cargo.toml, in the config and in package.json', () => {
  for (const name of REFUSED_PLUGINS) {
    assert.ok(has(configProblems(goodFiles(f => { f.cargo += `tauri-plugin-${name} = "2"\n`; })), `tauri-plugin-${name}`), name);
    assert.ok(has(configProblems(goodFiles(f => { f.cargo += `[dependencies.tauri-plugin-${name}]\nversion = "2"\n`; })), `tauri-plugin-${name}`), `${name} as a table`);
    assert.ok(has(configProblems(goodFiles(f => { f.conf.plugins = { [name]: {} }; })), `plugin ${name}`), `${name} in the config`);
    assert.ok(has(configProblems(goodFiles(f => { (f.pkg.dependencies as Json)[`@tauri-apps/plugin-${name}`] = '2.0.0'; })), `@tauri-apps/plugin-${name}`), `${name} in package.json`);
    assert.ok(has(configProblems(goodFiles(f => { (f.pkg.devDependencies as Json)[`@tauri-apps/plugin-${name}`] = '2.0.0'; })), `@tauri-apps/plugin-${name}`), `${name} in devDependencies`);
  }
  // Tauri's own features that open a path past the walls
  assert.ok(has(configProblems(goodFiles(f => { f.cargo = f.cargo.replace('tauri = { version = "=2.12.7" }', 'tauri = { version = "=2.12.7", features = ["devtools"] }'); })), 'devtools'));
  assert.ok(has(configProblems(goodFiles(f => { f.cargo = f.cargo.replace('tauri = { version = "=2.12.7" }', 'tauri = { version = "=2.12.7", features = ["protocol-asset"] }'); })), 'protocol-asset'));
  assert.ok(has(configProblems(goodFiles(f => { security(f.conf).assetProtocol = { enable: true }; })), 'assetProtocol'));
});

test('a CSP that differs from the ruling\'s is refused, in any way', () => {
  assert.ok(has(configProblems(goodFiles(f => { delete security(f.conf).csp; })), 'CSP'));
  assert.ok(has(configProblems(goodFiles(f => { security(f.conf).csp = TAURI_CSP.replace('connect-src \'self\' ipc: https://ipc.localhost', 'connect-src \'self\' ipc: http://ipc.localhost'); })), 'CSP'));
  assert.ok(has(configProblems(goodFiles(f => { security(f.conf).csp = `${TAURI_CSP}; connect-src https://example.com`; })), 'CSP'));
  assert.ok(has(configProblems(goodFiles(f => { security(f.conf).csp = TAURI_CSP.replace("; form-action 'none'", ''); })), 'CSP'));
  assert.ok(has(configProblems(goodFiles(f => { security(f.conf).csp = { 'default-src': "'self'" }; })), 'CSP'));
  // only spacing differs: the same policy
  assert.deepEqual(configProblems(goodFiles(f => { security(f.conf).csp = TAURI_CSP.split('; ').join(' ;  '); })), []);
  assert.ok(has(configProblems(goodFiles(f => { security(f.conf).dangerousDisableAssetCspModification = true; })), 'dangerousDisableAssetCspModification'));
});

test('browser args: every wry default in one --disable-features, the WebRTC policy and the dead proxy; nothing that opens the page', () => {
  const argsWith = (features: readonly string[]) => `--disable-features=${features.join(',')} --force-webrtc-ip-handling-policy=disable_non_proxied_udp --proxy-server=http://127.0.0.1:9`;
  assert.equal(argsWith(WRY_DEFAULTS), GOOD_ARGS);
  for (const feature of WRY_DEFAULTS) {
    const args = argsWith(WRY_DEFAULTS.filter(f => f !== feature));
    assert.ok(has(configProblems(goodFiles(f => { win(f.conf).additionalBrowserArgs = args; })), feature), feature);
  }
  assert.ok(has(configProblems(goodFiles(f => { delete win(f.conf).additionalBrowserArgs; })), 'additionalBrowserArgs'));
  // a second --disable-features replaces the first in Chromium
  assert.ok(has(configProblems(goodFiles(f => { win(f.conf).additionalBrowserArgs = `${GOOD_ARGS} --disable-features=Other`; })), 'one --disable-features'));
  assert.ok(has(configProblems(goodFiles(f => { win(f.conf).additionalBrowserArgs = GOOD_ARGS.replace(' --proxy-server=http://127.0.0.1:9', ''); })), '--proxy-server'));
  assert.ok(has(configProblems(goodFiles(f => { win(f.conf).additionalBrowserArgs = GOOD_ARGS.replace(' --force-webrtc-ip-handling-policy=disable_non_proxied_udp', ''); })), 'webrtc'));
  assert.ok(has(configProblems(goodFiles(f => { win(f.conf).additionalBrowserArgs = `${GOOD_ARGS} --remote-debugging-port=9222`; })), 'remote-debugging'));
  // an extra feature in the same list is fine
  assert.deepEqual(configProblems(goodFiles(f => { win(f.conf).additionalBrowserArgs = GOOD_ARGS.replace('msSmartScreenProtection', 'msSmartScreenProtection,Other'); })), []);
  // the wry defaults come from the installed wry: one more there is one more required here
  assert.ok(has(configProblems({ ...goodFiles(), wryFeatures: [...WRY_DEFAULTS, 'msNewDefault'] }), 'msNewDefault'));
  assert.ok(has(configProblems({ ...goodFiles(), wryFeatures: [] }), 'wry'));
});

test('a capability not in the allowlist is refused, and so is a remote one or one for another window', () => {
  assert.ok(has(configProblems(goodFiles(f => { (f.caps.get('main.json') as Json).permissions = ['core:default']; })), 'core:default'));
  assert.ok(has(configProblems(goodFiles(f => { (f.caps.get('main.json') as Json).permissions = [{ identifier: 'opener:default' }]; })), 'opener:default'));
  assert.ok(has(configProblems(goodFiles(f => { (f.caps.get('main.json') as Json).permissions = ['allow-anything']; })), 'allow-anything'));
  assert.ok(has(configProblems(goodFiles(f => { (f.caps.get('main.json') as Json).remote = { urls: ['https://*.example.com'] }; })), 'remote'));
  assert.ok(has(configProblems(goodFiles(f => { (f.caps.get('main.json') as Json).windows = ['*']; })), 'windows'));
  assert.ok(has(configProblems(goodFiles(f => { f.caps.set('extra.json', { identifier: 'extra', windows: ['main'], permissions: ['shell:allow-open'] }); })), 'shell:allow-open'));
  // a capability inlined in the config is checked the same way
  assert.ok(has(configProblems(goodFiles(f => { security(f.conf).capabilities = [{ identifier: 'inline', windows: ['main'], permissions: ['core:default'] }]; })), 'core:default'));
  assert.ok(has(configProblems(goodFiles(f => { delete security(f.conf).capabilities; })), 'capabilities'));
  assert.ok(has(configProblems(goodFiles(f => { security(f.conf).capabilities = ['main', 'extra']; })), 'extra'));
});

test('the installer is for this user, downloads nothing, never goes back a version, and there is no updater', () => {
  const bundle = (f: { conf: Json }) => f.conf.bundle as Json;
  const windows = (f: { conf: Json }) => bundle(f).windows as Json;
  const broken = (change: (f: { conf: Json }) => void, part: string) => assert.ok(has(configProblems(goodFiles(change)), part), part);
  broken(f => { bundle(f).active = false; }, 'NSIS installer');
  broken(f => { bundle(f).targets = 'all'; }, 'NSIS installer');
  broken(f => { bundle(f).targets = ['nsis', 'msi']; }, 'NSIS installer');
  broken(f => { delete f.conf.bundle; }, 'NSIS installer');
  for (const mode of ['perMachine', 'both', undefined]) broken(f => { windows(f).nsis = { installMode: mode }; }, 'current user');
  for (const mode of [{ type: 'downloadBootstrapper' }, { type: 'skip', silent: true }, undefined]) broken(f => { windows(f).webviewInstallMode = mode; }, 'download WebView2');
  for (const down of [true, undefined]) broken(f => { windows(f).allowDowngrades = down; }, 'older version');
  broken(f => { (windows(f).nsis as Json).installerHooks = 'x.nsh'; }, 'installerHooks');
  for (const other of ['x.nsi', undefined]) broken(f => { (windows(f).nsis as Json).template = other; }, 'template');
  for (const on of [true, 'v1Compatible']) broken(f => { bundle(f).createUpdaterArtifacts = on; }, 'updater');
});

test('the wry defaults are read from wry\'s own source', () => {
  const src = '    let additional_browser_args = pl_attrs.additional_browser_args.unwrap_or_else(|| {\n      let default_args = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection";\n';
  assert.deepEqual(wryDefaultFeatures(src), WRY_DEFAULTS);
  assert.equal(wryDefaultFeatures('fn main() {}'), undefined);
});

test('the lockfile pins the 0D.1 versions', () => {
  const lock = (tauri: string, wry: string) => `[[package]]\nname = "tauri"\nversion = "${tauri}"\n\n[[package]]\nname = "tauri-build"\nversion = "2.7.6"\n\n[[package]]\nname = "wry"\nversion = "${wry}"\n`;
  assert.deepEqual(lockProblems(lock('2.12.7', '0.57.4')), []);
  assert.ok(has(lockProblems(lock('2.12.8', '0.57.4')), 'tauri'));
  assert.ok(has(lockProblems(lock('2.12.7', '0.57.5')), 'wry'));
  assert.ok(has(lockProblems(''), 'tauri'));
});

test('the shell\'s source keeps the hooks no config can hold', () => {
  const main = [
    '.on_navigation(|url| walls::allow_navigation(url))',
    '.on_new_window(|_url, _features| NewWindowResponse::Deny)',
    '.initialization_script(walls::STRIP_PAGE_PATHS)',
    'let start = match single::start(&folders.app, single::WAIT, single::show)? {};',
    'let crashes = engine::crash_folder(&environment)?; engine::forget_crashes(&crashes);',
    '.with_environment(environment)',
    '.general_autofill_enabled(false)',
    'walls::show_once_settled(&window, report, tell);',
    'fn page_started(app: &tauri::AppHandle) { let_go(door, copies); }',
    'fn let_go<P: KeyProvider>(door: Arc<Door>) { door.ask_lock(); spawn(move || copies.forget_waiting()); spawn(move || door.lock()); }',
    'if payload.event() == PageLoadEvent::Started { page_started(window.app_handle()); }',
    'let window = builder.build()?; watch_lock(&window, watched, probing)?;',
    'let mut registered = lockwatch::listen(window.hwnd()?.0, sender.clone());',
    'lockwatch::run(&events, idle, look, |act| {});',
    'if let WindowEvent::CloseRequested { api, .. } = event { api.prevent_close(); let _ = sender.send(lockwatch::Event::Closing); }',
    'end.do_last(move || { let _ = copies.clear_any(own); });',
    'lockwatch::Act::Exit => { let last = window.run_on_main_thread(move || { if let Ok(hwnd) = there.hwnd() { copies.clear_any(hwnd.0); } there.app_handle().exit(0); }); if last.is_err() { window.app_handle().exit(0); } }',
    'lockwatch::Act::Reload => { window.state::<DriveState>().0.ask_lock(); if window.reload().is_err() { window.app_handle().exit(1); } }',
    "async fn drive_lock(drive: State<'_, DriveState>) -> Result<(), String> { let door = drive.0.clone(); door.ask_lock(); spawn_blocking(move || door.lock()); }",
    'if let Ok(hwnd) = there.hwnd() { copies.clear(hwnd.0, copy); }',
    'lockwatch::Act::Forget => { let copies = 1; std::thread::spawn(move || { hello::close_prompt(); copies.forget_waiting(); }); }',
    "async fn vault_status(vault: State<'_, VaultStatus>) -> Result<Value, String> {",
    'const FILES_FOLDER: &str = "files";',
    'app.manage(RecordFiles(files::Files::new(folders.app.join(FILES_FOLDER))));',
  ].join('\n');
  const lockwatch = ['pub const IDLE_LIMIT_MS: u64 = 5 * 60 * 1000;', 'SetWindowSubclass(', 'WTSRegisterSessionNotification(', 'RegisterSuspendResumeNotification(', 'GetLastInputInfo(&mut last) == 0 { 0 } else { idle_between(last.dwTime, GetTickCount()) }', 'ShutdownBlockReasonCreate(',
    'pub const LEAVE_CAP_MS: u64 = 10_000;', 'pub const LOADING_CAP_MS: u64 = 2_000;', 'pub const END_CAP_MS: u64 = 4_000;'].join('\n');
  const walls = ['s8.SetIsReputationCheckingRequired(false)?;', 's3.SetAreBrowserAcceleratorKeysEnabled(false)?;', 'core(webview)?.add_ProcessFailed(&handler, &mut token)'].join('\n');
  const engine = 'options.set_is_custom_crash_reporting_enabled(true);';
  const single = 'OpenOptions::new().share_mode(FILE_SHARE_READ)';
  const build = 'const COMMANDS: &[&str] = &[];';
  const good = { main, walls, lockwatch, engine, single, build };
  assert.deepEqual(sourceProblems(good), []);
  for (const line of main.split('\n')) assert.ok(has(sourceProblems({ ...good, main: main.replace(line, '') }), 'main.rs'), line);
  for (const line of lockwatch.split('\n')) assert.ok(has(sourceProblems({ ...good, lockwatch: lockwatch.replace(line, '') }), 'lockwatch.rs'), line);
  for (const line of walls.split('\n')) assert.ok(has(sourceProblems({ ...good, walls: walls.replace(line, '') }), 'walls.rs'), line);
  // a wall that is only a comment, or only in a test, is no wall
  for (const [file, text] of [['main', main], ['lockwatch', lockwatch], ['walls', walls]] as const) for (const line of text.split('\n')) {
    assert.ok(has(sourceProblems({ ...good, [file]: text.replace(line, () => `// ${line}`) }), `${file}.rs`), `a comment: ${line}`);
    assert.ok(has(sourceProblems({ ...good, [file]: text.replace(line, () => `#[cfg(test)]\nmod tests { fn t() { ${line} } }`) }), `${file}.rs`), `a test: ${line}`);
  }
  assert.ok(has(sourceProblems({ ...good, main: main.replaceAll('.exit(0);', ';') }), 'does not end'));
  for (const gone of ['door.ask_lock(); spawn(move || copies', 'copies.forget_waiting()); spawn', 'spawn(move || door.lock()); }']) assert.ok(has(sourceProblems({ ...good, main: main.replace(gone, '') }), 'does not lock the shell'), gone);
  assert.ok(has(sourceProblems({ ...good, main: main.replace('if window.reload().is_err()', 'if false') }), 'loaded anew'));
  assert.ok(has(sourceProblems({ ...good, main: main.replace('door.ask_lock(); spawn_blocking', 'spawn_blocking') }), 'drive_lock'));
  assert.ok(has(sourceProblems({ ...good, lockwatch: lockwatch.replace('== 0 { 0 }', '!= 9 { 0 }') }), 'last input'));
  assert.ok(has(sourceProblems({ ...good, lockwatch: lockwatch.replace('10_000', '86_400_000') }), 'LEAVE_CAP_MS'));
  assert.ok(has(sourceProblems({ ...good, walls: walls.replaceAll('(false)', '(true)') }), 'SmartScreen'));
  assert.ok(has(sourceProblems({ ...good, walls: walls.replaceAll('(false)', '(true)') }), 'F5'));
  assert.ok(has(sourceProblems({ ...good, engine: engine.replace('true', 'false') }), 'reported'));
  assert.ok(has(sourceProblems({ ...good, single: 'OpenOptions::new()' }), 'second copy'));
  assert.ok(has(sourceProblems({ ...good, main: main.replace('general_autofill_enabled(false)', 'general_autofill_enabled(true)') }), 'typed'));
  assert.ok(has(sourceProblems({ ...good, lockwatch: lockwatch.replace('5 * 60', '50 * 60') }), 'five minutes'));
  assert.ok(has(sourceProblems({ ...good, main: main.replace('api.prevent_close(); ', '') }), 'closed window'));
  assert.ok(has(sourceProblems({ ...good, main: main.replace('NewWindowResponse::Deny', 'NewWindowResponse::Allow') }), 'new window'));
  assert.ok(has(sourceProblems({ ...good, main: main.replace("'_, VaultStatus>", "'_, Vault>") }), 'vault_status'));
  assert.ok(has(sourceProblems({ ...good, main: main.replace('folders.app.join(FILES_FOLDER)', 'folders.app') }), 'own folder'));
  // a command the app manifest doesn't declare is allowed by Tauri without any capability: every handled command must be declared
  assert.ok(has(sourceProblems({ ...good, main: `${main}\n.invoke_handler(tauri::generate_handler![vault_unwrap])` }), 'vault_unwrap'));
  assert.deepEqual(sourceProblems({ ...good, main: `${main}\n.invoke_handler(tauri::generate_handler![vault_unwrap])`, build: 'const COMMANDS: &[&str] = &["vault_unwrap"];' }), []);
});

test('Rust source is read as the compiler takes it: no comments, no tests, and text in quotes is never code', () => {
  const same = (source: string, want: string) => assert.equal(rustCode(source).replace(/\s+/g, ' ').trim(), want, source);
  same('a(); // b();\nc();', 'a(); c();');
  same('a(); /* b(); /* c(); */ d(); */ e();', 'a(); e();');
  same('let url = "https://x"; b();', 'let url = "https://x"; b();');
  same('let q = "a \\" // b"; c(); // d', 'let q = "a \\" // b"; c();');
  same('let r = r#"a " // b"#; c(); /* d */', 'let r = r#"a " // b"#; c();');
  same("let c = '\"'; b(); // c", "let c = '\"'; b();");
  same("fn f<'a>(x: &'a str) {} // y", "fn f<'a>(x: &'a str) {}");
  same('a();\n#[cfg(test)]\nmod tests {\n  fn t() { let s = "}"; b(); }\n}\nc();', 'a(); c();');
  same('#[cfg(test)]\nuse x::{a, b};\nc();', 'c();');
  same('#[cfg(all(test, windows))]\n#[allow(unused)]\npub(crate) fn t(a: [u8; 2]) -> u8 { b() }\nc();', 'c();');
  same('#[cfg(windows)]\nmod w { a(); }', '#[cfg(windows)] mod w { a(); }');
  same('a(); /* never closed', 'a();');
});

test('a way out of the app in the code outside drive_sync is refused, whatever crate or feature it comes from', () => {
  const at = 'desktop/src-tauri/src/main.rs';
  const said = (code: string) => wayOutProblems(new Map([[at, `fn main() {}\n${code}`]]));
  for (const code of [
    'fn a() { std::net::TcpStream::connect("192.0.2.1:443"); }', 'use std::net;', 'use std::{fs, net::UdpSocket};', 'use std :: net :: ToSocketAddrs;',
    'fn a() { std::process::Command::new("curl"); }', 'use std::process::{self, Command};', 'fn a() { ShellExecuteW(); }', 'fn a() { CreateProcessW(); }',
    'fn a() { LoadLibraryW(); }', '#[link(name = "winhttp")]\nunsafe extern "system" { fn WinHttpOpen(); }', 'extern "system" {}', 'windows_core::link!("winhttp.dll" "system" fn WinHttpOpen());',
    'include!("other.rs");', '#[path = "../other.rs"]\nmod other;', 'fn a() { window.open_devtools(); }', 'fn a() { builder.devtools(true); }',
  ]) assert.ok(has(said(code), at), code);
  for (const code of ['// std::net::TcpStream', '#[cfg(test)]\nmod tests { fn t() { std::process::Command::new("cmd"); } }', 'unsafe extern "system" fn hook() {}', 'fn a() { std::process::exit(0); }', 'const COMMANDS: u8 = 1;']) assert.deepEqual(said(code), [], code);
  // the repo's own code has none; every Rust file outside drive_sync is read, and drive_sync's own never is
  assert.deepEqual(wayOutProblems(readRust(ROOT)), []);
  const files = [...readRust(ROOT).keys()];
  assert.ok(files.includes(at) && files.includes('desktop/src-tauri/crates/hello_keys/src/hello.rs') && !files.some(f => f.includes('drive_sync')));
});

test('the installer\'s own script: this user only, no older version, nothing fetched, and the record deleted in one place only', () => {
  const good = readFileSync(join(ROOT, 'desktop', 'src-tauri', 'installer.nsi'), 'utf8').replace(/\r\n/g, '\n');
  assert.deepEqual(installerProblems(good), []);
  assert.notDeepEqual(installerProblems(''), []);
  const broken = (from: string, to: string, part: string) => {
    assert.ok(good.includes(from), from);
    assert.ok(has(installerProblems(good.replace(from, () => to)), part), `${from} → ${to}`);
  };
  broken('RequestExecutionLevel user', 'RequestExecutionLevel admin', 'this user');
  broken('WriteRegStr SHCTX "${UNINSTKEY}" "Publisher"', 'WriteRegStr HKLM "${UNINSTKEY}" "Publisher"', 'this user');
  broken('${If} $0 = -1', '${If} $0 = 1', 'older version');
  broken('      Quit\n', '', 'older version');
  broken('      Quit\n', '      ; Quit\n', 'older version');
  broken('AllowSkipFiles off', 'AllowSkipFiles on', 'can\'t be written');
  broken('Section "Install"\n', 'Section "Install"\n  NSISdl::download "http://x" "$TEMP\\x"\n', 'fetches');
  broken('Section "Install"\n', 'Section "Install"\n  ExecWait "$INSTDIR\\uninstall.exe"\n', 'starts a program');
  broken('RunAsUser "$INSTDIR\\${MAINBINARYNAME}.exe" ""', 'RunAsUser "$TEMP\\x.exe" ""', 'other than the app');
  broken('Section "Install"\n', 'Section "Install"\n  RMDir /r "$LOCALAPPDATA\\${BUNDLEID}"\n', 'deleted elsewhere');
  broken('  ${If} $DeleteRecord = ${BST_CHECKED}\n    RMDir /r', '  ${If} 1 = 1\n    RMDir /r', 'deleted elsewhere');
  broken('/SD IDNO IDYES sure', '/SD IDYES IDYES sure', 'second question');
  broken('MB_DEFBUTTON2', 'MB_DEFBUTTON1', 'second question');
  broken('    StrCpy $DeleteRecord 0\n', '', 'second question');
  broken('  Pop $DeleteBox\n', '  Pop $DeleteBox\n  ${NSD_Check} $DeleteBox\n', 'second question');
  broken('Function un.onInit\n', 'Function un.onInit\n  StrCpy $DeleteRecord 1\n', 'second question');
});

test('the desktop page: its meta CSP gains exactly the IPC origin, and every other page rule still holds', () => {
  const meta = (connect: string) => `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'; style-src 'self'; font-src 'self' data:; img-src 'self' data:; connect-src ${connect}; worker-src 'none'; frame-src 'none'; child-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"><script type="module" src="./assets/a.js"></script></head></html>`;
  const page = meta("'self'");
  const desktop = withIpc(page);
  assert.equal(desktop, meta("'self' ipc: https://ipc.localhost"));
  assert.deepEqual(desktopPageProblems(new Map([['index.html', desktop], ['assets/a.js', 'x']])), []);
  // the Android page (no IPC origin) is refused here: the IPC fast path would fall back
  assert.ok(has(desktopPageProblems(new Map([['index.html', page]])), 'ipc'));
  // anything more in connect-src is refused
  assert.ok(has(desktopPageProblems(new Map([['index.html', meta("'self' ipc: https://ipc.localhost https://example.com")]])), 'connect-src'));
  assert.ok(has(desktopPageProblems(new Map([['index.html', meta("'self' ipc: http://ipc.localhost")]])), 'connect-src'));
  // the ordinary release rules still apply to the desktop copy
  assert.ok(has(desktopPageProblems(new Map([['index.html', desktop.replace('<script type="module" src="./assets/a.js"></script>', '<script>1</script>')]])), 'inline script'));
  assert.ok(has(desktopPageProblems(new Map([['index.html', desktop], ['assets/a.js', 'dc-sync-tests-panel']])), 'tests-only panel'));
  assert.ok(has(desktopPageProblems(new Map([['index.html', desktop.replace("frame-src 'none'; ", '').replace("child-src 'none'; ", '').replace("default-src 'self'", "default-src 'self' https:")]])), 'frame-src'));
  assert.ok(has(desktopPageProblems(new Map()), 'no page'));
  // a page with no meta CSP can't be given the IPC origin
  assert.throws(() => withIpc('<html></html>'), /content policy/);
});

test('the cargo test summary adds every crate\'s result line', () => {
  const out = 'running 3 tests\ntest result: ok. 3 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out\n\nrunning 0 tests\ntest result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out\ntest result: FAILED. 4 passed; 2 failed; 1 ignored; 0 measured; 0 filtered out\n';
  assert.deepEqual(cargoTestSummary(out), { passed: 7, failed: 2, ignored: 1, suites: 3 });
  assert.deepEqual(cargoTestSummary('error[E0425]: cannot find value'), { passed: 0, failed: 0, ignored: 0, suites: 0 });
});

test('the installer is named by its version, and its checksum is the one sha256sum reads', () => {
  assert.equal(installerName('Daily Commit', '0.2.0'), 'Daily Commit_0.2.0_x64-setup.exe');
  assert.equal(installerName('Daily Commit', '0.2.0', true), 'Daily Commit_0.2.0_x64-setup-TESTS-ONLY.exe', 'one with the tests project\'s client can\'t be taken for the other');
  assert.equal(checksumLine(Buffer.from('abc'), 'x.exe'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad *x.exe\n');
});

test('an installer gets its checksum only after every check of the release build', () => {
  const src = readFileSync(join(ROOT, 'scripts', 'desktop', 'build.ts'), 'utf8');
  const at = (text: string) => { const i = src.indexOf(text); assert.notEqual(i, -1, text); return i; };
  assert.ok(at('for (const old of [made, `${made}.sha256`, checksum])') < at("'--bundles', 'nsis'"), 'the old one goes before the build');
  assert.ok(at("shellProblems('.')") < at("logged('cargo-test'") && at("logged('cargo-test'") < at("'--bundles', 'nsis'"), 'the checks and the crates\' own tests come first');
  assert.ok(at('renameSync(DESKTOP_DIST') < at("copy('dist', DESKTOP_DIST)"), 'nothing of an older page is built in');
  assert.ok(at("'--bundles', 'nsis'") < at('code = await probe(env)') && at('code = await probe(env)') < at("builtProblems('.', testsClient)") && at("builtProblems('.', testsClient)") < at('writeFileSync(checksum'));
});

test('the desktop scripts start processes only through scripts/android/proc.ts, which refuses adb', () => {
  const dir = join(ROOT, 'scripts', 'desktop');
  const problems: string[] = [];
  for (const name of readdirSync(dir).filter(n => n.endsWith('.ts'))) {
    const src = readFileSync(join(dir, name), 'utf8');
    if (/child_process/.test(src)) problems.push(`${name}: names child_process`);
    if (/process\s*\.\s*binding|internalBinding/.test(src)) problems.push(`${name}: reaches node internals`);
  }
  assert.deepEqual(problems, []);
});

test('the repo\'s own shell passes its release check', async () => {
  const { readShell } = await import('../../scripts/desktop/release-check.ts');
  const shell = readShell(ROOT, WRY_DEFAULTS);
  assert.deepEqual(configProblems(shell), []);
  const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');
  assert.deepEqual(sourceProblems({ main: read('desktop/src-tauri/src/main.rs'), walls: read('desktop/src-tauri/src/walls.rs'), lockwatch: read('desktop/src-tauri/src/lockwatch.rs'), engine: read('desktop/src-tauri/src/engine.rs'), single: read('desktop/src-tauri/src/single.rs'), build: read('desktop/src-tauri/build.rs') }), []);
  assert.deepEqual(lockProblems(read('desktop/src-tauri/Cargo.lock')), []);
  // the npm pins are exact, never a range
  const pkg = JSON.parse(read('package.json')) as { dependencies: Json; devDependencies: Json };
  assert.equal(pkg.dependencies['@tauri-apps/api'], '2.12.5');
  assert.equal(pkg.devDependencies['@tauri-apps/cli'], '2.12.6');
  // the build output and Tauri's generated files (its schemas, and the permission files made from build.rs's commands) are never committed
  const ignore = read('.gitignore');
  for (const line of ['desktop/dist/', 'desktop/src-tauri/target/', 'desktop/src-tauri/gen/', 'desktop/src-tauri/permissions/autogenerated/']) assert.ok(ignore.split(/\r?\n/).includes(line), line);
});

// ---- Task 7.3: the PC's one network part ----

/** A cargo metadata graph: the app, the key store and drive_sync; drive_sync alone reaches ureq and rustls. */
function goodMeta(): CargoMetadata {
  const pkg = (name: string, manifest = `C:/x/${name}/Cargo.toml`) => ({ id: `${name} 1.0.0`, name, manifest_path: manifest });
  const normal = (name: string) => ({ pkg: `${name} 1.0.0`, dep_kinds: [{ kind: null }] });
  return {
    workspace_members: ['daily-commit-desktop 1.0.0', 'hello_keys 1.0.0', 'drive_sync 1.0.0'],
    packages: ['daily-commit-desktop', 'hello_keys', 'drive_sync', 'tauri', 'ureq', 'rustls', 'ring', 'rcgen', 'http'].map(n => pkg(n)),
    resolve: {
      nodes: [
        { id: 'daily-commit-desktop 1.0.0', deps: [normal('tauri'), normal('hello_keys'), normal('drive_sync')] },
        { id: 'tauri 1.0.0', deps: [normal('http')] },
        { id: 'hello_keys 1.0.0', deps: [] },
        { id: 'drive_sync 1.0.0', deps: [normal('ureq'), normal('rustls'), { pkg: 'rcgen 1.0.0', dep_kinds: [{ kind: 'dev' }] }] },
        { id: 'ureq 1.0.0', deps: [normal('rustls')] },
        { id: 'rustls 1.0.0', deps: [normal('ring')] },
        { id: 'ring 1.0.0', deps: [] },
        { id: 'rcgen 1.0.0', deps: [normal('ring')] },
        { id: 'http 1.0.0', deps: [] },
      ],
    },
  };
}

test('an HTTP or TLS crate reached from anywhere but drive_sync is refused (the normal dependency graph from cargo)', () => {
  assert.equal(NETWORK_CRATE, 'drive_sync');
  for (const c of ['ureq', 'reqwest', 'hyper', 'rustls', 'native-tls', 'openssl', 'webpki-roots', 'schannel']) assert.ok(NETWORK_CRATES.includes(c), c);
  assert.deepEqual(networkCrateProblems(goodMeta()), []);
  // the key store reaching rustls, directly or through another crate
  const direct = goodMeta();
  direct.resolve.nodes.find(n => n.id === 'hello_keys 1.0.0')!.deps.push({ pkg: 'rustls 1.0.0', dep_kinds: [{ kind: null }] });
  assert.ok(has(networkCrateProblems(direct), 'rustls'));
  const through = goodMeta();
  through.resolve.nodes.find(n => n.id === 'tauri 1.0.0')!.deps.push({ pkg: 'ureq 1.0.0', dep_kinds: [{ kind: null }] });
  assert.ok(has(networkCrateProblems(through), 'ureq'));
  // the app itself depending on ureq beside drive_sync
  const app = goodMeta();
  app.resolve.nodes.find(n => n.id === 'daily-commit-desktop 1.0.0')!.deps.push({ pkg: 'ureq 1.0.0', dep_kinds: [{ kind: null }] });
  assert.ok(has(networkCrateProblems(app), 'ureq'));
  // a dev or build dependency is not part of the app (rcgen makes a test certificate only)
  const dev = goodMeta();
  dev.resolve.nodes.find(n => n.id === 'hello_keys 1.0.0')!.deps.push({ pkg: 'rustls 1.0.0', dep_kinds: [{ kind: 'dev' }, { kind: 'build' }] });
  assert.deepEqual(networkCrateProblems(dev), []);
  // a graph that can't be read is a problem, never a pass
  assert.ok(has(networkCrateProblems({ workspace_members: [], packages: [], resolve: { nodes: [] } }), 'drive_sync'));
});

test('only the features on the list may be named outside drive_sync: Windows has more ways to a network than anybody lists', () => {
  const APP_TOML = 'desktop/src-tauri/Cargo.toml', HELLO_TOML = 'desktop/src-tauri/crates/hello_keys/Cargo.toml';
  const files = (extra: string) => new Map([
    ['desktop/src-tauri/crates/drive_sync/Cargo.toml', 'windows-sys = { version = "0.61", features = ["Win32_Networking_WinHttp"] }'],
    [APP_TOML, extra],
  ]);
  assert.deepEqual(featureProblems(files('windows-core = "0.62"')), []);
  assert.deepEqual(featureProblems(files('windows-sys = { version = "0.61", features = ["Win32_Foundation"] } # "Win32_Networking_WinHttp"')), []);
  for (const f of ['Win32_Networking_WinHttp', 'Win32_Networking_WinInet', 'Win32_Networking_WinSock', 'Win32_Networking_BackgroundIntelligentTransferService', 'Win32_System_Com_Urlmon', 'Web_Http', 'Networking_Sockets', 'Win32_Networking']) {
    assert.ok(has(featureProblems(files(`windows = { version = "0.62", features = ["Win32_Foundation", "${f}"] }`)), f), f);
    assert.ok(has(featureProblems(files(`[dependencies.windows]\nfeatures = [\n  '${f}',\n]`)), f), `${f} as a table`);
  }
  assert.ok(has(featureProblems(files('[features]\ndefault = ["windows/Networking"]')), 'features of its own'));
  assert.ok(has(featureProblems(new Map([['desktop/src-tauri/crates/other/Cargo.toml', '']])), 'doesn\'t know'));
  // the lists hold what the repo's own files name, and nothing left over
  for (const path of [APP_TOML, HELLO_TOML]) {
    const text = readFileSync(join(ROOT, path), 'utf8');
    assert.deepEqual(featureProblems(new Map([[path, text]])), []);
    for (const f of ALLOWED_FEATURES.get(path) ?? []) assert.ok(text.includes(`"${f}"`), `${path}: ${f} is on the list and in no use`);
  }
});

test('the crates built into the app are held by name: one that came or went is named', () => {
  const list = '# a comment\ntauri\nwry\n';
  assert.deepEqual(crateListProblems(['tauri', 'wry'], list), []);
  assert.deepEqual(crateListProblems(['tauri', 'wry'], list.replaceAll('\n', '\r\n')), []);
  for (const c of ['socket2', 'nanoreq', 'wtransport']) assert.ok(has(crateListProblems(['tauri', 'wry', c], list), `${c} is new`), c);
  assert.ok(has(crateListProblems(['tauri'], list), 'wry is no longer'));
  assert.ok(has(crateListProblems([], list), 'could not be read'), 'no answer is never a pass');
  const own = readFileSync(join(ROOT, 'scripts', 'desktop', 'allowed-crates.txt'), 'utf8').split(/\r?\n/).filter(l => l && !l.startsWith('#'));
  for (const c of [...NETWORK_CRATES, NETWORK_CRATE, 'socket2', 'mio']) assert.ok(!own.includes(c), c);
});

test('the OAuth client id asked for is in the built app, the other project\'s is not, and neither is in a committed file', () => {
  const id = 'CANARY-123.apps.example', other = 'CANARY-456.apps.example';
  const exe = Buffer.concat([Buffer.from('MZ....'), Buffer.from(id), Buffer.from('....')]);
  const good = { id, others: [other], exe, tracked: [] };
  assert.deepEqual(clientProblems(good), []);
  assert.deepEqual(clientProblems({ ...good, others: [] }), []);
  assert.ok(has(clientProblems({ ...good, exe: Buffer.from('MZ no client') }), 'not in the built app'));
  assert.ok(has(clientProblems({ ...good, exe: Buffer.from(other) }), 'not in the built app'), 'the other project\'s client is not the one asked for');
  assert.ok(has(clientProblems({ ...good, exe: Buffer.concat([exe, Buffer.from(other)]) }), 'other project'));
  assert.ok(has(clientProblems({ ...good, tracked: ['src/x.ts'] }), 'src/x.ts'));
  assert.ok(has(clientProblems({ ...good, id: undefined }), 'no Desktop client id'));
  assert.ok(has(clientProblems({ ...good, exe: undefined }), 'release build'));
  // the problem names a file, never the id
  assert.ok(clientProblems({ ...good, exe: Buffer.from(other), tracked: ['a.ts'] }).every(p => !p.includes(id) && !p.includes(other)));
});

test('the drive commands are in the capability allowlist, one each', () => {
  for (const c of ['status', 'unlock', 'lock', 'authorize', 'sign-in', 'list', 'generate-ids', 'create', 'update', 'read', 'remove', 'forget']) {
    assert.ok(ALLOWED_PERMISSIONS.includes(`allow-drive-${c}`), c);
  }
});

test('the release build reads the Desktop client from the file Google gives and passes it as environment only', () => {
  const file = JSON.stringify({ installed: { client_id: 'CANARY-1.apps.example', client_secret: 'CANARY-S', redirect_uris: ['http://localhost'] } });
  assert.deepEqual(clientEnv(file), { DC_OAUTH_ID: 'CANARY-1.apps.example', DC_OAUTH_SECRET: 'CANARY-S' });
  for (const bad of ['not json', '{}', JSON.stringify({ web: { client_id: 'x', client_secret: 'y' } }), JSON.stringify({ installed: { client_id: '', client_secret: 'y' } })]) {
    assert.equal(clientEnv(bad), undefined, bad);
  }
});
