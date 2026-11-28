// The inventory of every native plugin the page can reach. Capacitor registers, in this order: its own
// built-ins (Bridge.registerAllPlugins), then the bridge builder's list, which holds ours first
// (MainActivity registers them before super.onCreate) and then the npm plugins cap sync lists in
// capacitor.plugins.json (BridgeActivity adds them in onCreate). One plugin per name: a later one
// replaces an earlier one. Read by tests/android/pluginInventory.test.ts and by the APK check.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { ACTIVITY, JAVA_PACKAGE } from './appId.ts';

/** The repo's root, from this file's place in it. */
export const ROOT = join(import.meta.dirname, '..', '..');
const OUR_JAVA = join(ROOT, 'android', 'app', 'src', 'main', 'java');
const CAPACITOR_JAVA = join(ROOT, 'node_modules', '@capacitor', 'android', 'capacitor', 'src', 'main', 'java');

/** Every plugin the page may reach, by the name it reaches it under, and the class that answers. */
export const EXPECTED_PLUGINS: ReadonlyMap<string, string> = new Map([
  ['CapacitorHttp', `${JAVA_PACKAGE}.shell.RefusingHttp`],          // ours, refusing every call, over the built-in
  ['CapacitorCookies', `${JAVA_PACKAGE}.shell.RefusingCookies`],    // the same for cookies
  ['WebView', 'com.getcapacitor.plugin.WebView'],
  ['SystemBars', 'com.getcapacitor.plugin.SystemBars'],
  ['App', 'com.capacitorjs.plugins.app.AppPlugin'],
  ['LocalNotifications', 'com.capacitorjs.plugins.localnotifications.LocalNotificationsPlugin'],
  ['Vault', `${JAVA_PACKAGE}.vault.VaultPlugin`],
  ['Shell', `${JAVA_PACKAGE}.shell.ShellPlugin`],
  ['DriveSync', `${JAVA_PACKAGE}.sync.DriveSync`],                   // the one native door to the internet
]);

/** The classes cap sync lists in capacitor.plugins.json, sorted. */
export const EXPECTED_SYNCED: readonly string[] = [
  'com.capacitorjs.plugins.app.AppPlugin',
  'com.capacitorjs.plugins.localnotifications.LocalNotificationsPlugin',
];

/** Our plugin classes MainActivity registers, in order. */
export const EXPECTED_OURS: readonly string[] = [
  `${JAVA_PACKAGE}.vault.VaultPlugin`,
  `${JAVA_PACKAGE}.shell.ShellPlugin`,
  `${JAVA_PACKAGE}.shell.RefusingHttp`,
  `${JAVA_PACKAGE}.shell.RefusingCookies`,
  `${JAVA_PACKAGE}.sync.DriveSync`,
];

/** The name a plugin class registers under: its annotation's name, or its class name when that is empty (Bridge.pluginId). */
export function pluginName(source: string, simpleName: string): string {
  const at = source.indexOf('@CapacitorPlugin');
  if (at < 0) throw new Error(`${simpleName}: no @CapacitorPlugin`);
  const rest = source.slice(at + '@CapacitorPlugin'.length);
  if (!/^\s*\(/.test(rest)) return simpleName;
  // the annotation's arguments, up to its closing parenthesis
  let depth = 0;
  let end = -1;
  for (let i = rest.indexOf('('); i < rest.length; i++) {
    if (rest[i] === '(') depth++;
    else if (rest[i] === ')' && --depth === 0) { end = i; break; }
  }
  const args = rest.slice(0, end + 1);
  return /(?:^|[(,\s])name\s*=\s*"([^"]*)"/.exec(args)?.[1] || simpleName;
}

/** The built-in plugin classes the installed Bridge registers itself, in order. */
export function builtInClasses(bridgeSource: string): string[] {
  const start = bridgeSource.indexOf('private void registerAllPlugins(');
  const end = bridgeSource.indexOf('this.initialPlugins', start);
  if (start < 0 || end < 0) throw new Error('Bridge.registerAllPlugins not found');
  return [...bridgeSource.slice(start, end).matchAll(/this\.registerPlugin\(([\w.]+)\.class\)/g)].map(m => m[1] ?? '');
}

