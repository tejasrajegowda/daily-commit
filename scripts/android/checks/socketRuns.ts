// Task 4.4: proof on the test emulator of who opens a connection. Three runs of the tests app, each with
// the socket sampler (sockets.ts) going from before the app starts until after it has gone quiet:
//   a. sync off: the full smoke (smoke.ts's steps) and the page's own fetch: no socket of the app at all;
//   b. sync on, DriveSync dry (a Drive held in memory): every DriveSync call, then the fetch: still none,
//      so nothing but DriveSync could open one;
//   c. sync on, live, the tests project's grant: every DriveSync call against Google, then the fetch:
//      each socket TCP 443 to an address www.googleapis.com resolved to on the emulator during the run.
// The page is driven through the web view's devtools socket, which only a userdebug Android image serves
// (checks/a.ts, A5). Files made in Drive hold invented text and are deleted before the run ends; what
// Google says about the account never leaves the page. Printed: counts, steps, addresses, ports.
// Review R4: every run also tries the page's other ways out (a frame's peer-connection constructors and a
// peer connection, a service worker, a worker, a WebSocket), each of which must be closed, and counts the
// app's packets in the kernel (sockets.ts), which see what the 500 ms snapshots can miss.
import { existsSync, mkdirSync, appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { freemem } from 'node:os';
import { join } from 'node:path';
import { TESTS_APK } from '../apk-check.ts';
import { APP_ID, TESTS_ID, startCommand } from '../appId.ts';
import { adbOnTestPhone, pause } from '../drive.ts';
import { startEmulator, stopEmulator } from '../emulator.ts';
import { GB } from '../memory.ts';
import { installSignedRelease, smokeSteps } from '../smoke.ts';
import {
  COUNTER_CONTROL, PROXY_SETTINGS, SAMPLER_SCRIPT, counterAdd, counterRead, counterStart, counterStop, judgeCounters, judgeSockets, parseCounters, parseSamples,
  proxyAddresses, proxyFrom, resolveCommand, resolvedFrom, startSampler, stopSampler, uidOf, type Expect, type Proxied, type Verdict,
} from './sockets.ts';
import { relayVerdict, RELAY_PORT, startRelay, type Relay, type RelayMode } from './proxyRelay.ts';

export type FlowMode = 'off' | 'dry' | 'live';

export interface FlowResult {
  readonly ok: boolean;
  /** "failed <error name>" or "answered <status>". */
  readonly fetch: string;
  readonly authorize: string;
  readonly steps: readonly string[];
  readonly problem: string;
  /** The page's other ways out and how each answered (WAYS_CLOSED is every one closed). */
  readonly ways: Readonly<Record<string, string>>;
}

/**
 * How each of the page's other ways out answers with every wall up: no peer-connection constructor in the page,
 * nor in a frame it makes by any way tried (appendChild, read through the owner and the window's frame list, at
 * once and once settled; innerHTML; insertAdjacentHTML; a frame with a src; a frame inside a frame; one in a
 * shadow root; a srcdoc frame once loaded), so no peer connection; a service worker and a worker from the app's own script refused by the policy; a WebSocket
 * outside the app refused or failed. `peer` is a real attempt (a data channel and an offer to a STUN host
 * outside Google) with whatever constructor was found, so the counters see it if it gets out.
 */
export const WAYS_CLOSED: Readonly<Record<string, string | RegExp>> = {
  top: 'undefined/undefined/undefined',
  frame: 'undefined/undefined/undefined',
  frameIndexed: 'undefined',
  frameLater: 'undefined',
  frameHtml: 'undefined',
  frameAdjacent: 'undefined',
  frameSrc: 'undefined',
  frameNested: 'undefined',
  frameShadow: 'undefined',
  frameSrcdoc: 'undefined',
  peer: 'absent',
  serviceWorker: /^refused /,
  worker: /^refused /,
  socket: /^(?:refused .+|failed)$/,
};

/** The probe of the page's other ways out, as page script; it fills `out.ways` and never throws. */
function waysProbe(): string {
  return `
  const ways = {};
  out.ways = ways;
  const g = globalThis;
  const kinds = w => w ? [typeof w.RTCPeerConnection, typeof w.webkitRTCPeerConnection, typeof w.RTCDataChannel].join('/') : 'no window';
  const look = w => w ? typeof w.RTCPeerConnection : 'no window';
  const last = () => (g.length > 0 ? g[g.length - 1] : undefined);
  const wait = ms => new Promise(r => setTimeout(r, ms));
  ways.top = kinds(g);
  const script = (Array.from(document.scripts || []).map(s => s.src).find(Boolean)) || '/';
  const frameEls = [];
  const found = [g];
  const tryWay = (name, f) => { try { const w = f(); found.push(w); ways[name] = look(w); } catch (e) { ways[name] = 'threw ' + ((e && e.name) || 'error'); } };
  try {
    const f = document.createElement('iframe');
    document.body.appendChild(f);
    frameEls.push(f);
    const w = f.contentWindow;
    found.push(w);
    ways.frame = kinds(w);
    tryWay('frameIndexed', () => last());
    tryWay('frameNested', () => { const inner = w.document.createElement('iframe'); w.document.body.appendChild(inner); return w.length > 0 ? w[w.length - 1] : undefined; });
    tryWay('frameHtml', () => { const d = document.createElement('div'); document.body.appendChild(d); frameEls.push(d); d.innerHTML = '<iframe></iframe>'; return last(); });
    tryWay('frameAdjacent', () => { document.body.insertAdjacentHTML('beforeend', '<iframe></iframe>'); frameEls.push(document.body.lastElementChild); return last(); });
    tryWay('frameSrc', () => { const s2 = document.createElement('iframe'); s2.src = '/'; document.body.appendChild(s2); frameEls.push(s2); return last(); });
    tryWay('frameShadow', () => { const host = document.createElement('div'); document.body.appendChild(host); frameEls.push(host); const root = host.attachShadow({ mode: 'open' }); const s3 = document.createElement('iframe'); root.appendChild(s3); return s3.contentWindow; });
    const sd = document.createElement('iframe');
    sd.srcdoc = '<p>x</p>';
    document.body.appendChild(sd);
    frameEls.push(sd);
    const sdAt = g.length - 1;
    await wait(500);
    tryWay('frameSrcdoc', () => g[sdAt]);
    await wait(300);
    ways.frameLater = look(f.contentWindow);
    found.push(f.contentWindow);
    const Peer = found.map(x => { try { return x && x.RTCPeerConnection; } catch (e) { return undefined; } }).find(c => typeof c === 'function');
    if (Peer === undefined) ways.peer = 'absent';
    else {
      try {
        const pc = new Peer({ iceServers: [{ urls: 'stun:example.com:3478' }] });
        pc.createDataChannel('x');
        await pc.setLocalDescription(await pc.createOffer());
        await wait(3000);
        pc.close();
        ways.peer = 'made';
      } catch (e) {
        ways.peer = 'failed ' + ((e && e.name) || 'error');
      }
    }
  } catch (e) {
    ways.frame = ways.frame || ('threw ' + ((e && e.name) || 'error'));
  } finally {
    for (const el of frameEls) { try { el && el.remove(); } catch (e) { /* gone */ } }
  }
  try {
    await navigator.serviceWorker.register(script, { type: 'module' });
    ways.serviceWorker = 'registered';
  } catch (e) {
    ways.serviceWorker = 'refused ' + ((e && e.name) || 'error');
  }
  try {
    const worker = new Worker(script, { type: 'module' });
    worker.terminate();
    ways.worker = 'started';
  } catch (e) {
    ways.worker = 'refused ' + ((e && e.name) || 'error');
  }
  ways.socket = await new Promise(resolve => {
    try {
      const ws = new WebSocket('wss://example.com/');
      ws.onopen = () => { try { ws.close(); } catch (e) { /* gone */ } resolve('opened'); };
      ws.onerror = () => resolve('failed');
      setTimeout(() => { try { ws.close(); } catch (e) { /* gone */ } resolve('no answer'); }, 5000);
    } catch (e) {
      resolve('refused ' + ((e && e.name) || 'error'));
    }
  });`;
}

const SCOPE = 'https://www.googleapis.com/auth/drive.appdata';

/**
 * What the page runs (one expression, awaited by devtools): its own fetch of https://example.com, and for
 * dry and live every DriveSync call once over through Capacitor's bridge: the dry switch, authorize without
 * a screen, two ids, two creates and a retried one, an update, a read, a listing, the removes (one twice),
 * a listing again, forget. Files it made are removed whatever happens. It returns only the steps and kinds.
 * A kept account (live only) is named in authorize, as the app's adapter names the one Google gave before.
 */
export function pageFlow(mode: FlowMode, runId: string, account?: string): string {
  if (!/^[A-Za-z0-9]{1,40}$/.test(runId)) throw new Error('run id');
  const named = account === undefined ? '' : `, account: ${JSON.stringify(account)}`;
  return `(async () => {
  const mode = ${JSON.stringify(mode)};
  const out = { ok: false, fetch: '', authorize: '', steps: [], problem: '', ways: {} };
  ${waysProbe()}
  try {
    const r = await fetch('https://example.com/', { cache: 'no-store' });
    out.fetch = 'answered ' + r.status;
  } catch (e) {
    out.fetch = 'failed ' + ((e && e.name) || 'error');
  }
  if (mode === 'off') { out.ok = true; return out; }
  const P = (m, o) => Capacitor.nativePromise('DriveSync', m, o || {});
  const enc = s => btoa(s).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
  const dec = s => atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));
  const step = (name, good) => { if (!good) throw new Error('step ' + name); out.steps.push(name); };
  const made = [];
  try {
    await P('dry', { on: mode === 'dry' });
    step('dry', true);
    const a = await P('authorize', { interactive: false, scopes: [${JSON.stringify(SCOPE)}]${named} });
    out.authorize = String((a && a.kind) || 'nothing');
    if (out.authorize !== 'ready') return out;
    out.steps.push('authorize');
    const ids = (await P('generateIds', { count: 2 })).ids;
    step('generateIds', Array.isArray(ids) && ids.length === 2);
    const name = i => 'dc1.sockets-check.${runId}.' + i;
    for (let i = 0; i < 2; i++) {
      made.push(ids[i]);
      step('create', (await P('create', { id: ids[i], name: name(i), bytes: enc('CANARY-TEST socket check ' + i) })).result === 'created');
    }
    step('create again', (await P('create', { id: ids[0], name: name(0), bytes: enc('CANARY-TEST socket check 0') })).result === 'exists');
    await P('update', { id: ids[0], bytes: enc('CANARY-TEST socket check, updated') });
    step('update', true);
    step('read', dec((await P('read', { id: ids[0] })).bytes) === 'CANARY-TEST socket check, updated');
    const listed = (await P('list')).files.map(f => f.id);
    step('list', ids.every(id => listed.includes(id)));
    for (const id of ids) await P('remove', { id });
    await P('remove', { id: ids[0] });
    step('remove', true);
    const after = (await P('list')).files.map(f => f.id);
    step('list after', ids.every(id => !after.includes(id)));
    made.length = 0;
    await P('forget');
    step('forget', true);
    out.ok = true;
  } catch (e) {
    out.problem = e && e.code ? 'rejected ' + e.code : 'threw ' + ((e && e.message) || 'error');
  } finally {
    for (const id of made) { try { await P('remove', { id }); } catch (e) { /* the run reports it */ } }
  }
  return out;
})()`;
}

/**
 * The owner's one consent step, started in the page and not awaited: dry off, then authorize with Google's
 * screen allowed. The call can wait minutes on that screen, across the app going to the background, so no
 * devtools connection is held over it; the page keeps where it stands in a mark the script reads with
 * consentPoll over fresh connections. Answers 'started', or 'busy' when one is already asking. The mark also
 * counts the shell's leave events: the hand-off must not lock the app.
 */
export function consentStart(): string {
  return `(() => {
  const g = globalThis;
  if (g.__dcConsent && g.__dcConsent.state === 'asking') return 'busy';
  const t0 = performance.now();
  const mark = { state: 'asking', kind: null, account: null, leftAfter: [] };
  g.__dcConsent = mark;
  try { Capacitor.addListener('Shell', 'leave', () => { mark.leftAfter.push(Math.floor((performance.now() - t0) / 1000)); }); } catch (e) { /* timed only where it can be */ }
  const P = (m, o) => Capacitor.nativePromise('DriveSync', m, o || {});
  (async () => {
    try {
      await P('dry', { on: false });
      const a = await P('authorize', { interactive: true, scopes: [${JSON.stringify(SCOPE)}] });
      mark.kind = String((a && a.kind) || 'nothing');
      mark.account = mark.kind === 'ready' && typeof a.account === 'string' ? a.account : null;
    } catch (e) {
      mark.kind = e && e.code ? 'rejected ' + e.code : 'threw';
    }
    mark.state = 'done';
  })();
  return 'started';
})()`;
}

/** Reads the consent mark: a plain copy, or null in a page that has none (reloaded, or a new one). */
export function consentPoll(): string {
  return `(() => {
  const m = globalThis.__dcConsent;
  return m ? { state: m.state, kind: m.kind, account: m.account, leftAfter: m.leftAfter.slice() } : null;
})()`;
}

export interface ConsentMark {
  readonly state: 'asking' | 'done';
  readonly kind: string | null;
  readonly account: string | null;
  /** Whole seconds after the call started at which the shell sent a leave (the app locked). */
  readonly leftAfter: readonly number[];
}

/** One look at the emulator: the page's devtools target and mark (both undefined when it can't be reached). */
export interface ConsentTick {
  readonly target: string | undefined;
  readonly marker: ConsentMark | null | undefined;
  readonly googleOnTop: boolean;
}

export type ConsentAction =
  | { readonly action: 'wait' }
  | { readonly action: 'announce' }
  | { readonly action: 'restart'; readonly why: string }
  | { readonly action: 'done'; readonly kind: string; readonly account: string | null; readonly leftAfter: readonly number[] }
  | { readonly action: 'fail'; readonly why: string }
  /** Google's screen was up and the owner did not answer it in the time given: the owner's step is still to do. */
  | { readonly action: 'timeout'; readonly why: string };

/** How a consent step ends. */
export type ConsentEnd = Extract<ConsentAction, { action: 'done' | 'fail' | 'timeout' }>;

/** The top resumed activity's component, from `dumpsys activity activities` (logged when the screen is announced). */
export function topActivity(dumpsys: string): string | undefined {
  return /topResumedActivity=ActivityRecord\{\S+ u\d+ ([^\s}]+)/.exec(dumpsys)?.[1];
}

/** Whether Google Play services' activity (the consent screen) is the top resumed one, from `dumpsys activity activities`. */
export function googleOnTop(dumpsys: string): boolean {
  return /topResumedActivity=ActivityRecord\{\S+ u\d+ com\.google\.android\.gms\//.test(dumpsys);
}

/** The app's own limit on a hand-off (LockWatch.HAND_OFF_LIMIT_MS): past it the app locks by design. */
export const HAND_OFF_LIMIT_S = 300;

/**
 * The leaves that came before the hand-off limit. The hand-off begins after the call starts, so a leave from
 * the limit's timer always comes at HAND_OFF_LIMIT_S or later; anything earlier is the hand-off locking the app.
 */
export function earlyLeaves(leftAfter: readonly number[]): number[] {
  return leftAfter.filter(s => s < HAND_OFF_LIMIT_S);
}

export const CONSENT_SCREEN_MS = 60_000;
/** How long the owner has on Google's screen, unless the step is given less (--owner-wait). */
export const CONSENT_OWNER_MS = 300_000;
export const CONSENT_UNREACHABLE_MS = 15_000;

/** The owner's one command for the consent step: every check that finds no grant names it. */
export const CONSENT_COMMAND = 'DC_TESTS_BUILD=1 node scripts/android/checks/run.ts sockets --consent';

/** A wait in words: whole minutes as minutes, anything else in seconds. */
function waitWords(ms: number): string {
  if (ms % 60_000 === 0) return `${ms / 60_000} minute${ms === 60_000 ? '' : 's'}`;
  return `${ms / 1000} s`;
}
/**
 * What the consent step does next, one look at a time. The step started on the page `startedOn` at `startedAt`.
 * A page that is replaced (a new target) or reloaded (no mark) before Google's screen came up is started again,
 * `restartsLeft` times at most: right after boot Android can still be applying its overlays, and that
 * configuration change recreates the activity and its web view. Once the owner has been told the screen is up,
 * a restart would lose their answer, so it fails with the reason instead. The owner has `ownerMs` on Google's screen;
 * past it the step ends as a timeout (the owner's step still to do), not as a failure.
 */
export function consentWatch(startedOn: string, startedAt: number, restartsLeft = 2, ownerMs = CONSENT_OWNER_MS) {
  let announcedAt: number | undefined;
  let unreachableSince: number | undefined;
  // the last mark read: a page that restarts takes its leaves with it, so they are judged from here (R4)
  let lastLeaves: readonly number[] = [];
  return {
    next(t: ConsentTick, now: number): ConsentAction {
      if (t.target === undefined || t.marker === undefined) {
        unreachableSince ??= now;
        return now - unreachableSince > CONSENT_UNREACHABLE_MS
          ? { action: 'fail', why: `the app's page could not be reached for ${CONSENT_UNREACHABLE_MS / 1000} s` }
          : { action: 'wait' };
      }
      unreachableSince = undefined;
      if (t.target !== startedOn || t.marker === null) {
        const early = earlyLeaves(lastLeaves);
        if (early.length > 0) return { action: 'fail', why: `the app left (locked) during the hand-off, ${early.join(', ')} s after it asked, and then its page restarted` };
        if (announcedAt !== undefined) return { action: 'fail', why: 'the app\'s page restarted while Google\'s screen was up; run the consent step again' };
        if (restartsLeft <= 0) return { action: 'fail', why: 'the app\'s page kept restarting before Google\'s screen came up' };
        return { action: 'restart', why: t.target !== startedOn ? 'the app\'s page was replaced' : 'the app\'s page reloaded' };
      }
      const m = t.marker;
      lastLeaves = m.leftAfter;
      if (m.state === 'done') return { action: 'done', kind: m.kind ?? 'nothing', account: m.account, leftAfter: m.leftAfter };
      if (announcedAt === undefined) {
        if (t.googleOnTop) {
          announcedAt = now;
          return { action: 'announce' };
        }
        return now - startedAt > CONSENT_SCREEN_MS
          ? { action: 'fail', why: `Google's screen did not come up within ${CONSENT_SCREEN_MS / 1000} s` }
          : { action: 'wait' };
      }
      return now - announcedAt > ownerMs ? { action: 'timeout', why: `no answer on Google's screen within ${waitWords(ownerMs)}` } : { action: 'wait' };
    },
  };
}

/** Where the consent step keeps the account Google gave (ignored; read only by run c, never printed). */
export const ACCOUNT_FILE = join('.local', 'android', 'sockets-account.json');

/** The kept account, or undefined when there is none or the file isn't exactly { account: string }. */
export function keptAccount(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  try {
    const v = JSON.parse(text) as unknown;
    if (typeof v !== 'object' || v === null || Object.keys(v).join() !== 'account') return undefined;
    const a = (v as { account?: unknown }).account;
    return typeof a === 'string' && a.length > 0 && a.length < 320 && !/[\s"'`\\]/.test(a) ? a : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What the consent step ends with, from authorize's answer once Google's screen was answered. `ready` is consent
 * given: a success whether or not Google named the account (Task 6.1 fix: it used to exit 1 without one). A named
 * account that the file can hold is kept for run c. Google names none for a drive.appdata-only grant (no email
 * scope is asked), so the later runs name the emulator's one Google account (accountForRun). Anything other than
 * `ready` fails. The account is never printed.
 */
export function consentOutcome(kind: string, account: string | null): { readonly code: 0 | 1; readonly keep?: string; readonly line: string } {
  if (kind !== 'ready') return { code: 1, line: `consent: FAIL authorize answered ${kind}` };
  const keep = account === null ? undefined : keptAccount(JSON.stringify({ account }));
  if (keep !== undefined) return { code: 0, keep, line: 'consent: ready; the account Google gave is kept for run c (not shown)' };
  return { code: 0, line: 'consent: ready; Google named no account (only drive.appdata is asked), so later runs name the emulator\'s one Google account (not shown)' };
}

/** The read of the emulator's accounts: names stay in this process, handed to the page, never printed. */
export const ACCOUNTS_READ = 'dumpsys account';

/**
 * The Google accounts of one Android user, from `dumpsys account`, each once, in the order listed. A name the page
 * could not be handed safely (keptAccount's rules) is left out.
 */
export function googleAccountsOf(dumpsys: string, user = 0): string[] {
  const block = dumpsys.split(/\r?\n(?=User UserInfo\{)/).find(b => b.trimStart().startsWith(`User UserInfo{${user}:`)) ?? '';
  const out: string[] = [];
  for (const m of block.matchAll(/Account \{name=([^,}]+), type=com\.google\}/g)) {
    const name = keptAccount(JSON.stringify({ account: m[1] }));
    if (name !== undefined && !out.includes(name)) out.push(name);
  }
  return out;
}

/**
 * The account a live run names in its silent authorize (6 Dec 2026, token after consent). Google names no account for
 * a drive.appdata-only grant, and resetting the tests app (pm clear, as the sync check's first run does) makes Play
 * services forget the account the app chose: an authorize naming none then answers auth although the grant is still
 * Google's, and naming the account gets the token again. So: the account kept by the consent step if there is one,
 * else the emulator's one Google account on user 0, else none (Google picks, or asks). The line never shows it.
 */
export function accountForRun(keptText: string | undefined, deviceAccounts: readonly string[]): { readonly account?: string; readonly line: string } {
  const kept = keptAccount(keptText);
  if (kept !== undefined) return { account: kept, line: 'account: the one kept by the consent step (not shown)' };
  const only = deviceAccounts.length === 1 ? deviceAccounts[0] : undefined;
  if (only !== undefined) return { account: only, line: 'account: the emulator\'s one Google account, named (not shown)' };
  return { line: `account: none named (${deviceAccounts.length} Google accounts on user 0; Google picks, or asks)` };
}

/** accountForRun on the emulator now: the kept file, then the device's accounts. */
export function runAccount(): { readonly account?: string; readonly line: string } {
  return accountForRun(existsSync(ACCOUNT_FILE) ? readFileSync(ACCOUNT_FILE, 'utf8') : undefined, googleAccountsOf(sh(ACCOUNTS_READ)));
}

/** What is wrong with a page flow's result: the fetch must fail and every other way out be closed; dry and live must get a token and finish every call. */
export function flowProblems(mode: FlowMode, r: FlowResult): string[] {
  const problems: string[] = [];
  if (!r.fetch.startsWith('failed')) problems.push(`the page's fetch of https://example.com ${r.fetch || 'gave nothing'}`);
  for (const [way, closed] of Object.entries(WAYS_CLOSED)) {
    const got = r.ways[way];
    const ok = got !== undefined && (typeof closed === 'string' ? got === closed : closed.test(got));
    if (!ok) problems.push(`the page's way out ${way} is open: ${got ?? 'not tried'}`);
  }
  if (mode === 'off') return problems;
  if (r.authorize !== 'ready') problems.push(`authorize answered ${r.authorize || 'nothing'}`);
  else if (!r.ok) problems.push(`the DriveSync calls stopped (${r.problem || 'no reason'}) after: ${r.steps.join(', ') || 'none'}`);
  return problems;
}

// ---- on the emulator ----

const DEVTOOLS_PORT = 18766;

function sh(command: string, timeoutMs = 60_000): string {
  return adbOnTestPhone(['shell', command], timeoutMs).out;
}

function appPid(): string {
  return sh(`pidof ${APP_ID}`).trim().split(/\s+/).find(p => /^\d+$/.test(p)) ?? '';
}

/** One Runtime.evaluate in the app's page over its devtools socket; the value it returns (by value). */
export async function evaluate(expression: string, timeoutMs: number): Promise<unknown> {
  return (await pageCall(expression, timeoutMs)).value;
}

/**
 * The same, over a connection of its own, also answering which devtools target (page) answered: a new target
 * means the web view was made again (the activity recreated), which no reply on an old connection can tell.
 */
export async function pageCall(expression: string, timeoutMs: number): Promise<{ readonly target: string; readonly value: unknown }> {
  const pid = appPid();
  if (pid === '') throw new Error('the app is not running');
  const fwd = adbOnTestPhone(['forward', `tcp:${DEVTOOLS_PORT}`, `localabstract:webview_devtools_remote_${pid}`], 20_000);
  if (fwd.code !== 0) throw new Error('the devtools socket could not be forwarded');
  try {
    const listed = await fetch(`http://127.0.0.1:${DEVTOOLS_PORT}/json/list`, { signal: AbortSignal.timeout(5_000) });
    const pages = (await listed.json()) as { id?: string; type?: string; url?: string; webSocketDebuggerUrl?: string }[];
    const page = pages.find(p => p.type === 'page' && (p.url ?? '').startsWith('https://localhost'));
    if (page?.webSocketDebuggerUrl === undefined) throw new Error('the app\'s page is not offered by devtools (a userdebug image is needed)');
    const target = page.id ?? page.webSocketDebuggerUrl;
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    try {
      const value = await new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('the page did not answer in time')), timeoutMs);
        ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('the devtools connection failed')); });
        ws.addEventListener('open', () => {
          ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
        });
        ws.addEventListener('message', ev => {
          const msg = JSON.parse(String(ev.data)) as { id?: number; result?: { result?: { value?: unknown }; exceptionDetails?: unknown } };
          if (msg.id !== 1) return;
          clearTimeout(timer);
          if (msg.result?.exceptionDetails !== undefined) reject(new Error('the page threw'));
          else resolve(msg.result?.result?.value);
        });
      });
      return { target, value };
    } finally {
      ws.close();
    }
  } finally {
    adbOnTestPhone(['forward', '--remove', `tcp:${DEVTOOLS_PORT}`], 20_000);
  }
}

