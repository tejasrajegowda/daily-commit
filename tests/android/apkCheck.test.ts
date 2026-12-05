import { test } from 'node:test';
import assert from 'node:assert/strict';
import { apkProblems, type ApkView } from '../../scripts/android/apk-check.ts';
import { TESTS_ID } from '../../scripts/android/appId.ts';
import { constStrings, dexPackages, ourDexClasses, registeredPlugins, staticValue } from '../../scripts/android/dex.ts';
import { THIRD_PARTY_PACKAGES } from '../../scripts/android/dexPackages.ts';

const CSP = `<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'; connect-src 'self'; worker-src 'none'; frame-src 'none'">`;
// The merged manifest as `apkanalyzer manifest print` shows it: the allowed permissions, AndroidX's own
// permission, and the notification plugin's receivers and providers closed to other apps.
const MANIFEST = `<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="app.dailycommit">`
  + `<uses-permission android:name="android.permission.USE_BIOMETRIC"/>`
  + `<uses-permission android:name="android.permission.USE_EXACT_ALARM"/><uses-permission android:name="android.permission.POST_NOTIFICATIONS"/>`
  + `<uses-permission android:name="android.permission.RECEIVE_BOOT_COMPLETED"/>`
  + `<uses-permission android:name="android.permission.WAKE_LOCK"/>`
  + `<permission android:name="app.dailycommit.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION" android:protectionLevel="0x2"/>`
  + `<uses-permission android:name="app.dailycommit.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION"/>`
  + `<application android:label="@string/app_name" android:allowBackup="true" android:dataExtractionRules="@xml/data_extraction_rules" android:usesCleartextTraffic="false">`
  + `<meta-data android:name="android.webkit.WebView.EnableSafeBrowsing" android:value="false"/>`
  + `<meta-data android:name="android.webkit.WebView.MetricsOptOut" android:value="true"/>`
  + `<activity android:name="app.dailycommit.MainActivity" android:exported="true"><intent-filter><action android:name="android.intent.action.MAIN"/></intent-filter></activity>`
  + `<receiver android:name="com.capacitorjs.plugins.localnotifications.TimedNotificationPublisher"/>`
  + `<receiver android:name="com.capacitorjs.plugins.localnotifications.LocalNotificationRestoreReceiver" android:exported="false"/>`
  + `<provider android:name="com.capacitorjs.plugins.localnotifications.LocalNotificationsAssetProvider" android:exported="false"/>`
  + `<provider android:name="androidx.startup.InitializationProvider" android:exported="false"/>`
  + `</application></manifest>`;
const CONFIG = JSON.stringify({ appId: 'app.dailycommit', appName: 'Daily Commit', webDir: 'dist', loggingBehavior: 'none',
  server: { androidScheme: 'https', hostname: 'localhost' }, android: { webContentsDebuggingEnabled: false, loggingBehavior: 'none', allowMixedContent: false } });
const RULES_OK = `<data-extraction-rules>
  <cloud-backup disableIfNoEncryptionCapabilities="true"><include domain="file" path="backup/latest.dcbak"/><include domain="file" path="backup/log/"/></cloud-backup>
  <device-transfer><include domain="file" path="backup/latest.dcbak"/><include domain="file" path="backup/log/"/></device-transfer>
  <cross-platform-transfer platform="ios"><exclude domain="root" path="."/><exclude domain="file" path="."/><exclude domain="database" path="."/><exclude domain="sharedpref" path="."/><exclude domain="external" path="."/><exclude domain="device_root" path="."/><exclude domain="device_file" path="."/><exclude domain="device_database" path="."/><exclude domain="device_sharedpref" path="."/></cross-platform-transfer>
</data-extraction-rules>`;
const LAYOUT_OK = `<androidx.coordinatorlayout.widget.CoordinatorLayout xmlns:android="http://schemas.android.com/apk/res/android">`
  + `<app.dailycommit.PrivateWebView android:id="@+id/webview" android:importantForAutofill="noExcludeDescendants" android:importantForContentCapture="noExcludeDescendants"/>`
  + `</androidx.coordinatorlayout.widget.CoordinatorLayout>`;
