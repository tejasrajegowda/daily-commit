// Checks the Android release APK after the build: the permanent identity (a new app id, scheme or
// hostname would be a new origin, and the stored record lives under the old one), no debuggable
// build, no web debugging or logging, web assets that pass the release check and are exactly what
// was synced, and the leak paths: backup rules, permissions, what other apps can reach, the web view.
// From 0.2.0 (D-42) also the internet: INTERNET only beside DriveSync, no other class of ours reaching
// the network, every plugin of ours registered (the refusing stubs among them), the npm plugins exactly
// the expected ones, DriveCore carrying exactly the reviewed routes, and no tests-only panel in a release.
// From the network review (R4): no other network door in our classes (downloads, Capacitor's HTTP code, a
// second web view, reflection, a web address or a view intent), every library package a reviewed one, the
// web view's Safe Browsing and metrics off, and pins that last at least half a year after the build.
// Run by `npm run android:build`, or on its own with `npm run android:check`.
// node scripts/android/apk-check.ts → one line per problem, exit 1 if there is any.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative, sep } from 'node:path';
import { releaseProblems } from '../release-check.ts';
import { runSyncCommand } from './proc.ts';
import { childEnv, toolchain, toolPaths } from './env.ts';
import { RELEASE_CERT_SHA256, signersOf } from './signing.ts';
import { ACTIVITY, APP_ID, RELEASE_ID, TESTS_ID } from './appId.ts';
import { constStrings, dumpDex, OUR_PREFIX, registeredPlugins, staticValue } from './dex.ts';
import { THIRD_PARTY_PACKAGES } from './dexPackages.ts';
import { EXPECTED_OURS, EXPECTED_SYNCED, syncedClasses } from './pluginInventory.ts';
import { DRIVE_HOST, DRIVE_ROUTES } from './routes.ts';

export const UNSIGNED_APK = 'android/app/build/outputs/apk/release/app-release-unsigned.apk';
export const SIGNED_APK = 'android/app/build/outputs/apk/release/app-release.apk';
/** The tests app's APK (`build.ts release-tests`, Gradle -PdcTests), in its own build folder, so neither build clears the other's. */
export const TESTS_APK = 'android/app/build-tests/outputs/apk/release/app-tests-release.apk';
const TESTS_UNSIGNED_APK = 'android/app/build-tests/outputs/apk/release/app-tests-release-unsigned.apk';

/** The APK just built for an app id: the newer of its signed and unsigned file. A stale one is never chosen. */
export function newestReleaseApk(id: string = APP_ID): string | undefined {
  let best: { readonly path: string; readonly mtime: number } | undefined;
  for (const path of id === TESTS_ID ? [TESTS_APK, TESTS_UNSIGNED_APK] : [SIGNED_APK, UNSIGNED_APK]) {
    try {
      const st = statSync(path);
      if (!st.isFile()) continue;
      if (!best || st.mtimeMs > best.mtime) best = { path, mtime: st.mtimeMs };
    } catch {
      // not built
    }
  }
  return best?.path;
}
const PUBLIC_DIR = 'android/app/src/main/assets/public';
/** Where the APK's dex files are put for dexdump: a build output folder, overwritten each run. */
const DEX_DIR = 'android/app/build/outputs/dex-check';
const TEXT = new Set(['.html', '.js', '.mjs', '.css', '.json', '.txt', '.svg', '.map']);

export interface ApkView {
  readonly manifest: string;                          // apkanalyzer manifest print
  readonly config: string;                            // assets/capacitor.config.json from the APK
  readonly publicFiles: ReadonlyMap<string, string>;  // android/app/src/main/assets/public/**, text files' text
  readonly apkPublicList: readonly string[];          // the APK's entries under assets/public/, relative
  readonly resources?: ReadonlyMap<string, string>;   // Task 2a: res/xml/…, res/layout/… as decoded XML
  readonly dex?: ReadonlyMap<string, string>;         // Task 4.3: our classes (Lapp/dailycommit/…;) as dexdump prints them
  readonly plugins?: string;                          // Task 4.3: assets/capacitor.plugins.json
  readonly packages?: readonly string[];              // R4: the package of every class in the dex (dexPackages)
}

