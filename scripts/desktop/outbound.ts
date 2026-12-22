// The PC app's network check (Task 7.4, Ruling T0-3): runs the built app on a Windows desktop of its own, with a
// throwaway web profile, and watches every connection of its whole process tree, the web engine's processes included.
// node scripts/desktop/outbound.ts [seconds] [--sync-on]
//   → sync off (default, 300 s): nothing beyond this PC, but for the web engine's own question to the PC's DNS server
//     over HTTPS, which nothing per app can turn off; it carries nothing from the app.
//   → --sync-on, with a test account signed in through the tests project: Google's two hosts as well, and at least one
//     call to them.
// The browser a sign-in opens is not a child of the app and is not counted. One line per problem, exit 1 if there is any.
import { lookup } from 'node:dns/promises';
import { existsSync, mkdirSync } from 'node:fs';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { startChild } from '../android/proc.ts';

export const APP_EXE = 'daily-commit-desktop.exe';
const ENGINE_EXE = 'msedgewebview2.exe';
const NETWORK_SERVICE = 'network.mojom.NetworkService';
/** The only hosts sync talks to (drive_sync). */
export const GOOGLE_HOSTS = ['www.googleapis.com', 'oauth2.googleapis.com'] as const;
const EXE = join('desktop', 'src-tauri', 'target', 'release', APP_EXE);
const WATCHER = join('scripts', 'desktop', 'watch-app.ps1');
/** A closed window ends the app when the page has locked; at this point the shell would have given up on the page. */
const CLOSE_MS = 10_000;
const LONGEST_GAP_MS = 1_000;
const INTERVAL_MS = 20;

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
  readonly processes: readonly { readonly exe: string; readonly type: string }[];
  readonly findings: readonly Finding[];
  /** the PC's DNS servers, and the servers Windows can ask over HTTPS */
  readonly dns: readonly string[];
  readonly doh: readonly string[];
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
    && typeof o.shown === 'boolean' && typeof o.endedEarly === 'boolean'
    && [o.closedMs, o.exitCode].every(v => v === null || v === undefined || isNumber(v))
    && processes.every(p => isObj(p) && allText(p, ['exe', 'type']))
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

/** Every reason the watch is no proof. `google`: the addresses of Google's two hosts, given only when sync was on. */
export function judge(r: Report, google?: readonly string[]): string[] {
  const problems: string[] = [];
  const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
  if (r.watchedMs < r.wantedMs) problems.push(`watched ${seconds(r.watchedMs)} of ${seconds(r.wantedMs)}`);
  if (r.samples < r.wantedMs / 100) problems.push(`only ${r.samples} looks in ${seconds(r.wantedMs)}: too few to see a short connection`);
  if (r.longestGapMs > LONGEST_GAP_MS) problems.push(`a gap of ${seconds(r.longestGapMs)} with nobody looking`);
  if (!r.processes.some(p => p.exe === APP_EXE)) problems.push(`${APP_EXE} was never seen`);
  if (!r.processes.some(p => p.exe === ENGINE_EXE && p.type === NETWORK_SERVICE)) problems.push('the web engine\'s network service was never seen: the page did not run');
  if (!r.shown) problems.push('the window was never shown');
  if (r.endedEarly) problems.push('the app ended by itself');
  else if (r.closedMs === undefined || r.closedMs >= CLOSE_MS) problems.push('the app did not close in time: the page never said it had locked');
  if (r.exitCode !== undefined && r.exitCode !== 0) problems.push(`exit code ${r.exitCode}`);
  let calls = 0;
  for (const f of r.findings) {
    if (isEngineCheck(f, r)) continue;
    if (google && /^tcp[46]$/.test(f.kind) && f.port === 443 && f.process === APP_EXE && among(f.remote, google)) { calls += 1; continue; }
    problems.push(`${f.kind} to ${f.remote}:${f.port} from ${f.process}${f.type ? ` (${f.type})` : ''}, first seen after ${seconds(f.firstSeenMs)}`);
  }
  if (google && calls === 0) problems.push('sync was said to be on, and there was no call to Google: nothing was proven');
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

/** Runs the watcher on the built app; the app's web profile goes to a throwaway folder, never the real one. */
export async function watchApp(seconds: number, env: Record<string, string | undefined> = process.env, more: readonly string[] = []): Promise<{ readonly code: number; readonly text: string }> {
  const profile = join(tmpdir(), 'dc-desktop-watch', String(Date.now()));
  mkdirSync(profile, { recursive: true });
  const child = startChild('powershell.exe', [...watcherArgs({ exe: resolve(EXE), seconds }), ...more], { env: { ...env, WEBVIEW2_USER_DATA_FOLDER: profile }, windowsHide: true });
  let text = '';
  child.stdout?.on('data', (b: Buffer) => { text += b.toString('utf8'); });
  child.stderr?.on('data', (b: Buffer) => { process.stderr.write(b); });
  const code = await new Promise<number>(done => { child.on('close', c => done(c ?? 1)); child.on('error', () => done(1)); });
  return { code, text };
}

/** The addresses of Google's two hosts, asked of Windows again and again as the app would, until told to stop. */
function googleAddresses(): { readonly seen: ReadonlySet<string>; stop(): void } {
  const seen = new Set<string>();
  const ask = () => { for (const host of GOOGLE_HOSTS) void lookup(host, { all: true }).then(all => { for (const a of all) seen.add(a.address); }, () => {}); };
  ask();
  const timer = setInterval(ask, 5_000);
  return { seen, stop: () => clearInterval(timer) };
}

async function main(args: readonly string[]): Promise<number> {
  const seconds = Number(args.find(a => /^\d+$/.test(a)) ?? 300);
  if (!existsSync(EXE)) { console.log('missing: the built app (node scripts/desktop/build.ts release)'); return 1; }
  const google = args.includes('--sync-on') ? googleAddresses() : undefined;
  const { code, text } = await watchApp(seconds);
  google?.stop();
  const report = code === 0 ? parseReport(text) : undefined;
  if (!report) { console.log(`outbound: the watcher gave no report (exit ${code})`); return 1; }
  for (const line of summary(report)) console.log(`outbound: ${line}`);
  const problems = judge(report, google && [...google.seen]);
  for (const p of problems) console.log(`  problem: ${p}`);
  console.log(problems.length ? `outbound: ${problems.length} problem(s)` : 'outbound: clean');
  return problems.length ? 1 : 0;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
