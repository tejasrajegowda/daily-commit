import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { PAGE_PATHS } from '../../src/device/walls.ts';
import { DRIVE_HOST, DRIVE_ROUTES, readRoutes } from '../../scripts/android/routes.ts';
import { join } from 'node:path';

const JAVA = join(import.meta.dirname, '..', '..', 'android', 'app', 'src', 'main', 'java', 'app', 'dailycommit');
const read = (f: string) => readFileSync(join(JAVA, f), 'utf8');
export const PLAIN = ['vault/VaultCore.java', 'vault/KeyStoreLike.java', 'vault/CopyFile.java', 'vault/Hkdf.java', 'vault/Codec.java', 'shell/HandOff.java', 'shell/LockWatch.java', 'shell/ShellFiles.java', 'sync/DriveCore.java', 'sync/DriveJson.java', 'sync/DriveHttp.java', 'sync/NetworkKey.java'];
export const VAULT = [...PLAIN.filter(f => f.startsWith('vault/')), 'vault/AndroidKeys.java', 'vault/VaultPlugin.java'];

test('the native cores are plain Java, so the JVM tests run them as they are', () => {
  for (const f of PLAIN) assert.doesNotMatch(read(f), /^import\s+(android|androidx|com\.getcapacitor)\./m, f);
});

test('nothing in vault/ writes anything out: no log, no print, no stack trace', () => {
  for (const f of VAULT) assert.doesNotMatch(read(f), /\bLog\.|System\.(out|err)|printStackTrace/, f);
});

test('the Vault plugin answers exactly the five calls of src/vault/plugin.ts', () => {
  const src = read('vault/VaultPlugin.java');
  const methods = [...src.matchAll(/@PluginMethod\s+public void (\w+)\(PluginCall/g)].map(m => m[1]).sort();
  assert.deepEqual(methods, ['enrol', 'remove', 'status', 'unwrap', 'verifyCode']);
  assert.match(src, /@CapacitorPlugin\(name = "Vault"\)/);
});

test('both plugins are registered before the bridge is built', () => {
  const src = read('MainActivity.java');
  const bridge = src.indexOf('super.onCreate(');
  for (const name of ['registerPlugin(VaultPlugin.class)', 'registerPlugin(ShellPlugin.class)']) {
    const register = src.indexOf(name);
    assert.ok(register > 0 && register < bridge, name);
  }
});

test('the phone\'s prompt is marked as a hand-off our own code started, and the mark always ends', () => {
  const src = read('vault/VaultPlugin.java');
  assert.match(src, /HandOff\.begin\(SystemClock\.elapsedRealtime\(\)\)/);
  assert.match(src, /HandOff\.end\(\)/);
});

test('the Shell plugin keeps nothing of a pending call in Android\'s saved state', () => {
  assert.match(read('shell/ShellPlugin.java'), /protected Bundle saveInstanceState\(\)\s*\{\s*return null;\s*\}/);
});

/**
 * Code lines only: a comment that names the check does not count. Comments are found outside string and
 * character literals, so a "https://" in code stays code (R4: the address check reads the strings).
 */
const liveLines = (src: string) => {
  let out = '';
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === '"' || c === '\'') {
      let j = i + 1;
      while (j < src.length && src[j] !== c && src[j] !== '\n') j += src[j] === '\\' ? 2 : 1;
      out += src.slice(i, j + 1);
      i = j;
    } else if (c === '/' && src[i + 1] === '/') {
      while (i + 1 < src.length && src[i + 1] !== '\n') i++;
    } else if (c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end < 0 ? src.length : end + 1;
    } else out += c;
  }
  return out.split('\n').filter(line => line.trim() !== '').join('\n');
};

test('a result that arrives after Android ended the app is dropped', () => {
  const src = read('shell/ShellPlugin.java');
  const body = (signature: string) => {
    const at = src.indexOf(signature);
    assert.ok(at > 0, signature);
    const next = src.indexOf('\n    @', at + signature.length);
    return liveLines(src.slice(at, next < 0 ? src.length : next));
  };
  for (const signature of ['private void saved(', 'private void picked(']) {
    const method = body(signature);
    assert.match(method, /CALLBACK_ID_DANGLING\.equals\(call\.getCallbackId\(\)\)/, signature);
    assert.match(method, /\breturn;/, signature);
  }
});