/** The plugin classes MainActivity registers, in order, named in full through its imports or its own package. */
export function ourClasses(mainActivitySource: string): string[] {
  const pkg = /^package\s+([\w.]+);/m.exec(mainActivitySource)?.[1] ?? '';
  const imported = new Map([...mainActivitySource.matchAll(/^import\s+([\w.]+)\.(\w+);/gm)].map(m => [m[2] ?? '', `${m[1]}.${m[2]}`]));
  return [...mainActivitySource.matchAll(/\bregisterPlugin\((\w+)\.class\)/g)].map(m => imported.get(m[1] ?? '') ?? `${pkg}.${m[1]}`);
}

/** The classes a capacitor.plugins.json lists, as listed. */
export function syncedClasses(json: string): string[] {
  const list: unknown = JSON.parse(json);
  if (!Array.isArray(list)) throw new Error('capacitor.plugins.json is not a list');
  return list.map((p: unknown) => {
    const cls = (p as { classpath?: unknown } | null)?.classpath;
    if (typeof cls !== 'string') throw new Error('capacitor.plugins.json: an entry without a classpath');
    return cls;
  });
}

/** One name per plugin, the later registration winning, as the Bridge's map does. */
export function effectivePlugins(order: readonly { readonly name: string; readonly cls: string }[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const { name, cls } of order) out.set(name, cls);
  return out;
}

/** What differs from the expected inventory: a plugin added, removed, or answered by another class. */
export function inventoryProblems(effective: ReadonlyMap<string, string>): string[] {
  const problems: string[] = [];
  for (const [name, cls] of EXPECTED_PLUGINS) {
    const got = effective.get(name);
    if (got === undefined) problems.push(`plugin ${name}: missing (expected ${cls})`);
    else if (got !== cls) problems.push(`plugin ${name}: answered by ${got}, not ${cls}`);
  }
  for (const [name, cls] of effective) if (!EXPECTED_PLUGINS.has(name)) problems.push(`plugin ${name}: not in the inventory (${cls})`);
  return problems;
}

function files(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? files(p) : /\.(java|kt)$/.test(name) ? [p] : [];
  });
}

/** Each plugin class (source text by full name) the app's npm dependencies with an Android part carry, as cap sync finds them. */
function packagePlugins(): Map<string, string> {
  const deps = Object.keys((JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { dependencies?: Record<string, string> }).dependencies ?? {}).sort();
  const out = new Map<string, string>();
  for (const dep of deps) {
    const dir = join(ROOT, 'node_modules', ...dep.split('/'));
    const meta = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { capacitor?: { android?: { src?: string } } };
    const src = meta.capacitor?.android?.src;
    if (src === undefined) continue;
    for (const f of files(join(dir, src))) {
      const text = readFileSync(f, 'utf8');
      if (!/^\s*@CapacitorPlugin\b/m.test(text)) continue;
      const pkg = /^package\s+([\w.]+)/m.exec(text)?.[1];
      const simple = /(?:^|[\\/])(\w+)\.(?:java|kt)$/.exec(f)?.[1];
      if (pkg && simple) out.set(`${pkg}.${simple}`, text);
    }
  }
  return out;
}

/** The classes cap sync would list for the installed packages, sorted. */
export function syncedFromPackages(): string[] {
  return [...packagePlugins().keys()].sort();
}

const javaSource = (base: string, cls: string) => readFileSync(join(base, ...cls.split('.')) + '.java', 'utf8');
const simpleName = (cls: string) => cls.split('.').at(-1) ?? cls;

export interface Inventory {
  readonly builtIns: readonly string[];
  readonly ours: readonly string[];
  readonly synced: readonly string[];
  readonly effective: ReadonlyMap<string, string>;
}

/** The inventory from the sources: the installed Bridge, MainActivity, and the installed plugin packages. */
export function readInventory(): Inventory {
  const builtIns = builtInClasses(javaSource(CAPACITOR_JAVA, 'com.getcapacitor.Bridge'));
  const ours = ourClasses(javaSource(OUR_JAVA, ACTIVITY));
  const pkgs = packagePlugins();
  const synced = [...pkgs.keys()].sort();
  const entry = (cls: string, text: string) => ({ name: pluginName(text, simpleName(cls)), cls });
  const effective = effectivePlugins([
    ...builtIns.map(cls => entry(cls, javaSource(CAPACITOR_JAVA, cls))),
    ...ours.map(cls => entry(cls, javaSource(OUR_JAVA, cls))),
    ...synced.map(cls => entry(cls, pkgs.get(cls) ?? '')),
  ]);
  return { builtIns, ours, synced, effective };
}