/** D-42: the internet for one purpose only, sync through Google Drive. INTERNET is allowed only when the APK holds DriveSync. */
export const INTERNET = 'android.permission.INTERNET';
/** D-52a: DriveSync's network watch hears that the phone moved to another network; like INTERNET, only beside DriveSync. */
export const NETWORK_STATE = 'android.permission.ACCESS_NETWORK_STATE';
const DRIVE_SYNC = 'Lapp/dailycommit/sync/DriveSync;';
const DRIVE_CORE = 'Lapp/dailycommit/sync/DriveCore;';
const MAIN_ACTIVITY = 'Lapp/dailycommit/MainActivity;';
/** The one network class: DriveHttp and what javac makes inside it (DriveHttp$Https, its lambdas). */
const NETWORK_CLASS = /^Lapp\/dailycommit\/sync\/DriveHttp(\$[\w$]+)?;$/;
/** PageWalls clears the process cookie handler, and that is all it may name of java.net. */
const PAGE_WALLS = 'Lapp/dailycommit/shell/PageWalls;';
const COOKIE_HANDLER = 'Ljava/net/CookieHandler;';
/**
 * What reaching the network looks like in a class's dex text: java.net and the HTTP libraries, and (R4) the
 * other doors: a download (it runs in the download provider's uid, where no socket check of the app's sees it),
 * android.net.http, Capacitor's own HTTP code (still in the APK; only its plugin is replaced), a second web
 * view (none of the walls are on it), the old Apache client, and reflection, which can reach any of them.
 */
const NETWORK_REFS = new RegExp([
  /Ljava\/net\/[\w$/]+;/, /Ljavax\/net\/[\w$/]+;/, /okhttp/, /HttpURLConnection/, /Lorg\/chromium\/net\/[\w$/]+;/,
  /Landroid\/app\/DownloadManager[\w$]*;/, /Landroid\/net\/http\/[\w$/]+;/, /Landroid\/net\/SSLCertificateSocketFactory;/,
  /Landroid\/webkit\/WebView;\.<init>/, /Lcom\/getcapacitor\/plugin\/util\/[\w$/]+;/, /Lcom\/getcapacitor\/plugin\/CapacitorHttp[\w$]*;/,
  /Lorg\/apache\/http\/[\w$/]+;/, /Ljava\/lang\/Class;\.forName:/, /Ljava\/lang\/reflect\/Method;\.invoke:/,
].map(r => r.source).join('|'), 'gi');
/** A string of ours that names a place on the web, or hands data to another app to open or send (R4). */
const ADDRESS_LIKE = /:\/\/|\bwww\.|^mailto:|^android\.intent\.action\.(?:VIEW|SEND|SENDTO|SEND_MULTIPLE)$/;
/** The only such strings our classes hold: the app's origin, the Drive host and its URLs' start, the one scope. */
const ADDRESSES = new Set(['https://localhost', 'https://', 'www.googleapis.com', 'https://www.googleapis.com', 'https://www.googleapis.com/auth/drive.appdata']);
export const RULES_PATH = 'res/xml/data_extraction_rules.xml';
export const LAYOUT_PATH = 'res/layout/capacitor_bridge_layout_main.xml';
export const NETWORK_PATH = 'res/xml/network_security_config.xml';
/** A release carries pins for at least this long (R4): a build made just before they lapse would ship without them soon after install. */
const PIN_DAYS_LEFT = 183;
const ALLOWED_PERMISSIONS = new Set([
  'android.permission.POST_NOTIFICATIONS',
  'android.permission.USE_EXACT_ALARM',
  'android.permission.USE_BIOMETRIC',            // the phone's own fingerprint or PIN prompt
  'android.permission.RECEIVE_BOOT_COMPLETED',   // the notification plugin's: reminders after a restart
  'android.permission.WAKE_LOCK',
  INTERNET,                                      // only beside DriveSync (internetProblems)
  NETWORK_STATE,                                 // only beside DriveSync (internetProblems)
]);
/** AndroidX's own permission is named after the app id, so it follows the id of the build being checked. */
const receiverPermission = (id: string) => `${id}.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION`;
const OPEN_TO_OTHER_APPS = new Set([ACTIVITY, '.MainActivity']);
/** What backup carries, in this order: the locked snapshot, and the folder of the change log's locked month files. */
const BACKED_UP = [{ domain: 'file', path: 'backup/latest.dcbak' }, { domain: 'file', path: 'backup/log/' }];
const BACKUP_DOMAINS = ['root', 'file', 'database', 'sharedpref', 'external', 'device_root', 'device_file', 'device_database', 'device_sharedpref'];
const NO_EXCLUDE_DESCENDANTS = new Set(['noExcludeDescendants', '8', '0x8']);   // a decoded binary layout prints the number