test('the only log line in the app is the timing line, behind isLoggable, numbers only', () => {
  const src = read('shell/ShellPlugin.java');
  const uses = [...src.matchAll(/\bLog\.(\w+)\(/g)].map(m => m[1]);
  assert.deepEqual(uses.sort(), ['isLoggable', 'v']);
  assert.match(src, /Log\.v\(TAG, label \+ " " \+ ms \+ " ms"\)/);
});

test('every hand-off ends in one place, which locks when the activity has stopped', () => {
  const shell = read('shell/ShellPlugin.java');
  const vault = read('vault/VaultPlugin.java');
  assert.match(shell, /public void endHandOff\(\)/);
  assert.match(shell, /watch\.handOffEnded\(started\)/);
  assert.equal([...shell.matchAll(/HandOff\.end\(\)/g)].length, 1);
  const body = (src: string, signature: string) => {
    const at = src.indexOf(signature);
    assert.ok(at > 0, signature);
    const next = src.indexOf('\n    @', at + signature.length);
    return src.slice(at, next < 0 ? src.length : next);
  };
  for (const signature of ['private void saved(', 'private void picked(', 'private void notificationsAnswered(']) {
    assert.match(liveLines(body(shell, signature)), /^\s*endHandOff\(\);/m, signature);
  }
  const finished = liveLines(vault.slice(vault.indexOf('private void finished('), vault.indexOf('private void endHandOff(')));
  assert.match(finished, /^\s*endHandOff\(\);/m);
  assert.doesNotMatch(finished, /HandOff\.end\(\)/);
});

test('a write and a rename ask the folder to sync, and that sync forces the channel', () => {
  const src = read('shell/ShellFiles.java');
  const method = (name: string) => {
    const at = src.indexOf(`public void ${name}(`);
    assert.ok(at > 0, name);
    const marks = [src.indexOf('\n    /**', at + 10), src.indexOf('\n    public ', at + 10), src.indexOf('\n    private ', at + 10)]
      .filter(n => n > at);
    const stop = marks.length ? Math.min(...marks) : src.length;
    return liveLines(src.slice(at, stop));
  };
  for (const name of ['write', 'rename']) assert.match(method(name), /^\s*syncFolder\(/m, name);
  const write = method('write');
  assert.match(write, /file\.getName\(\) \+ "\.part"/);
  assert.match(write, /getFD\(\)\.sync\(\)/);
  assert.match(write, /ATOMIC_MOVE/);
  const syncAt = src.indexOf('void syncFolder(');
  assert.ok(syncAt > 0);
  assert.match(liveLines(src.slice(syncAt)), /^\s*channel\.force\(true\);/m);
});

test('a path whose real place is outside the root is refused after the real path is resolved', () => {
  const src = read('shell/ShellFiles.java');
  const at = src.indexOf('private File place(');
  assert.ok(at > 0);
  const body = liveLines(src.slice(at));
  assert.match(body, /if \(!file\.getCanonicalPath\(\)\.startsWith\(prefix\)\) throw new IllegalArgumentException\("path"\);/);
});

test('every system screen the Shell opens is marked as a hand-off first', () => {
  const src = read('shell/ShellPlugin.java');
  for (const opener of ['startActivityForResult(', 'requestPermissionForAlias(']) {
    for (const m of src.matchAll(new RegExp(opener.replace('(', '\\('), 'g'))) {
      const before = src.slice(Math.max(0, (m.index ?? 0) - 200), m.index);
      assert.match(before, /HandOff\.begin\(/, opener);
    }
  }
});

// The page walls (Task 4.1). Capacitor ships its own HTTP and cookie tools; ours replace them under
// the same names, and the checks below read Capacitor's installed sources, so an update that moves
// what the walls rely on fails here instead of quietly opening a door.
const CAPACITOR = join(import.meta.dirname, '..', '..', 'node_modules', '@capacitor', 'android', 'capacitor', 'src', 'main', 'java', 'com', 'getcapacitor');
const capacitor = (f: string) => readFileSync(join(CAPACITOR, f), 'utf8');
const methodBody = (src: string, signature: string) => {
  const at = src.indexOf(signature);
  assert.ok(at >= 0, signature);
  const open = src.indexOf('{', at);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return liveLines(src.slice(open + 1, i));
  }
  throw new Error(`no end for ${signature}`);
};

test('both refusing stubs are registered before the bridge is built, and the walls go up right after it', () => {
  const src = read('MainActivity.java');
  const bridge = src.indexOf('super.onCreate(');
  for (const name of ['registerPlugin(RefusingHttp.class)', 'registerPlugin(RefusingCookies.class)']) {
    const register = src.indexOf(name);
    assert.ok(register > 0 && register < bridge, name);
  }
  const body = methodBody(src, 'protected void onCreate(');
  const lines = body.split('\n').map(l => l.trim());
  const at = lines.findIndex(l => l.startsWith('super.onCreate('));
  assert.equal(lines[at + 1], 'PageWalls.apply(bridge);');
});

test('the bridge registers its own HTTP and cookie tools first, so ours, under the same names, replace them', () => {
  const bridge = capacitor('Bridge.java');
  const all = methodBody(bridge, 'private void registerAllPlugins(');
  const builtIn = (cls: string) => all.indexOf(`this.registerPlugin(com.getcapacitor.plugin.${cls}.class);`);
  const ours = all.indexOf('for (Class<? extends Plugin> pluginClass : this.initialPlugins)');
  for (const cls of ['CapacitorHttp', 'CapacitorCookies']) assert.ok(builtIn(cls) >= 0 && builtIn(cls) < ours, cls);
  // one entry per name: a later registration replaces the earlier one
  assert.match(methodBody(bridge, 'public void registerPlugin(Class<? extends Plugin> pluginClass)'), /this\.plugins\.put\(pluginId, new PluginHandle\(this, pluginClass\)\);/);
  // the built-ins take their class names as their plugin names, which our stubs claim
  assert.match(capacitor('plugin/CapacitorHttp.java'), /@CapacitorPlugin\(\s*permissions/);
  assert.match(capacitor('plugin/CapacitorHttp.java'), /public class CapacitorHttp extends Plugin/);
  assert.match(capacitor('plugin/CapacitorCookies.java'), /@CapacitorPlugin\s+public class CapacitorCookies extends Plugin/);
  assert.match(read('shell/RefusingHttp.java'), /@CapacitorPlugin\(name = "CapacitorHttp"\)/);
  assert.match(read('shell/RefusingCookies.java'), /@CapacitorPlugin\(name = "CapacitorCookies"\)/);
});

test('the page objects the walls remove are exactly the ones Capacitor\'s tools put on the page', () => {
  const added = (f: string) => [...capacitor(f).matchAll(/addJavascriptInterface\(this, "(\w+)"\)/g)].map(m => m[1]);
  assert.deepEqual(added('plugin/CapacitorHttp.java'), ['CapacitorHttpAndroidInterface']);
  assert.deepEqual(added('plugin/CapacitorCookies.java'), ['CapacitorCookiesAndroidInterface']);
  assert.deepEqual(added('MessageHandler.java'), ['androidBridge', 'androidBridge']);
  const walls = read('shell/PageWalls.java');
  for (const name of ['CapacitorHttpAndroidInterface', 'CapacitorCookiesAndroidInterface']) assert.match(walls, new RegExp(`"${name}"`));
  assert.match(walls, /ALLOWED_INTERFACE = "androidBridge"/);
  // and Capacitor's proxy for page requests sits under the path prefix the wall refuses
  assert.match(capacitor('Bridge.java'), /CAPACITOR_HTTP_INTERCEPTOR_START = "\/_capacitor_http_interceptor_"/);
  assert.match(capacitor('Bridge.java'), /CAPACITOR_HTTPS_INTERCEPTOR_START = "\/_capacitor_https_interceptor_"/);
  assert.match(walls, /PROXY_PATHS = "\/_capacitor_http"/);
});

test('our web view puts every client behind the wall and takes only the bridge\'s own page object', () => {
  const view = read('PrivateWebView.java');
  assert.match(methodBody(view, 'public void setWebViewClient(WebViewClient client)'),
    /^\s*super\.setWebViewClient\(client instanceof WalledClient \? client : new WalledClient\(client\)\);\s*$/);
  const add = methodBody(view, 'public void addJavascriptInterface(Object object, String name)');
  assert.match(add, /if \(!PageWalls\.allowsInterface\(name\)\) return;/);
  assert.ok(add.indexOf('return;') < add.indexOf('super.addJavascriptInterface(object, name);'));
});

test('the walled client checks before it hands anything on, and hands on everything Capacitor\'s client does', () => {
  const walled = read('shell/WalledClient.java');
  for (const [signature, check] of [
    ['public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request)', /^\s*if \(!PageWalls\.allowsRequest\(request\.getUrl\(\)\.toString\(\)\)\) return refused\(\);/],
    ['public WebResourceResponse shouldInterceptRequest(WebView view, String url)', /^\s*if \(!PageWalls\.allowsRequest\(url\)\) return refused\(\);/],
    ['public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request)', /^\s*if \(!PageWalls\.allowsNavigation\(request\.getUrl\(\)\.toString\(\)\)\) return true;/],
    ['public boolean shouldOverrideUrlLoading(WebView view, String url)', /^\s*if \(!PageWalls\.allowsNavigation\(url\)\) return true;/],
  ] as const) {
    const body = methodBody(walled, signature);
    assert.match(body.split('\n')[0] ?? '', check, signature);
  }
  // every callback Capacitor's client takes is passed on to it, so the wall changes nothing else
  const overridden = [...capacitor('BridgeWebViewClient.java').matchAll(/@Override\s+public \w+ (\w+)\(/g)].map(m => m[1]);
  assert.ok(overridden.length >= 8, 'BridgeWebViewClient read');
  for (const name of overridden) assert.ok(walled.includes(`inner.${name}(`), String(name));
  assert.doesNotMatch(walled, /startActivity|Intent/);
});

test('the refusing stubs answer every call with a refusal and put nothing on the page', () => {
  for (const f of ['shell/RefusingHttp.java', 'shell/RefusingCookies.java']) {
    const src = read(f);
    const methods = [...src.matchAll(/@PluginMethod\s+public void (\w+)\(PluginCall call\)\s*\{([^}]*)\}/g)];
    assert.ok(methods.length > 0, f);
    for (const m of methods) assert.equal(liveLines(m[2] ?? '').trim(), 'call.reject(PageWalls.REFUSED);', `${f} ${m[1]}`);
    assert.doesNotMatch(src, /addJavascriptInterface|CookieHandler|java\.net|HttpURLConnection/, f);
  }
});

// DriveSync (Task 4.2): the app's one native door to the internet.
const SYNC = ['sync/DriveCore.java', 'sync/DriveJson.java', 'sync/DriveHttp.java', 'sync/DriveSync.java', 'sync/NetworkKey.java', 'sync/NetworkWatch.java'];

test('nothing in sync/ writes anything out: no log, no print, no stack trace', () => {
  for (const f of SYNC) assert.doesNotMatch(read(f), /\bLog\.|System\.(out|err)|printStackTrace/, f);
});

test('in sync/, only DriveHttp reaches the network packages, and DriveCore builds every URL from the one host', () => {
  for (const f of SYNC) {
    const src = liveLines(read(f));
    const net = /^import\s+(java\.net|javax\.net|okhttp3?|com\.squareup)\./m;
    if (f === 'sync/DriveHttp.java') assert.match(src, net, f);
    else assert.doesNotMatch(src, net, f);
    if (f !== 'sync/DriveHttp.java') assert.doesNotMatch(src, /HttpURLConnection|HttpsURLConnection|Socket|URLConnection/, f);
  }
  // block comments and whole-line comments out; a "//" inside a string stays
  const core = read('sync/DriveCore.java').replace(/\/\*[\s\S]*?\*\//g, '').split('\n').filter(l => !l.trim().startsWith('//')).join('\n');
  assert.equal([...core.matchAll(/"https:\/\/"/g)].length, 1);
  assert.match(core, /new StringBuilder\("https:\/\/"\)\.append\(HOST\)\.append\(path\)/);
  const http = liveLines(read('sync/DriveHttp.java'));
  assert.match(http, /c\.setInstanceFollowRedirects\(false\);/);
  assert.match(http, /if \(CookieHandler\.getDefault\(\) != null\) throw new IllegalStateException/);
  assert.doesNotMatch(http, /CookieHandler\.setDefault|CookieManager/);
});

test('DriveSync is registered before the bridge is built', () => {
  const src = read('MainActivity.java');
  const register = src.indexOf('registerPlugin(DriveSync.class)');
  assert.ok(register > 0 && register < src.indexOf('super.onCreate('));
});

test('DriveSync answers exactly the calls the transport needs', () => {
  const src = read('sync/DriveSync.java');
  const methods = [...src.matchAll(/@PluginMethod\s+public void (\w+)\(PluginCall/g)].map(m => m[1]).sort();
  assert.deepEqual(methods, ['authorize', 'create', 'dry', 'dryFolder', 'forget', 'generateIds', 'list', 'read', 'remove', 'update', 'watchNetwork']);
  assert.match(src, /@CapacitorPlugin\(name = "DriveSync"\)/);
});

// The dry switch (Task 4.4): the stand-in Drive and the gate handing it out are the tests app's only.
const SRC = join(import.meta.dirname, '..', '..', 'android', 'app', 'src');
const readSrc = (...p: string[]) => readFileSync(join(SRC, ...p), 'utf8');

test('the dry switch: the release gate has no stand-in, the tests gate hands out DryDrive, and Gradle puts each in its own app', () => {
  assert.match(liveLines(readSrc('dryOff', 'java', 'app', 'dailycommit', 'sync', 'DryGate.java')), /static DriveHttp stand\(\) \{ return null; \}/);
  assert.match(liveLines(readSrc('dryOn', 'java', 'app', 'dailycommit', 'sync', 'DryGate.java')), /static DriveHttp stand\(\) \{ return new DryDrive\(\); \}/);
  const gradle = readFileSync(join(SRC, '..', 'build.gradle'), 'utf8');
  assert.match(gradle, /main\.java\.srcDirs \+= project\.hasProperty\('dcTests'\) \? \['src\/dry\/java', 'src\/dryOn\/java'\] : \['src\/dryOff\/java'\]/);
  // DryDrive is nowhere in the main source set, so a release can only get it through -PdcTests
  for (const f of ALL_JAVA()) assert.doesNotMatch(read(f), /DryDrive/, f);
  const sync = liveLines(read('sync/DriveSync.java'));
  assert.match(methodBody(read('sync/DriveSync.java'), 'public void dry('), /DriveHttp stand = DryGate\.stand\(\);\s*if \(stand == null\) throw new DriveCore\.Failed\(DriveCore\.Kind\.REFUSED\);/);
  // the host relay's folder (Task 6.2) is refused unless dry mode is on, and only the tests gate can dump or load one
  assert.match(methodBody(read('sync/DriveSync.java'), 'public void dryFolder('), /if \(!dry \|\| stand == null\) throw new DriveCore\.Failed\(DriveCore\.Kind\.REFUSED\);/);
  const offGate = liveLines(readSrc('dryOff', 'java', 'app', 'dailycommit', 'sync', 'DryGate.java'));
  assert.match(offGate, /static String dump\(DriveHttp h\) \{ throw new IllegalStateException\(\); \}/);
  assert.match(offGate, /static void load\(DriveHttp h, String folder\) \{ throw new IllegalStateException\(\); \}/);
  // dry mode never asks Play services: authorize answers from memory before ask()
  const authorize = methodBody(read('sync/DriveSync.java'), 'public void authorize(');
  assert.ok(authorize.indexOf('if (dry)') > 0 && authorize.indexOf('if (dry)') < authorize.indexOf('ask(asked)'), 'dry is answered before Play services is asked');
  assert.doesNotMatch(sync, /Log\.|System\.(out|err)/);
});

test('the dry folders hold Java only and reach no network', () => {
  for (const dir of ['dry', 'dryOn', 'dryOff']) {
    const root = join(SRC, dir, 'java', 'app', 'dailycommit');
    const files = ALL_JAVA(root);
    assert.ok(files.length > 0, dir);
    for (const f of files) {
      assert.ok(f.endsWith('.java'), `${dir}/${f}`);
      assert.deepEqual(networkUses(readFileSync(join(root, f), 'utf8')), [], `${dir}/${f}`);
    }
  }
});

test('DriveSync asks for exactly the checked grant: the given account, earlier grants opted out, never a prompt or a revoke', () => {
  const src = liveLines(read('sync/DriveSync.java'));
  assert.match(src, /DriveCore\.Grant asked = DriveCore\.Grant\.of\(/);
  assert.match(src, /\.setOptOutIncludingGrantedScopes\(g\.optOutIncludingGrantedScopes\)/);
  assert.match(src, /if \(g\.account != null\) b\.setAccount\(new Account\(g\.account, "com\.google"\)\);/);
  assert.match(src, /for \(String s : g\.scopes\) scopes\.add\(new Scope\(s\)\);/);
  assert.equal([...src.matchAll(/new Scope\(/g)].length, 1);
  assert.doesNotMatch(src, /setPrompt|revoke|Revoke|requestOfflineAccess|GoogleSignIn\.getClient|signOut/);
});

test('Google\'s consent screen is a hand-off our code started, and the mark ends when it answers', () => {
  const src = liveLines(read('sync/DriveSync.java'));
  const launch = src.indexOf('consent.launch(');
  assert.ok(launch > 0);
  assert.ok(src.lastIndexOf('HandOff.begin(SystemClock.elapsedRealtime());', launch) > src.lastIndexOf('getActivity().runOnUiThread(', launch));
  assert.match(methodBody(read('sync/DriveSync.java'), 'private void consented('), /^\s*endHandOff\(\);/);
  assert.equal([...src.matchAll(/HandOff\.end\(\)/g)].length, 1);
});

// The internet amendment (Task 4.3): one network class in the whole app, and every request a row of one table.
const ALL_JAVA = (dir: string = JAVA, at = ''): string[] => readdirSync(join(dir)).flatMap(name => {
  const p = join(dir, name);
  return statSync(p).isDirectory() ? ALL_JAVA(p, `${at}${name}/`) : [`${at}${name}`];
});

/** The web addresses our code may hold: the app's origin, the prefix of every Drive URL, and the one Drive scope. */
const ADDRESSES = ['https://localhost', 'https://', 'www.googleapis.com', 'https://www.googleapis.com/auth/drive.appdata'];

/** What a source file reaches of the network: imports of network packages, and network types named in code. */
export function networkUses(src: string): string[] {
  const live = liveLines(src);
  const uses = [...live.matchAll(/^import\s+(?:static\s+)?((?:java\.net|javax\.net|okhttp3?|com\.squareup\.okhttp|org\.chromium\.net)\.[\w.*]+);/gm)].map(m => m[1] ?? '');
  const code = live.replace(/^import\s.*$/gm, '');
  for (const m of code.matchAll(/\b(?:java\.net\.\w+|javax\.net\.[\w.]+|okhttp3?\b|HttpURLConnection|HttpsURLConnection|URLConnection|SSLSocket\w*|Socket\b|DatagramSocket|SocketChannel|Cronet\w*)/g)) uses.push(m[0]);
  // R4: the other doors (a download runs in another app's uid; Capacitor's own HTTP code is still in the APK;
  // a second web view has none of the walls; reflection hides any of them; a view intent hands data to a browser)
  uses.push(...[...live.matchAll(/^import\s+((?:android\.app\.DownloadManager|android\.net\.http|android\.net\.SSLCertificateSocketFactory|com\.getcapacitor\.plugin\.util|com\.getcapacitor\.plugin\.CapacitorHttp|org\.apache\.http|java\.lang\.reflect)\b[\w.*]*);/gm)].map(m => m[1] ?? ''));
  for (const m of code.matchAll(/\b(?:DownloadManager|SSLCertificateSocketFactory|HttpRequestHandler|HttpEngine)\b|new WebView\(|Class\.forName\(|\bACTION_(?:VIEW|SEND|SENDTO)\b/g)) uses.push(m[0]);
  // a web address written in code: only the app's origin and the Drive host's
  for (const m of code.matchAll(/"((?:[^"\\]|\\.)*)"/g)) {
    const text = m[1] ?? '';
    if (/:\/\/|\bwww\.|^mailto:/.test(text) && !ADDRESSES.includes(text)) uses.push(`"${text}"`);
  }
  return uses;
}

test('in the whole app, only sync/DriveHttp.java reaches the network; PageWalls only clears the process cookie handler', () => {
  const files = ALL_JAVA();
  assert.ok(files.includes('sync/DriveHttp.java') && files.includes('shell/PageWalls.java') && files.length >= 20, files.join(' '));
  for (const f of files) {
    const uses = networkUses(read(f));
    if (f === 'sync/DriveHttp.java') assert.ok(uses.length > 0, f);
    else if (f === 'shell/PageWalls.java') assert.deepEqual(uses, ['java.net.CookieHandler'], f);
    else assert.deepEqual(uses, [], f);
  }
  assert.match(liveLines(read('shell/PageWalls.java')), /CookieHandler\.setDefault\(null\);/);
  assert.doesNotMatch(liveLines(read('shell/PageWalls.java')), /CookieHandler\.setDefault\((?!null\))/);
});

test('the network check sees an import, a type named in full, and the usual network classes', () => {
  assert.deepEqual(networkUses('import java.net.URL;\nclass A {}'), ['java.net.URL']);
  assert.deepEqual(networkUses('class A { Object u = new java.net.URL("x"); }'), ['java.net.URL']);
  assert.deepEqual(networkUses('import okhttp3.OkHttpClient;'), ['okhttp3.OkHttpClient']);
  assert.deepEqual(networkUses('class A { HttpURLConnection c; }'), ['HttpURLConnection']);
  assert.deepEqual(networkUses('class A { javax.net.ssl.SSLSocketFactory f; }'), ['javax.net.ssl.SSLSocketFactory']);
  assert.deepEqual(networkUses('// java.net.URL in a comment\nclass A {}'), []);
  // R4: the doors that are not java.net
  assert.deepEqual(networkUses('import android.app.DownloadManager;\nclass A {}'), ['android.app.DownloadManager']);
  assert.deepEqual(networkUses('class A { Object d = new DownloadManager.Request(u); }'), ['DownloadManager']);
  assert.deepEqual(networkUses('import com.getcapacitor.plugin.util.HttpRequestHandler;'), ['com.getcapacitor.plugin.util.HttpRequestHandler']);
  assert.deepEqual(networkUses('import com.getcapacitor.plugin.CapacitorHttp;'), ['com.getcapacitor.plugin.CapacitorHttp']);
  assert.deepEqual(networkUses('import java.lang.reflect.Method;'), ['java.lang.reflect.Method']);
  assert.deepEqual(networkUses('class A { void a() { new WebView(c); } }'), ['new WebView(']);
  assert.deepEqual(networkUses('class A { void a() { Class.forName("x"); } }'), ['Class.forName(']);
  assert.deepEqual(networkUses('class A { Intent i = new Intent(Intent.ACTION_VIEW); }'), ['ACTION_VIEW']);
  assert.deepEqual(networkUses('class A { String u = "https://example.com/c"; }'), ['"https://example.com/c"']);
  assert.deepEqual(networkUses('class A { String u = "www.example.com"; }'), ['"www.example.com"']);
  assert.deepEqual(networkUses('@CapacitorPlugin(name = "CapacitorHttp")\nclass A { String o = "https://localhost"; String s = "https://"; }'), []);
});

test('our native code is Java only: no Kotlin file of ours', () => {
  const main = join(import.meta.dirname, '..', '..', 'android', 'app', 'src', 'main');
  const kotlin = (dir: string): string[] => readdirSync(dir).flatMap(n => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? kotlin(p) : n.endsWith('.kt') || n.endsWith('.kts') ? [p] : [];
  });
  assert.deepEqual(kotlin(main), []);
});

test('every request DriveCore can make is a row of its one table, and the table is exactly the reviewed routes', () => {
  const core = read('sync/DriveCore.java');
  assert.deepEqual(readRoutes(core), DRIVE_ROUTES);
  assert.match(core, new RegExp(`public static final String HOST = "${DRIVE_HOST.replace(/\./g, '\.')}";`));
  for (const r of DRIVE_ROUTES) {
    assert.ok(['GET', 'POST', 'PATCH', 'DELETE'].includes(r.method), r.path);
    assert.match(r.path, /^\/(upload\/)?drive\/v3\/files(\/generateIds|\/\{id\})?$/, r.path);
  }
  // a request is sent only once it is matched to a row, here and again in DriveHttp before a connection opens
  assert.match(liveLines(core), /for \(Route route : ROUTES\) if \(route\.matches\(/);
});

test('the route reader takes rows as written and refuses one it can\'t read', () => {
  const src = 'List<Route> ROUTES = list(\n new Route("GET", "/a", "k", V, "j", "x"),\n new Route("DELETE", "/b/{id}"));';
  assert.deepEqual(readRoutes(src), [{ method: 'GET', path: '/a', query: [['k', 'V'], ['j', '"x"']] }, { method: 'DELETE', path: '/b/{id}', query: [] }]);
  assert.throws(() => readRoutes('List<Route> ROUTES = list(new Route(METHOD, "/a"));'));
  assert.throws(() => readRoutes('List<Route> ROUTES = list(new Route("GET", "/a", "k"));'));
});

// R4 (the network review): the paths Chromium has beside the page's requests, closed natively.
const constant = (src: string, name: string) => {
  const m = new RegExp(`\\b${name} =\\s*"((?:[^"\\\\]|\\\\.)*)";`).exec(src);
  assert.ok(m, name);
  return JSON.parse(`"${m[1]}"`) as string;
};

test('service workers get no network: their loads blocked, every request refused, our client set after the one the bridge sets', () => {
  const walls = liveLines(read('shell/PageWalls.java'));
  assert.match(walls, /ServiceWorkerController workers = ServiceWorkerController\.getInstance\(\);/);
  for (const line of ['settings.setBlockNetworkLoads(true);', 'settings.setAllowContentAccess(false);', 'settings.setAllowFileAccess(false);',
    'workers.setServiceWorkerClient(new RefusingServiceWorkers());']) assert.ok(walls.includes(line), line);
  assert.match(walls, /ServiceWorkerWebSettings settings = workers\.getServiceWorkerWebSettings\(\);/);
  assert.equal(methodBody(read('shell/RefusingServiceWorkers.java'), 'public WebResourceResponse shouldInterceptRequest(WebResourceRequest request)').trim(),
    'return WalledClient.refused();');
  // Capacitor sets its own client while the bridge is built (inside super.onCreate); PageWalls.apply runs after it
  assert.match(methodBody(capacitor('Bridge.java'), 'private void loadWebView()'), /swController\.setServiceWorkerClient\(/);
  assert.match(methodBody(capacitor('Bridge.java'), 'private Bridge('), /this\.loadWebView\(\);/);
});

test('every frame of the app\'s origin loses the peer-connection constructors before its own script runs, or the app does not start', () => {
  const view = read('PrivateWebView.java');
  assert.match(methodBody(view, 'public PrivateWebView(Context context, AttributeSet attrs)'), /^\s*super\(context, attrs\);\s*PageWalls\.wallFrames\(this\);\s*$/);
  const walls = read('shell/PageWalls.java');
  assert.match(liveLines(walls), /if \(!WebViewFeature\.isFeatureSupported\(WebViewFeature\.DOCUMENT_START_SCRIPT\)\) return false;/);
  assert.match(liveLines(walls), /WebViewCompat\.addDocumentStartJavaScript\(view, script, Collections\.singleton\(origin\)\);/);
  // the script removes exactly the page's own list, from the frame it runs in
  const script = constant(walls, 'FRAME_SCRIPT');
  const frame: Record<string, unknown> = { fetch: () => {} };
  for (const name of PAGE_PATHS) Object.defineProperty(frame, name, { value: function Peer() {}, writable: true, configurable: true });
  new Function('window', script)(frame);
  for (const name of PAGE_PATHS) assert.equal(name in frame, false, name);
  assert.equal(typeof frame.fetch, 'function');
  for (const name of PAGE_PATHS) assert.ok(script.includes(`"${name}"`), name);
  assert.equal([...script.matchAll(/"(\w+)"/g)].length, PAGE_PATHS.length);
  // a frame that can't lose them is no reason not to start
  const stuck: Record<string, unknown> = {};
  Object.defineProperty(stuck, 'RTCPeerConnection', { value: 1, configurable: false });
  assert.doesNotThrow(() => new Function('window', script)(stuck));
});

test('the page can\'t read the app\'s files or content providers through Capacitor\'s local server', () => {
  const walls = read('shell/PageWalls.java');
  assert.match(capacitor('Bridge.java'), /CAPACITOR_FILE_START = "\/_capacitor_file_"/);
  assert.match(capacitor('Bridge.java'), /CAPACITOR_CONTENT_START = "\/_capacitor_content_"/);
  assert.equal(constant(walls, 'FILE_PATHS'), '/_capacitor_file_');
  assert.equal(constant(walls, 'CONTENT_PATHS'), '/_capacitor_content_');
});

test('a DriveSync left behind by a recreated activity stops its thread and its network watch: no call of the old page runs on, no token stays with it', () => {
  assert.match(methodBody(read('sync/DriveSync.java'), 'protected void handleOnDestroy()'), /^\s*worker\.shutdownNow\(\);\s*network\.stop\(\);\s*$/);
});

// D-52 REVISED: the system proxy is followed through a CONNECT tunnel only, the pins as strict, no proxy credentials.
test('DriveHttp follows the system proxy at each request, through an HTTP proxy (a CONNECT tunnel) or directly, never SOCKS', () => {
  const http = liveLines(read('sync/DriveHttp.java'));
  assert.match(http, /ProxySelector selector = proxies != null \? proxies : ProxySelector\.getDefault\(\);/);
  assert.match(http, /Proxy proxy = route\(selector == null \? null : selector\.select\(URI\.create\(request\.url\(\)\)\)\);/);
  assert.match(http, /HttpsURLConnection c = \(HttpsURLConnection\) url\.openConnection\(proxy\);/);
  assert.equal([...http.matchAll(/openConnection\(/g)].length, 1);
  // route() hands back a direct connection or an HTTP proxy, nothing else
  const route = methodBody(read('sync/DriveHttp.java'), 'static Proxy route(List<Proxy> offered)');
  assert.deepEqual([...route.matchAll(/return ([^;]+);/g)].map(m => m[1]), ['Proxy.NO_PROXY', 'Proxy.NO_PROXY', 'p']);
  assert.match(route, /if \(p\.type\(\) == Proxy\.Type\.HTTP\) return p;/);
  assert.doesNotMatch(http, /Proxy\.Type\.SOCKS|new Proxy\(/);
  // proxy credentials are never asked for, offered or kept
  assert.doesNotMatch(http, /Authenticator|PasswordAuthentication|Proxy-Authorization|setRequestProperty\("Proxy/);
});

test('a certificate that is not Google\'s ends the call as its own kind, before anything of the request is sent, and is not tried again', () => {
  const http = liveLines(read('sync/DriveHttp.java'));
  assert.match(http, /\} catch \(IOException e\) \{\s*if \(notGoogle\(e\)\) throw new NotGoogle\(\);\s*if \(proxyWantsPassword\(e\)\) throw new ProxyWantsPassword\(\);\s*throw e;\s*\}/);
  const core = liveLines(read('sync/DriveCore.java'));
  const notGoogle = core.indexOf('} catch (DriveHttp.NotGoogle e) {');
  assert.ok(notGoogle > 0 && notGoogle < core.indexOf('} catch (IOException e) {', notGoogle), 'NotGoogle is caught before any IOException');
  assert.match(core.slice(notGoogle, notGoogle + 120), /throw new Failed\(Kind\.INSPECTED\);/);
  assert.match(core, /OFFLINE, AUTH, QUOTA, EXISTS, MISSING, SERVER, REFUSED, INSPECTED, PROXY_PASSWORD;/);
});

test('a proxy that asks for a password ends the call as its own kind (Ruling 5 Dec 2026): never answered, never tried again', () => {
  const core = liveLines(read('sync/DriveCore.java'));
  const asked = core.indexOf('} catch (DriveHttp.ProxyWantsPassword e) {');
  assert.ok(asked > 0 && asked < core.indexOf('} catch (IOException e) {', asked), 'caught before any IOException');
  assert.match(core.slice(asked, asked + 130), /throw new Failed\(Kind\.PROXY_PASSWORD\);/);
  // the page's name for it: the enum's name in lower case, with a hyphen
  assert.match(core, /public String id\(\) \{ return name\(\)\.toLowerCase\(Locale\.ROOT\)\.replace\('_', '-'\); \}/);
});

test('the network watch hears only the default network, only while the page asks (unlocked), and changes nothing about routing', () => {
  const watch = liveLines(read('sync/NetworkWatch.java'));
  assert.equal([...watch.matchAll(/registerDefaultNetworkCallback\(/g)].length, 1);
  assert.match(methodBody(read('sync/NetworkWatch.java'), 'synchronized void stop()'), /unregisterNetworkCallback\(/);
  assert.doesNotMatch(watch, /requestNetwork|bindProcessToNetwork|setProcessDefaultNetwork|(?<!un)registerNetworkCallback\(|getActiveNetworkInfo|WifiManager|getSSID|getBSSID/);
  const sync = read('sync/DriveSync.java');
  const body = methodBody(sync, 'public void watchNetwork(PluginCall call)');
  assert.match(body, /network\.start\(/);
  assert.match(body, /network\.stop\(\);/);
  assert.equal([...liveLines(sync).matchAll(/notifyListeners\(/g)].length, 1);
  assert.match(liveLines(sync), /notifyListeners\("network", /);
});

test('authorize also names the scopes Google says the grant holds (0.3.0 ask A8, read by the emulator check): names only, never the token', () => {
  const ready = methodBody(read('sync/DriveSync.java'), 'private void ready(');
  assert.match(ready, /JSArray granted = new JSArray\(\);\s*for \(String s : result\.getGrantedScopes\(\)\) granted\.put\(s\);\s*out\.put\("granted", granted\);/);
  assert.doesNotMatch(ready, /out\.put\("[a-z]*", token\)|getAccessToken\(\)\)/);
});

// Back Pocket's copy (D-49, D-50 Q1): the one place the app writes to the clipboard.
test('the Shell\'s copy: never while the phone is locked, marked sensitive when asked, labelled as the app\'s, and cleared on the main thread unless something else was copied since', () => {
  const src = liveLines(read('shell/ShellPlugin.java'));
  const body = src.slice(src.indexOf('public void copyText('), src.indexOf('private final Runnable clearCopy'));
  assert.ok(body.length > 0, 'copyText read');
  assert.match(body, /if \(keyguardLocked\(\)\)/);
  assert.match(body, /ClipDescription\.EXTRA_IS_SENSITIVE/);
  assert.match(body, /ClipData\.newPlainText\(COPY_LABEL,/);
  assert.match(body, /main\.removeCallbacks\(clearCopy\);\s*main\.postDelayed\(clearCopy,/);
  assert.match(body, /clearAfter < 1_000 \|\| clearAfter > 600_000/);
  const clear = src.slice(src.indexOf('private final Runnable clearCopy'));
  assert.match(clear, /getPrimaryClipDescription\(\)/);
  assert.match(clear, /COPY_LABEL\.contentEquals\(/);
  assert.match(clear, /clearPrimaryClip\(\)/);
  // the clipboard is never read: the app only writes and clears
  assert.doesNotMatch(src, /getPrimaryClip\(\)|getText\(\)|coerceToText/);
});
