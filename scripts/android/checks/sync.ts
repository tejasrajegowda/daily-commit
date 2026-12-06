// Task 6.1: one emulator against the tests Drive. DC_TESTS_BUILD=1 node scripts/android/checks/run.ts sync [--dry]
// Behind the emulator's RAM gate (startEmulator), on emulator-5556 only, with the tests app only:
//   install the tests build; a first run from an invented seed (a CANARY- passphrase); turn sync on in the tests panel
//   (P10) and wait for in step; the scopes Google says the token holds (0.3.0 ask A8); the P-256 key-export tail on
//   this WebView (ledger N3); count the app folder's files, then "Delete my Drive files"; lock and unlock: the next
//   unlock puts this device's files up again and is back in step; then a large first upload of another invented vault,
//   locked part-way: the next unlock resumes it and ends in step; at the end the test folder is emptied again.
// --dry runs every step against DriveSync's stand-in Drive (the tests app's dry switch): no Google, no network, no
// owner. Live needs the owner's one consent step first (sockets --consent): right after the install, the live check asks
// Google for the grant without a screen, and with none yet it stops at once with exit 3 and the owner's command.
// Every silent ask names the emulator's one Google account (accountForRun): Google names none for a drive.appdata-only
// grant, and the first run's pm clear makes Play services forget the app's choice, so right after it the check asks
// once more, named, before Turn sync on (afterResetVerdict).
// What it keeps and prints: step names, statuses, counts and timings. Never a passphrase, a canary, an account, a
// file name or anything of the record: every line passes `leaks` first, and a line that fails it is held back.
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { freemem } from 'node:os';
import { join } from 'node:path';
import { TESTS_APK } from '../apk-check.ts';
import { APP_ID, TESTS_ID } from '../appId.ts';
import { adbOnTestPhone, emu, pause } from '../drive.ts';
import { startEmulator, stopEmulator } from '../emulator.ts';
import { GB } from '../memory.ts';
import { smokeSteps } from '../smoke.ts';
import { launch, openSettings, pastLock, pushSeed, restoreSeed, unlock, type RunCtx } from './a.ts';
import { seed, type Seed } from './seed.ts';
import { CONSENT_COMMAND, googleOnTop, keptAccount, launchFresh, pageCall, runAccount } from './socketRuns.ts';

export const APPDATA_SCOPE = 'https://www.googleapis.com/auth/drive.appdata';

/** The plan's steps, in order (each is printed PASS or FAIL with its time). */
export const SYNC_STEPS = [
  'install', 'Google consent', 'first run (seed restored)', 'turn on', 'scopes', 'key export', 'count', 'delete my Drive files', 'lock and unlock: back in step',
  'large first upload: lock during it', 'unlock: resumed', 'tidy the test folder',
] as const;

// ---- what the check asks the page ----

/** The panel's marks the check may press. */
const PRESSABLE = new Set(['sync-on', 'sync-count', 'sync-wipe-drive']);

/** Reads the tests panel: present or not, the status, the notes' kinds, the last answer's mark, the file count, busy. */
export function panelRead(): string {
  return `(() => {
  const x = name => { const e = document.querySelector('[data-a="' + name + '"]'); return e === null ? undefined : (e.getAttribute('data-x') ?? undefined); };
  const notes = Array.from(document.querySelectorAll('[data-a="sync-note"]')).map(e => e.getAttribute('data-x') || '');
  return { present: document.querySelector('[data-a="sync-tests"]') !== null, status: x('sync-status'), notes, said: x('sync-said'), files: x('sync-files'), busy: x('sync-busy') === 'yes' };
})()`;
}

export interface PanelRead {
  readonly present: boolean;
  readonly status: string | undefined;
  readonly notes: readonly string[];
  /** the last answer's mark: on:<kind>, deleted:<count or why>, failed */
  readonly said: string | undefined;
  readonly files: string | undefined;
  readonly busy: boolean;
}

const optString = (v: unknown): v is string | undefined => v === undefined || typeof v === 'string';

