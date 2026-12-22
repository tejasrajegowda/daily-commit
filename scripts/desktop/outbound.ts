// The PC app's network check (Task 7.4, Ruling T0-3): runs the built app on a Windows desktop of its own, with a
// folder of its own, and watches every connection of its whole process tree, the web engine's processes included, while
// an invented record is open, written in, locked and opened again (testPage.ts). The watcher is tried first, on a program
// that does reach out: one that can't see that proves nothing.
// node scripts/desktop/outbound.ts [seconds] [--sync-on | --prepare]
//   → sync off (default, 300 s): nothing beyond this PC, but for the web engine's own question to the PC's DNS server
//     over HTTPS, which nothing per app can turn off; it carries nothing from the app.
//   → --prepare, once, by a person, with a build made with --tests-client: the app opens on the screen with an invented
//     record in a folder that is kept (.local); sign in to the test account under Settings, then close the window.
//   → --sync-on, after that: the kept record opened, and Google's two hosts allowed as well, or the proxy Windows is set
//     to; there must be at least one call.
// The browser a sign-in opens is not a child of the app and is not counted. One line per problem, exit 1 if there is any.
import { lookup } from 'node:dns/promises';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { startChild } from '../android/proc.ts';
import { PASS, TestPage, checkEnv, freePort, sleep } from './testPage.ts';

export const APP_EXE = 'daily-commit-desktop.exe';
const ENGINE_EXE = 'msedgewebview2.exe';
const NETWORK_SERVICE = 'network.mojom.NetworkService';
/** The only hosts sync talks to (drive_sync). */
export const GOOGLE_HOSTS = ['www.googleapis.com', 'oauth2.googleapis.com'] as const;
const EXE = join('desktop', 'src-tauri', 'target', 'release', APP_EXE);
const WATCHER = join('scripts', 'desktop', 'watch-app.ps1');
/** A closed window ends the app when the page has locked; at this point the shell would have given up on the page. */
const CLOSE_MS = 10_000;
/** A connection can come and go in a longer one than this. */
const LONGEST_GAP_MS = 250;
const INTERVAL_MS = 20;
/** The record of --prepare and --sync-on: invented, and signed in to a test account. */
const KEPT_PROFILE = join('.local', 'desktop-sync-check');
/** An address that belongs to nobody (RFC 5737): what the watcher is tried with. */
const NOWHERE = '192.0.2.1';

export interface Finding {
  readonly kind: string;
  readonly process: string;
  /** the web engine's own word for what the process does; empty for a main process */
  readonly type: string;
  readonly remote: string;
  readonly port: number;
  readonly state: string;
  readonly firstSeenMs: number;
  readonly samples: number;
}

/** What scripts/desktop/watch-app.ps1 saw. */
export interface Report {
  readonly wantedMs: number;
  readonly watchedMs: number;
  readonly samples: number;
  readonly longestGapMs: number;
  /** `walls`: the shell's dead proxy and its WebRTC rule are on this process's command line */
  readonly processes: readonly { readonly exe: string; readonly type: string; readonly walls: boolean }[];
  readonly findings: readonly Finding[];
  /** the PC's DNS servers, and the servers Windows can ask over HTTPS */
  readonly dns: readonly string[];
  readonly doh: readonly string[];
  /** the proxy Windows is set to, as its settings write it; empty for none */
  readonly proxy: string;
  /** the window was really shown */
  readonly shown: boolean;
  /** the app ended before it was closed */
  readonly endedEarly: boolean;
  /** how long the app took to end once its window was closed; absent if it never did */
  readonly closedMs: number | undefined;
  readonly exitCode: number | undefined;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const allText = (o: Obj, keys: readonly string[]) => keys.every(k => typeof o[k] === 'string');
/** A list as PowerShell writes it: one alone may come without its brackets, and none as null. */
const listOf = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === null || v === undefined ? [] : [v]);

