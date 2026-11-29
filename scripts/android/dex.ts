// Reading the app's own classes out of a built APK, for the APK check: the dex files are taken out of
// the APK (a zip) into the build folder, `dexdump -d` from the build tools prints every class with its
// code, and our classes (app.dailycommit.*) are cut out of that text one by one. The checks then read
// which types a class names, which plugins MainActivity registers, and DriveCore's strings.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { runSync } from './proc.ts';

/** Our classes' type descriptors start with this. */
export const OUR_PREFIX = 'Lapp/dailycommit/';

/** Each class of ours in a `dexdump -d` printout: its descriptor (`Lapp/dailycommit/X;`) and its text. */
export function ourDexClasses(dump: string, prefix: string = OUR_PREFIX): Map<string, string> {
  const out = new Map<string, string>();
  for (const block of dump.split(/^Class #\d+\s+-\s*$/m)) {
    const descriptor = /^\s*Class descriptor\s*:\s*'([^']+)'/m.exec(block)?.[1];
    if (descriptor?.startsWith(prefix)) out.set(descriptor, (out.get(descriptor) ?? '') + block);
  }
  return out;
}

/** The package of every class in a `dexdump` printout (`com/example/x`), sorted and each once. */
export function dexPackages(dump: string): string[] {
  const out = new Set<string>();
  for (const m of dump.matchAll(/^\s*Class descriptor\s*:\s*'L([^']+);'/gm)) {
    const at = (m[1] ?? '').lastIndexOf('/');
    out.add(at < 0 ? '' : (m[1] ?? '').slice(0, at));
  }
  return [...out].sort();
}

const dotted = (descriptor: string) => descriptor.replace(/^L/, '').replace(/;$/, '').replaceAll('/', '.');

/** The plugin classes a class registers through registerPlugin(X.class), in order (the class loaded just before each call). */
export function registeredPlugins(block: string): string[] {
  const out: string[] = [];
  let last: string | undefined;
  for (const line of block.split('\n')) {
    const cls = /const-class v\d+, (L[^;]+;)/.exec(line)?.[1];
    if (cls) last = cls;
    else if (/\.registerPlugin:\(Ljava\/lang\/Class;\)V/.test(line)) out.push(last ? dotted(last) : '?');
  }
  return out;
}

/** Every string constant a class's code loads, in order. */
export function constStrings(block: string): string[] {
  return [...block.matchAll(/const-string(?:\/jumbo)? v\d+, "(.*)" \/\/ string@[0-9a-f]+\s*$/gm)].map(m => m[1] ?? '');
}

/** The value of a static final String field, as the dex stores it. */
export function staticValue(block: string, field: string): string | undefined {
  const at = block.search(new RegExp(`^\\s*name\\s*:\\s*'${field}'\\s*$`, 'm'));
  if (at < 0) return undefined;
  return /^\s*value\s*:\s*"(.*)"\s*$/m.exec(block.slice(at).split(/^\s*#\d+\s*:/m)[0] ?? '')?.[1];
}

/** The dex files in an APK (a zip archive): classes.dex, classes2.dex, … by name. */
export function apkDexFiles(apk: Uint8Array): Map<string, Uint8Array> {
  const buf = Buffer.from(apk.buffer, apk.byteOffset, apk.byteLength);
  let end = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { end = i; break; }
  }
  if (end < 0) throw new Error('not a zip archive');
  const count = buf.readUInt16LE(end + 10);
  let at = buf.readUInt32LE(end + 16);
  const out = new Map<string, Uint8Array>();
  for (let k = 0; k < count; k++) {
    if (buf.readUInt32LE(at) !== 0x02014b50) throw new Error('a broken zip directory');
    const method = buf.readUInt16LE(at + 10);
    const size = buf.readUInt32LE(at + 20);
    const nameLength = buf.readUInt16LE(at + 28);
    const local = buf.readUInt32LE(at + 42);
    const name = buf.toString('utf8', at + 46, at + 46 + nameLength);
    at += 46 + nameLength + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
    if (!/^classes\d*\.dex$/.test(name)) continue;
    if (buf.readUInt32LE(local) !== 0x04034b50) throw new Error(`${name}: a broken zip entry`);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(start, start + size);
    if (method === 0) out.set(name, new Uint8Array(data));
    else if (method === 8) out.set(name, new Uint8Array(inflateRawSync(data)));
    else throw new Error(`${name}: zip method ${method}`);
  }
  return out;
}

/**
 * Our classes in a built APK: its dex files written into `dir` (a build output folder, overwritten each
 * run), printed by dexdump, and cut out. dexdump on Windows can't read inside the APK itself.
 */
export function dumpOurClasses(apk: string, dexdump: string, dir: string): Map<string, string> {
  return dumpDex(apk, dexdump, dir).ours;
}

/** Our classes (as dumpOurClasses) and the package of every class in the APK (dexPackages). */
export function dumpDex(apk: string, dexdump: string, dir: string): { readonly ours: Map<string, string>; readonly packages: string[] } {
  mkdirSync(dir, { recursive: true });
  const names: string[] = [];
  for (const [name, bytes] of apkDexFiles(readFileSync(apk))) {
    writeFileSync(join(dir, name), bytes);
    names.push(join(dir, name));
  }
  if (names.length === 0) throw new Error('no dex in the APK');
  const r = runSync(dexdump, ['-d', '-n', ...names], { encoding: 'utf8', windowsHide: true, maxBuffer: 1024 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`dexdump failed (exit ${r.status ?? 'none'})`);
  const dump = String(r.stdout ?? '');
  return { ours: ourDexClasses(dump), packages: dexPackages(dump) };
}