/** panelRead's answer when it has exactly that shape; anything else is undefined. */
export function panelReadOf(v: unknown): PanelRead | undefined {
  if (typeof v !== 'object' || v === null) return undefined;
  const r = v as Record<string, unknown>;
  if (typeof r.present !== 'boolean' || typeof r.busy !== 'boolean' || !optString(r.status) || !optString(r.said) || !optString(r.files)) return undefined;
  if (!Array.isArray(r.notes) || !r.notes.every(n => typeof n === 'string')) return undefined;
  return { present: r.present, status: r.status, notes: Array.from(r.notes as string[], String), said: r.said, files: r.files, busy: r.busy };
}

/** Presses one of the panel's buttons: 'clicked', 'disabled' or 'absent'. */
export function panelClick(mark: string): string {
  if (!PRESSABLE.has(mark)) throw new Error('not a panel button');
  return `(() => {
  const e = document.querySelector('[data-a="${mark}"]');
  if (e === null) return 'absent';
  if (e.disabled) return 'disabled';
  e.click();
  return 'clicked';
})()`;
}

/**
 * Types the passphrase into the panel's field the way React hears typing (the input's own value setter, then a
 * bubbling input event), then presses Turn sync on once React has drawn it enabled: 'pressed', 'absent' or 'disabled'.
 */
export function panelTurnOn(secret: string): string {
  if (secret === '') throw new Error('no passphrase');
  return `(async () => {
  const field = document.querySelector('[data-a="sync-secret"]');
  if (field === null) return 'absent';
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  set.call(field, ${JSON.stringify(secret)});
  field.dispatchEvent(new Event('input', { bubbles: true }));
  await new Promise(r => setTimeout(r, 300));
  const button = document.querySelector('[data-a="sync-on"]');
  if (button === null) return 'absent';
  if (button.disabled) return 'disabled';
  button.click();
  return 'pressed';
})()`;
}

/**
 * Asks DriveSync for the grant without a screen, naming `account` when given (the emulator's one Google account:
 * accountForRun); answers only the kind and the scope names Google gave, never the account.
 */
export function authorizeScopes(account?: string): string {
  if (account !== undefined && keptAccount(JSON.stringify({ account })) !== account) throw new Error('an account the page cannot be handed');
  const named = account === undefined ? '' : `, account: ${JSON.stringify(account)}`;
  return `(async () => {
  try {
    const a = await Capacitor.nativePromise('DriveSync', 'authorize', { interactive: false, scopes: [${JSON.stringify(APPDATA_SCOPE)}]${named} });
    const out = { kind: String((a && a.kind) || 'nothing') };
    if (a && Array.isArray(a.granted)) out.granted = a.granted.filter(s => typeof s === 'string');
    return out;
  } catch (e) {
    return { kind: (e && e.code) || 'threw' };
  }
})()`;
}

/**
 * The live check's first question to Google, right after the install (authorizeScopes: no screen): a grant is a pass;
 * `auth` is no grant yet, the owner's consent step to do, said at once (6 Dec 2026: Turn sync on then opened Google's
 * screen on an emulator nobody could see, and the check waited 330 s and ended with 1); anything else is a failure.
 */
export function consentVerdict(v: unknown): { readonly ownerNeeded: boolean; readonly problems: string[]; readonly line: string } {
  const kind = typeof v === 'object' && v !== null && typeof (v as { kind?: unknown }).kind === 'string' ? (v as { kind: string }).kind : undefined;
  if (kind === 'ready') return { ownerNeeded: false, problems: [], line: 'consent: Google holds a grant for the tests app' };
  if (kind === 'auth') return { ownerNeeded: true, problems: ['Google holds no grant for the tests app yet (the owner\'s consent step first)'], line: 'consent: no grant yet' };
  return { ownerNeeded: false, problems: [`authorize answered ${kind ?? 'nothing'}`], line: 'consent: unknown' };
}

/**
 * The first run's reset (pm clear) makes Play services forget which account the tests app chose, and Google names
 * none for a drive.appdata-only grant, so the app cannot name it either: Turn sync on then got Google's account screen
 * although the grant was still Google's (6 Dec 2026). Right after the reset the check asks once without a screen,
 * naming the emulator's one Google account, which sets the app's choice again. `ready` passes; `auth` is the owner's
 * step; anything else is a failure.
 */