/** The watcher's answer (its last line), or undefined when it is not one. */
export function parseReport(output: string): Report | undefined {
  let o: unknown;
  try { o = JSON.parse(output.trim().split(/\r?\n/).pop() ?? ''); } catch { return undefined; }
  if (!isObj(o)) return undefined;
  const processes = listOf(o.processes), findings = listOf(o.findings), dns = listOf(o.dns), doh = listOf(o.doh);
  const good = ['wantedMs', 'watchedMs', 'samples', 'longestGapMs'].every(k => isNumber(o[k]))
    && typeof o.shown === 'boolean' && typeof o.endedEarly === 'boolean' && typeof o.proxy === 'string'
    && [o.closedMs, o.exitCode].every(v => v === null || v === undefined || isNumber(v))
    && processes.every(p => isObj(p) && allText(p, ['exe', 'type']) && typeof p.walls === 'boolean')
    && findings.every(f => isObj(f) && allText(f, ['kind', 'process', 'type', 'remote', 'state']) && ['port', 'firstSeenMs', 'samples'].every(k => isNumber(f[k])))
    && [...dns, ...doh].every(a => typeof a === 'string');
  if (!good) return undefined;
  return { ...o, processes, findings, dns, doh, closedMs: o.closedMs ?? undefined, exitCode: o.exitCode ?? undefined } as unknown as Report;
}

/** One way of writing an address, without its interface; undefined for what is no address. */
export function plainAddress(text: string): string | undefined {
  const a = text.trim().replace(/%.*$/, '');
  const kind = isIP(a);
  if (kind === 6) return new URL(`http://[${a}]/`).hostname.slice(1, -1);
  return kind === 4 ? a : undefined;
}

const among = (address: string, list: readonly string[]): boolean => {
  const a = plainAddress(address);
  return a !== undefined && list.some(l => plainAddress(l) === a);
};

/** The web engine asking the PC's own DNS server over HTTPS (T0-3). */
const isEngineCheck = (f: Finding, r: Report): boolean =>
  /^tcp[46]$/.test(f.kind) && f.port === 443 && f.process === ENGINE_EXE && f.type === NETWORK_SERVICE && among(f.remote, r.dns) && among(f.remote, r.doh);

/** Windows' own proxy for HTTPS, from its settings: "host:port", or "http=host:port;https=host:port". */
export function httpsProxy(setting: string): { readonly host: string; readonly port: number } | undefined {
  const parts = setting.split(';').map(s => s.trim()).filter(Boolean);
  const one = parts.find(p => /^https=/i.test(p))?.slice('https='.length) ?? parts.find(p => !p.includes('='));
  const m = /^(?:https?:\/\/)?(\[[^\]]+\]|[^:/]+):(\d+)\/?$/.exec(one ?? '');
  return m ? { host: m[1]!.replace(/^\[|\]$/g, ''), port: Number(m[2]) } : undefined;
}

/** Where the app may go with sync on: the addresses of Google's two hosts, and the proxy's when Windows has one. */
export interface SyncOn { readonly google: readonly string[]; readonly proxy?: { readonly addresses: readonly string[]; readonly port: number } | undefined }

/** Every reason the watch is no proof. `sync` is given only when sync was on. */
export function judge(r: Report, sync?: SyncOn): string[] {
  const problems: string[] = [];
  const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
  if (r.watchedMs < r.wantedMs) problems.push(`watched ${seconds(r.watchedMs)} of ${seconds(r.wantedMs)}`);
  if (r.samples < r.wantedMs / 100) problems.push(`only ${r.samples} looks in ${seconds(r.wantedMs)}: too few to see a short connection`);
  if (r.longestGapMs > LONGEST_GAP_MS) problems.push(`not proven: nobody looked for ${r.longestGapMs} ms, and a connection may have come and gone (run it again when the PC is less busy)`);
  if (!r.processes.some(p => p.exe === APP_EXE)) problems.push(`${APP_EXE} was never seen`);
  if (!r.processes.some(p => p.exe === ENGINE_EXE && p.type === NETWORK_SERVICE)) problems.push('the web engine\'s network service was never seen: the page did not run');
  if (r.processes.some(p => p.exe === ENGINE_EXE && p.type === '' && !p.walls)) problems.push('the web engine runs without the shell\'s dead proxy or its WebRTC rule');
  if (!r.shown) problems.push('the window was never shown');
  if (r.endedEarly) problems.push('the app ended by itself');
  else if (r.closedMs === undefined || r.closedMs >= CLOSE_MS) problems.push('the app did not close in time: the page never said it had locked');
  if (r.exitCode !== undefined && r.exitCode !== 0) problems.push(`exit code ${r.exitCode}`);
  let calls = 0;
  for (const f of r.findings) {
    if (isEngineCheck(f, r)) continue;
    const allowed = sync !== undefined && /^tcp[46]$/.test(f.kind) && f.process === APP_EXE
      && ((f.port === 443 && among(f.remote, sync.google)) || (f.port === sync.proxy?.port && among(f.remote, sync.proxy.addresses)));
    if (allowed) { calls += 1; continue; }
    problems.push(`${f.kind} to ${f.remote}:${f.port} from ${f.process}${f.type ? ` (${f.type})` : ''}, first seen after ${seconds(f.firstSeenMs)}`);
  }
  if (sync && calls === 0) problems.push('sync was said to be on, and there was no call to Google: nothing was proven');
  return problems;
}