// The network config's pins lapse on their expiration date; a release carries at least half a year of them.
const DAY_MS = 86_400_000;
const inDays = (n: number) => new Date(Date.now() + n * DAY_MS).toISOString().slice(0, 10);
const pinConfig = (expiration: string | undefined) => `<network-security-config><base-config cleartextTrafficPermitted="false"><trust-anchors><certificates src="system"/></trust-anchors></base-config>`
  + `<domain-config cleartextTrafficPermitted="false"><domain includeSubdomains="false">www.googleapis.com</domain>`
  + (expiration === undefined ? '' : `<pin-set expiration="${expiration}"><pin digest="SHA-256">AAAA</pin></pin-set>`)
  + `</domain-config></network-security-config>`;
const NETWORK_PATH = 'res/xml/network_security_config.xml';
export const cleanApk = (): ApkView => ({
  manifest: MANIFEST,
  config: CONFIG,
  publicFiles: new Map([['index.html', `<html><head>${CSP}<script type="module" src="./assets/a.js"></script></head></html>`], ['assets/a.js', 'x']]),
  apkPublicList: ['assets/a.js', 'index.html'],
  resources: new Map([['res/xml/data_extraction_rules.xml', RULES_OK], ['res/layout/capacitor_bridge_layout_main.xml', LAYOUT_OK], [NETWORK_PATH, pinConfig(inDays(365))]]),
});
const withResource = (path: string, xml: string): ApkView => ({ ...cleanApk(), resources: new Map([...(cleanApk().resources ?? []), [path, xml]]) });
const withManifest = (f: (m: string) => string): ApkView => ({ ...cleanApk(), manifest: f(cleanApk().manifest) });

test('the clean APK has no problems', () => {
  assert.deepEqual(apkProblems(cleanApk()), []);
});

test('USE_BIOMETRIC is required and allowed', () => {
  const without = withManifest(m => m.replace('<uses-permission android:name="android.permission.USE_BIOMETRIC"/>', ''));
  assert.notDeepEqual(apkProblems(without), []);
  assert.deepEqual(apkProblems(cleanApk()), []);
});

test('a debuggable build or another app id is refused', () => {
  assert.notDeepEqual(apkProblems({ ...cleanApk(), manifest: MANIFEST.replace('<application ', '<application android:debuggable="true" ') }), []);
  assert.notDeepEqual(apkProblems({ ...cleanApk(), manifest: MANIFEST.replace('app.dailycommit', 'app.dailycommit.dev') }), []);
});

test('a config with another scheme or hostname, a server url, debugging or logging is refused', () => {
  const edit = (f: (c: any) => void) => { const c = JSON.parse(CONFIG); f(c); return { ...cleanApk(), config: JSON.stringify(c) }; };
  for (const bad of [
    edit(c => { c.server.androidScheme = 'http'; }),
    edit(c => { c.server.hostname = 'app'; }),
    edit(c => { c.server.url = 'http://10.0.2.2:5173'; }),
    edit(c => { c.android.webContentsDebuggingEnabled = true; }),
    edit(c => { delete c.android.webContentsDebuggingEnabled; }),
    edit(c => { c.loggingBehavior = 'debug'; }),
    edit(c => { c.appId = 'app.other'; }),
  ]) assert.notDeepEqual(apkProblems(bad), [], bad.config);
});

test('the web assets go through the release check, and the APK must carry exactly what was synced', () => {
  const leaking = cleanApk();
  (leaking.publicFiles as Map<string, string>).set('assets/b.js', 'fakePlugin');
  assert.notDeepEqual(apkProblems(leaking), []);
  assert.notDeepEqual(apkProblems({ ...cleanApk(), apkPublicList: ['index.html'] }), []);
});

