// The Windows app's release check (Task 7.1): every wall of the Tauri shell, read from its files.
// The page gets no network of its own: one origin (https://tauri.localhost), one exact content policy, no plugin
// that reaches the network, the disk or the shell, no capability beyond the app's own commands, WebView2's own
// defaults kept with WebRTC and a proxy that leads nowhere, navigation and new windows refused in code, and
// SmartScreen and the browser's own keys off before the window shows. The desktop copy of the built page is checked by the same rules as
// the phone's, with the IPC origin as the only addition.
// Task 7.3: the PC's one network part is the drive_sync crate: an HTTP or TLS crate reached from anywhere else, or a
// Windows network feature named anywhere else, is refused; the OAuth client id is in the built app and in no
// committed file (P9).
// The Rust source is read as the compiler takes it (rustCode): a wall in a comment or in a test is no wall. What each
// wall does is proven by the crates' own tests, which a release runs first (build.ts); this check proves it is wired in.
// node scripts/desktop/release-check.ts [--tests-client] → one line per problem, exit 1 if there is any.
// node scripts/desktop/release-check.ts --crates → the crates of the app now, for allowed-crates.txt.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { extname, join, relative, sep } from 'node:path';
import { runSync } from '../android/proc.ts';
import { releaseProblems } from '../release-check.ts';

/** The content policy proven in spike 0D.1 (Ruling T0-2): the page's own, plus Tauri's IPC origin. */
export const TAURI_CSP = "default-src 'self'; script-src 'self'; style-src 'self'; font-src 'self' data:; img-src 'self' data:; connect-src 'self' ipc: https://ipc.localhost; object-src 'none'; base-uri 'none'; form-action 'none'";
/** What the desktop copy of the page adds to its own meta policy's connect-src (T0-2). */
export const PAGE_IPC = 'ipc: https://ipc.localhost';
/** Plugins that would give the page the network, the shell, other programs or an updater. */
export const REFUSED_PLUGINS: readonly string[] = ['http', 'shell', 'opener', 'updater'];
/** Browser arguments beside wry's defaults (T0-3): no WebRTC over UDP, and a proxy that leads nowhere. */
export const BROWSER_ARGS: readonly string[] = ['--force-webrtc-ip-handling-policy=disable_non_proxied_udp', '--proxy-server=http://127.0.0.1:9'];
/** The capability allowlist: only the app's own commands, each added by the task that adds the command. */
export const ALLOWED_PERMISSIONS: readonly string[] = [
  // the device copies under Windows Hello (Task 7.2)
  'allow-vault-status', 'allow-vault-enrol', 'allow-vault-unwrap', 'allow-vault-verify-code', 'allow-vault-remove',
  // the Drive, the app's one network part (Task 7.3)
  'allow-drive-status', 'allow-drive-unlock', 'allow-drive-lock', 'allow-drive-authorize', 'allow-drive-sign-in', 'allow-drive-list',
  'allow-drive-generate-ids', 'allow-drive-create', 'allow-drive-update', 'allow-drive-read', 'allow-drive-remove', 'allow-drive-forget',
  // the page's word that it listens, and its answer that it has locked (Task 7.4)
  'allow-lock-ready', 'allow-lock-done',
  // the record's private files, in one folder of the app's own, and the clipboard (R7)
  'allow-files-write', 'allow-files-read', 'allow-files-rename', 'allow-files-list', 'allow-files-remove', 'allow-clipboard-copy',
];
/** The one crate that may reach the network (design §7.4). */
export const NETWORK_CRATE = 'drive_sync';
/** Crates that speak HTTP or TLS, or hold the roots a TLS client trusts. */
export const NETWORK_CRATES: readonly string[] = [
  'ureq', 'ureq-proto', 'reqwest', 'hyper', 'hyper-util', 'hyper-rustls', 'hyper-tls', 'h2', 'h3', 'quinn', 'isahc', 'curl', 'curl-sys',
  'attohttpc', 'minreq', 'surf', 'ehttp', 'ws', 'tungstenite', 'rustls', 'rustls-webpki', 'webpki', 'webpki-roots', 'rustls-native-certs',
  'rustls-platform-verifier', 'native-tls', 'openssl', 'openssl-sys', 'schannel', 'security-framework', 'tokio-rustls', 'tokio-native-tls',
];
/**
 * Every feature a Cargo.toml outside drive_sync may name. Windows has many ways to a network beside its sockets (BITS,
 * URLMON, WinRT's own), so the list is of what is used, not of what is feared. A new one is looked at, then added here.
 */