/**
 * Every problem with an APK built for the app `id` (the release app unless named). The web origin's appId in
 * capacitor.config.json is the release id in both builds: it is not what Android calls the app.
 */
export function apkProblems(apk: ApkView, id: string = RELEASE_ID, now: Date = new Date()): string[] {
  return [...manifestProblems(apk.manifest, id), ...configProblems(apk.config), ...assetProblems(apk, id), ...(apk.resources ? leakProblems(apk, id, now) : []),
    ...internetProblems(apk), ...(apk.dex ? dexProblems(apk.dex) : []), ...(apk.dex && id !== TESTS_ID ? dryProblems(apk.dex) : []),
    ...(apk.plugins !== undefined ? pluginsProblems(apk.plugins) : []), ...(apk.packages !== undefined ? packageProblems(apk.packages) : [])];
}

/** Every library package in the APK is one of the reviewed list, and every one of the list is there (R4). */
function packageProblems(packages: readonly string[]): string[] {
  const ours = (p: string) => p === 'app/dailycommit' || p.startsWith('app/dailycommit/');
  const found = new Set(packages.filter(p => !ours(p)));
  const reviewed = new Set(THIRD_PARTY_PACKAGES);
  return [
    ...[...found].filter(p => !reviewed.has(p)).map(p => `dex: library package ${p.replaceAll('/', '.')} is not in the reviewed list (scripts/android/dexPackages.ts)`),
    ...[...reviewed].filter(p => !found.has(p)).map(p => `dex: the reviewed library package ${p.replaceAll('/', '.')} is gone from the APK (update scripts/android/dexPackages.ts)`),
  ];
}

/** DriveSync's dry switch (Task 4.4) answers from a Drive held in memory; the stand-in is compiled into the tests app only. */
const DRY_DRIVE = /^Lapp\/dailycommit\/sync\/DryDrive(\$[\w$]+)?;$/;
const DRY_REF = /Lapp\/dailycommit\/sync\/DryDrive[;$]/;

/** A release carries no stand-in Drive, and no class of ours names one: its dry switch can only refuse. */
function dryProblems(dex: ReadonlyMap<string, string>): string[] {
  const problems: string[] = [];
  for (const [cls, text] of dex) {
    if (DRY_DRIVE.test(cls)) problems.push(`dex: the release carries ${dotted(cls)}, the tests app's dry Drive`);
    else if (DRY_REF.test(text)) problems.push(`dex: ${dotted(cls).split('.').pop()} names the tests app's dry Drive in a release`);
  }
  return problems;
}

/** INTERNET (D-42) and the network watch's ACCESS_NETWORK_STATE (D-52a) only when the APK holds DriveSync, the one door they are for. */
function internetProblems(apk: ApkView): string[] {
  const problems: string[] = [];
  for (const [permission, name] of [[INTERNET, 'INTERNET'], [NETWORK_STATE, 'ACCESS_NETWORK_STATE']] as const) {
    const asked = tags(apk.manifest).some(t => (t.name === 'uses-permission' || t.name === 'uses-permission-sdk-23') && attr(t.attrs, 'android:name') === permission);
    if (!asked) continue;
    if (apk.dex === undefined) problems.push(`manifest: ${name} is requested and the dex was not read to check it is for DriveSync`);
    else if (!apk.dex.has(DRIVE_SYNC)) problems.push(`manifest: ${name} is requested without ${dotted(DRIVE_SYNC)} in the dex`);
  }
  return problems;
}

const dotted = (descriptor: string) => descriptor.replace(/^L/, '').replace(/;$/, '').replaceAll('/', '.');