test('backup carries only backup/latest.dcbak and the month files in backup/log/, in both modes, only to a phone that encrypts it, and nothing to another platform', () => {
  assert.deepEqual(apkProblems(withResource('res/xml/data_extraction_rules.xml', RULES_OK)), []);
  for (const bad of [
    RULES_OK.replace(' disableIfNoEncryptionCapabilities="true"', ''),
    RULES_OK.replace(/<device-transfer>.*?<\/device-transfer>/s, ''),            // a missing section backs up everything
    RULES_OK.replace('path="backup/log/"/></cloud-backup>', 'path="backup/log/"/><include domain="file" path="backup/older"/></cloud-backup>'),
    RULES_OK.replace('<include domain="file" path="backup/log/"/></device-transfer>', '<exclude domain="file" path="tmp"/></device-transfer>'),
    RULES_OK.replace('<include domain="file" path="backup/log/"/></cloud-backup>', '</cloud-backup>'),          // month files would never leave the phone
    RULES_OK.replace('<include domain="file" path="backup/log/"/></device-transfer>', '</device-transfer>'),
    RULES_OK.replace('<include domain="file" path="backup/log/"/></cloud-backup>', '<include domain="file" path="backup/"/></cloud-backup>'),
    RULES_OK.replace(/<cross-platform-transfer.*?<\/cross-platform-transfer>/s, ''),
  ]) assert.notDeepEqual(apkProblems(withResource('res/xml/data_extraction_rules.xml', bad)), [], bad);
});

test('the old backup rules, cleartext, the exact-alarm request, internet, a file provider, a stray permission or backup switched off are refused', () => {
  for (const bad of [
    withManifest(m => m.replace('<application', '<uses-permission android:name="android.permission.INTERNET"/><application')),
    withManifest(m => m.replace('<application ', '<application android:fullBackupContent="@xml/backup_rules" ')),
    withManifest(m => m.replace('<application ', '<application android:usesCleartextTraffic="true" ')),
    withManifest(m => m.replace('<application', '<uses-permission android:name="android.permission.SCHEDULE_EXACT_ALARM"/><application')),
    withManifest(m => m.replace('<application', '<uses-permission android:name="android.permission.READ_CONTACTS"/><application')),
    withManifest(m => m.replace('</application>', '<provider android:name="androidx.core.content.FileProvider" android:exported="false"/></application>')),
    withManifest(m => m.replace('android:allowBackup="true"', 'android:allowBackup="false"')),
    withManifest(m => m.replace(' android:dataExtractionRules="@xml/data_extraction_rules"', '')),
  ]) assert.notDeepEqual(apkProblems(bad), [], bad.manifest);
});

test('only the launcher is open to other apps; a component behind the shell-only DUMP permission is allowed', () => {
  assert.notDeepEqual(apkProblems(withManifest(m => m.replace('</application>', '<receiver android:name="x.Y" android:exported="true"/></application>'))), []);
  assert.deepEqual(apkProblems(withManifest(m => m.replace('</application>', '<receiver android:name="androidx.profileinstaller.ProfileInstallReceiver" android:exported="true" android:permission="android.permission.DUMP"/></application>'))), []);
});

test('Phase 2: the tests build is checked against the tests id; the web origin stays the release id', () => {
  const testsView: ApkView = {
    ...cleanApk(),
    manifest: cleanApk().manifest
      .replaceAll('app.dailycommit.DYNAMIC_RECEIVER', 'app.dailycommit.tests.DYNAMIC_RECEIVER')
      .replaceAll('package="app.dailycommit"', 'package="app.dailycommit.tests"'),
  };
  assert.deepEqual(apkProblems(testsView, TESTS_ID), []);
  assert.notDeepEqual(apkProblems(testsView), []);
  assert.notDeepEqual(apkProblems(cleanApk(), TESTS_ID), []);
  const c = JSON.parse(testsView.config);
  c.appId = 'app.dailycommit.tests';
  assert.notDeepEqual(apkProblems({ ...testsView, config: JSON.stringify(c) }, TESTS_ID), []);
});

test('the web view is ours, with autofill and content capture off', () => {
  const at = 'res/layout/capacitor_bridge_layout_main.xml';
  assert.notDeepEqual(apkProblems(withResource(at, '<CoordinatorLayout><com.getcapacitor.CapacitorWebView android:id="@+id/webview"/></CoordinatorLayout>')), []);
  assert.notDeepEqual(apkProblems(withResource(at, '<CoordinatorLayout><app.dailycommit.PrivateWebView android:importantForContentCapture="8"/></CoordinatorLayout>')), []);
  assert.deepEqual(apkProblems(withResource(at, '<CoordinatorLayout><app.dailycommit.PrivateWebView android:importantForAutofill="0x8" android:importantForContentCapture="8"/></CoordinatorLayout>')), []);
});