export function afterResetVerdict(v: unknown): { readonly ownerNeeded: boolean; readonly problems: string[]; readonly line: string } {
  const kind = typeof v === 'object' && v !== null && typeof (v as { kind?: unknown }).kind === 'string' ? (v as { kind: string }).kind : undefined;
  if (kind === 'ready') return { ownerNeeded: false, problems: [], line: 'consent: the tests app\'s account choice is set again after the reset (pm clear)' };
  if (kind === 'auth') return { ownerNeeded: true, problems: ['Google gave no token after the reset, with the account named (the owner\'s consent step first)'], line: 'consent: no token after the reset' };
  return { ownerNeeded: false, problems: [`after the reset: authorize answered ${kind ?? 'nothing'}`], line: 'consent: unknown after the reset' };
}

/** The check's last line; when the owner's step is needed it names the one command for it. */
export function syncEndLine(o: { readonly failed: boolean; readonly ownerNeeded: boolean; readonly wall: string }): string {
  if (!o.failed) return `sync check: every step PASS (${o.wall} min)`;
  return `sync check: FAIL${o.ownerNeeded ? ` (owner step needed: consent on the emulator; run: ${CONSENT_COMMAND})` : ''} (${o.wall} min)`;
}

/** Scope names as printed: Google's scope addresses only; anything else is shown as "(not a scope)". */
const SCOPE_NAME = /^https:\/\/www\.googleapis\.com\/auth\/[a-z.]{1,64}$|^(openid|email|profile)$/;

/** 0.3.0 ask A8: the token's grant holds only the app-folder scope; nothing granted earlier rode along. */
export function scopeVerdict(v: unknown): { readonly problems: string[]; readonly line: string } {
  const r = (typeof v === 'object' && v !== null ? v : {}) as { kind?: unknown; granted?: unknown };
  if (r.kind !== 'ready') return { problems: [`authorize answered ${typeof r.kind === 'string' ? r.kind : 'nothing'}`], line: 'scopes: no token' };
  if (!Array.isArray(r.granted)) return { problems: ['Play services named no scopes for the grant'], line: 'scopes: none named' };
  const names = r.granted.map(s => (typeof s === 'string' && SCOPE_NAME.test(s) ? s : '(not a scope)'));
  const problems: string[] = [];
  if (names.length !== 1 || names[0] !== APPDATA_SCOPE) problems.push(`the grant holds ${names.length} scope(s), not only drive.appdata`);
  return { problems, line: `scopes: ${names.length} scope${names.length === 1 ? '' : 's'}: ${names.join(', ') || 'none'}` };
}

/**
 * Ledger N3: on this WebView, a P-256 PKCS #8 export ends with the public half at the fixed tail ecKeys.ts reads
 * ([1] { BIT STRING { 0x00, 0x04 ‖ x ‖ y } }), for a signing key and a box key. Fresh throwaway keys; nothing kept.
 */
export function pkcs8Probe(): string {
  return `(async () => {
  const TAIL = [0xa1, 0x44, 0x03, 0x42, 0x00];
  const check = async (name, uses) => {
    const pair = await crypto.subtle.generateKey({ name, namedCurve: 'P-256' }, true, uses);
    const p8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
    const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
    const at = p8.length - 65 - TAIL.length;
    if (at < 0 || raw.length !== 65) return false;
    for (let i = 0; i < TAIL.length; i++) if (p8[at + i] !== TAIL[i]) return false;
    for (let i = 0; i < 65; i++) if (p8[p8.length - 65 + i] !== raw[i]) return false;
    return true;
  };
  try {
    return { ecdsa: await check('ECDSA', ['sign', 'verify']), ecdh: await check('ECDH', ['deriveBits']) };
  } catch (e) {
    return 'threw';
  }
})()`;
}