/** Our classes as built: one network class, every plugin of ours registered, DriveCore holding the reviewed routes and host. */
function dexProblems(dex: ReadonlyMap<string, string>): string[] {
  const problems: string[] = [];
  for (const [cls, text] of dex) {
    if (!cls.startsWith(OUR_PREFIX) || NETWORK_CLASS.test(cls)) continue;
    const refs = [...new Set([...text.matchAll(NETWORK_REFS)].map(m => m[0]))];
    const reaching = cls === PAGE_WALLS ? refs.filter(r => r !== COOKIE_HANDLER) : refs;
    if (reaching.length) problems.push(`dex: ${dotted(cls)} reaches the network (${reaching.join(', ')}); only sync/DriveHttp may`);
  }
  for (const [cls, text] of dex) {
    if (!cls.startsWith(OUR_PREFIX)) continue;
    const odd = [...new Set(constStrings(text).filter(s => ADDRESS_LIKE.test(s) && !ADDRESSES.has(s)))];
    if (odd.length) problems.push(`dex: ${dotted(cls)} holds a web address or an intent to open or send (${odd.map(s => `"${s}"`).join(', ')})`);
  }
  const main = dex.get(MAIN_ACTIVITY);
  if (main === undefined) problems.push(`dex: ${ACTIVITY} is missing`);
  else {
    const registered = registeredPlugins(main);
    if (registered.join(',') !== EXPECTED_OURS.join(',')) {
      problems.push(`dex: MainActivity registers ${registered.join(', ') || 'nothing'}, not ${EXPECTED_OURS.join(', ')}`);
    }
  }
  if (dex.has(DRIVE_SYNC)) {
    const core = dex.get(DRIVE_CORE);
    if (core === undefined) problems.push(`dex: DriveSync without ${dotted(DRIVE_CORE)}`);
    else {
      if (staticValue(core, 'HOST') !== DRIVE_HOST) problems.push(`dex: DriveCore's host is not ${DRIVE_HOST}`);
      // every row's path is there; besides them, only an {id} row's path up to the id (DriveCore appends the id)
      const paths = new Set(constStrings(core).filter(s => s.startsWith('/') && s !== '/'));
      const reviewed = DRIVE_ROUTES.map(r => r.path);
      const idStarts = reviewed.filter(p => p.includes('{id}')).map(p => p.slice(0, p.indexOf('{id}')));
      const missing = reviewed.filter(p => !paths.has(p));
      const extra = [...paths].filter(p => !reviewed.includes(p) && !idStarts.includes(p));
      if (missing.length || extra.length) {
        problems.push(`dex: DriveCore's route paths differ from the reviewed table: ${[...missing.map(p => `missing ${p}`), ...extra.map(p => `not in the table ${p}`)].join(', ')}`);
      }
    }
  }
  return problems;
}

/** The npm plugins cap sync put into the APK: exactly the expected ones. */
function pluginsProblems(json: string): string[] {
  let classes: string[];
  try {
    classes = syncedClasses(json).sort();
  } catch {
    return ['assets: capacitor.plugins.json is not a readable list'];
  }
  return classes.join(',') === EXPECTED_SYNCED.join(',') ? [] : [`assets: capacitor.plugins.json lists ${classes.join(', ')}, not ${EXPECTED_SYNCED.join(', ')}`];
}

interface Tag { readonly name: string; readonly attrs: string; readonly body: string }

/** The opening tags in a piece of XML, as printed by apkanalyzer or written in source (attributes may span lines). */
function tags(xml: string): Tag[] {
  return [...xml.matchAll(/<([A-Za-z][\w.:-]*)\b([^>]*)>/g)].map(m => ({ name: m[1] ?? '', attrs: (m[2] ?? '').replace(/\/$/, ''), body: '' }));
}

/** Every <name …>…</name> (or <name …/>) element, with what it holds. */
function elements(xml: string, name: string): Tag[] {
  return [...xml.matchAll(new RegExp(`<${name}\\b([^>]*?)(?:/>|>([\\s\\S]*?)</${name}>)`, 'g'))].map(m => ({ name, attrs: m[1] ?? '', body: m[2] ?? '' }));
}

function attr(attrs: string, name: string): string | undefined {
  return new RegExp(`\\s${name}="([^"]*)"`).exec(attrs)?.[1];
}

/** Backup, permissions, what other apps can reach, and the web view: the ways the record could leave the app. */
export function leakProblems(apk: ApkView, id: string = RELEASE_ID, now: Date = new Date()): string[] {
  return [...leakManifestProblems(apk.manifest, id), ...webViewMetaProblems(apk.manifest), ...rulesProblems(apk.resources?.get(RULES_PATH)),
    ...layoutProblems(apk.resources?.get(LAYOUT_PATH)), ...pinProblems(apk.resources?.get(NETWORK_PATH), now)];
}