// The internet amendment (Task 4.3, D-42): INTERNET only beside DriveSync, one network class, every
// plugin of ours registered, the reviewed route table, and the tests-only panel kept out of releases.
// Our classes as `dexdump -d` prints them, cut to what the checks read.
const dexClass = (descriptor: string, body: string) => `Class #1            -\n  Class descriptor  : '${descriptor}'\n  Access flags      : 0x0001 (PUBLIC)\n${body}\n`;
const REGISTER = (cls: string) => `|0017: const-class v0, L${cls.replaceAll('.', '/')}; // type@0ed8\n|0019: invoke-virtual {v2, v0}, Lapp/dailycommit/MainActivity;.registerPlugin:(Ljava/lang/Class;)V // method@6bd0\n`;
const OURS = ['app.dailycommit.vault.VaultPlugin', 'app.dailycommit.shell.ShellPlugin', 'app.dailycommit.shell.RefusingHttp', 'app.dailycommit.shell.RefusingCookies', 'app.dailycommit.sync.DriveSync'];
// the table's paths, and the {id} rows' paths up to the id, which DriveCore appends the id to
const ROUTE_STRINGS = ['/drive/v3/files', '/drive/v3/files/generateIds', '/upload/drive/v3/files', '/upload/drive/v3/files/{id}', '/drive/v3/files/{id}', '/upload/drive/v3/files/', '/drive/v3/files/'];
const coreBlock = (paths: readonly string[], host = 'www.googleapis.com') => `  Static fields     -\n    #0              : (in Lapp/dailycommit/sync/DriveCore;)\n      name          : 'HOST'\n      type          : 'Ljava/lang/String;'\n      access        : 0x0019 (PUBLIC STATIC FINAL)\n      value         : "${host}"\n`
  + paths.map(p => `|0009: const-string v0, "${p}" // string@5eba\n`).join('') + '|0010: const-string v1, "/" // string@0001\n';
const DEX_TEXT = [
  dexClass('Lapp/dailycommit/MainActivity;', OURS.map(REGISTER).join('') + '|0021: invoke-super {v2, v3}, Lcom/getcapacitor/BridgeActivity;.onCreate:(Landroid/os/Bundle;)V // method@6ef0'),
  dexClass('Lapp/dailycommit/sync/DriveSync;', '  Superclass        : \'Lcom/getcapacitor/Plugin;\''),
  dexClass('Lapp/dailycommit/sync/DriveCore;', coreBlock(ROUTE_STRINGS)),
  dexClass('Lapp/dailycommit/sync/DriveHttp;', '  Interfaces        -'),
  dexClass('Lapp/dailycommit/sync/DriveHttp$Https;', '|0000: new-instance v0, Ljava/net/URL; // type@0a01\n|0004: check-cast v0, Ljavax/net/ssl/HttpsURLConnection; // type@0a02\n|0008: invoke-static {}, Ljava/net/CookieHandler;.getDefault:()Ljava/net/CookieHandler; // method@0a03'),
  dexClass('Lapp/dailycommit/shell/PageWalls;', '|0000: invoke-static {v0}, Ljava/net/CookieHandler;.setDefault:(Ljava/net/CookieHandler;)V // method@0b01'),
  dexClass('Lcom/getcapacitor/plugin/util/HttpRequestHandler;', '|0000: new-instance v0, Ljava/net/URL; // type@0a01'),
].join('');
const PLUGINS_JSON = JSON.stringify([{ pkg: '@capacitor/app', classpath: 'com.capacitorjs.plugins.app.AppPlugin' },
  { pkg: '@capacitor/local-notifications', classpath: 'com.capacitorjs.plugins.localnotifications.LocalNotificationsPlugin' }]);