export const ALLOWED_FEATURES: ReadonlyMap<string, readonly string[]> = new Map([
  ['desktop/src-tauri/Cargo.toml', [
    'derive', 'Win32_Foundation', 'Win32_Globalization', 'Win32_Storage_FileSystem', 'Win32_System_Com', 'Win32_System_DataExchange', 'Win32_System_Memory',
    'Win32_System_Power', 'Win32_System_RemoteDesktop', 'Win32_System_Shutdown', 'Win32_System_SystemInformation', 'Win32_System_Threading',
    'Win32_UI_Input_KeyboardAndMouse', 'Win32_UI_Shell', 'Win32_UI_WindowsAndMessaging',
    'Win32_Graphics_Gdi', 'Win32_Security', 'Win32_System_StationsAndDesktops',   // the clipboard's test only
  ]],
  ['desktop/src-tauri/crates/hello_keys/Cargo.toml', [
    'derive', 'Foundation', 'Security_Credentials', 'Security_Cryptography', 'Storage_Streams', 'Win32_Foundation', 'Win32_UI_WindowsAndMessaging',
  ]],
]);
/** The crates the app may reach without drive_sync, one name a line. */
const CRATE_LIST = 'scripts/desktop/allowed-crates.txt';
/** What no Rust code outside drive_sync may name: a way out of the app that no crate list and no feature shows. */
const NO_WAY_OUT: readonly (readonly [RegExp, string])[] = [
  [/\bstd\s*::\s*net\b|\bnet\s*::|\b(?:TcpStream|TcpListener|UdpSocket|ToSocketAddrs)\b/, 'a socket'],
  [/\bCommand\b|\bShellExecute\w*|\bCreateProcess\w*|\bWinExec\b/, 'another program started'],
  [/\bLoadLibrary\w*|\bGetProcAddress\b|#\s*\[\s*link\b|\bextern\s+"[^"]*"\s*\{|\blink!/, 'a part of Windows that no feature names'],
  [/\binclude!|#\s*\[\s*path\b/, 'code from a file this check doesn\'t read'],
  [/\bopen_devtools\b|\.\s*devtools\s*\(/, 'the DevTools'],
];
/** The app's identity: its data folder and its Hello key live under it. */
export const APP_ID = 'app.dailycommit';
/** The installer's own script beside the config: Tauri's own offers an uninstall first, and the record with it. */
const INSTALLER_SCRIPT = 'installer.nsi';
/** Crate versions proven in spike 0D.1, pinned in the lockfile (T0-2 note). */
export const PINNED_CRATES: readonly (readonly [string, string])[] = [['tauri', '2.12.7'], ['wry', '0.57.4']];
/** Tauri features that open a path past the walls: the DevTools in a release, and the file-serving asset protocol. */
const REFUSED_FEATURES = ['devtools', 'protocol-asset'];
const MAIN = 'main';

export interface ShellFiles {
  readonly conf: unknown;
  /** capabilities/*.json by file name */
  readonly capabilities: ReadonlyMap<string, unknown>;
  readonly cargoToml: string;
  readonly packageJson: unknown;
  /** the features wry turns off when no arguments are given, read from the installed wry */
  readonly wryFeatures: readonly string[];
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | undefined => (typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Obj : undefined);
const normalPolicy = (p: string) => p.split(';').map(s => s.trim().split(/\s+/).join(' ')).filter(Boolean).join('; ');

/** Every problem with the shell's configuration. */
export function configProblems(files: ShellFiles): string[] {
  const problems: string[] = [];
  const conf = obj(files.conf) ?? {};
  const app = obj(conf.app) ?? {};
  const security = obj(app.security) ?? {};

  if (conf.identifier !== APP_ID) problems.push(`tauri.conf.json: the identifier is not ${APP_ID} (the record would be looked for in another folder)`);
  if (app.withGlobalTauri !== false) problems.push('tauri.conf.json: withGlobalTauri is not false (the shell\'s commands on the page\'s own window)');

  // the window: one, built by the shell's code with its hooks, hidden until its settings hold
  const windows = Array.isArray(app.windows) ? app.windows.map(obj) : [];
  const main = windows.find(w => w?.label === MAIN);
  if (windows.length > 1) problems.push(`tauri.conf.json: ${windows.length} windows (one window only: Tauri would make the others without the walls)`);
  if (!main) problems.push('tauri.conf.json: no main window');
  else {
    if (main.useHttpsScheme !== true) problems.push('tauri.conf.json: useHttpsScheme is not true (the origin must stay https://tauri.localhost)');
    if (main.create !== false) problems.push('tauri.conf.json: the main window is not create: false (the shell\'s code must build it with the navigation and new-window walls)');
    if (main.visible !== false) problems.push('tauri.conf.json: the main window is not visible: false (it shows only once its settings hold)');
    problems.push(...argsProblems(main.additionalBrowserArgs, files.wryFeatures));
  }

  // the content policy, exactly the ruling's
  if (typeof security.csp !== 'string') problems.push('tauri.conf.json: no CSP string');
  else if (normalPolicy(security.csp) !== normalPolicy(TAURI_CSP)) problems.push('tauri.conf.json: the CSP differs from the ruling\'s (T0-2)');
  if (security.dangerousDisableAssetCspModification !== undefined) problems.push('tauri.conf.json: dangerousDisableAssetCspModification is set');
  if (obj(security.assetProtocol)?.enable === true) problems.push('tauri.conf.json: the assetProtocol is on (a page path to files)');

  // plugins, wherever they could come in
  for (const name of Object.keys(obj(conf.plugins) ?? {})) if (REFUSED_PLUGINS.includes(name)) problems.push(`tauri.conf.json: plugin ${name} is configured`);
  for (const name of REFUSED_PLUGINS) {
    if (new RegExp(`^\\s*(?:\\[[\\w.-]*dependencies\\.)?tauri-plugin-${name}\\b`, 'm').test(files.cargoToml)) problems.push(`Cargo.toml: tauri-plugin-${name}`);
    const pkg = obj(files.packageJson) ?? {};
    for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      if (obj(pkg[field])?.[`@tauri-apps/plugin-${name}`] !== undefined) problems.push(`package.json: @tauri-apps/plugin-${name} in ${field}`);
    }
  }
  for (const feature of REFUSED_FEATURES) {
    if (new RegExp(`features\\s*=\\s*\\[[^\\]]*"${feature}"`).test(files.cargoToml)) problems.push(`Cargo.toml: the ${feature} feature`);
  }

  // the installer (D-45): for this user only, never downloading anything, never over a newer version, no updater
  const bundle = obj(conf.bundle) ?? {};
  const forWindows = obj(bundle.windows) ?? {};
  if (bundle.active !== true || JSON.stringify(bundle.targets) !== '["nsis"]') problems.push('tauri.conf.json: the bundle is not the one NSIS installer');
  if (obj(forWindows.nsis)?.installMode !== 'currentUser') problems.push('tauri.conf.json: the installer is not for the current user only (it would ask for an administrator)');
  if (JSON.stringify(forWindows.webviewInstallMode) !== '{"type":"skip"}') problems.push('tauri.conf.json: the installer may download WebView2 (webviewInstallMode is not skip; Windows 11 has it)');
  if (forWindows.allowDowngrades !== false) problems.push('tauri.conf.json: the installer may put an older version over a newer record (allowDowngrades is not false)');
  if (obj(forWindows.nsis)?.template !== INSTALLER_SCRIPT) problems.push(`tauri.conf.json: the installer's template is not ${INSTALLER_SCRIPT} (an update would offer to delete the record)`);
  if (obj(forWindows.nsis)?.installerHooks !== undefined) problems.push('tauri.conf.json: the installer has its own installerHooks');
  if (bundle.createUpdaterArtifacts !== undefined && bundle.createUpdaterArtifacts !== false) problems.push('tauri.conf.json: updater files are made (no in-app updater, D-45)');

  // capabilities: only the files the config names, only the main window, local only, only our commands
  const named = Array.isArray(security.capabilities) ? security.capabilities : undefined;
  if (!named) problems.push('tauri.conf.json: no capabilities list (without one Tauri loads every file in capabilities/)');
  for (const entry of named ?? []) {
    if (typeof entry === 'string') {
      const file = [...files.capabilities].find(([, c]) => obj(c)?.identifier === entry);
      if (!file) problems.push(`tauri.conf.json: capability ${entry} has no file`);
    } else problems.push(...capabilityProblems('tauri.conf.json (inline)', entry));
  }
  for (const [name, cap] of files.capabilities) problems.push(...capabilityProblems(`capabilities/${name}`, cap));
  return problems;
}

function capabilityProblems(where: string, cap: unknown): string[] {
  const problems: string[] = [];
  const c = obj(cap) ?? {};
  if (c.remote !== undefined) problems.push(`${where}: a remote capability (pages from elsewhere may call commands)`);
  const windows = Array.isArray(c.windows) ? c.windows : [];
  if (windows.length !== 1 || windows[0] !== MAIN) problems.push(`${where}: windows must be exactly ["${MAIN}"]`);
  if (c.webviews !== undefined) problems.push(`${where}: names webviews`);
  if (c.platforms !== undefined && !(Array.isArray(c.platforms) && c.platforms.every(p => p === 'windows'))) problems.push(`${where}: platforms other than windows`);
  for (const p of Array.isArray(c.permissions) ? c.permissions : []) {
    const id = typeof p === 'string' ? p : String(obj(p)?.identifier ?? '?');
    if (!ALLOWED_PERMISSIONS.includes(id)) problems.push(`${where}: permission ${id} is not in the allowlist`);
  }
  if (!Array.isArray(c.permissions)) problems.push(`${where}: no permissions list`);
  return problems;
}

function argsProblems(args: unknown, wryFeatures: readonly string[]): string[] {
  if (typeof args !== 'string') return ['tauri.conf.json: no additionalBrowserArgs (wry\'s defaults are replaced by ours, so ours must carry them)'];
  const problems: string[] = [];
  const parts = args.trim().split(/\s+/);
  const disable = parts.filter(p => p.startsWith('--disable-features='));
  if (disable.length !== 1) problems.push(`additionalBrowserArgs: exactly one --disable-features, found ${disable.length} (a second replaces the first)`);
  const features = new Set((disable[0] ?? '').slice('--disable-features='.length).split(',').filter(Boolean));
  if (wryFeatures.length === 0) problems.push('additionalBrowserArgs: wry\'s defaults could not be read from the installed wry');
  for (const f of wryFeatures) if (!features.has(f)) problems.push(`additionalBrowserArgs: the wry default ${f} is missing`);
  for (const a of BROWSER_ARGS) if (!parts.includes(a)) problems.push(`additionalBrowserArgs: ${a} is missing${a.includes('webrtc') ? ' (webrtc policy)' : ''}`);
  if (parts.some(p => /^--remote-debugging-(port|pipe)/.test(p))) problems.push('additionalBrowserArgs: a remote-debugging switch (the page opened to any local program)');
  return problems;
}

/** The features wry disables by default, from its `webview2/mod.rs`. */
export function wryDefaultFeatures(source: string): string[] | undefined {
  const m = /default_args\s*=\s*"--disable-features=([^"\s]+)/.exec(source);
  return m ? (m[1] ?? '').split(',').filter(Boolean) : undefined;
}

/** A crate's locked version, from Cargo.lock's text. */
export function lockedVersion(lock: string, name: string): string | undefined {
  const m = new RegExp(`\\[\\[package\\]\\]\\s*\\nname = "${name.replace(/[-]/g, '\\-')}"\\s*\\nversion = "([^"]+)"`).exec(lock);
  return m?.[1];
}

export function lockProblems(lock: string): string[] {
  const problems: string[] = [];
  for (const [name, version] of PINNED_CRATES) {
    const got = lockedVersion(lock, name);
    if (got !== version) problems.push(`Cargo.lock: ${name} is ${got ?? 'missing'}, pinned ${version}`);
  }
  return problems;
}

/**
 * Rust source as the compiler takes it into the app: comments gone, and every item under #[cfg(test)] gone. Text in
 * quotes stays, and is never taken for code.
 */
export function rustCode(source: string): string {
  let code = '', shape = '';                                    // the same length; in `shape` what is in quotes is blank too
  const blank = (s: string) => s.replace(/[^\n]/g, ' ');
  const text = source.replace(/\r\n/g, '\n');
  for (let i = 0; i < text.length;) {
    let end = i + 1, quoted = false;
    const rest = (r: RegExp) => { r.lastIndex = i; return r.exec(text)?.[0]; };
    if (text.startsWith('//', i)) { end = text.indexOf('\n', i); if (end < 0) end = text.length; }
    else if (text.startsWith('/*', i)) {
      for (let depth = 1, k = i + 2; ; k++) {
        if (depth === 0 || k >= text.length) { end = Math.min(k, text.length); break; }
        if (text.startsWith('/*', k)) { depth++; k++; } else if (text.startsWith('*/', k)) { depth--; k++; }
      }
    } else {
      const raw = /\w/.test(text[i - 1] ?? '') ? undefined : rest(/[bc]?r#*"/y);
      const word = raw ?? rest(/"(?:\\[\s\S]|[^"\\])*"|'(?:\\(?:u\{[^}]*\}|x[\da-fA-F]{2}|[^ux])|[^\\'\n])'/y);
      if (raw !== undefined) { const close = `"${'#'.repeat(raw.split('#').length - 1)}`, at = text.indexOf(close, i + raw.length); end = at < 0 ? text.length : at + close.length; }
      else if (word !== undefined) end = i + word.length;
      quoted = word !== undefined;
      code += text.slice(i, end); shape += quoted ? blank(text.slice(i, end)) : text.slice(i, end); i = end; continue;
    }
    code += blank(text.slice(i, end)); shape += blank(text.slice(i, end)); i = end;
  }
  for (;;) {
    const from = shape.search(/#\s*\[\s*cfg\s*\(\s*(?:all\s*\(\s*)?test\b/);
    if (from < 0) return code;
    let depth = 0, end = from;
    const list = /^(?:\s*#\s*\[[^\]]*\])*\s*(?:pub(?:\([^)]*\))?\s+)?(?:use|const|static|type)\b/.test(shape.slice(from));   // ends at its ";", whatever braces it has
    for (; end < shape.length; end++) {
      const c = shape[end]!;
      if ('([{'.includes(c)) depth++;
      else if (')]}'.includes(c)) { depth--; if (c === '}' && depth === 0 && !list) break; }
      else if (c === ';' && depth === 0) break;
    }
    const cut = (s: string) => s.slice(0, from) + blank(s.slice(from, end + 1)) + s.slice(end + 1);
    code = cut(code); shape = cut(shape);
  }
}

/** Ways out of the app in Rust code outside drive_sync (paths with "/"). */
export function wayOutProblems(rust: ReadonlyMap<string, string>): string[] {
  const problems: string[] = [];
  for (const [path, source] of rust) {
    const code = rustCode(source);
    for (const [pattern, what] of NO_WAY_OUT) {
      const found = pattern.exec(code);
      if (found) problems.push(`${path}: ${what} (${found[0].replace(/\s+/g, ' ')}), which only ${NETWORK_CRATE} may have`);
    }
  }
  return problems;
}

/**
 * What the installer's own script must keep to: this user only, no older version over a newer one, nothing fetched and
 * nothing run but the app, and the record deleted in one place, behind the box and the second question.
 */
export function installerProblems(script: string): string[] {
  const code = script.replace(/\r\n/g, '\n').replace(/^\s*[;#].*$/gm, '');
  const problems: string[] = [];
  const say = (what: string) => problems.push(`${INSTALLER_SCRIPT}: ${what}`);
  if (!/^RequestExecutionLevel user$/m.test(code) || /\bHKLM\b|\bSetShellVarContext\s+all\b/i.test(code)) say('it is not for this user alone');
  if (!/Function \.onInit\n(?:(?!FunctionEnd)[\s\S])*SemverCompare "\$\{VERSION\}" "\$Installed"\n\s*Pop \$0\n\s*\$\{If\} \$0 = -1\n(?:(?!\$\{(?:Else|EndIf))[\s\S])*\bQuit\b/.test(code)) say('an older version can be put over a newer one');
  if (!/^AllowSkipFiles off$/m.test(code)) say('a file that can\'t be written may be left as it was, under the new number');
  if (/NSISdl|inetc|INetC|nsis_tauri_utils::Download|https?:/i.test(code)) say('it fetches something');
  if (/\b(?:Exec|ExecWait|ExecShell|ExecShellWait|nsExec\S*|UnRegDLL|RegDLL)\b/.test(code)) say('it starts a program');
  if ([...code.matchAll(/RunAsUser\b.*/g)].some(m => m[0] !== 'RunAsUser "$INSTDIR\\${MAINBINARYNAME}.exe" ""')) say('it starts something other than the app');
  const gone = [...code.matchAll(/^.*\bRMDir\s+\/r\b.*$/gm)].map(m => m[0].trim());
  const asked = /\$\{If\} \$DeleteRecord = \$\{BST_CHECKED\}\n\s*RMDir \/r "\$LOCALAPPDATA\\\$\{BUNDLEID\}"\n\s*\$\{EndIf\}\nSectionEnd/.test(code);
  if (gone.length !== 1 || !asked) say('a folder is deleted elsewhere than behind the box in the uninstaller');
  if (!/\$\{NSD_GetState\} \$DeleteBox \$DeleteRecord\n\s*\$\{If\} \$DeleteRecord = \$\{BST_CHECKED\}\n\s*MessageBox MB_YESNO\|MB_ICONEXCLAMATION\|MB_DEFBUTTON2 "\$\(unSure\)" \/SD IDNO IDYES sure\n\s*StrCpy \$DeleteRecord 0\n/.test(code)
    || (code.match(/\$DeleteRecord\b/g) ?? []).length !== 4 || /NSD_(?:Check|SetState)\b/.test(code)) say('the record can be deleted without the second question');
  return problems;
}

/**
 * The hooks no config can hold, read from the Rust source: navigation and new windows refused in code, the
 * page's peer-connection paths stripped before its scripts, the window shown only once SmartScreen and the browser's own
 * keys (F5) are off, one app on one record, no crash report to anybody, nothing typed kept by the engine, nothing of an
 * unlocked page kept by the shell when the page starts over (a reload), the lock's watch on the window from the start with
 * a closed window and the end of a session waiting for it (Task 7.4), and every command the app handles declared in its
 * manifest (Tauri lets an undeclared command through any capability).
 */
export interface ShellSource {
  readonly main: string;
  readonly walls: string;
  readonly lockwatch: string;
  readonly engine: string;
  readonly single: string;
  readonly build: string;
}
export function sourceProblems(files: ShellSource): string[] {
  const problems: string[] = [];
  const src: ShellSource = { main: rustCode(files.main), walls: rustCode(files.walls), lockwatch: rustCode(files.lockwatch), engine: rustCode(files.engine), single: rustCode(files.single), build: rustCode(files.build) };
  if (!/\.on_navigation\(\s*\|[^|]*\|\s*walls::allow_navigation\(/.test(src.main)) problems.push('main.rs: navigation is not checked by walls::allow_navigation');
  const newWindow = /\.on_new_window\(([^)]*\)?[^)]*)\)/.exec(src.main);
  if (!newWindow || !/NewWindowResponse::Deny/.test(newWindow[0]) || /Allow/.test(newWindow[0])) problems.push('main.rs: a new window is not always refused');
  if (!/\.initialization_script\(\s*walls::STRIP_PAGE_PATHS\s*\)/.test(src.main)) problems.push('main.rs: the page paths are not stripped before the page runs (walls::STRIP_PAGE_PATHS)');
  if (!/PageLoadEvent::Started\s*\{\s*page_started\(/.test(src.main) || !/fn page_started\([^{]*\{[^}]*let_go\(/.test(src.main) || !/fn let_go[^{]*\{[^}]*\.ask_lock\(\);[^}]*\.forget_waiting\(\)\);[^}]*door\.lock\(\)\);/.test(src.main)) problems.push('main.rs: a page that starts over does not lock the shell (page_started)');
  if (!/walls::show_once_settled\(/.test(src.main)) problems.push('main.rs: the window is not shown through walls::show_once_settled');
  if (!/SetIsReputationCheckingRequired\(\s*false\s*\)/.test(src.walls)) problems.push('walls.rs: SmartScreen is never turned off');
  if (!/SetAreBrowserAcceleratorKeysEnabled\(\s*false\s*\)/.test(src.walls)) problems.push('walls.rs: the browser\'s own keys are never turned off (F5 loads the page anew under what is typed)');
  if (!/add_ProcessFailed\(/.test(src.walls)) problems.push('walls.rs: a page whose process goes is never heard of');
  if (!/match single::start\(&folders\.app,/.test(src.main) || !/share_mode\(FILE_SHARE_READ\)/.test(src.single)) problems.push('main.rs: a second copy may open the same record (single::start)');
  if (!/\.with_environment\(environment\)/.test(src.main) || !/set_is_custom_crash_reporting_enabled\(true\)/.test(src.engine)) problems.push('main.rs: a crash of the web engine may be reported (engine::environment)');
  if (!/engine::crash_folder\(&environment\)\?;\s*engine::forget_crashes\(/.test(src.main)) problems.push('main.rs: what a crash left is not removed at the start (engine::forget_crashes)');
  if (!/\.general_autofill_enabled\(false\)/.test(src.main)) problems.push('main.rs: the web engine may keep what is typed (general_autofill_enabled)');
  if (!/builder\.build\(\)\?;\s*watch_lock\(&window,/.test(src.main) || !/lockwatch::listen\(/.test(src.main) || !/lockwatch::run\(/.test(src.main)) problems.push('main.rs: the lock\'s watch does not start with the window (watch_lock)');
  if (!/CloseRequested\s*\{[^}]*\}\s*=\s*event\s*\{\s*api\.prevent_close\(\);[^}]*Event::Closing\)/.test(src.main)) problems.push('main.rs: a closed window does not wait for the page to lock');
  if (!/end\.do_last\([^;]*clear_any\(/.test(src.main) || !/Act::Exit => \{[^}]*clear_any\(/.test(src.main) || !/copies\.clear\(/.test(src.main)) problems.push('main.rs: a copied line may stay on the clipboard (its time, a close and the end of the session each clear it)');
  if (!/Act::Forget => \{[^}]*hello::close_prompt\(\);[^}]*forget_waiting\(\)/.test(src.main)) problems.push('main.rs: a lock leaves an open Hello prompt behind (hello::close_prompt)');
  if (!/fn vault_status\(vault: State<'_, VaultStatus>\)/.test(src.main)) problems.push('main.rs: an open Hello prompt holds up vault_status, which is then taken for no answer');
  if (!/files::Files::new\(folders\.app\.join\(FILES_FOLDER\)\)/.test(src.main) || !/const FILES_FOLDER: &str = "files";/.test(src.main)) problems.push('main.rs: the record\'s files are not in their own folder of the app\'s data');
  if (!/Act::Exit => \{(?:(?!Act::)[\s\S])*app_handle\(\)\.exit\(0\);\s*\}\);\s*if last\.is_err\(\) \{\s*window\.app_handle\(\)\.exit\(0\);/.test(src.main)) problems.push('main.rs: the app does not end at Act::Exit');
  if (!/Act::Reload => \{\s*window\.state::<DriveState>\(\)\.0\.ask_lock\(\);\s*if window\.reload\(\)\.is_err\(\) \{\s*window\.app_handle\(\)\.exit\(1\);/.test(src.main)) problems.push('main.rs: a page that gives no answer is not loaded anew (Act::Reload)');
  if (!/async fn drive_lock\([^)]*\)[^{]*\{[^}]*door\.ask_lock\(\);[^}]*door\.lock\(\)/.test(src.main)) problems.push('main.rs: drive_lock leaves the Drive\'s tokens');
  if (!/GetLastInputInfo\(&mut last\) == 0 \{ 0 \} else \{ idle_between\(last\.dwTime, GetTickCount\(\)\) \}/.test(src.lockwatch)) problems.push('lockwatch.rs: the time since the last input is not Windows\' own');
  for (const [name, ms] of [['LEAVE_CAP_MS', '10_000'], ['LOADING_CAP_MS', '2_000'], ['END_CAP_MS', '4_000']]) {
    if (!src.lockwatch.includes(`${name}: u64 = ${ms};`)) problems.push(`lockwatch.rs: ${name} is not ${ms} (a page that gives no answer is waited for that long)`);
  }
  if (!/IDLE_LIMIT_MS: u64 = 5 \* 60 \* 1000;/.test(src.lockwatch)) problems.push('lockwatch.rs: the time without input is not five minutes (P11)');
  for (const call of ['SetWindowSubclass(', 'WTSRegisterSessionNotification(', 'RegisterSuspendResumeNotification(', 'GetLastInputInfo(', 'ShutdownBlockReasonCreate(']) {
    if (!src.lockwatch.includes(call)) problems.push(`lockwatch.rs: ${call.slice(0, -1)} is gone`);
  }
  const declared = new Set([...(/const COMMANDS: &\[&str\] = &\[([^\]]*)\]/.exec(src.build)?.[1] ?? '').matchAll(/"([^"]+)"/g)].map(m => m[1]));
  for (const list of src.main.matchAll(/generate_handler!\[([^\]]*)\]/g)) {
    for (const name of (list[1] ?? '').split(',').map(s => s.trim().split('::').pop() ?? '').filter(Boolean)) {
      if (!declared.has(name)) problems.push(`main.rs: command ${name} is handled but not declared in build.rs COMMANDS (it would pass every capability)`);
    }
  }
  return problems;
}

/** The parts of `cargo metadata --format-version 1` the network check reads. */
export interface CargoMetadata {
  readonly workspace_members: readonly string[];
  readonly packages: readonly { readonly id: string; readonly name: string; readonly manifest_path?: string }[];
  readonly resolve: { readonly nodes: { readonly id: string; readonly deps: { readonly pkg: string; readonly dep_kinds: readonly { readonly kind: string | null }[] }[] }[] };
}

/**
 * Every HTTP or TLS crate the app reaches without going through drive_sync: from each workspace member (drive_sync
 * itself left out), along normal dependencies only (`cargo tree -e normal`'s graph), never entering drive_sync.
 */
export function networkCrateProblems(meta: CargoMetadata): string[] {
  const names = new Map(meta.packages.map(p => [p.id, p.name]));
  const nodes = new Map(meta.resolve.nodes.map(n => [n.id, n]));
  const network = meta.workspace_members.find(m => names.get(m) === NETWORK_CRATE);
  if (network === undefined) return [`cargo metadata: no ${NETWORK_CRATE} in the workspace (the graph could not be read)`];
  const problems = new Set<string>();
  for (const member of meta.workspace_members.filter(m => m !== network)) {
    const seen = new Set<string>([member]);
    const queue: string[][] = [[member]];
    while (queue.length > 0) {
      const path = queue.shift()!;
      for (const dep of nodes.get(path[path.length - 1]!)?.deps ?? []) {
        if (!dep.dep_kinds.some(k => k.kind === null) || dep.pkg === network || seen.has(dep.pkg)) continue;
        seen.add(dep.pkg);
        const name = names.get(dep.pkg) ?? dep.pkg;
        const route = [...path, dep.pkg].map(id => names.get(id) ?? id);
        if (NETWORK_CRATES.includes(name)) problems.add(`Cargo: ${name} is reached outside ${NETWORK_CRATE} (${route.join(' → ')})`);
        queue.push([...path, dep.pkg]);
      }
    }
  }
  return [...problems];
}

/**
 * No list of network crates is ever whole, so the crates built into the app are held by name (`names`: what `cargo tree`
 * says without drive_sync): one that came, or went, is looked at by a person, and the list says so.
 */
export function crateListProblems(names: readonly string[], list: string): string[] {
  if (names.length === 0) return ['cargo tree: no crates (the list could not be read)'];
  const allowed = new Set(list.split(/\r?\n/).map(l => l.trim()).filter(l => l !== '' && !l.startsWith('#')));
  return [
    ...names.filter(name => !allowed.has(name)).map(name => `Cargo: ${name} is new in the app (cargo tree -i ${name}): see what it does, then add it to ${CRATE_LIST}`),
    ...[...allowed].filter(name => !names.includes(name)).map(name => `${CRATE_LIST}: ${name} is no longer in the app`),
  ];
}

/** Features named in a Cargo.toml outside drive_sync that are not in its list (paths with "/"). */
export function featureProblems(cargoTomls: ReadonlyMap<string, string>): string[] {
  const problems: string[] = [];
  for (const [path, text] of cargoTomls) {
    if (path.endsWith(`crates/${NETWORK_CRATE}/Cargo.toml`)) continue;
    const allowed = ALLOWED_FEATURES.get(path);
    if (allowed === undefined) { problems.push(`${path}: a crate this check doesn't know (ALLOWED_FEATURES)`); continue; }
    const code = text.replace(/^\s*#.*$/gm, '');
    for (const list of code.matchAll(/features\s*=\s*\[([^\]]*)\]/g)) for (const f of (list[1] ?? '').matchAll(/["']([^"']+)["']/g)) {
      if (!allowed.includes(f[1]!)) problems.push(`${path}: the feature ${f[1]} is not in its list (network code belongs in ${NETWORK_CRATE} only)`);
    }
    if (/^\s*\[features\]/m.test(code)) problems.push(`${path}: features of its own (one could turn on what the list doesn't show)`);
  }
  return problems;
}

/**
 * P9: the client asked for is in the built app, no other one is, and no committed file holds one. Problems name files,
 * never an id.
 */
export function clientProblems(c: { readonly id: string | undefined; readonly others: readonly string[]; readonly exe: Uint8Array | undefined; readonly tracked: readonly string[] }): string[] {
  const problems: string[] = [];
  const holds = (id: string) => Buffer.from(c.exe!).includes(Buffer.from(id, 'utf8'));
  if (c.id === undefined) problems.push('.local: no Desktop client id of the project asked for (the build puts it in; P9)');
  if (c.exe === undefined) problems.push('the built app is missing: run a release build first');
  else {
    if (c.id !== undefined && !holds(c.id)) problems.push('the OAuth client id asked for is not in the built app (it can\'t sign in)');
    if (c.others.some(holds)) problems.push('the built app holds the client id of the other project (the owner\'s and the tests\' are never mixed)');
  }
  for (const file of c.tracked) problems.push(`${file}: a committed file holds an OAuth client id (P9: .local only)`);
  return problems;
}

/** Google's downloaded file of the Desktop client: the owner's project's, or the tests project's. */
export const clientFile = (tests: boolean): string => (tests ? 'google-oauth.tests.json' : 'google-oauth.json');

/** The Desktop client id in one of .local's two files; undefined when there is none to read. */
export function localClientId(root: string, tests: boolean): string | undefined {
  const p = join(root, '.local', clientFile(tests));
  if (!existsSync(p)) return undefined;
  try {
    const id = (JSON.parse(readFileSync(p, 'utf8')) as { installed?: { client_id?: unknown } }).installed?.client_id;
    return typeof id === 'string' && id.length > 0 ? id : undefined;
  } catch {
    return undefined;
  }
}

const CARGO = join(process.env.CARGO_HOME ?? join(homedir(), '.cargo'), 'bin', 'cargo.exe');
/** The graph as built for the PC, as `cargo tree` reads it (a crate Tauri takes only on Android or iOS, reqwest, is never built here). */
const WINDOWS_TARGET = 'x86_64-pc-windows-msvc';

/** cargo's resolved graph of the repo's crates (nothing is compiled); undefined when it can't be read. */
function readGraph(root: string): CargoMetadata | undefined {
  const tauri = join(root, 'desktop', 'src-tauri');
  const r = runSync(CARGO, ['metadata', '--format-version', '1', '--locked', '--filter-platform', WINDOWS_TARGET, '--manifest-path', join(tauri, 'Cargo.toml')], { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  try { return r.status === 0 ? JSON.parse(String(r.stdout)) as CargoMetadata : undefined; } catch { return undefined; }
}

/** The names of the crates built into the app without drive_sync, in order; none when cargo can't say. */
function readCrates(root: string): string[] {
  const r = runSync(CARGO, ['tree', '--locked', '-p', 'daily-commit-desktop', '-e', 'normal', '--prune', NETWORK_CRATE, '--prefix', 'none', '--format', '{p}', '--target', WINDOWS_TARGET,
    '--manifest-path', join(root, 'desktop', 'src-tauri', 'Cargo.toml')], { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  return r.status === 0 ? [...new Set(String(r.stdout).split(/\r?\n/).map(l => l.split(' ')[0] ?? '').filter(Boolean))].sort() : [];
}

/** The Rust files of the app outside drive_sync, by their path in the repo with "/". */
export function readRust(root: string): Map<string, string> {
  const files = new Map<string, string>();
  const crates = join(root, 'desktop', 'src-tauri', 'crates');
  const folders = [join(root, 'desktop', 'src-tauri', 'src'), ...(existsSync(crates) ? readdirSync(crates).filter(c => c !== NETWORK_CRATE).map(c => join(crates, c, 'src')) : [])];
  for (const folder of folders) for (const name of readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter(n => n.endsWith('.rs'))) {
    const p = join(folder, name);
    files.set(relative(root, p).split(sep).join('/'), readFileSync(p, 'utf8'));
  }
  return files;
}

/** The network checks on the repo's own crates: cargo's graph, every Cargo.toml's features, and the code itself. */
export function networkProblems(root: string): string[] {
  const tauri = join(root, 'desktop', 'src-tauri');
  const meta = readGraph(root);
  const listPath = join(root, ...CRATE_LIST.split('/'));
  const list = existsSync(listPath) ? readFileSync(listPath, 'utf8') : '';
  const tomls = new Map<string, string>([['desktop/src-tauri/Cargo.toml', readFileSync(join(tauri, 'Cargo.toml'), 'utf8')]]);
  const crates = join(tauri, 'crates');
  if (existsSync(crates)) for (const c of readdirSync(crates)) {
    const p = join(crates, c, 'Cargo.toml');
    if (existsSync(p)) tomls.set(`desktop/src-tauri/crates/${c}/Cargo.toml`, readFileSync(p, 'utf8'));
  }
  return [
    ...(meta ? networkCrateProblems(meta) : ['cargo metadata failed: the dependency graph could not be read']), ...crateListProblems(readCrates(root), list),
    ...featureProblems(tomls), ...wayOutProblems(readRust(root)),
  ];
}

/** The client checks on a release build in the repo at `root`, made with the owner's client or the tests project's. */
export function builtProblems(root: string, tests: boolean): string[] {
  const id = localClientId(root, tests), other = localClientId(root, !tests);
  const exePath = join(root, 'desktop', 'src-tauri', 'target', 'release', 'daily-commit-desktop.exe');
  const tracked = new Set<string>();
  for (const one of [id, other].filter(i => i !== undefined)) {
    const g = runSync('git', ['grep', '-l', '-F', '-e', one], { cwd: root, encoding: 'utf8', windowsHide: true });
    for (const f of String(g.stdout ?? '').split(/\r?\n/).filter(Boolean)) tracked.add(f);
  }
  return clientProblems({ id, others: other === undefined || other === id ? [] : [other], exe: existsSync(exePath) ? readFileSync(exePath) : undefined, tracked: [...tracked] });
}

const META_CSP = /(<meta\s+http-equiv="Content-Security-Policy"\s+content=")([^"]*)(")/i;

/** The desktop copy of a built page: its meta policy's connect-src gains the IPC origin (T0-2). */
export function withIpc(html: string): string {
  const m = META_CSP.exec(html);
  if (!m) throw new Error('withIpc: the page has no content policy');
  const policy = (m[2] ?? '').split(';').map(part => {
    const t = part.trim();
    return /^connect-src\s/i.test(t) || t === 'connect-src' ? `${t} ${PAGE_IPC}` : t;
  }).join('; ');
  return html.replace(META_CSP, `$1${policy}$3`);
}

/** The desktop page's problems: connect-src exactly 'self' + the IPC origin, then the phone's release rules on the rest. */
export function desktopPageProblems(files: ReadonlyMap<string, string>): string[] {
  const problems: string[] = [];
  const pages = [...files.keys()].filter(p => p.endsWith('.html'));
  if (pages.length === 0) problems.push('desktop/dist: no page');
  const asPhone = new Map(files);
  for (const path of pages) {
    const text = files.get(path) ?? '';
    const m = META_CSP.exec(text);
    if (!m) continue; // releaseProblems names it
    const connect = (m[2] ?? '').split(';').map(s => s.trim()).find(s => /^connect-src\b/i.test(s));
    const sources = (connect ?? '').split(/\s+/).slice(1);
    const want = ["'self'", ...PAGE_IPC.split(' ')];
    if (sources.length !== want.length || want.some(w => !sources.includes(w))) {
      problems.push(`${path}: connect-src is not exactly ${want.join(' ')} (the ipc origin, nothing more)`);
    }
    asPhone.set(path, text.replace(META_CSP, (_all, a: string, policy: string, c: string) =>
      `${a}${policy.split(';').map(s => (/^\s*connect-src\b/i.test(s) ? " connect-src 'self'" : s)).join(';')}${c}`));
  }
  return [...problems, ...releaseProblems(asPhone)];
}

const TEXT = new Set(['.html', '.js', '.mjs', '.css', '.json', '.txt', '.svg', '.map']);
/** A built folder's files, as paths with "/" and their text (empty for binary files). */
export function readBuilt(dir: string): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (at: string) => {
    for (const name of readdirSync(at)) {
      const p = join(at, name);
      if (statSync(p).isDirectory()) walk(p);
      else files.set(relative(dir, p).split(sep).join('/'), TEXT.has(extname(name)) ? readFileSync(p, 'utf8') : '');
    }
  };
  walk(dir);
  return files;
}

/** The shell's files from the repo at `root`. */
export function readShell(root: string, wryFeatures: readonly string[]): ShellFiles {
  const tauri = join(root, 'desktop', 'src-tauri');
  const capsDir = join(tauri, 'capabilities');
  const capabilities = new Map<string, unknown>();
  if (existsSync(capsDir)) for (const name of readdirSync(capsDir).filter(n => n.endsWith('.json'))) capabilities.set(name, JSON.parse(readFileSync(join(capsDir, name), 'utf8')));
  return {
    conf: JSON.parse(readFileSync(join(tauri, 'tauri.conf.json'), 'utf8')),
    capabilities,
    cargoToml: readFileSync(join(tauri, 'Cargo.toml'), 'utf8'),
    packageJson: JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')),
    wryFeatures,
  };
}

/** wry's default features, read from the version the lockfile names in cargo's registry; [] when it can't be found. */
export function installedWryFeatures(lock: string, cargoHome: string = process.env.CARGO_HOME ?? join(homedir(), '.cargo')): string[] {
  const version = lockedVersion(lock, 'wry');
  const registry = join(cargoHome, 'registry', 'src');
  if (!version || !existsSync(registry)) return [];
  for (const index of readdirSync(registry)) {
    const file = join(registry, index, `wry-${version}`, 'src', 'webview2', 'mod.rs');
    if (existsSync(file)) return wryDefaultFeatures(readFileSync(file, 'utf8')) ?? [];
  }
  return [];
}

/** Every problem with the shell in the repo at `root`, its source, its lockfile and its desktop page. */
export function shellProblems(root: string): string[] {
  const tauri = join(root, 'desktop', 'src-tauri');
  const lockPath = join(tauri, 'Cargo.lock');
  const lock = existsSync(lockPath) ? readFileSync(lockPath, 'utf8') : '';
  const read = (p: string) => readFileSync(join(tauri, p), 'utf8');
  const dist = join(root, 'desktop', 'dist');
  return [
    ...configProblems(readShell(root, installedWryFeatures(lock))),
    ...lockProblems(lock),
    ...sourceProblems({ main: read('src/main.rs'), walls: read('src/walls.rs'), lockwatch: read('src/lockwatch.rs'), engine: read('src/engine.rs'), single: read('src/single.rs'), build: read('build.rs') }),
    ...installerProblems(existsSync(join(tauri, INSTALLER_SCRIPT)) ? read(INSTALLER_SCRIPT) : ''),
    ...networkProblems(root),
    ...(existsSync(dist) ? desktopPageProblems(readBuilt(dist)) : ['desktop/dist: missing (node scripts/desktop/build.ts writes it)']),
  ];
}

if (import.meta.main && process.argv.includes('--crates')) {
  const names = readCrates('.');
  for (const name of names) console.log(name);
  process.exitCode = names.length ? 0 : 1;
} else if (import.meta.main) {
  const problems = [...shellProblems('.'), ...builtProblems('.', process.argv.includes('--tests-client'))];
  for (const p of problems) console.log(p);
  console.log(problems.length ? `desktop release check: ${problems.length} problem(s)` : 'desktop release check: clean');
  process.exitCode = problems.length ? 1 : 0;
}
