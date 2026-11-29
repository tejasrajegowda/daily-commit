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
import { existsSync, mkdirSync, appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { freemem } from 'node:os';
import { join } from 'node:path';
import { TESTS_APK } from '../apk-check.ts';
import { APP_ID, TESTS_ID, startCommand } from '../appId.ts';
import { adbOnTestPhone, pause } from '../drive.ts';
import { startEmulator, stopEmulator } from '../emulator.ts';
import { GB } from '../memory.ts';
import { smokeSteps } from '../smoke.ts';
import {
  SAMPLER_SCRIPT, judgeSockets, parseSamples, resolvedFrom, startSampler, stopSampler, uidOf, type Expect, type Verdict,
} from './sockets.ts';

export type FlowMode = 'off' | 'dry' | 'live';

export interface FlowResult {
  readonly ok: boolean;
  /** "failed <error name>" or "answered <status>". */
  readonly fetch: string;
  readonly authorize: string;
  readonly steps: readonly string[];
  readonly problem: string;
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
  const out = { ok: false, fetch: '', authorize: '', steps: [], problem: '' };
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
  const t0 = Date.now();
  const mark = { state: 'asking', kind: null, account: null, leftAfter: [] };
  g.__dcConsent = mark;
  try { Capacitor.addListener('Shell', 'leave', () => { mark.leftAfter.push(Math.floor((Date.now() - t0) / 1000)); }); } catch (e) { /* timed only where it can be */ }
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
  | { readonly action: 'fail'; readonly why: string };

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
export const CONSENT_OWNER_MS = 300_000;
export const CONSENT_UNREACHABLE_MS = 15_000;

/**
 * What the consent step does next, one look at a time. The step started on the page `startedOn` at `startedAt`.
 * A page that is replaced (a new target) or reloaded (no mark) before Google's screen came up is started again,
 * `restartsLeft` times at most: right after boot Android can still be applying its overlays, and that
 * configuration change recreates the activity and its web view. Once the owner has been told the screen is up,
 * a restart would lose their answer, so it fails with the reason instead.
 */
export function consentWatch(startedOn: string, startedAt: number, restartsLeft = 2) {
  let announcedAt: number | undefined;
  let unreachableSince: number | undefined;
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
        if (announcedAt !== undefined) return { action: 'fail', why: 'the app\'s page restarted while Google\'s screen was up; run the consent step again' };
        if (restartsLeft <= 0) return { action: 'fail', why: 'the app\'s page kept restarting before Google\'s screen came up' };
        return { action: 'restart', why: t.target !== startedOn ? 'the app\'s page was replaced' : 'the app\'s page reloaded' };
      }
      const m = t.marker;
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
      return now - announcedAt > CONSENT_OWNER_MS ? { action: 'fail', why: 'no answer on Google\'s screen within 5 minutes' } : { action: 'wait' };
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

/** What is wrong with a page flow's result: the fetch must fail; dry and live must get a token and finish every call. */
export function flowProblems(mode: FlowMode, r: FlowResult): string[] {
  const problems: string[] = [];
  if (!r.fetch.startsWith('failed')) problems.push(`the page's fetch of https://example.com ${r.fetch || 'gave nothing'}`);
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
  };
}

function stamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}T${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

const uidNow = (): number | undefined => uidOf(sh(`pm list packages -U ${APP_ID}`), APP_ID);

/** node scripts/android/checks/run.ts sockets (DC_TESTS_BUILD=1): the three runs; exit 0 only when all three pass. */
export async function runSockets(rest: readonly string[]): Promise<number> {
  const consent = rest.length === 1 && rest[0] === '--consent';
  if (rest.length > 0 && !consent) {
    console.log('usage: DC_TESTS_BUILD=1 node scripts/android/checks/run.ts sockets [--consent]');
    return 2;
  }
  if (APP_ID !== TESTS_ID) {
    console.log('the socket checks run the tests app only (its dry switch and the tests project): set DC_TESTS_BUILD=1');
    return 2;
  }
  if (!existsSync(TESTS_APK)) {
    console.log('no tests APK; run npm run android:build-tests first');
    return 1;
  }
  if (consent) return consentStep();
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

  /** One run: sampler on, the body, a quiet tail, sampler off, the verdict. */
  const oneRun = async (name: string, expect: (resolved: Set<string>) => Expect, resolve: boolean, body: () => Promise<string[]>): Promise<void> => {
    const t0 = Date.now();
    const uids = new Set<number>();
    const before = uidNow();
    if (before !== undefined) uids.add(before);
    startSampler(script, resolve);
    let problems: string[] = [];
    let verdict: Verdict | undefined;
    try {
      pause(3_000);
      problems = await body();
      pause(10_000);
    } catch (err) {
      problems.push(err instanceof Error ? err.message : 'failed');
    } finally {
      const files = stopSampler(pause);
      writeFileSync(join(dir, `${name}-samples.txt`), files.samples);
      if (resolve) writeFileSync(join(dir, `${name}-resolved.txt`), files.resolved);
      const after = uidNow();
      if (after !== undefined) uids.add(after);
      const { samples, finished } = parseSamples(files.samples);
      const resolved = resolvedFrom(files.resolved);
      verdict = judgeSockets(samples, [...uids], expect(resolved));
      if (!finished) verdict.problems.push('sampler: it did not finish cleanly');
      say(`${name}: ${verdict.samples} samples over ${verdict.seconds.toFixed(0)} s (largest gap ${verdict.maxGap.toFixed(1)} s); `
        + `${verdict.appSockets} socket(s) of the app${resolve ? `; ${resolved.size} address(es) for www.googleapis.com` : ''}`);
      for (const line of verdict.lines) say(`  ${line}`);
    }
    const all = [...problems, ...(verdict?.problems ?? [])];
    for (const p of all) say(`  problem: ${p}`);
    say(`${all.length ? 'FAIL' : 'PASS'} ${name} (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
    if (all.length) failed = true;
  };

  try {
    say(`free memory before the emulator: ${(freemem() / GB).toFixed(1)} GB`);
    booted = await startEmulator();
    if (!booted) throw new Error('the emulator did not start');
    adbOnTestPhone(['root'], 60_000);
    adbOnTestPhone(['wait-for-device'], 120_000);
    const image = sh('getprop ro.build.type').trim();
    if (image !== 'userdebug') throw new Error(`the page is driven through devtools, which needs a userdebug image (this one: ${image || 'unknown'})`);

    await oneRun('a (sync off, the smoke)', () => ({ kind: 'none' }), false, async () => {
      const problems: string[] = [];
      await smokeSteps({ releaseApk: TESTS_APK, releaseSigned: true, checkEdge: false }, (step, ok, detail) => {
        say(`  ${ok ? 'pass' : 'FAIL'} smoke: ${step}${detail ? ` (${detail})` : ''}`);
        if (!ok) problems.push(`smoke: ${step}`);
      });
      if (problems.length) return problems;
      await waitForPage();
      const r = await flow('off', runId);
      say(`  page fetch: ${r.fetch}`);
      return flowProblems('off', r);
    });

    await oneRun('b (sync on, DriveSync dry)', () => ({ kind: 'none' }), false, async () => {
      await launchFresh();
      const r = await flow('dry', runId);
      say(`  page fetch: ${r.fetch}; authorize ${r.authorize || 'nothing'}; steps: ${r.steps.join(', ') || 'none'}`);
      return flowProblems('dry', r);
    });

    await oneRun('c (sync on, live, the tests project)', resolved => ({ kind: 'google', resolved }), true, async () => {
      await launchFresh();
      const account = keptAccount(existsSync(ACCOUNT_FILE) ? readFileSync(ACCOUNT_FILE, 'utf8') : undefined);
      say(`  account: ${account === undefined ? 'none kept (Google picks, or asks)' : 'the one kept by the consent step (not shown)'}`);
      const r = await flow('live', runId, account);
      say(`  page fetch: ${r.fetch}; authorize ${r.authorize || 'nothing'}; steps: ${r.steps.join(', ') || 'none'}`);
      if (r.authorize === 'auth') {
        ownerNeeded = true;
        say('  no token without a screen: the owner runs the consent step once (sockets --consent), then this again');
      }
      return flowProblems('live', r);
    });
  } catch (err) {
    say(`FAIL setup (${err instanceof Error ? err.message : 'failed'})`);
    failed = true;
  } finally {
    if (booted) {
      try { sh(`am force-stop ${APP_ID}`); } catch { /* the emulator may already be gone */ }
      const stopped = await stopEmulator();
      say(stopped ? 'emulator stopped' : 'FAIL emulator stop');
      if (!stopped) failed = true;
    }
  }
  const wall = ((Date.now() - started) / 60_000).toFixed(1);
  say(failed ? `socket checks: FAIL${ownerNeeded ? ' (owner step needed: consent on the emulator)' : ''} (${wall} min)` : `socket checks: every run PASS (${wall} min)`);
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
function leaveReport(leftAfter: readonly number[]): boolean {
  const early = earlyLeaves(leftAfter);
  const late = leftAfter.length - early.length;
  if (early.length > 0) {
    console.log(`consent: FAIL the app left (locked) during the hand-off, ${early.join(', ')} s after it asked`);
    return false;
  }
  console.log(late > 0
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
async function followConsent(): Promise<Extract<ConsentAction, { action: 'done' | 'fail' }>> {
  let restartsLeft = 2;
  for (;;) {
    await launchFresh();
    const started = await pageCall(consentStart(), 10_000);
    if (started.value !== 'started') return { action: 'fail', why: `the consent call could not be started (${String(started.value)})` };
    console.log('consent: the app asked Google; waiting for Google\'s screen on the emulator window');
    const watch = consentWatch(started.target, Date.now(), restartsLeft);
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
      const top = googleOnTop(sh('dumpsys activity activities | grep topResumedActivity', 20_000));
      const next = watch.next({ target, marker, googleOnTop: top }, Date.now());
      if (next.action === 'wait') continue;
      if (next.action === 'announce') {
        console.log('consent: Google\'s screen is on the emulator window now: choose the Google account and allow (5 minutes at most)');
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

/**
 * sockets --consent: the owner's one step. The emulator starts with its window shown, the tests app opens and
 * asks Google with the screen allowed; the owner chooses the Google account and allows (5 minutes at most).
 * The account Google gives is kept in ACCOUNT_FILE (ignored) for run c; only whether one was kept is printed.
 */
async function consentStep(): Promise<number> {
  let booted = false;
  let code = 1;
  try {
    booted = await startEmulator(undefined, { window: true });
    if (!booted) throw new Error('the emulator did not start');
    adbOnTestPhone(['root'], 60_000);
    adbOnTestPhone(['wait-for-device'], 120_000);
    if (uidNow() === undefined) throw new Error('the tests app is not installed on the emulator; run the socket checks once first');
    // Right after boot the system is still sending its boot broadcasts and applying overlays; an overlay change
    // recreates every activity. Wait for the broadcast queues to go idle first (the watch still restarts a page
    // that is replaced before Google's screen is up).
    sh('am wait-for-broadcast-idle', 180_000);
    const r = await followConsent();
    if (r.action === 'fail') throw new Error(r.why);
    const account = r.account === null ? undefined : keptAccount(JSON.stringify({ account: r.account }));
    if (r.kind === 'ready' && account !== undefined) {
      mkdirSync(join('.local', 'android'), { recursive: true });
      writeFileSync(ACCOUNT_FILE, `${JSON.stringify({ account })}\n`, { mode: 0o600 });
      console.log('consent: ready; the account Google gave is kept for run c (not shown)');
      code = 0;
    } else {
      console.log(`consent: authorize answered ${r.kind}${r.kind === 'ready' ? ', with no account to keep' : ''}`);
    }
    if (!leaveReport(r.leftAfter)) code = 1;
  } catch (err) {
    console.log(`consent: FAIL (${err instanceof Error ? err.message : 'failed'})`);
  } finally {
    if (booted) {
      try { sh(`am force-stop ${APP_ID}`); } catch { /* gone */ }
      if (!(await stopEmulator())) { console.log('consent: FAIL emulator stop'); code = 1; }
    }
  }
  return code;
}
