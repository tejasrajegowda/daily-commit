import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { DRIVE_HOST, DRIVE_ROUTES, readRoutes } from '../../scripts/android/routes.ts';
import { join } from 'node:path';

const JAVA = join(import.meta.dirname, '..', '..', 'android', 'app', 'src', 'main', 'java', 'app', 'dailycommit');
const read = (f: string) => readFileSync(join(JAVA, f), 'utf8');
export const PLAIN = ['vault/VaultCore.java', 'vault/KeyStoreLike.java', 'vault/CopyFile.java', 'vault/Hkdf.java', 'vault/Codec.java', 'shell/HandOff.java', 'shell/LockWatch.java', 'shell/ShellFiles.java', 'sync/DriveCore.java', 'sync/DriveJson.java', 'sync/DriveHttp.java'];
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

/** Code lines only: a comment that names the check does not count. */
const liveLines = (src: string) => src
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .split('\n')
  .map(line => line.replace(/\/\/.*$/, ''))
  .filter(line => line.trim() !== '')
  .join('\n');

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
const SYNC = ['sync/DriveCore.java', 'sync/DriveJson.java', 'sync/DriveHttp.java', 'sync/DriveSync.java'];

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
  assert.deepEqual(methods, ['authorize', 'create', 'dry', 'forget', 'generateIds', 'list', 'read', 'remove', 'update']);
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

/** What a source file reaches of the network: imports of network packages, and network types named in code. */
export function networkUses(src: string): string[] {
  const live = liveLines(src);
  const uses = [...live.matchAll(/^import\s+(?:static\s+)?((?:java\.net|javax\.net|okhttp3?|com\.squareup\.okhttp|org\.chromium\.net)\.[\w.*]+);/gm)].map(m => m[1] ?? '');
  const code = live.replace(/^import\s.*$/gm, '');
  for (const m of code.matchAll(/\b(?:java\.net\.\w+|javax\.net\.[\w.]+|okhttp3?\b|HttpURLConnection|HttpsURLConnection|URLConnection|SSLSocket\w*|Socket\b|DatagramSocket|SocketChannel|Cronet\w*)/g)) uses.push(m[0]);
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