const INTERNET = '<uses-permission android:name="android.permission.INTERNET"/>';
const syncApk = (over: Partial<ApkView> = {}): ApkView => ({
  ...cleanApk(), manifest: cleanApk().manifest.replace('<application', `${INTERNET}<application`), dex: ourDexClasses(DEX_TEXT), plugins: PLUGINS_JSON,
  packages: [...THIRD_PARTY_PACKAGES, 'app/dailycommit', 'app/dailycommit/sync'], ...over,
});
const dexWith = (edit: (dex: Map<string, string>) => void) => {
  const dex = new Map(ourDexClasses(DEX_TEXT));
  edit(dex);
  return syncApk({ dex });
};
const withClass = (descriptor: string, body: string) => syncApk({ dex: ourDexClasses(DEX_TEXT + dexClass(descriptor, body)) });
const has = (problems: string[], re: RegExp) => assert.ok(problems.some(p => re.test(p)), problems.join('\n') || '(no problems)');

test('the dex reader keeps our classes only, each with its own text', () => {
  const ours = ourDexClasses(DEX_TEXT);
  assert.deepEqual([...ours.keys()].sort(), ['Lapp/dailycommit/MainActivity;', 'Lapp/dailycommit/shell/PageWalls;', 'Lapp/dailycommit/sync/DriveCore;',
    'Lapp/dailycommit/sync/DriveHttp$Https;', 'Lapp/dailycommit/sync/DriveHttp;', 'Lapp/dailycommit/sync/DriveSync;']);
  assert.match(ours.get('Lapp/dailycommit/shell/PageWalls;') ?? '', /CookieHandler;\.setDefault/);
  assert.doesNotMatch(ours.get('Lapp/dailycommit/shell/PageWalls;') ?? '', /HttpRequestHandler|java\/net\/URL/);
  assert.deepEqual(registeredPlugins(ours.get('Lapp/dailycommit/MainActivity;') ?? ''), OURS);
  assert.deepEqual(constStrings(ours.get('Lapp/dailycommit/sync/DriveCore;') ?? ''), [...ROUTE_STRINGS, '/']);
  assert.equal(staticValue(ours.get('Lapp/dailycommit/sync/DriveCore;') ?? '', 'HOST'), 'www.googleapis.com');
});

test('INTERNET is allowed beside DriveSync, and refused without it', () => {
  assert.deepEqual(apkProblems(syncApk()), []);
  has(apkProblems(dexWith(d => d.delete('Lapp/dailycommit/sync/DriveSync;'))), /INTERNET/);
  has(apkProblems(syncApk({ dex: undefined })), /INTERNET/);              // nothing to check it against
  assert.deepEqual(apkProblems({ ...syncApk(), manifest: cleanApk().manifest }), []);   // DriveSync without INTERNET is fine
});

const NETWORK_STATE = '<uses-permission android:name="android.permission.ACCESS_NETWORK_STATE"/>';
test('D-52a: hearing network changes (ACCESS_NETWORK_STATE) is allowed beside DriveSync only, as INTERNET is', () => {
  const withState = (apk: ApkView): ApkView => ({ ...apk, manifest: apk.manifest.replace('<application', `${NETWORK_STATE}<application`) });
  assert.deepEqual(apkProblems(withState(syncApk())), []);
  has(apkProblems(withState(dexWith(d => d.delete('Lapp/dailycommit/sync/DriveSync;')))), /ACCESS_NETWORK_STATE/);
  has(apkProblems(withState(syncApk({ dex: undefined }))), /ACCESS_NETWORK_STATE/);
  has(apkProblems(withState(cleanApk())), /ACCESS_NETWORK_STATE/);
  // still no Wi-Fi state, no location: the network watch reads neither
  for (const p of ['ACCESS_WIFI_STATE', 'ACCESS_FINE_LOCATION', 'ACCESS_COARSE_LOCATION', 'CHANGE_NETWORK_STATE']) {
    has(apkProblems({ ...syncApk(), manifest: syncApk().manifest.replace('<application', `<uses-permission android:name="android.permission.${p}"/><application`) }), new RegExp(p));
  }
});