/** Starts the app afresh and waits (60 s at most) until its page has loaded and Capacitor's bridge is there. */
export async function launchFresh(): Promise<void> {
  sh(`am force-stop ${APP_ID}`);
  sh(startCommand(APP_ID, true), 120_000);
  await waitForPage();
}

async function waitForPage(): Promise<void> {
  const until = Date.now() + 60_000;
  for (;;) {
    try {
      if (await evaluate('document.readyState === "complete" && typeof Capacitor === "object" && typeof Capacitor.nativePromise === "function"', 10_000) === true) return;
    } catch {
      // not up yet
    }
    if (Date.now() >= until) throw new Error('the app\'s page did not load within 60 s');
    pause(2_000);
  }
}

async function flow(mode: FlowMode, runId: string, account?: string): Promise<FlowResult> {
  const value = await evaluate(pageFlow(mode, runId, account), 180_000);
  const r = value as Partial<FlowResult> | undefined;
  return {
    ok: r?.ok === true,
    fetch: typeof r?.fetch === 'string' ? r.fetch : '',
    authorize: typeof r?.authorize === 'string' ? r.authorize : '',
    steps: Array.isArray(r?.steps) ? r.steps.filter((s): s is string => typeof s === 'string') : [],
    problem: typeof r?.problem === 'string' ? r.problem : '',
    ways: typeof r?.ways === 'object' && r.ways !== null
      ? Object.fromEntries(Object.entries(r.ways).filter((e): e is [string, string] => typeof e[1] === 'string')) : {},
  };
}

function stamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}T${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

const uidNow = (): number | undefined => uidOf(sh(`pm list packages -U ${APP_ID}`), APP_ID);

const waysLine = (r: FlowResult) => Object.entries(r.ways).map(([k, v]) => `${k} ${v}`).join('; ') || 'none tried';

/**
 * What `sockets` was asked for: the three runs, the owner's consent step, or one proxy run through a relay (6.1).
 * The consent step may be given a shorter wait for the owner (--owner-wait S, whole seconds up to 300): a run that
 * only proves the step reaches Google's screen, and then ends cleanly as a timeout.
 */
export type SocketsArgs =
  | { readonly kind: 'runs' }
  | { readonly kind: 'consent'; readonly ownerWaitMs: number }
  | { readonly kind: 'proxy'; readonly mode: RelayMode };

export function socketsArgs(rest: readonly string[]): SocketsArgs | undefined {
  if (rest.length === 0) return { kind: 'runs' };
  if (rest.length === 1 && rest[0] === '--consent') return { kind: 'consent', ownerWaitMs: CONSENT_OWNER_MS };
  if (rest.length === 3 && rest[0] === '--consent' && rest[1] === '--owner-wait' && /^\d{1,3}$/.test(rest[2] ?? '')) {
    const ms = Number(rest[2]) * 1000;
    return ms >= 1000 && ms <= CONSENT_OWNER_MS ? { kind: 'consent', ownerWaitMs: ms } : undefined;
  }
  if (rest.length === 2 && rest[0] === '--proxy' && (rest[1] === 'plain' || rest[1] === 'inspect' || rest[1] === 'password')) return { kind: 'proxy', mode: rest[1] };
  return undefined;
}

/** The emulator reaches this PC's loopback as 10.0.2.2: its global proxy points there, at the relay's port. */
export function proxySetCommand(port: number): string {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('port');
  return `settings put global http_proxy 10.0.2.2:${port}`;
}

/** Clears the global proxy again (the ledger's note: `:0` is Android's "none"). */
export const PROXY_CLEAR = 'settings put global http_proxy :0';

/**
 * What the page flow must show through an inspecting or a password-asking relay: the token came from Play services
 * (authorize ready), and the first Drive call stopped at once with the calm kind of its own, `inspected` or
 * `proxy-password`; never a call that went through, never `offline`. The page's own fetch still fails.
 */
export function proxyFlowProblems(mode: 'inspect' | 'password', r: FlowResult): string[] {
  const problems: string[] = [];
  const want = mode === 'inspect' ? 'inspected' : 'proxy-password';
  if (!r.fetch.startsWith('failed')) problems.push(`the page's fetch of https://example.com ${r.fetch || 'gave nothing'}`);
  if (r.authorize !== 'ready') {
    problems.push(`authorize answered ${r.authorize || 'nothing'} (the owner's consent step first)`);
    return problems;
  }
  if (r.ok || r.steps.some(s => s !== 'dry' && s !== 'authorize')) problems.push(`a Drive call went through the ${mode} relay (${r.steps.join(', ')})`);
  if (r.problem !== `rejected ${want}`) problems.push(`the first Drive call ended ${r.problem || 'without a failure'}, not ${want}`);
  return problems;
}

/** node scripts/android/checks/run.ts sockets (DC_TESTS_BUILD=1): the three runs; exit 0 only when all three pass. */
export async function runSockets(rest: readonly string[]): Promise<number> {
  const args = socketsArgs(rest);
  if (args === undefined) {
    console.log('usage: DC_TESTS_BUILD=1 node scripts/android/checks/run.ts sockets [--consent [--owner-wait S] | --proxy plain|inspect|password]');
    return 2;
  }
  const proxyMode = args.kind === 'proxy' ? args.mode : undefined;
  if (APP_ID !== TESTS_ID) {
    console.log('the socket checks run the tests app only (its dry switch and the tests project): set DC_TESTS_BUILD=1');
    return 2;
  }
  if (!existsSync(TESTS_APK)) {
    console.log('no tests APK; run npm run android:build-tests first');
    return 1;
  }
  if (args.kind === 'consent') return consentStep({ ownerWaitMs: args.ownerWaitMs }, realConsentIo());
  const runId = stamp(new Date());
  const dir = join('.local', 'android', `sockets-${runId}`);
  const logPath = join('.local', 'android', `sockets-${runId}.log`);
  mkdirSync(dir, { recursive: true });
  const say = (line: string) => {
    console.log(line);
    appendFileSync(logPath, `${line}\n`);
  };
  const script = join(dir, 'dc-sockets.sh');
  writeFileSync(script, SAMPLER_SCRIPT);
  const started = Date.now();
  let failed = false;
  let ownerNeeded = false;
  let booted = false;

  /**
   * One run: counters and sampler on, the body, a quiet tail, both off, the verdicts. The body calls `follow`
   * right after it (re)installs the app, so a new uid is counted before the app first runs. `proxyPort`: the system
   * proxy's port, counted per uid (run c with a proxy set, D-52 REVISED).
   */
  const oneRun = async (name: string, expect: (resolved: Set<string>) => Expect, resolve: boolean, body: (follow: () => void) => Promise<string[]>, proxyPort?: number): Promise<void> => {
    const t0 = Date.now();
    const uids = new Set<number>();
    const counted = new Set<number>();
    const count = (uid: number | undefined) => {
      if (uid === undefined) return;
      uids.add(uid);
      if (counted.has(uid)) return;
      sh(counterAdd(uid, proxyPort));
      counted.add(uid);
    };
    sh(counterStop());
    sh(counterStart());
    count(uidNow());
    startSampler(script, resolve);
    let problems: string[] = [];
    let verdict: Verdict | undefined;
    try {
      pause(3_000);
      problems = await body(() => count(uidNow()));
      pause(10_000);
    } catch (err) {
      problems.push(err instanceof Error ? err.message : 'failed');
    } finally {
      sh(COUNTER_CONTROL, 30_000);
      const countedText = sh(counterRead());
      sh(counterStop());
      writeFileSync(join(dir, `${name}-counters.txt`), countedText);
      const files = stopSampler(pause);
      writeFileSync(join(dir, `${name}-samples.txt`), files.samples);
      if (resolve) writeFileSync(join(dir, `${name}-resolved.txt`), files.resolved);
      const after = uidNow();
      if (after !== undefined) uids.add(after);
      const { samples, finished } = parseSamples(files.samples);
      const resolved = resolvedFrom(files.resolved);
      const expected = expect(resolved);
      verdict = judgeSockets(samples, [...uids], expected);
      if (!finished) verdict.problems.push('sampler: it did not finish cleanly');
      try {
        const byCount = judgeCounters(parseCounters(countedText), [...uids], expected.kind, proxyPort);
        for (const line of byCount.lines) say(`  counted: ${line}`);
        verdict.problems.push(...byCount.problems);
      } catch (err) {
        verdict.problems.push(err instanceof Error ? err.message : 'counters: unreadable');
      }
      say(`${name}: ${verdict.samples} samples over ${verdict.seconds.toFixed(0)} s (largest gap ${verdict.maxGap.toFixed(1)} s); `
        + `${verdict.appSockets} socket(s) of the app${resolve ? `; ${resolved.size} address(es) for www.googleapis.com` : ''}`);
      for (const line of verdict.lines) say(`  ${line}`);
    }
    const all = [...problems, ...(verdict?.problems ?? [])];
    for (const p of all) say(`  problem: ${p}`);
    say(`${all.length ? 'FAIL' : 'PASS'} ${name} (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
    if (all.length) failed = true;
  };

  let relay: Relay | undefined;
  let proxySet = false;
  try {
    say(`free memory before the emulator: ${(freemem() / GB).toFixed(1)} GB`);
    booted = await startEmulator();
    if (!booted) throw new Error('the emulator did not start');
    adbOnTestPhone(['root'], 60_000);
    adbOnTestPhone(['wait-for-device'], 120_000);
    const image = sh('getprop ro.build.type').trim();
    if (image !== 'userdebug') throw new Error(`the page is driven through devtools, which needs a userdebug image (this one: ${image || 'unknown'})`);

    if (proxyMode !== undefined) {
      // 6.1 / D-52: one run through a relay on this PC. The token is taken first with no proxy (a direct live flow),
      // so Play services' own hosts never decide the run; then the emulator's global proxy points at the relay.
      const before = proxyFrom(sh(PROXY_SETTINGS));
      if (before.kind === 'fixed' && before.host === '10.0.2.2' && before.port === RELAY_PORT) sh(PROXY_CLEAR);
      else if (before.kind !== 'none') throw new Error(`a system proxy is already set on the emulator (${before.kind}); clear it first`);
      await launchFresh();
      const { account, line } = runAccount();
      say(`  ${line}`);
      const warm = await flow('live', runId, account);
      say(`  before the relay (no proxy): authorize ${warm.authorize || 'nothing'}; steps: ${warm.steps.join(', ') || 'none'}`);
      const warmProblems = flowProblems('live', warm);
      if (warm.authorize === 'auth') ownerNeeded = true;
      if (warmProblems.length > 0) throw new Error(`the direct live flow did not pass first (${warmProblems.join('; ')})`);
      relay = await startRelay(proxyMode, { port: RELAY_PORT });
      sh(proxySetCommand(RELAY_PORT));
      proxySet = true;
      say(`  relay (${proxyMode}) listening on this PC's loopback; the emulator's global proxy points at it`);
    }

    if (proxyMode === 'inspect' || proxyMode === 'password') {
      const mode = proxyMode;
      const t0 = Date.now();
      await launchFresh();
      const { account } = runAccount();
      const r = await flow('live', runId, account);
      say(`  through the ${mode} relay: page fetch ${r.fetch}; authorize ${r.authorize || 'nothing'}; steps: ${r.steps.join(', ') || 'none'}; ended ${r.problem || 'without a failure'}`);
      pause(2_000);
      const seen = relayVerdict(mode, relay?.tunnels() ?? []);
      for (const line of seen.lines) say(`  ${line}`);
      const all = [...proxyFlowProblems(mode, r), ...seen.problems];
      for (const p of all) say(`  problem: ${p}`);
      say(`${all.length ? 'FAIL' : 'PASS'} proxy ${mode} (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
      if (all.length) failed = true;
    }

    if (proxyMode === undefined || proxyMode === 'plain') {

    if (proxyMode === undefined) {
    await oneRun('a (sync off, the smoke)', () => ({ kind: 'none' }), false, async follow => {
      const problems: string[] = [];
      await smokeSteps({ releaseApk: TESTS_APK, releaseSigned: true, checkEdge: false }, (step, ok, detail) => {
        say(`  ${ok ? 'pass' : 'FAIL'} smoke: ${step}${detail ? ` (${detail})` : ''}`);
        if (!ok) problems.push(`smoke: ${step}`);
        if (step === 'installed') follow();   // a reinstall can give the app a new uid: count it before it starts
      });
      if (problems.length) return problems;
      await waitForPage();
      const r = await flow('off', runId);
      say(`  page fetch: ${r.fetch}`);
      say(`  ways out: ${waysLine(r)}`);
      return flowProblems('off', r);
    });

    await oneRun('b (sync on, DriveSync dry)', () => ({ kind: 'none' }), false, async () => {
      await launchFresh();
      const r = await flow('dry', runId);
      say(`  page fetch: ${r.fetch}; authorize ${r.authorize || 'nothing'}; steps: ${r.steps.join(', ') || 'none'}`);
      say(`  ways out: ${waysLine(r)}`);
      return flowProblems('dry', r);
    });
    }

    // D-52 REVISED: with a system proxy set, DriveSync tunnels through it; its address and port are then the one other
    // peer allowed. A PAC file can't be followed here, and a setting that doesn't read fails closed.
    const setting = proxyFrom(sh(PROXY_SETTINGS));
    let proxied: Proxied | undefined;
    if (setting.kind === 'fixed') {
      const addresses = proxyAddresses(setting.host, sh(resolveCommand(setting.host)));
      proxied = { addresses, port: setting.port };
      say(`  system proxy: set (port ${setting.port}, ${addresses.size} address(es)); DriveSync tunnels through it`);
    } else {
      say(`  system proxy: ${setting.kind === 'none' ? 'none' : setting.kind === 'pac' ? 'a PAC file (the check cannot follow it)' : 'a setting the check does not read'}`);
    }
    await oneRun('c (sync on, live, the tests project)', resolved => ({ kind: 'google', resolved, ...(proxied !== undefined && { proxy: proxied }) }), true, async () => {
      if (setting.kind === 'pac' || setting.kind === 'unreadable') {
        return [`a system proxy the check can't judge is set (${setting.kind}): clear it, or set a fixed host:port, and run again`];
      }
      await launchFresh();
      const { account, line } = runAccount();
      say(`  ${line}`);
      const r = await flow('live', runId, account);
      say(`  page fetch: ${r.fetch}; authorize ${r.authorize || 'nothing'}; steps: ${r.steps.join(', ') || 'none'}`);
      say(`  ways out: ${waysLine(r)}`);
      if (r.authorize === 'auth') {
        ownerNeeded = true;
        say(`  no token without a screen: the owner runs the consent step once (${CONSENT_COMMAND}), then this again`);
      }
      return flowProblems('live', r);
    }, proxied?.port);
    if (proxyMode === 'plain') {
      const seen = relayVerdict('plain', relay?.tunnels() ?? []);
      for (const line of seen.lines) say(`  ${line}`);
      for (const p of seen.problems) say(`  problem: ${p}`);
      if (proxied === undefined) { say('  problem: run c did not see the relay as the system proxy'); failed = true; }
      say(`${seen.problems.length ? 'FAIL' : 'PASS'} proxy plain (the relay's side)`);
      if (seen.problems.length) failed = true;
    }
    }
  } catch (err) {
    say(`FAIL setup (${err instanceof Error ? err.message : 'failed'})`);
    failed = true;
  } finally {
    if (proxySet) {
      // the emulator's proxy is cleared before anything else, and checked
      try {
        sh(PROXY_CLEAR);
        const after = proxyFrom(sh(PROXY_SETTINGS));
        say(after.kind === 'none' ? '  the emulator global proxy is cleared' : `FAIL the emulator's global proxy is still set (${after.kind})`);
        if (after.kind !== 'none') failed = true;
      } catch {
        say('FAIL the emulator global proxy could not be cleared');
        failed = true;
      }
    }
    await relay?.close();
    if (booted) {
      try { sh(`am force-stop ${APP_ID}`); } catch { /* the emulator may already be gone */ }
      const stopped = await stopEmulator();
      say(stopped ? 'emulator stopped' : 'FAIL emulator stop');
      if (!stopped) failed = true;
    }
  }
  const wall = ((Date.now() - started) / 60_000).toFixed(1);
  const what = proxyMode === undefined ? 'socket checks' : `proxy run (${proxyMode})`;
  say(failed ? `${what}: FAIL${ownerNeeded ? ` (owner step needed: consent on the emulator; run: ${CONSENT_COMMAND})` : ''} (${wall} min)` : `${what}: ${proxyMode === undefined ? 'every run PASS' : 'PASS'} (${wall} min)`);
  return failed ? (ownerNeeded ? 3 : 1) : 0;
}

/** The consent mark as consentPoll returned it, or null for no mark or anything not of its shape. */
export function consentMarkOf(v: unknown): ConsentMark | null {
  if (typeof v !== 'object' || v === null) return null;
  const m = v as Record<string, unknown>;
  if (m.state !== 'asking' && m.state !== 'done') return null;
  if (!(m.kind === null || typeof m.kind === 'string') || !(m.account === null || typeof m.account === 'string')) return null;
  if (!Array.isArray(m.leftAfter) || !m.leftAfter.every(n => typeof n === 'number' && Number.isInteger(n) && n >= 0)) return null;
  return { state: m.state, kind: m.kind, account: m.account, leftAfter: m.leftAfter as number[] };
}

/** Prints when the app left during the step; false when it left before the hand-off limit. */
function leaveReport(leftAfter: readonly number[], say: (line: string) => void = console.log): boolean {
  const early = earlyLeaves(leftAfter);
  const late = leftAfter.length - early.length;
  if (early.length > 0) {
    say(`consent: FAIL the app left (locked) during the hand-off, ${early.join(', ')} s after it asked`);
    return false;
  }
  say(late > 0
    ? `consent: the app stayed open through the hand-off; it locked only at the ${HAND_OFF_LIMIT_S / 60}-minute hand-off limit, as designed`
    : 'consent: the app stayed open through the hand-off (no leave)');
  return true;
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/**
 * Starts the consent call in a freshly launched app and follows it, one fresh devtools connection per look
 * (every second), until Google's screen is answered, a limit passes, or the page restarts. The owner is told
 * the screen is up only once the call is waiting on it with Google's activity on top.
 */
async function followConsent(ownerMs: number): Promise<ConsentEnd> {
  let restartsLeft = 2;
  for (;;) {
    await launchFresh();
    const started = await pageCall(consentStart(), 10_000);
    if (started.value !== 'started') return { action: 'fail', why: `the consent call could not be started (${String(started.value)})` };
    console.log('consent: the app asked Google; waiting for Google\'s screen on the emulator window');
    const watch = consentWatch(started.target, Date.now(), restartsLeft, ownerMs);
    for (;;) {
      await sleep(1_000);
      let target: string | undefined;
      let marker: ConsentMark | null | undefined;
      try {
        const r = await pageCall(consentPoll(), 10_000);
        target = r.target;
        marker = consentMarkOf(r.value);
      } catch {
        // the page is out of reach for now (being made again, or the forward changing hands); the watch counts it
      }
      const activities = sh('dumpsys activity activities | grep topResumedActivity', 20_000);
      const top = googleOnTop(activities);
      const next = watch.next({ target, marker, googleOnTop: top }, Date.now());
      if (next.action === 'wait') continue;
      if (next.action === 'announce') {
        console.log(`consent: waiting for the owner at Google's account screen on the emulator window (${topActivity(activities) ?? 'top activity unread'}): `
          + `choose the Google test account and Allow (${waitWords(ownerMs)} at most)`);
        continue;
      }
      if (next.action === 'restart') {
        restartsLeft -= 1;
        console.log(`consent: ${next.why} before Google's screen came up; starting again`);
        break;
      }
      if (next.action === 'fail' && marker) leaveReport(marker.leftAfter);
      return next;
    }
  }
}

/** What the consent step does on the emulator; a test hands in its own. */
export interface ConsentIo {
  /** Starts the emulator with its window shown (the owner's step is done on it by hand). */
  boot(): Promise<boolean>;
  /** Root, the device listed, and a userdebug image (the page is driven through devtools). */
  prepare(): void;
  /** Whether the tests app is installed for user 0, the user the step runs in. */
  installed(): boolean;
  /** Installs the current tests build (TESTS_APK) for user 0. */
  install(): { readonly ok: boolean; readonly why: string };
  /** Waits for the boot broadcasts to go idle: an overlay change right after boot recreates every activity. */
  settle(): void;
  /** Asks Google with the screen allowed and follows it until the owner answers or `ownerMs` passes. */
  follow(ownerMs: number): Promise<ConsentEnd>;
  /** Keeps the account Google gave in ACCOUNT_FILE (ignored; read only by run c, never printed). */
  keep(account: string): void;
  stopApp(): void;
  stop(): Promise<boolean>;
  say(line: string): void;
}

/**
 * sockets --consent: the owner's one step, one command. The emulator starts with its window shown; the current tests
 * build is installed if the emulator doesn't hold it; the tests app opens and asks Google with the screen allowed; the
 * owner chooses the Google test account and allows (5 minutes at most, or --owner-wait S). The account Google gives is
 * kept in ACCOUNT_FILE (ignored) for run c; only whether one was kept is printed. Exit 0 with consent given, 3 when the
 * owner did not answer in the time given (the owner's step is still to do), 1 on anything else. The emulator is always
 * stopped once it was started.
 */
export async function consentStep(o: { readonly ownerWaitMs: number }, io: ConsentIo): Promise<number> {
  let booted = false;
  let code = 1;
  try {
    io.say(`consent: the emulator starts with its window shown; the tests app will ask Google, and the owner picks the Google test account and allows (${waitWords(o.ownerWaitMs)} at most)`);
    booted = await io.boot();
    if (!booted) throw new Error('the emulator did not start');
    io.prepare();
    if (!io.installed()) {
      io.say('consent: the tests app is not on the emulator; installing the current tests build');
      const r = io.install();
      if (!r.ok) throw new Error(`the tests build could not be installed (${r.why})`);
      if (!io.installed()) throw new Error('the tests build was installed, but the emulator does not list it for user 0');
    }
    io.settle();
    const r = await io.follow(o.ownerWaitMs);
    if (r.action === 'fail') throw new Error(r.why);
    if (r.action === 'timeout') {
      io.say(`consent: waiting for the owner ran out: ${r.why}; nothing was chosen`);
      io.say(`consent: owner step needed; run: ${CONSENT_COMMAND}`);
      code = 3;
    } else {
      const outcome = consentOutcome(r.kind, r.account);
      if (outcome.keep !== undefined) io.keep(outcome.keep);
      io.say(outcome.line);
      code = outcome.code;
      if (!leaveReport(r.leftAfter, io.say)) code = 1;
    }
  } catch (err) {
    io.say(`consent: FAIL (${err instanceof Error ? err.message : 'failed'})`);
    code = 1;
  } finally {
    if (booted) {
      try { io.stopApp(); } catch { /* gone */ }
      if (!(await io.stop())) { io.say('consent: FAIL emulator stop'); code = 1; }
    }
  }
  return code;
}

/** The consent step on the test emulator (emulator-5556, behind the memory gate). */
function realConsentIo(): ConsentIo {
  return {
    boot: () => startEmulator(undefined, { window: true }),
    prepare: () => {
      adbOnTestPhone(['root'], 60_000);
      adbOnTestPhone(['wait-for-device'], 120_000);
      const image = sh('getprop ro.build.type').trim();
      if (image !== 'userdebug') throw new Error(`the page is driven through devtools, which needs a userdebug image (this one: ${image || 'unknown'})`);
    },
    installed: () => uidNow() !== undefined,
    install: () => installSignedRelease(TESTS_APK),
    settle: () => { sh('am wait-for-broadcast-idle', 180_000); },
    follow: ownerMs => followConsent(ownerMs),
    keep: account => {
      mkdirSync(join('.local', 'android'), { recursive: true });
      writeFileSync(ACCOUNT_FILE, `${JSON.stringify({ account })}\n`, { mode: 0o600 });
    },
    stopApp: () => { sh(`am force-stop ${APP_ID}`); },
    stop: () => stopEmulator(),
    say: line => { console.log(line); },
  };
}