/** The web view's Safe Browsing and metrics, both through Play services to Google: off (R4). apkanalyzer may print a boolean as a number. */
function webViewMetaProblems(manifest: string): string[] {
  const meta = (name: string) => tags(manifest).filter(t => t.name === 'meta-data' && attr(t.attrs, 'android:name') === name).map(t => attr(t.attrs, 'android:value'));
  const problems: string[] = [];
  const sb = meta('android.webkit.WebView.EnableSafeBrowsing');
  if (sb.length !== 1 || !['false', '0', '0x0'].includes(sb[0] ?? '')) problems.push('manifest: the web view\'s Safe Browsing is not switched off (EnableSafeBrowsing false)');
  const mo = meta('android.webkit.WebView.MetricsOptOut');
  if (mo.length !== 1 || !['true', '1', '-1', '0xffffffff'].includes(mo[0] ?? '')) problems.push('manifest: the web view\'s metrics are not switched off (MetricsOptOut true)');
  return problems;
}

/** The Drive host's pins are there and last at least PIN_DAYS_LEFT days past the build (R4); they lapse, by design, on their date. */
function pinProblems(xml: string | undefined, now: Date): string[] {
  if (xml === undefined) return [`network config: ${NETWORK_PATH} is missing`];
  const sets = elements(xml, 'pin-set');
  if (sets.length !== 1) return [`network config: ${sets.length} pin-set(s), not 1`];
  const expiration = attr(sets[0]?.attrs ?? '', 'expiration');
  const at = expiration !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(expiration) ? Date.parse(`${expiration}T00:00:00Z`) : NaN;
  if (Number.isNaN(at)) return [`network config: the pin-set's expiration is not a date (${expiration ?? 'none'})`];
  const daysLeft = Math.floor((at - now.getTime()) / 86_400_000);
  return daysLeft < PIN_DAYS_LEFT ? [`network config: the pins expire on ${expiration}, ${daysLeft} day(s) after this build (at least ${PIN_DAYS_LEFT} needed): take the roots again`] : [];
}

function leakManifestProblems(manifest: string, id: string): string[] {
  const problems: string[] = [];
  const app = tags(manifest).find(t => t.name === 'application');
  if (!app) return ['manifest: no application element'];
  if (attr(app.attrs, 'android:allowBackup') !== 'true') problems.push('manifest: allowBackup is not true (the locked snapshot would not be backed up)');
  if (attr(app.attrs, 'android:dataExtractionRules') === undefined) problems.push('manifest: no dataExtractionRules (a backup would carry everything)');
  if (/android:fullBackupContent=/.test(manifest)) problems.push('manifest: fullBackupContent is set (rules for Android 11 and older)');
  if (/android:usesCleartextTraffic="true"/.test(manifest)) problems.push('manifest: cleartext traffic is allowed');
  const permissions = tags(manifest).filter(t => t.name === 'uses-permission' || t.name === 'uses-permission-sdk-23').map(t => attr(t.attrs, 'android:name') ?? '?');
  for (const p of permissions) {
    if (p === 'android.permission.SCHEDULE_EXACT_ALARM') problems.push('manifest: SCHEDULE_EXACT_ALARM is requested (the plugin would open the alarms screen)');
    else if (!ALLOWED_PERMISSIONS.has(p) && p !== receiverPermission(id)) problems.push(`manifest: permission ${p} is not allowed`);
  }
  for (const p of ['android.permission.USE_EXACT_ALARM', 'android.permission.POST_NOTIFICATIONS', 'android.permission.USE_BIOMETRIC']) {
    if (!permissions.includes(p)) problems.push(`manifest: ${p} is missing`);
  }
  if (/androidx\.core\.content\.FileProvider/.test(manifest)) problems.push('manifest: a file provider is declared');
  for (const t of tags(manifest).filter(t => ['activity', 'activity-alias', 'service', 'receiver', 'provider'].includes(t.name))) {
    if (attr(t.attrs, 'android:exported') !== 'true') continue;
    const name = attr(t.attrs, 'android:name') ?? '?';
    if (OPEN_TO_OTHER_APPS.has(name) || attr(t.attrs, 'android:permission') === 'android.permission.DUMP') continue;
    problems.push(`manifest: ${t.name} ${name} is open to other apps`);
  }
  return problems;
}

