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
 * The owner's one consent step: dry off, then authorize with Google's screen allowed. It answers the kind and
 * the account Google gave, which the script keeps in an ignored local file and never prints.
 */
export function consentFlow(): string {
  return `(async () => {
  const P = (m, o) => Capacitor.nativePromise('DriveSync', m, o || {});
  try {
    await P('dry', { on: false });
    const a = await P('authorize', { interactive: true, scopes: [${JSON.stringify(SCOPE)}] });
    const kind = String((a && a.kind) || 'nothing');
    return { kind, account: kind === 'ready' && typeof a.account === 'string' ? a.account : null };
  } catch (e) {
    return { kind: e && e.code ? 'rejected ' + e.code : 'threw', account: null };
  }
})()`;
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
  const pid = appPid();
  if (pid === '') throw new Error('the app is not running');
  const fwd = adbOnTestPhone(['forward', `tcp:${DEVTOOLS_PORT}`, `localabstract:webview_devtools_remote_${pid}`], 20_000);
  if (fwd.code !== 0) throw new Error('the devtools socket could not be forwarded');
  try {
    const listed = await fetch(`http://127.0.0.1:${DEVTOOLS_PORT}/json/list`, { signal: AbortSignal.timeout(5_000) });
    const pages = (await listed.json()) as { type?: string; url?: string; webSocketDebuggerUrl?: string }[];
    const page = pages.find(p => p.type === 'page' && (p.url ?? '').startsWith('https://localhost'));
    if (page?.webSocketDebuggerUrl === undefined) throw new Error('the app\'s page is not offered by devtools (a userdebug image is needed)');
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    try {
      return await new Promise<unknown>((resolve, reject) => {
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
    await launchFresh();
    console.log('consent: Google\'s screen is on the emulator window now: choose the Google account and allow (5 minutes at most)');
    const v = (await evaluate(consentFlow(), 300_000)) as { kind?: unknown; account?: unknown } | undefined;
    const kind = typeof v?.kind === 'string' ? v.kind : 'nothing';
    const account = typeof v?.account === 'string' ? keptAccount(JSON.stringify({ account: v.account })) : undefined;
    if (kind === 'ready' && account !== undefined) {
      mkdirSync(join('.local', 'android'), { recursive: true });
      writeFileSync(ACCOUNT_FILE, `${JSON.stringify({ account })}\n`, { mode: 0o600 });
      console.log('consent: ready; the account Google gave is kept for run c (not shown)');
      code = 0;
    } else {
      console.log(`consent: authorize answered ${kind}${kind === 'ready' ? ', with no account to keep' : ''}`);
    }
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