test('a second class of ours reaching the network is refused; DriveHttp is the one, PageWalls may only use the cookie handler', () => {
  for (const [cls, body] of [
    ['Lapp/dailycommit/vault/VaultPlugin;', '|0000: new-instance v0, Ljava/net/URL; // type@0a01'],
    ['Lapp/dailycommit/sync/DriveSync;', '|0000: invoke-virtual {v0}, Ljava/net/HttpURLConnection;.connect:()V // method@1'],
    ['Lapp/dailycommit/sync/DriveCore$Leak;', '|0000: check-cast v0, Ljavax/net/ssl/SSLSocketFactory; // type@1'],
    ['Lapp/dailycommit/shell/Sender;', '|0000: new-instance v0, Lokhttp3/OkHttpClient; // type@1'],
    ['Lapp/dailycommit/shell/PageWalls$Socket;', '  Superclass        : \'Ljava/net/Socket;\''],
    ['Lapp/dailycommit/shell/PageWalls;', '|0004: new-instance v1, Ljava/net/URL; // type@0a01'],             // the cookie handler only
    ['Lapp/dailycommit/Other;', '|0000: invoke-static {}, Lcom/example/Http;.go:(Ljava/net/HttpURLConnection;)V // method@1'],
    ['Lapp/dailycommit/shell/DriveHttp;', '|0000: new-instance v0, Ljava/net/URL; // type@0a01'],   // DriveHttp's name in another package is not DriveHttp
    ['Lapp/dailycommit/sync/DriveHttpx;', '|0000: new-instance v0, Ljava/net/URL; // type@0a01'],
  ] as const) has(apkProblems(withClass(cls, body)), /reaches the network/);
});

test('RefusingHttp, RefusingCookies and every other plugin of ours must be registered, and nothing else', () => {
  const main = (classes: readonly string[]) => dexWith(d => d.set('Lapp/dailycommit/MainActivity;', classes.map(REGISTER).join('')));
  has(apkProblems(main(OURS.filter(c => !c.endsWith('RefusingHttp')))), /RefusingHttp/);
  has(apkProblems(main(OURS.filter(c => !c.endsWith('RefusingCookies')))), /RefusingCookies/);
  has(apkProblems(main([...OURS, 'app.dailycommit.shell.Extra'])), /Extra/);
  has(apkProblems(dexWith(d => d.delete('Lapp/dailycommit/MainActivity;'))), /MainActivity/);
});

test('the built DriveCore holds exactly the reviewed routes\' paths and the one host', () => {
  const core = (paths: readonly string[], host?: string) => dexWith(d => d.set('Lapp/dailycommit/sync/DriveCore;', coreBlock(paths, host)));
  has(apkProblems(core([...ROUTE_STRINGS, '/drive/v3/about'])), /route/);
  has(apkProblems(core([...ROUTE_STRINGS, '/drive/v3/about/'])), /route/);        // a path start no {id} row has
  has(apkProblems(core([...ROUTE_STRINGS, '/drive/v3/'])), /route/);              // a shorter start of a row is not one
  assert.deepEqual(apkProblems(core(ROUTE_STRINGS.filter(p => !p.endsWith('/')))), []);   // the starts are allowed, not required
  has(apkProblems(core(ROUTE_STRINGS.slice(1))), /route/);
  has(apkProblems(core(ROUTE_STRINGS, 'www.example.com')), /host/);
  has(apkProblems(dexWith(d => d.delete('Lapp/dailycommit/sync/DriveCore;'))), /DriveCore/);
});

test('the APK\'s capacitor.plugins.json lists exactly the expected npm plugins', () => {
  has(apkProblems(syncApk({ plugins: JSON.stringify([...JSON.parse(PLUGINS_JSON), { pkg: 'x', classpath: 'com.example.Camera' }]) })), /capacitor\.plugins\.json/);
  has(apkProblems(syncApk({ plugins: JSON.stringify(JSON.parse(PLUGINS_JSON).slice(1)) })), /capacitor\.plugins\.json/);
  has(apkProblems(syncApk({ plugins: 'not json' })), /capacitor\.plugins\.json/);
});

test('the tests-only panel is refused in the release APK and allowed in the tests APK', () => {
  const panel = (view: ApkView): ApkView => ({ ...view, publicFiles: new Map([...view.publicFiles, ['assets/a.js', 'const p = "dc-sync-tests-panel";']]) });
  has(apkProblems(panel(syncApk())), /dc-sync-tests-panel/);
  const tests = panel(syncApk({
    manifest: syncApk().manifest.replaceAll('app.dailycommit.DYNAMIC_RECEIVER', 'app.dailycommit.tests.DYNAMIC_RECEIVER').replaceAll('package="app.dailycommit"', 'package="app.dailycommit.tests"'),
  }));
  assert.deepEqual(apkProblems(tests, TESTS_ID), []);
});