/** The include-only rule for one backup mode: exactly the locked snapshot and the month files' folder, nothing else. */
function onlySnapshot(section: string, found: Tag[]): string[] {
  if (found.length !== 1) return [`backup rules: ${found.length} <${section}> section(s), not 1 (a missing section backs up everything)`];
  const children = tags(found[0]?.body ?? '');
  const ok = children.length === BACKED_UP.length && children.every((c, i) => c.name === 'include'
    && attr(c.attrs, 'domain') === BACKED_UP[i]?.domain && attr(c.attrs, 'path') === BACKED_UP[i]?.path);
  return ok ? [] : [`backup rules: <${section}> must hold only <include domain="file" path="backup/latest.dcbak"> and <include domain="file" path="backup/log/">`];
}

function rulesProblems(xml: string | undefined): string[] {
  if (xml === undefined) return [`backup rules: ${RULES_PATH} is missing`];
  const problems: string[] = [];
  const cloud = elements(xml, 'cloud-backup');
  problems.push(...onlySnapshot('cloud-backup', cloud));
  if (cloud.length === 1 && attr(cloud[0]?.attrs ?? '', 'disableIfNoEncryptionCapabilities') !== 'true') {
    problems.push('backup rules: cloud backup is not limited to a phone that encrypts it');
  }
  problems.push(...onlySnapshot('device-transfer', elements(xml, 'device-transfer')));
  const cross = elements(xml, 'cross-platform-transfer').filter(t => attr(t.attrs, 'platform') === 'ios');
  const excluded = tags(cross[0]?.body ?? '');
  const complete = cross.length === 1 && excluded.length === BACKUP_DOMAINS.length
    && excluded.every(t => t.name === 'exclude' && attr(t.attrs, 'path') === '.')
    && BACKUP_DOMAINS.every(d => excluded.some(t => attr(t.attrs, 'domain') === d));
  if (!complete) problems.push('backup rules: <cross-platform-transfer platform="ios"> must exclude each of the nine domains, and nothing else');
  return problems;
}

function layoutProblems(xml: string | undefined): string[] {
  if (xml === undefined) return [`web view: ${LAYOUT_PATH} is missing`];
  const views = tags(xml).filter(t => /WebView$/.test(t.name));
  if (views.length !== 1 || views[0]?.name !== 'app.dailycommit.PrivateWebView') return ['web view: the layout\'s web view is not app.dailycommit.PrivateWebView'];
  const view = views[0];
  return ['importantForAutofill', 'importantForContentCapture']
    .filter(a => !NO_EXCLUDE_DESCENDANTS.has(attr(view.attrs, `android:${a}`) ?? ''))
    .map(a => `web view: ${a} is not noExcludeDescendants`);
}

function manifestProblems(manifest: string, id: string): string[] {
  const problems: string[] = [];
  const pkg = /<manifest\b[^>]*\spackage="([^"]*)"/.exec(manifest);
  if (pkg?.[1] !== id) problems.push(`manifest: package is ${pkg?.[1] ?? 'missing'}, not ${id}`);
  if (/android:debuggable="true"/.test(manifest)) problems.push('manifest: the build is debuggable');
  return problems;
}

function configProblems(text: string): string[] {
  let c: Record<string, unknown>;
  try {
    c = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return ['config: capacitor.config.json is not readable JSON'];
  }
  const problems: string[] = [];
  const server = (c.server ?? {}) as Record<string, unknown>;
  const android = (c.android ?? {}) as Record<string, unknown>;
  if (c.appId !== RELEASE_ID) problems.push(`config: appId is not ${RELEASE_ID}`);
  if (server.androidScheme !== 'https') problems.push('config: server.androidScheme is not https');
  if (server.hostname !== 'localhost') problems.push('config: server.hostname is not localhost');
  if (server.url !== undefined) problems.push('config: a server url is set');
  if (server.cleartext === true) problems.push('config: cleartext is allowed');
  if (android.webContentsDebuggingEnabled !== false) problems.push('config: android.webContentsDebuggingEnabled is not false');
  const logging = [c.loggingBehavior, android.loggingBehavior].filter(v => v !== undefined);
  if (logging.length === 0) problems.push('config: no loggingBehavior is set');
  if (logging.some(v => v !== 'none')) problems.push('config: loggingBehavior is not none');
  if (android.allowMixedContent === true) problems.push('config: mixed content is allowed');
  return problems;
}