export function pkcs8Verdict(v: unknown): { readonly problems: string[]; readonly line: string } {
  const r = (typeof v === 'object' && v !== null ? v : {}) as { ecdsa?: unknown; ecdh?: unknown };
  const yes = (b: unknown) => (b === true ? 'yes' : 'no');
  const problems: string[] = [];
  if (r.ecdsa !== true) problems.push('a P-256 signing key\'s PKCS #8 does not end with its public half');
  if (r.ecdh !== true) problems.push('a P-256 box key\'s PKCS #8 does not end with its public half');
  return { problems, line: `key export: ECDSA tail ${yes(r.ecdsa)}, ECDH tail ${yes(r.ecdh)}` };
}

/**
 * The large record must go up as more files than the small one: its pages need a second segment (150 pages of 20 KiB
 * of hex compress to about 1.75 MB, past one segment's 1 MiB), and every other file of a vault (manifest, certificate,
 * vault file) is one each. As many or fewer means its pages never reached Drive, whatever the status says (found 5 Dec
 * 2026: a record restored from a backup made before sync was on uploaded none of its restored lines, and still said
 * in step). The folder holds only the large record's files when it is counted: the small one's go before its first run.
 */
export function bulkUploadProblem(small: number, large: number | string): string | undefined {
  if (typeof large !== 'number') return `the large record's files could not be counted (${large})`;
  return large >= small + 1 ? undefined : `the large record went up as ${large} file(s) against ${small} for the small one: its pages did not reach Drive`;
}

// ---- what the check prints ----

/** Whether a line would show something private: a secret given, any canary, an account, or a long run of hex. */
export function leaks(line: string, secrets: readonly string[]): boolean {
  if (secrets.some(s => s !== '' && line.includes(s))) return true;
  return /CANARY-/.test(line) || /@/.test(line) || /[0-9a-f]{32,}/i.test(line);
}

export interface SyncCheckArgs {
  readonly dry: boolean;
  /** invented pages in the large first upload's seed (20 KiB each: few rows to open, several segments to upload) */
  readonly bulk: number;
  /** how long after Turn sync on the large upload is locked */
  readonly lockAfterMs: number;
}

export function syncCheckArgs(rest: readonly string[]): SyncCheckArgs | undefined {
  let dry = false;
  let bulk = 300;
  let lockAfterMs = 4000;
  const count = (s: string | undefined, min: number) => (s !== undefined && /^\d{1,6}$/.test(s) && Number(s) >= min ? Number(s) : undefined);
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--dry') dry = true;
    else if (a === '--bulk') {
      const n = count(rest[++i], 1);
      if (n === undefined) return undefined;
      bulk = n;
    } else if (a === '--lock-after') {
      const n = count(rest[++i], 0);
      if (n === undefined) return undefined;
      lockAfterMs = n;
    } else return undefined;
  }
  return { dry, bulk, lockAfterMs };
}

// ---- on the emulator ----

const BULK_BYTES = 20_480;
const SEED_NAME = 'dc-seed-sync.dcbak';
const BULK_NAME = 'dc-seed-bulk.dcbak';

function stamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

const sh = (command: string, timeoutMs = 60_000) => adbOnTestPhone(['shell', command], timeoutMs).out;

/** Cue minutes far from now (three hours on), so no reminder fires during the run. */
function farCues(): { shown: number; private: number } {
  const sec = Number(sh('date +%s').trim());
  const minute = Number.isFinite(sec) ? Math.floor((sec % 86400) / 60) : 0;
  const shown = (minute + 180) % 1440 === 1439 ? 0 : (minute + 180) % 1440;
  return { shown, private: (shown + 2) % 1440 === 1439 ? (shown + 3) % 1440 : (shown + 2) % 1440 };
}

async function page(expression: string, timeoutMs = 30_000): Promise<{ readonly target: string; readonly value: unknown }> {
  return pageCall(expression, timeoutMs);
}

async function read(): Promise<PanelRead | undefined> {
  try {
    return panelReadOf((await page(panelRead(), 10_000)).value);
  } catch {
    return undefined;
  }
}

/**
 * Waits until `done` holds for the panel (one look a second), or `ms` pass, or `stop` says to stop waiting (`stopped`);
 * the last read either way.
 */