test('the dry switch\'s stand-in Drive: refused in the release APK (as a class or named by one), allowed in the tests APK', () => {
  const dry = (view: ApkView, body = '  Superclass        : \'Ljava/lang/Object;\'') => ({ ...view, dex: ourDexClasses(DEX_TEXT + dexClass('Lapp/dailycommit/sync/DryDrive;', body)) });
  has(apkProblems(dry(syncApk())), /DryDrive/);
  has(apkProblems({ ...syncApk(), dex: ourDexClasses(DEX_TEXT + dexClass('Lapp/dailycommit/sync/DryDrive$Page;', '')) }), /carries app\.dailycommit\.sync\.DryDrive\$Page/);
  has(apkProblems(withClass('Lapp/dailycommit/sync/DryGate;', '|0000: new-instance v0, Lapp/dailycommit/sync/DryDrive; // type@0a10')), /DryGate names/);
  const tests = syncApk({
    manifest: syncApk().manifest.replaceAll('app.dailycommit.DYNAMIC_RECEIVER', 'app.dailycommit.tests.DYNAMIC_RECEIVER').replaceAll('package="app.dailycommit"', 'package="app.dailycommit.tests"'),
  });
  assert.deepEqual(apkProblems({ ...dry(tests), dex: ourDexClasses(DEX_TEXT + dexClass('Lapp/dailycommit/sync/DryDrive;', '')
    + dexClass('Lapp/dailycommit/sync/DryGate;', '|0000: new-instance v0, Lapp/dailycommit/sync/DryDrive; // type@0a10')) }, TESTS_ID), []);
  // the stand-in reaching the network is refused in the tests APK too: it is not DriveHttp
  has(apkProblems(dry(tests, '|0000: new-instance v0, Ljava/net/URL; // type@0a01'), TESTS_ID), /reaches the network/);
});

// R4 (the network review): the web view's own Google traffic is switched off, the pins can't lapse soon after a
// release, the network doors in our classes are more than java.net, and no library joins the APK unreviewed.
test('Safe Browsing and the web view\'s metrics must be switched off in the manifest', () => {
  const sb = '<meta-data android:name="android.webkit.WebView.EnableSafeBrowsing" android:value="false"/>';
  const mo = '<meta-data android:name="android.webkit.WebView.MetricsOptOut" android:value="true"/>';
  has(apkProblems(withManifest(m => m.replace(sb, ''))), /Safe Browsing/);
  has(apkProblems(withManifest(m => m.replace(sb, sb.replace('"false"', '"true"')))), /Safe Browsing/);
  has(apkProblems(withManifest(m => m.replace(mo, ''))), /metrics/);
  has(apkProblems(withManifest(m => m.replace(mo, mo.replace('"true"', '"false"')))), /metrics/);
  // apkanalyzer may print a boolean as a number
  assert.deepEqual(apkProblems(withManifest(m => m.replace(sb, sb.replace('"false"', '"0x0"')).replace(mo, mo.replace('"true"', '"0xffffffff"')))), []);
});

test('the pins in the APK last at least half a year from the build, and must be there', () => {
  assert.deepEqual(apkProblems(withResource(NETWORK_PATH, pinConfig(inDays(200)))), []);
  for (const bad of [pinConfig(inDays(150)), pinConfig(inDays(-1)), pinConfig(undefined), pinConfig('next year')]) {
    has(apkProblems(withResource(NETWORK_PATH, bad)), /pin/);
  }
  has(apkProblems({ ...cleanApk(), resources: new Map([...(cleanApk().resources ?? [])].filter(([p]) => p !== NETWORK_PATH)) }), /network_security_config/);
});