function assetProblems(apk: ApkView, id: string): string[] {
  // only the tests app may carry the tests-only panel (Ruling P10), whatever the web build was told
  const problems = releaseProblems(apk.publicFiles, { testsBuild: id === TESTS_ID }).map(p => `assets/public/${p}`);
  const synced = [...apk.publicFiles.keys()].sort();
  const packed = [...apk.apkPublicList].sort();
  if (synced.join('\n') !== packed.join('\n')) problems.push(`assets/public: the APK carries ${packed.length} file(s), ${synced.length} were synced`);
  return problems;
}

function readPublic(dir: string): Map<string, string> {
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

/**
 * One resource as decoded XML, read from the APK. A release build shortens resource paths (res/xml/x.xml
 * becomes res/8K.xml), so the short path is found through the resource table by type and name.
 */
function readResource(path: string, env: Record<string, string>, tool: string, apk: string): string | undefined {
  const m = /^res\/([a-z]+)\/([\w]+)\.xml$/.exec(path);
  if (!m) return undefined;
  try {
    const packed = apkanalyzer(`resources value --config default --name ${m[2]} --type ${m[1]}`, env, tool, apk).trim();
    return /^res\/[\w./-]+$/.test(packed) ? apkanalyzer(`resources xml --file ${packed}`, env, tool, apk) : undefined;
  } catch {
    return undefined;   // reported as missing
  }
}

/** One apkanalyzer command; a .bat can't be spawned without a shell, so the command is one fixed string. */
function apkanalyzer(args: string, env: Record<string, string>, tool: string, apk: string): string {
  const r = runSyncCommand(`"${tool}" ${args} "${apk}"`, { shell: true, encoding: 'utf8', env, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`apkanalyzer ${args.split(' ')[0] ?? ''} failed (exit ${r.status ?? 'none'})`);
  return String(r.stdout ?? '');
}

/** `apksigner verify --print-certs` for the signed release APK. */
function printCerts(env: Record<string, string>, tool: string, apk: string): string {
  const r = runSyncCommand(`"${tool}" verify --print-certs "${apk}"`, { shell: true, encoding: 'utf8', env, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`apksigner verify failed (exit ${r.status ?? 'none'})`);
  return `${r.stdout ?? ''}`;
}

if (import.meta.main) {
  // --tests-build (or DC_TESTS_BUILD=1) checks the tests app's APK against the tests id
  const id = APP_ID;
  const apk = newestReleaseApk(id);
  if (apk === undefined) {
    console.log('no release APK; run npm run android:build first');
    process.exitCode = 1;
  } else {
    const tc = toolchain(process.env);
    const env = childEnv(tc, process.env);
    const tool = toolPaths(tc).apkanalyzer;
    const dex = dumpDex(apk, toolPaths(tc).dexdump, DEX_DIR);
    const prefix = '/assets/public/';
    const apkPublicList = apkanalyzer('files list', env, tool, apk).split(/\r?\n/).map(l => l.trim())
      .filter(l => l.startsWith(prefix) && !l.endsWith('/')).map(l => l.slice(prefix.length));
    const problems = apkProblems({
      manifest: apkanalyzer('manifest print', env, tool, apk),
      config: apkanalyzer('files cat --file /assets/capacitor.config.json', env, tool, apk),
      publicFiles: readPublic(PUBLIC_DIR),
      apkPublicList,
      resources: new Map([RULES_PATH, LAYOUT_PATH, NETWORK_PATH].flatMap(p => { const xml = readResource(p, env, tool, apk); return xml === undefined ? [] : [[p, xml] as const]; })),
      dex: dex.ours,
      plugins: apkanalyzer('files cat --file /assets/capacitor.plugins.json', env, tool, apk),
      packages: dex.packages,
    }, id);
    // When a certificate is pinned, the signed APK must carry that one signer. An empty pin is Step 0, still to come.
    if ((apk === SIGNED_APK || apk === TESTS_APK) && RELEASE_CERT_SHA256 !== '') {
      try {
        const signers = signersOf(printCerts(env, toolPaths(tc).apksigner, apk));
        if (signers.length !== 1 || signers[0] !== RELEASE_CERT_SHA256) problems.push('signer: the release APK is not signed with the pinned certificate');
      } catch {
        problems.push('signer: the release certificate could not be read');
      }
    }
    for (const p of problems) console.log(p);
    console.log(problems.length ? `apk check: ${problems.length} problem(s)` : 'apk check: clean');
    process.exitCode = problems.length ? 1 : 0;
  }
}