async function until(done: (r: PanelRead) => boolean, ms: number, stop?: () => boolean): Promise<{ readonly ok: boolean; readonly last: PanelRead | undefined; readonly seconds: number; readonly stopped?: true }> {
  const t0 = Date.now();
  let last: PanelRead | undefined;
  for (;;) {
    last = await read();
    if (last !== undefined && done(last)) return { ok: true, last, seconds: (Date.now() - t0) / 1000 };
    if (stop !== undefined && stop()) return { ok: false, last, seconds: (Date.now() - t0) / 1000, stopped: true };
    if (Date.now() - t0 > ms) return { ok: false, last, seconds: (Date.now() - t0) / 1000 };
    pause(1_000);
  }
}

const shown = (r: PanelRead | undefined) => (r === undefined ? 'no panel' : `status ${r.status ?? 'none'}, notes ${r.notes.join('/') || 'none'}, last ${r.said ?? 'none'}`);

/** DC_TESTS_BUILD=1 node scripts/android/checks/run.ts sync [--dry] [--bulk N] [--lock-after MS]. Exit 0 when every step passes; 3 when the owner's consent step is needed. */
export async function runSyncCheck(rest: readonly string[]): Promise<number> {
  const args = syncCheckArgs(rest);
  if (args === undefined) {
    console.log('usage: DC_TESTS_BUILD=1 node scripts/android/checks/run.ts sync [--dry] [--bulk N] [--lock-after MS]');
    return 2;
  }
  if (APP_ID !== TESTS_ID) {
    console.log('the sync check runs the tests app only (its panel and the tests project): set DC_TESTS_BUILD=1');
    return 2;
  }
  if (!existsSync(TESTS_APK)) {
    console.log('no tests APK; run npm run android:build-tests first');
    return 1;
  }
  const id = stamp(new Date());
  const dir = join('.local', 'android', `sync-${id}`);
  const logPath = join('.local', 'android', `sync-${id}.log`);
  mkdirSync(dir, { recursive: true });
  const secrets: string[] = [];
  const say = (line: string) => {
    const out = leaks(line, secrets) ? '(a line was held back: it would have shown private test data)' : line;
    console.log(out);
    appendFileSync(logPath, `${out}\n`);
  };
  const phone = emu();
  let made: Seed | undefined;
  const ctx: RunCtx = {
    dir,
    get seed() {
      if (made === undefined) throw new Error('no seed');
      return made;
    },
    set seed(value: Seed) { made = value; },
    cues: { shown: 0, private: 2 },
    seededAtSec: 0,
    note: () => { /* the a.ts helpers' notes can name screens' words: not printed here */ },
    save: (name, data) => { writeFileSync(join(dir, name), data); },
    install: () => '',
    reseed: () => Promise.reject(new Error('the sync check does not reseed')),
  };
  const started = Date.now();
  let failed = false;
  let ownerNeeded = false;
  let booted = false;
  let target = '';

  const step = async (name: typeof SYNC_STEPS[number], body: () => Promise<string[]>): Promise<boolean> => {
    const t0 = Date.now();
    let problems: string[];
    try {
      problems = await body();
    } catch (err) {
      problems = [err instanceof Error ? err.message : 'failed'];
    }
    for (const p of problems) say(`  problem: ${p}`);
    say(`${problems.length ? 'FAIL' : 'PASS'} ${name} (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
    if (problems.length) failed = true;
    return problems.length === 0;
  };

  /** Dry only: the stand-in Drive is the plugin instance's; a page made again (a new devtools target) needs it again. */
  const dryOn = async (why: string): Promise<void> => {
    if (!args.dry) return;
    const r = await page(`Capacitor.nativePromise('DriveSync', 'dry', { on: true }).then(() => 'on', e => 'refused ' + ((e && e.code) || ''))`);
    if (r.value !== 'on') throw new Error(`the dry switch answered ${String(r.value)}`);
    if (target !== '' && target !== r.target) say(`  dry: the page was made again (${why}); a fresh stand-in Drive from here`);
    target = r.target;
  };
  /** The dry switch holds only while the page is the same one: checked before every unlock. */
  const dryStill = async (why: string): Promise<void> => {
    if (!args.dry) return;
    const r = await page('1');
    if (r.target !== target) await dryOn(why);
  };

  const openPanel = async (): Promise<PanelRead> => {
    openSettings(phone, ctx);
    const w = await until(r => r.present, 30_000);
    if (!w.ok || w.last === undefined) throw new Error('the tests panel is not in Settings (is this the tests build?)');
    return w.last;
  };

  /** Presses Turn sync on, then waits for its answer and for in step. */
  const turnOn = async (passphrase: string): Promise<{ problems: string[]; seconds: number }> => {
    const pressed = (await page(panelTurnOn(passphrase))).value;
    if (pressed !== 'pressed') return { problems: [`Turn sync on was ${String(pressed)}`], seconds: 0 };
    // live: Google's screen coming up means there was no grant after all; nobody can answer it on this run's emulator
    const screenUp = () => !args.dry && googleOnTop(sh('dumpsys activity activities | grep topResumedActivity', 20_000));
    const w = await until(r => r.said !== undefined && r.said.startsWith('on:') && (r.said !== 'on:On' || r.status === 'in-step'), 300_000, screenUp);
    if (w.stopped === true) {
      ownerNeeded = true;
      return { problems: ['Google\'s consent screen came up during Turn sync on (the owner\'s consent step first)'], seconds: w.seconds };
    }
    const problems: string[] = [];
    if (w.last?.said !== 'on:On') problems.push(`turn on answered ${w.last?.said ?? 'nothing'}`);
    else if (w.last.status !== 'in-step') problems.push(`after turn on: ${shown(w.last)}`);
    if (w.last?.said === 'on:NotAuthorized') ownerNeeded = true;
    return { problems, seconds: w.seconds };
  };

  /** Counts the app folder's files through the panel; undefined with the reason when it can't. */
  const count = async (): Promise<number | string> => {
    // the panel clears its last count when a count starts, so the first count shown after the press is this one's
    if ((await page(panelClick('sync-count'))).value !== 'clicked') return 'the count button is not there';
    const w = await until(r => !r.busy && r.files !== undefined, 120_000);
    const n = Number(w.last?.files);
    return w.ok && Number.isInteger(n) ? n : `count answered ${w.last?.files ?? 'nothing'}`;
  };

  /** Deletes every file of the app folder through the panel; the number deleted, or the reason. */
  const deleteAll = async (): Promise<number | string> => {
    if ((await page(panelClick('sync-wipe-drive'))).value !== 'clicked') return 'the delete button is not there';
    const w = await until(r => !r.busy && r.said !== undefined && r.said.startsWith('deleted:'), 300_000);
    const n = Number(w.last?.said?.slice('deleted:'.length));
    return w.ok && Number.isInteger(n) ? n : `delete answered ${w.last?.said ?? 'nothing'}`;
  };

  /** Leaves the app (it locks), opens it again and unlocks it with the passphrase. */
  const lockAndUnlock = async (passphrase: string, why: string): Promise<void> => {
    phone.key('KEYCODE_HOME');
    pause(4_000);
    launch(phone, true);
    pause(1_500);
    await dryStill(why);
    unlock(phone, passphrase);
  };

  /** A fresh first run of the tests app from an invented seed, restored on the welcome screen and unlocked. */
  const firstRun = async (name: string, bulk?: number): Promise<void> => {
    sh(`am force-stop ${APP_ID}`);
    sh(`pm clear ${APP_ID}`);
    pause(1_000);
    made = await seed(Date.now(), farCues(), bulk === undefined ? undefined : { bulk, bytesEach: BULK_BYTES });
    secrets.push(made.passphrase, made.recoveryCode, ...Object.values(made.canaries));
    pushSeed(ctx, name);
    launch(phone, true);
    if (!phone.waitFor(/Restore from a backup instead/i, 60_000)) throw new Error('the welcome screen did not offer restore');
    try {
      restoreSeed(phone, ctx, name, true);
    } catch (err) {
      // a large record takes longer than the helper's minute to open after its restore: wait up to five more
      if (!(err instanceof Error) || !err.message.startsWith('the record did not open')) throw err;
      const t0 = Date.now();
      while (!pastLock(phone.dump()) && Date.now() - t0 < 300_000) pause(2_000);
      if (!pastLock(phone.dump())) throw err;
      say(`  the restored record took ${((Date.now() - t0) / 1000 + 60).toFixed(0)} s to open`);
    }
    target = '';
    await dryOn('a fresh first run');
    await accountAgain();
  };

  /** Live only: right after the reset, one silent ask naming the emulator's one Google account (afterResetVerdict). */
  const accountAgain = async (): Promise<void> => {
    if (args.dry) return;
    const { account, line } = runAccount();
    say(`  ${line}`);
    const v = afterResetVerdict((await page(authorizeScopes(account))).value);
    say(`  ${v.line}`);
    if (v.ownerNeeded) ownerNeeded = true;
    if (v.problems.length > 0) throw new Error(v.problems.join('; '));
  };

  try {
    say(`sync check (${args.dry ? 'dry: the stand-in Drive' : 'live: the tests Google account'}); free memory before the emulator: ${(freemem() / GB).toFixed(1)} GB`);
    booted = await startEmulator();
    if (!booted) throw new Error('the emulator did not start');
    adbOnTestPhone(['root'], 60_000);
    adbOnTestPhone(['wait-for-device'], 120_000);
    if (sh('getprop ro.build.type').trim() !== 'userdebug') throw new Error('the panel is driven through devtools, which needs a userdebug image');
    sh('am wait-for-broadcast-idle', 180_000);

    if (!(await step('install', async () => {
      const problems: string[] = [];
      await smokeSteps({ releaseApk: TESTS_APK, releaseSigned: true, checkEdge: false }, (s, ok, detail) => {
        if (!ok) problems.push(`smoke: ${s}${detail ? ` (${detail})` : ''}`);
      });
      return problems;
    }))) throw new Error('stopped: the tests app is not installed');

    if (!(await step('Google consent', async () => {
      if (args.dry) { say('  consent: dry (no Google): not asked'); return []; }
      await launchFresh();
      const { account, line } = runAccount();
      say(`  ${line}`);
      const v = consentVerdict((await page(authorizeScopes(account))).value);
      say(`  ${v.line}`);
      if (v.ownerNeeded) ownerNeeded = true;
      return v.problems;
    }))) throw new Error(ownerNeeded ? 'stopped: Google holds no grant for the tests app yet' : 'stopped: Google could not be asked for the grant');

    if (!(await step('first run (seed restored)', async () => { await firstRun(SEED_NAME); return []; }))) throw new Error('stopped: no record to sync');
    const passphrase = made!.passphrase;

    let on = false;
    await step('turn on', async () => {
      await openPanel();
      const r = await turnOn(passphrase);
      if (r.problems.length === 0) say(`  turn on: in step after ${r.seconds.toFixed(1)} s`);
      on = r.problems.length === 0;
      return r.problems;
    });
    if (!on) throw new Error(ownerNeeded ? 'stopped: Google gave no token (the owner\'s consent step first)' : 'stopped: sync did not turn on');

    await step('scopes', async () => {
      if (args.dry) { say('  scopes: dry (no Google): not asked'); return []; }
      const v = scopeVerdict((await page(authorizeScopes())).value);
      say(`  ${v.line}`);
      return v.problems;
    });

    await step('key export', async () => {
      const v = pkcs8Verdict((await page(pkcs8Probe())).value);
      say(`  ${v.line}`);
      return v.problems;
    });

    let before = 0;
    await step('count', async () => {
      const n = await count();
      if (typeof n === 'string') return [n];
      before = n;
      say(`  ${n} file(s) in the app folder`);
      return n > 0 ? [] : ['the app folder is empty after turn on'];
    });

    await step('delete my Drive files', async () => {
      const deleted = await deleteAll();
      if (typeof deleted === 'string') return [deleted];
      const after = await count();
      say(`  deleted ${deleted} file(s); ${typeof after === 'number' ? after : '?'} left`);
      const problems: string[] = [];
      if (deleted < before) problems.push(`deleted ${deleted}, fewer than the ${before} counted`);
      if (after !== 0) problems.push(`the folder holds ${String(after)} file(s) after the delete`);
      return problems;
    });

    await step('lock and unlock: back in step', async () => {
      const t0 = Date.now();
      await lockAndUnlock(passphrase, 'after the lock');
      await openPanel();
      const w = await until(r => r.status === 'in-step', 300_000);
      const n = await count();
      say(`  in step ${((Date.now() - t0) / 1000).toFixed(1)} s after the lock; ${typeof n === 'number' ? n : '?'} file(s) in the app folder again`);
      const problems: string[] = [];
      if (!w.ok) problems.push(`not back in step: ${shown(w.last)}`);
      if (typeof n !== 'number' || n < before) problems.push(`the files did not all come back (${String(n)} of ${before})`);
      return problems;
    });

    let bulkPass = '';
    let finishedBeforeLock = false;
    await step('large first upload: lock during it', async () => {
      // the small record's files go first, so the count after the large upload is the large record's alone (on the
      // tests Drive they would otherwise stay beside it; in the dry run the stand-in folder goes with the app's data)
      const cleared = await deleteAll();
      if (typeof cleared === 'string') return [`the small record's files could not be deleted first (${cleared})`];
      say(`  the small record's ${cleared} file(s) deleted first`);
      await firstRun(BULK_NAME, args.bulk);
      bulkPass = made!.passphrase;
      say(`  another invented vault with ${args.bulk} extra page(s) of ${BULK_BYTES} characters`);
      await openPanel();
      const pressed = (await page(panelTurnOn(bulkPass))).value;
      if (pressed !== 'pressed') return [`Turn sync on was ${String(pressed)}`];
      pause(args.lockAfterMs);
      const at = await read();
      finishedBeforeLock = at?.said === 'on:On';
      say(`  at the lock (${args.lockAfterMs} ms after Turn sync on): ${at?.busy === true ? 'still turning on' : 'turn on answered'}; ${shown(at)}`);
      if (finishedBeforeLock) say('  the upload finished before the lock: this run does not show a lock part-way (raise --bulk or lower --lock-after)');
      phone.key('KEYCODE_HOME');
      pause(4_000);
      return finishedBeforeLock ? ['the lock did not land during the upload'] : [];
    });

    await step('unlock: resumed', async () => {
      const t0 = Date.now();
      launch(phone, true);
      pause(1_500);
      await dryStill('after the lock part-way');
      unlock(phone, bulkPass);
      const first = await openPanel();
      if (first.status === 'off') {
        say('  sync was still off here (the lock came before the keys were kept): turned on again');
        const again = await turnOn(bulkPass);
        if (again.problems.length) return again.problems;
      }
      const w = await until(r => r.status === 'in-step', 600_000);
      const n = await count();
      say(`  in step ${((Date.now() - t0) / 1000).toFixed(1)} s after the unlock; ${typeof n === 'number' ? n : '?'} file(s) in the app folder`);
      const problems = w.ok ? [] : [`not in step: ${shown(w.last)}`];
      const upload = bulkUploadProblem(before, n);
      if (upload !== undefined) problems.push(upload);
      return problems;
    });

    await step('tidy the test folder', async () => {
      const deleted = await deleteAll();
      if (typeof deleted === 'string') return [deleted];
      const left = await count();
      say(`  deleted ${deleted} file(s); ${typeof left === 'number' ? left : '?'} left`);
      return left === 0 ? [] : [`the test folder still holds ${String(left)} file(s)`];
    });
  } catch (err) {
    say(`FAIL ${err instanceof Error ? err.message : 'setup'}`);
    failed = true;
  } finally {
    if (booted) {
      try { sh(`am force-stop ${APP_ID}`); } catch { /* the emulator may already be gone */ }
      try { sh(`rm -f /sdcard/Download/${SEED_NAME} /sdcard/Download/${BULK_NAME}`); } catch { /* gone */ }
      const stopped = await stopEmulator();
      say(stopped ? 'emulator stopped' : 'FAIL emulator stop');
      if (!stopped) failed = true;
    }
  }
  const wall = ((Date.now() - started) / 60_000).toFixed(1);
  say(syncEndLine({ failed, ownerNeeded, wall }));
  return failed ? (ownerNeeded ? 3 : 1) : 0;
}