/** What was seen, in counts; the PC's own DNS server is not named. */
export function summary(r: Report): string[] {
  const checks = r.findings.filter(f => isEngineCheck(f, r)).length;
  return [
    `watched ${(r.watchedMs / 1000).toFixed(0)} s in ${r.samples} looks (longest gap ${r.longestGapMs} ms), ${r.processes.length} processes; closed in ${r.closedMs ?? '?'} ms, exit code ${r.exitCode ?? '?'}`,
    `connections beyond this PC: ${r.findings.length - checks}; the web engine asking its own DNS server over HTTPS: ${checks}`,
  ];
}

export function watcherArgs(o: { readonly exe: string; readonly seconds: number }): string[] {
  return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', WATCHER, '-Exe', o.exe, '-DurationSec', String(o.seconds), '-IntervalMs', String(INTERVAL_MS)];
}

/** Runs the watcher on a program, the built app unless said otherwise, in a folder of its own: never the real one. */
export async function watchApp(seconds: number, env: Record<string, string | undefined> = process.env, more: readonly string[] = [], exe: string = EXE): Promise<{ readonly code: number; readonly text: string }> {
  const profile = join(tmpdir(), 'dc-desktop-watch', String(Date.now()));
  mkdirSync(profile, { recursive: true });
  const child = startChild('powershell.exe', [...watcherArgs({ exe: resolve(exe), seconds }), ...more], { env: { WEBVIEW2_USER_DATA_FOLDER: profile, ...env }, windowsHide: true });
  let text = '';
  child.stdout?.on('data', (b: Buffer) => { text += b.toString('utf8'); });
  child.stderr?.on('data', (b: Buffer) => { process.stderr.write(b); });
  const code = await new Promise<number>(done => { child.on('close', c => done(c ?? 1)); child.on('error', () => done(1)); });
  return { code, text };
}

/** What a watcher that works says of a program that sends one UDP packet and asks for one TCP connection, both to nowhere. */
export function blindSpots(r: Report | undefined): string[] {
  const saw = (kind: string, f: (f: Finding) => boolean) => r?.findings.some(x => x.kind === kind && f(x)) ?? false;
  return [
    ...(saw('udp4-bound', f => f.remote === '0.0.0.0') ? [] : ['the watcher does not see a program that sends over UDP']),
    ...(saw('tcp4', f => f.remote === NOWHERE && f.port === 443) ? [] : ['the watcher does not see a program that asks for a TCP connection']),
  ];
}

/** Tries the watcher on Node itself, which sends to an address that belongs to nobody and ends after a second. */
async function tryWatcher(): Promise<string[]> {
  const dir = join(tmpdir(), 'dc-desktop-watch');
  mkdirSync(dir, { recursive: true });
  const script = join(dir, 'reach-out.cjs');
  writeFileSync(script, `require('node:dgram').createSocket('udp4').send('x', 9, '${NOWHERE}');
require('node:net').connect(443, '${NOWHERE}').on('error', () => {});
setTimeout(() => process.exit(0), 1000);
`);
  const { code, text } = await watchApp(10, { ...process.env, NODE_OPTIONS: `--require=${script.split('\\').join('/')}` }, ['-UntilExit'], process.execPath);
  return blindSpots(code === 0 ? parseReport(text) : undefined);
}

/**
 * What a person does with the app, over and over until told to stop: the record opened (made first, unless it is kept),
 * every screen, a line in the diary, and the app left and come back to. Answers how often the record was open.
 */
