// The Windows app's release check (Task 7.1): every wall of the shell is read from its files and refused
// when it is missing or loosened. Fixtures are built here from one good shape, then broken one way each.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ALLOWED_PERMISSIONS, BROWSER_ARGS, PAGE_IPC, PINNED_CRATES, REFUSED_PLUGINS, TAURI_CSP,
  configProblems, desktopPageProblems, lockProblems, sourceProblems, withIpc, wryDefaultFeatures,
  type ShellFiles,
} from '../../scripts/desktop/release-check.ts';
import { cargoTestSummary } from '../../scripts/desktop/build.ts';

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
    bundle: { active: false },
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
  // the vault's commands (Task 7.2), each allowed by name, nothing more
  assert.deepEqual(ALLOWED_PERMISSIONS, ['allow-vault-status', 'allow-vault-enrol', 'allow-vault-unwrap', 'allow-vault-verify-code', 'allow-vault-remove']);
  assert.deepEqual(PINNED_CRATES, [['tauri', '2.12.7'], ['wry', '0.57.4']]);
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
    'walls::show_after_smartscreen_off(&window);',
  ].join('\n');
  const walls = 's8.SetIsReputationCheckingRequired(false)?;';
  const build = 'const COMMANDS: &[&str] = &[];';
  assert.deepEqual(sourceProblems({ main, walls, build }), []);
  for (const gone of ['.on_navigation(', '.on_new_window(', 'STRIP_PAGE_PATHS', 'show_after_smartscreen_off']) {
    assert.ok(sourceProblems({ main: main.split('\n').filter(l => !l.includes(gone)).join('\n'), walls, build }).length > 0, gone);
  }
  assert.ok(has(sourceProblems({ main: main.replace('NewWindowResponse::Deny', 'NewWindowResponse::Allow'), walls, build }), 'new window'));
  assert.ok(has(sourceProblems({ main, walls: '', build }), 'SmartScreen'));
  // a command the app manifest doesn't declare is allowed by Tauri without any capability: every handled command must be declared
  assert.ok(has(sourceProblems({ main: `${main}\n.invoke_handler(tauri::generate_handler![vault_unwrap])`, walls, build }), 'vault_unwrap'));
  assert.deepEqual(sourceProblems({ main: `${main}\n.invoke_handler(tauri::generate_handler![vault_unwrap])`, walls, build: 'const COMMANDS: &[&str] = &["vault_unwrap"];' }), []);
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
  assert.deepEqual(sourceProblems({ main: read('desktop/src-tauri/src/main.rs'), walls: read('desktop/src-tauri/src/walls.rs'), build: read('desktop/src-tauri/build.rs') }), []);
  assert.deepEqual(lockProblems(read('desktop/src-tauri/Cargo.lock')), []);
  // the npm pins are exact, never a range
  const pkg = JSON.parse(read('package.json')) as { dependencies: Json; devDependencies: Json };
  assert.equal(pkg.dependencies['@tauri-apps/api'], '2.12.5');
  assert.equal(pkg.devDependencies['@tauri-apps/cli'], '2.12.6');
  // the build output and Tauri's generated files (its schemas, and the permission files made from build.rs's commands) are never committed
  const ignore = read('.gitignore');
  for (const line of ['desktop/dist/', 'desktop/src-tauri/target/', 'desktop/src-tauri/gen/', 'desktop/src-tauri/permissions/autogenerated/']) assert.ok(ignore.split(/\r?\n/).includes(line), line);
});