test('a class of ours using another network door than java.net is refused: downloads, Capacitor\'s HTTP, a second web view, reflection', () => {
  for (const [cls, body] of [
    ['Lapp/dailycommit/shell/ShellPlugin;', '|0000: new-instance v0, Landroid/app/DownloadManager$Request; // type@0101'],
    ['Lapp/dailycommit/Other;', '|0000: invoke-static {v0}, Lcom/getcapacitor/plugin/util/HttpRequestHandler;.request:(Lcom/getcapacitor/PluginCall;)V // method@1'],
    ['Lapp/dailycommit/Other;', '|0000: new-instance v0, Lcom/getcapacitor/plugin/CapacitorHttp; // type@1'],
    ['Lapp/dailycommit/Other;', '|0000: new-instance v0, Landroid/webkit/WebView; // type@1\n|0002: invoke-direct {v0, v1}, Landroid/webkit/WebView;.<init>:(Landroid/content/Context;)V // method@2'],
    ['Lapp/dailycommit/Other;', '|0000: invoke-static {v0}, Landroid/net/http/HttpEngine;.create:()V // method@1'],
    ['Lapp/dailycommit/Other;', '|0000: invoke-static {v0}, Landroid/net/SSLCertificateSocketFactory;.getDefault:()V // method@1'],
    ['Lapp/dailycommit/Other;', '|0000: invoke-static {v0}, Ljava/lang/Class;.forName:(Ljava/lang/String;)Ljava/lang/Class; // method@1'],
    ['Lapp/dailycommit/Other;', '|0000: invoke-virtual {v0, v1, v2}, Ljava/lang/reflect/Method;.invoke:(Ljava/lang/Object;[Ljava/lang/Object;)Ljava/lang/Object; // method@1'],
    ['Lapp/dailycommit/Other;', '|0000: new-instance v0, Lorg/apache/http/impl/client/DefaultHttpClient; // type@1'],
  ] as const) has(apkProblems(withClass(cls, body)), /reaches the network/);
});

test('a web address or a view intent in a class of ours is refused, except the app\'s origin and the one Drive host', () => {
  for (const s of ['https://evil.example/collect', 'http://localhost', 'www.example.com', 'android.intent.action.VIEW', 'android.intent.action.SENDTO', 'mailto:']) {
    has(apkProblems(withClass('Lapp/dailycommit/shell/ShellPlugin;', `|0000: const-string v0, "${s}" // string@0101`)), /address|intent/);
  }
  assert.deepEqual(apkProblems(withClass('Lapp/dailycommit/shell/PageWalls$X;', '|0000: const-string v0, "https://localhost" // string@0101')), []);
  assert.deepEqual(apkProblems(withClass('Lapp/dailycommit/sync/DriveCore$Request;', '|0000: const-string v0, "https://www.googleapis.com" // string@0101')), []);
  assert.deepEqual(apkProblems(withClass('Lapp/dailycommit/sync/DriveCore$Scope;', '|0000: const-string v0, "https://www.googleapis.com/auth/drive.appdata" // string@0101')), []);
  assert.deepEqual(apkProblems(withClass('Lapp/dailycommit/sync/DriveHttp$X;', '|0000: const-string v0, "www.googleapis.com" // string@0101')), []);
  assert.deepEqual(apkProblems(withClass('Lapp/dailycommit/shell/ShellPlugin;', '|0000: const-string v0, "package" // string@0101')), []);
});

test('every library package in the APK is a reviewed one: one added or gone fails the check until the list is updated', () => {
  assert.deepEqual(apkProblems(syncApk()), []);
  has(apkProblems(syncApk({ packages: [...(syncApk().packages ?? []), 'com/example/analytics'] })), /com\.example\.analytics/);
  has(apkProblems(syncApk({ packages: (syncApk().packages ?? []).filter(p => p !== 'androidx/webkit') })), /androidx\.webkit/);
  // our own packages are judged by the rules above, not by the list
  assert.deepEqual(apkProblems(syncApk({ packages: [...(syncApk().packages ?? []), 'app/dailycommit/extra'] })), []);
  assert.ok(THIRD_PARTY_PACKAGES.length > 100 && THIRD_PARTY_PACKAGES.every(p => !p.startsWith('app/dailycommit')));
  assert.deepEqual([...THIRD_PARTY_PACKAGES].sort(), [...THIRD_PARTY_PACKAGES]);
});

test('the dex reader lists the package of every class in the APK, ours and the libraries\'', () => {
  assert.deepEqual(dexPackages(DEX_TEXT), ['app/dailycommit', 'app/dailycommit/shell', 'app/dailycommit/sync', 'com/getcapacitor/plugin/util']);
});