async function useApp(page: TestPage, kept: boolean, done: () => boolean): Promise<number> {
  if (!(await page.reach()) || !(await page.blockHello())) return 0;
  let opened = (kept ? await page.becomes('lock') && await page.unlock() : await page.makeRecord()) ? 1 : 0;
  while (opened > 0 && !done()) {
    for (const screen of await page.screens()) { await page.go(screen); await sleep(400); }
    await page.write('CANARY-TEST ');
    await sleep(kept ? 15_000 : 2_000);                  // with sync on, time for a sync
    await page.say('dc-leave');
    await sleep(1_000);
    await page.say('dc-resume');
    if (!(await page.becomes('lock')) || !(await page.unlock())) return 0;
    opened += 1;
  }
  return opened;
}

/** The addresses of Google's two hosts, asked of Windows again and again as the app would, until told to stop. */
function googleAddresses(): { readonly seen: ReadonlySet<string>; stop(): void } {
  const seen = new Set<string>();
  const ask = () => { for (const host of GOOGLE_HOSTS) void lookup(host, { all: true }).then(all => { for (const a of all) seen.add(a.address); }, () => {}); };
  ask();
  const timer = setInterval(ask, 5_000);
  return { seen, stop: () => clearInterval(timer) };
}

/** The app on the screen in use, with the kept folder: for the one step only a person can do. */
async function prepare(): Promise<number> {
  const profile = resolve(KEPT_PROFILE), port = await freePort(), fresh = !existsSync(profile);
  mkdirSync(profile, { recursive: true });
  const child = startChild(resolve(EXE), [], { env: { ...process.env, ...checkEnv(profile, port) }, stdio: 'ignore' });
  const ended = new Promise<number>(done => { child.on('close', c => done(c ?? 1)); child.on('error', () => done(1)); });
  const page = new TestPage(port);
  if (await page.reach() && await page.blockHello()) {
    if (fresh && !(await page.makeRecord())) console.log('  problem: the invented record could not be made');
    console.log(`sign in to the test account under Settings, wait until it has synced, then close the window. The passphrase is: ${PASS}`);
  }
  page.close();
  return await ended;
}

async function main(args: readonly string[]): Promise<number> {
  const seconds = Number(args.find(a => /^\d+$/.test(a)) ?? 300), syncOn = args.includes('--sync-on');
  if (!existsSync(EXE)) { console.log('missing: the built app (node scripts/desktop/build.ts release)'); return 1; }
  if (args.includes('--prepare')) return await prepare();
  if (syncOn && !existsSync(KEPT_PROFILE)) { console.log('missing: the signed-in test record (node scripts/desktop/outbound.ts --prepare)'); return 1; }
  const blind = await tryWatcher();
  if (blind.length) { for (const b of blind) console.log(`  problem: ${b}`); return 1; }

  const google = syncOn ? googleAddresses() : undefined;
  const port = await freePort(), page = new TestPage(port), stopUsing = Date.now() + Math.max(5, seconds - 25) * 1000;
  const profile = syncOn ? resolve(KEPT_PROFILE) : join(tmpdir(), 'dc-desktop-watch', String(Date.now()));
  mkdirSync(profile, { recursive: true });
  const using = useApp(page, syncOn, () => Date.now() > stopUsing).catch(() => 0);
  const { code, text } = await watchApp(seconds, { ...process.env, ...checkEnv(profile, port) });
  const opened = await Promise.race([using, sleep(1_000).then(() => 0)]);
  page.close();
  google?.stop();
  const report = code === 0 ? parseReport(text) : undefined;
  if (!report) { console.log(`outbound: the watcher gave no report (exit ${code})`); return 1; }
  for (const line of summary(report)) console.log(`outbound: ${line}`);
  console.log(`outbound: an invented record was opened ${opened} times`);
  const way = httpsProxy(report.proxy);
  const proxy = way && { addresses: await lookup(way.host, { all: true }).then(all => all.map(a => a.address), () => []), port: way.port };
  const problems = [...(opened === 0 ? ['no record was open: nothing was proven of the app in use'] : []), ...judge(report, google && { google: [...google.seen], proxy })];
  for (const p of problems) console.log(`  problem: ${p}`);
  console.log(problems.length ? `outbound: ${problems.length} problem(s)` : 'outbound: clean');
  return problems.length ? 1 : 0;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
