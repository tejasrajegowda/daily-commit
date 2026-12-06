// Task 6.2: the two-device pass. DC_TESTS_BUILD=1 node scripts/android/checks/run.ts pair --dry | --tablet <serial> [--stand-in] [--owner-wait S] [--from <step>]
// Behind the emulator's RAM gate (startEmulator), with the tests app only. Side A is the test emulator's tests app
// (user 0), driven through devtools. Side B is read from its screen (the panel's ⟦mark=value⟧ tags) and pressed by
// its buttons' words, exactly as the tablet is:
// - live (--tablet): B is the tablet's Tests user, through the tablet lane (every command inside the gate's check
//   that the Tests user is on screen); A talks to the tests Google account; the owner's hands do the joins and taps,
//   told in plain words (pairPlan.ts ownerWords), and the check waits on both panels' marks;
// - live with --stand-in: the check presses both panels itself (B's by their words on the tablet's Tests user, A's
//   through devtools) and compares the two codes; it waits for the owner only where a person is needed: Google's
//   screen on the tablet (its account chooser after the tests app's data is cleared; nothing of that screen is read
//   but that it is Google's) and Step 2's hand edits (he creates <run folder>/owner-done when they are made). A wait
//   that runs out stops the run with exit 3 and the command that carries on from that step;
// - dry (--dry): B is the same emulator's second Android user, made for it, its tests app in dry mode; Drive is
//   carried by the host between turns (DriveSync.dryFolder: the folder read after each side's turn and loaded into
//   the next side's stand-in), while the side not in its turn is in the background, locked. The stand-in presses
//   what the owner would.
// What it keeps and prints: step names, statuses, marks (states, kinds, counts, digests), timings. Never a passphrase,
// a code typed, a canary, an account or anything of the record: every line passes `leaks` first.
import { appendFileSync, existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { freemem } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { TESTS_APK } from '../apk-check.ts';
import { ACTIVITY, APP_ID, TESTS_ID } from '../appId.ts';
import { adbOnTestPhone, driver, emu, nodesOf, pause, type DeviceIo, type Emu, type UiNode } from '../drive.ts';
import { startEmulator, stopEmulator } from '../emulator.ts';
import { GB } from '../memory.ts';
import { smokeSteps } from '../smoke.ts';
import { dismissKeyguard, enterDigits, launch, openSettings, pastLock, pushSeed, restoreSeed, scrollTo, unlock, type RunCtx } from './a.ts';
import { hierarchyOf, tabletAdb } from './guard.ts';
import {
  codesProblem, digestProblem, FIELD_LABEL, fieldAfter, folderOf, GOOGLE_ACCOUNT_WORDS, joinEnded, lockScreenShown, markOf, marksFromPage, marksFromScreen, ownerWords, PAIR_STEPS, pageFolder, pageMarks,
  pageLockShown, pagePress, pageType, pairArgs, pairEndLine, pidOfUser, PRESS_TEXT, refusedOnceProblem, screenAsleep, screenSplit, wordsOffProblems, type Marks, type PairStep,
} from './pairPlan.ts';
import { runAccount } from './socketRuns.ts';
import { seed, type Seed } from './seed.ts';
import { CLEAR_TESTS_DATA, forTestsUser, TESTS_SCREEN_DUMP, TESTS_WAKEFULNESS } from './shellAllow.ts';
import { afterResetVerdict, authorizeScopes, leaks, panelTurnOn } from './sync.ts';

/**
 * The first of the local ports the devtools calls take, one after another. Each call takes a new one: fetch keeps an
 * HTTP connection open per port, and a connection made through an earlier forward would still reach the other user's
 * app (found in the dry run: its page list came from A while the websocket went to B).
 */
const DEVTOOLS_PORT = 9341;
const DEVTOOLS_PORTS = 40;
let devtoolsCalls = 0;
const SEED_NAME = 'dc-seed-pair.dcbak';
/** The dry run's second Android user's name (its id is whatever Android gives it). */
const DRY_USER_NAME = 'dc-pair-b';
/** The own code each joined side B sets up: invented, six digits. */
const B_CODE = '246813';

const sh = (command: string, timeoutMs = 60_000) => adbOnTestPhone(['shell', command], timeoutMs).out;

function stamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

const textsOf = (nodes: readonly UiNode[]): string[] => nodes.flatMap(n => [n.text, n.desc]).filter(t => t !== '');
const exact = (s: string) => new RegExp(`^${s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
const containing = (s: string) => new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');

/** One Runtime.evaluate in the page of the tests app's process in one Android user of the emulator. */
async function pageIn(user: number, expression: string, timeoutMs = 30_000): Promise<unknown> {
  const pid = pidOfUser(sh('ps -A -o PID,USER,NAME'), user, TESTS_ID);
  if (pid === undefined) throw new Error(`the tests app is not running in user ${user}`);
  const port = DEVTOOLS_PORT + (devtoolsCalls++ % DEVTOOLS_PORTS);
  const fwd = adbOnTestPhone(['forward', `tcp:${port}`, `localabstract:webview_devtools_remote_${pid}`], 20_000);
  if (fwd.code !== 0) throw new Error('the devtools socket could not be forwarded');
  try {
    const listed = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(5_000), keepalive: false });
    const pages = (await listed.json()) as { type?: string; url?: string; webSocketDebuggerUrl?: string }[];
    const page = pages.find(p => p.type === 'page' && (p.url ?? '').startsWith('https://localhost'));
    if (page?.webSocketDebuggerUrl === undefined) throw new Error('the app\'s page is not offered by devtools');
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    try {
      return await new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('the page did not answer in time')), timeoutMs);
        ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('the devtools connection failed')); });
        ws.addEventListener('open', () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } })));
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
    adbOnTestPhone(['forward', '--remove', `tcp:${port}`], 20_000);
  }
}

/** A step that needs the owner, who did not come in the time the run waits for him: the run stops (exit 3). */
class OwnerNeeded extends Error {
  constructor(what: string) {
    super(what);
    this.name = 'OwnerNeeded';
  }
}

/**
 * The tablet's Tests user as a driver: every command through the tablet lane, the screen read whole and split
 * (screenSplit): only the tests app's nodes go on, and `google` hears whether Google's screen is up at each read.
 */
function tabletDriver(serial: string, google: (up: boolean) => void): Emu {
  const io: DeviceIo = {
    shell: command => tabletAdb(['-s', serial, 'shell', forTestsUser(command)]),
    execOut: () => new Uint8Array(0),
    dump() {
      const xml = hierarchyOf(tabletAdb(['-s', serial, 'shell', TESTS_SCREEN_DUMP]).out);
      if (xml === '') return undefined;
      const read = screenSplit(nodesOf(xml), TESTS_ID);
      google(read.google);
      return { xml: '', nodes: read.own };
    },
    finger() { throw new Error('the fingerprint is the owner\'s'); },
  };
  return driver(io);
}

/** DC_TESTS_BUILD=1 node scripts/android/checks/run.ts pair --dry | --tablet <serial> [--from <step>]. Exit 0 when every step passes. */
export async function runPairCheck(rest: readonly string[]): Promise<number> {
  const args = pairArgs(rest);
  if (args === undefined) {
    console.log(`usage: DC_TESTS_BUILD=1 node scripts/android/checks/run.ts pair --dry | --tablet <serial> [--stand-in] [--owner-wait S] [--from "<step>"]\n  steps: ${PAIR_STEPS.join(' · ')}`);
    return 2;
  }
  if (APP_ID !== TESTS_ID) {
    console.log('the two-device pass runs the tests app only: set DC_TESTS_BUILD=1');
    return 2;
  }
  if (!existsSync(TESTS_APK)) {
    console.log('no tests APK; run npm run android:build-tests first');
    return 1;
  }
  const id = stamp(new Date());
  const dir = join('.local', 'android', `pair-${id}`);
  const logPath = join('.local', 'android', `pair-${id}.log`);
  mkdirSync(dir, { recursive: true });
  const secrets: string[] = [B_CODE];
  const say = (line: string) => {
    const out = leaks(line, secrets) ? '(a line was held back: it would have shown private test data)' : line;
    console.log(out);
    appendFileSync(logPath, `${out}\n`);
  };
  const phone = emu();
  let made: Seed | undefined;
  const ctx: RunCtx = {
    dir,
    get seed() { if (made === undefined) throw new Error('no seed'); return made; },
    set seed(value: Seed) { made = value; },
    cues: { shown: 0, private: 2 },
    seededAtSec: 0,
    note: () => {},
    save: (name, data) => { writeFileSync(join(dir, name), data); },
    install: () => '',
    reseed: () => Promise.reject(new Error('the pair check does not reseed')),
  };

  // ---- the sides ----
  let userB = 10;                      // dry: the second Android user's id, read when it is made
  let googleUp = false;                // live: Google's screen was up on the tablet at the last read
  const screenB: Emu = args.dry ? phone : tabletDriver(args.serial!, up => { googleUp = up; });
  /** Who presses the panels' buttons: the check (dry, or live with --stand-in), or the owner. */
  const hands = args.dry || args.standIn;
  /** the folder the host carries between the sides (dry only) */
  let folder = '{"files":[]}';
  let front: 'A' | 'B' | undefined;

  const marksA = async (): Promise<Marks | undefined> => {
    try { return marksFromPage(await pageIn(0, pageMarks(), 10_000)); } catch { return undefined; }
  };
  /**
   * Live: Google's screen is up on the tablet (its account chooser, after the tests app's data was cleared). The owner
   * is told what to tap and waited for; the screen is read for nothing but whether it is still Google's. A wait that
   * runs out closes that screen with Back (no choice made) and stops the run for the owner.
   */
  const ownerAtGoogle = (): void => {
    if (args.dry || !googleUp) return;
    for (const w of GOOGLE_ACCOUNT_WORDS) say(`  OWNER NEEDED: ${w}`);
    say(`  (waiting up to ${args.ownerWaitS} s)`);
    const t0 = Date.now();
    while (Date.now() - t0 < args.ownerWaitS * 1000) {
      pause(2_000);
      screenB.dump();
      if (!googleUp) {
        say(`  Google's screen was answered after ${((Date.now() - t0) / 1000).toFixed(0)} s`);
        pause(1_500);
        return;
      }
    }
    screenB.key('KEYCODE_BACK');
    pause(2_000);
    screenB.dump();
    say(`  nobody answered Google's screen; it was closed with Back${googleUp ? ' (it is still up)' : ''}`);
    throw new OwnerNeeded('Google\'s account screen on the tablet needs the owner');
  };
  /**
   * Live: the tablet's screen woken if it fell asleep during a wait (the guarded wake presses power only while the
   * screen reads as asleep), and its keyguard put away, so a read or a tap meets the app.
   */
  const wakeB = (): void => {
    if (args.dry) return;
    if (screenAsleep(tabletAdb(['-s', args.serial!, 'shell', TESTS_WAKEFULNESS]).out)) {
      screenB.shell('input keyevent KEYCODE_WAKEUP');  // the guarded power key: pressed only while it reads as asleep
      // the keyguard is put away only once the screen is on (put away at once, the app started behind it: 7 Dec run 1)
      const t0 = Date.now();
      while (screenAsleep(tabletAdb(['-s', args.serial!, 'shell', TESTS_WAKEFULNESS]).out) && Date.now() - t0 < 5_000) pause(500);
      pause(1_000);
    }
    screenB.shell('wm dismiss-keyguard');
  };
  const marksB = (): Marks => {
    wakeB();
    const m = marksFromScreen(textsOf(screenB.dump()));
    if (!googleUp) return m;
    ownerAtGoogle();
    return marksFromScreen(textsOf(screenB.dump()));
  };
  const pressA = async (mark: string, nth = 0): Promise<void> => {
    const r = await pageIn(0, pagePress(mark, nth));
    if (r !== 'clicked') throw new Error(`A: ${mark} was ${String(r)}`);
  };
  const typeA = async (mark: string, text: string): Promise<void> => {
    const r = await pageIn(0, pageType(mark, text));
    if (r !== 'typed') throw new Error(`A: the field ${mark} was ${String(r)}`);
  };
  /** B's button by its words, scrolled into view first (the stand-in's press in the dry run). */
  const pressB = (mark: string): void => {
    wakeB();
    const label = exact(PRESS_TEXT[mark]!);
    scrollTo(screenB, label);
    screenB.tap(label, 20_000);
  };
  const typeB = (mark: string, text: string): void => {
    wakeB();
    const label = FIELD_LABEL[mark]!;
    scrollTo(screenB, exact(label));
    const field = fieldAfter(screenB.dump(), label);
    if (field === undefined) throw new Error(`B: no field after "${label}"`);
    const [x0, y0, x1, y1] = field.bounds;
    screenB.shell(`input tap ${Math.round((x0 + x1) / 2)} ${Math.round((y0 + y1) / 2)}`);
    pause(400);
    screenB.type(text);
    pause(300);
    screenB.key('KEYCODE_BACK');                     // the keyboard down again, so the buttons are where the dump says
    pause(400);
  };
  /** Waits until `done` holds for a side's marks (a look every 1.5 s), or `ms` pass. */
  const until = async (side: 'A' | 'B', done: (m: Marks) => boolean, ms: number): Promise<{ readonly ok: boolean; readonly last: Marks | undefined }> => {
    const t0 = Date.now();
    for (;;) {
      const m = side === 'A' ? await marksA() : marksB();
      if (m !== undefined && done(m)) return { ok: true, last: m };
      if (Date.now() - t0 > ms) return { ok: false, last: m };
      pause(1_500);
    }
  };
  const shownMarks = (m: Marks | undefined) => (m === undefined ? 'no panel' : [...m].map(([a, xs]) => `${a}=${xs.join('/')}`).join(' ').slice(0, 400) || 'no marks');

  /** Dry: the stand-in Drive switched on in a side's page and the host's folder loaded into it. */
  const loadInto = async (user: number): Promise<void> => {
    if (!args.dry) return;
    const on = await pageIn(user, `Capacitor.nativePromise('DriveSync', 'dry', { on: true }).then(() => 'on', e => 'refused ' + ((e && e.code) || ''))`);
    if (on !== 'on') throw new Error(`the dry switch answered ${String(on)}`);
    if (folderOf(await pageIn(user, pageFolder(folder))) === undefined) throw new Error('the folder was not loaded');
  };
  /** Dry: the side's folder taken back by the host after its turn. */
  const takeFrom = async (user: number): Promise<void> => {
    if (!args.dry) return;
    const f = folderOf(await pageIn(user, pageFolder()));
    if (f === undefined) throw new Error('the folder could not be read back');
    folder = f;
  };
  /** Dry: the host's folder loaded into a side whose dry Drive is already on, without bringing it to the front. */
  const relayInto = async (user: number): Promise<void> => {
    if (folderOf(await pageIn(user, pageFolder(folder))) === undefined) throw new Error('the folder was not loaded');
  };
  /**
   * Dry: one turn of side B while A stays in front (A's approval lives only while A is unlocked, R5-2, and switching
   * the emulator's user would lock it): A's folder to the host, then into B's page, B's "Check now", B's folder back
   * to the host and into A. B's page runs in the background (its tests panel answers devtools there).
   */
  const stepBehindA = async (): Promise<Marks | undefined> => {
    await takeFrom(0);
    await relayInto(userB);
    const pressed = await pageIn(userB, pagePress('join-step'));
    if (pressed !== 'clicked') throw new Error(`B: Check now was ${String(pressed)}`);
    let marks: Marks | undefined;
    for (let i = 0; i < 20; i++) {
      pause(1_000);
      marks = marksFromPage(await pageIn(userB, pageMarks(), 10_000));
      if (markOf(marks, 'join-code') !== undefined) break;
      if (i % 5 === 4) await pageIn(userB, pagePress('join-step'));   // a step that met a Drive hiccup: once more
    }
    await takeFrom(userB);
    await relayInto(0);
    return marks;
  };
  /**
   * Dry: B taps "They match" and moves its join behind A: A's folder (with its answer) into B's page, the tap, then
   * "Check now" until the join ends; a kept join moves B's page on to its lock screen. Answers joinEnded's verdict.
   */
  const joinBehindA = async (): Promise<string | undefined> => {
    await takeFrom(0);
    await relayInto(userB);
    const tapped = await pageIn(userB, pagePress('join-match'));
    if (tapped !== 'clicked') throw new Error(`B: They match was ${String(tapped)}`);
    for (let i = 0; i < 60; i++) {
      pause(1_000);
      const locked = (await pageIn(userB, pageLockShown(), 10_000)) === true;
      const ended = joinEnded(markOf(marksFromPage(await pageIn(userB, pageMarks(), 10_000)), 'join-said'), locked);
      if (ended !== undefined) return ended;
      await pageIn(userB, pagePress('join-step'));        // 'absent' once the panel has gone: the next look says why
    }
    return undefined;
  };
  /** Live: the tablet's screen read until the join ends (its answer, or the lock screen that replaces the panel). */
  const joinOnScreen = async (ms = 600_000): Promise<string | undefined> => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      wakeB();
      let texts = textsOf(screenB.dump());
      if (googleUp) { ownerAtGoogle(); texts = textsOf(screenB.dump()); }
      const ended = joinEnded(markOf(marksFromScreen(texts), 'join-said'), lockScreenShown(texts));
      if (ended !== undefined) return ended;
      pause(1_500);
    }
    return undefined;
  };
  /** Dry: waits until a side's folder is no longer `before` (its push landed), a look every 2 s, for `ms` at most. */
  const folderMoved = async (user: number, before: string | undefined, ms: number): Promise<boolean> => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      pause(2_000);
      const now = folderOf(await pageIn(user, pageFolder()));
      if (now !== undefined && now !== before) return true;
    }
    return false;
  };
  const filesInFolder = (): number => { try { return (JSON.parse(folder) as { files: unknown[] }).files.length; } catch { return -1; } };

  /** Brings a side to the front (dry: switches the emulator's Android user; the other side's app leaves and locks). */
  const toFront = async (side: 'A' | 'B'): Promise<void> => {
    if (!args.dry) { front = side; return; }
    if (front === side) return;
    if (front !== undefined) await takeFrom(front === 'A' ? 0 : userB);
    const user = side === 'A' ? 0 : userB;
    sh(`am switch-user ${user}`);
    const t0 = Date.now();
    while (sh('am get-current-user').trim() !== String(user) && Date.now() - t0 < 60_000) pause(1_000);
    pause(3_000);
    sh('wm dismiss-keyguard');
    dismissKeyguard(phone);                          // a user coming back can be behind its keyguard
    await appUp(user);
    front = side;
    await loadInto(user);
  };

  /**
   * The tests app started in a user and ready: its process up, its window in front, its page answering devtools.
   * A user's first start is cold and slow (several seconds), so it is asked again every 20 s, for two minutes at most.
   */
  const appUp = async (user: number): Promise<void> => {
    const t0 = Date.now();
    let asked = 0;
    let seen = '';
    for (;;) {
      if (Date.now() - asked > 20_000) {
        sh(`am start --user ${user} -W -n ${TESTS_ID}/${ACTIVITY}`, 120_000);
        asked = Date.now();
      }
      const focus = sh('dumpsys window | grep mCurrentFocus');
      const inFront = focus.includes(`${TESTS_ID}/`) && (user === 0 ? !/ u\d+ app\.dailycommit\.tests\//.test(focus) || / u0 app\.dailycommit\.tests\//.test(focus) : focus.includes(` u${user} ${TESTS_ID}/`));
      const pid = pidOfUser(sh('ps -A -o PID,USER,NAME'), user, TESTS_ID);
      let page = 'not asked';
      if (inFront && pid !== undefined) {
        try {
          const ready = await pageIn(user, `typeof Capacitor === 'object' && document.readyState === 'complete'`, 10_000);
          if (ready === true) return;
          page = `answered ${String(ready)}`;
        } catch (err) {
          page = err instanceof Error ? err.message : 'failed';
        }
      }
      seen = `in front ${inFront ? 'yes' : 'no'}, process ${pid === undefined ? 'no' : 'yes'}, page ${page}`;
      if (Date.now() - t0 > 120_000) throw new Error(`the tests app did not come up in user ${user} (${seen})`);
      pause(2_000);
    }
  };

  /** A's record open and its panel shown (A unlocks with the seed's passphrase). */
  const openA = async (): Promise<void> => {
    await toFront('A');
    if (!pastLock(phone.dump())) unlock(phone, ctx.seed.passphrase);
    openSettings(phone, ctx);
    const w = await until('A', m => m.has('sync-status'), 30_000);
    if (!w.ok) throw new Error('A\'s tests panel is not in Settings');
  };
  /** B's record open with its own code (the stand-in's; the owner's in the live run) and its panel shown. */
  const openB = async (): Promise<void> => {
    await toFront('B');
    if (hands) {
      try {
        if (!pastLock(screenB.dump())) enterDigits(screenB, B_CODE, 'Open');
        openSettings(screenB, ctx);
      } catch (err) {
        if (!args.dry) throw err;
        // the tests app tags its lock machine's state (a kind only): says why B shows nothing
        const tagged = await pageIn(userB, `((document.querySelector('[data-tag="lock-state"]') || {}).textContent || 'no tag') + ' | ' + (document.documentElement.dataset.dcError || 'no error kept')`, 10_000).catch(() => 'not asked');
        ctx.save('b-not-open.txt', String(tagged));      // the run's own folder under .local (ignored); invented data only
        throw new Error(`${err instanceof Error ? err.message : 'B did not open'}; B's lock state ${String(tagged).slice(0, 360)}`);
      }
    } else {
      say('  owner: on the tablet, open Daily Commit (tests) with its own code, then Plan › Settings, down to "Sync (tests)"');
    }
    const w = await until('B', m => m.has('sync-status'), args.dry ? 60_000 : 600_000);
    if (!w.ok) throw new Error('B\'s tests panel is not on screen');
  };
  /** B's tests app with no data at all: its first screen, the join panel shown. */
  const freshB = async (): Promise<void> => {
    if (args.dry) {
      sh(`am force-stop --user ${userB} ${TESTS_ID}`);
      sh(`pm clear --user ${userB} ${TESTS_ID}`);
      front = undefined;
      await toFront('B');
    } else {
      wakeB();
      tabletAdb(['-s', args.serial!, 'shell', CLEAR_TESTS_DATA]);
      tabletAdb(['-s', args.serial!, 'shell', forTestsUser(`am start -W -n ${TESTS_ID}/${ACTIVITY}`)], 120_000);
    }
    if (!screenB.waitFor(containing('Join a synced vault (tests)'), 60_000)) {
      scrollTo(screenB, containing('Join a synced vault (tests)'));
    }
  };

  const ownerSays = async (step: PairStep): Promise<void> => {
    const words = ownerWords(step);
    if (words.length === 0) return;
    for (const w of words) say(`  ${args.dry ? '(stand-in) ' : 'owner: '}${w}`);
  };
  /**
   * Live: waits for the owner to finish a step by hand. At a terminal he presses Enter; otherwise (a stand-in run, or
   * no terminal) he, or the chat for him, creates the file <run folder>/owner-done, which is set aside once seen.
   */
  let ownerDone = 0;
  const waitOwner = async (prompt: string): Promise<void> => {
    if (args.dry) return;
    if (!args.standIn && process.stdin.isTTY) {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try { await rl.question(`  ${prompt} (press Enter when done) `); } finally { rl.close(); }
      return;
    }
    const flag = join(dir, 'owner-done');
    say(`  OWNER NEEDED: ${prompt}; then create ${flag} (waiting up to ${args.ownerWaitS} s)`);
    const t0 = Date.now();
    while (Date.now() - t0 < args.ownerWaitS * 1000) {
      if (existsSync(flag)) {
        renameSync(flag, join(dir, `owner-done-${++ownerDone}.seen`));
        say(`  the owner said done after ${((Date.now() - t0) / 1000).toFixed(0)} s`);
        return;
      }
      pause(2_000);
    }
    throw new OwnerNeeded(`the owner's step was not done: ${prompt}`);
  };

  /** One join by approval: B asks, A approves with `wordsOn`, both tap; ends with B joined and opened, in step. */
  const joinByApproval = async (wordsOn: boolean): Promise<string[]> => {
    const problems: string[] = [];
    await freshB();
    if (hands) {
      typeB('join-code-input', B_CODE);
      pressB('join-start');
    }
    const asked = await until('B', m => markOf(m, 'join-state') === 'requested', args.dry ? 60_000 : hands ? 180_000 : 600_000);
    if (!asked.ok) return [`B did not ask to join: ${shownMarks(asked.last)}`];
    await openA();
    await pressA('approve-start');
    const waiting = await until('A', m => markOf(m, 'approve-state') === 'waiting', 60_000);
    if (!waiting.ok) return [`A took no request: ${shownMarks(waiting.last)}`];
    // B reveals and shows its code: live by itself on the tablet; dry with one step behind A, which stays unlocked
    const codeB = args.dry ? await stepBehindA() : (await until('B', m => markOf(m, 'join-code') !== undefined, 600_000)).last;
    const codeA = await until('A', m => markOf(m, 'approve-code') !== undefined, 120_000);
    const codes = codesProblem(markOf(codeA.last, 'approve-code'), markOf(codeB, 'join-code'));
    say(`  codes: ${codes === undefined ? 'the same on both' : codes}`);
    if (codes !== undefined) {
      // the refuse button is offered only beside a code; with none on A there is nothing to refuse
      if (args.dry && markOf(codeA.last, 'approve-code') !== undefined) await pressA('approve-refuse');
      return [codes];
    }
    await typeA('approve-secret', ctx.seed.passphrase);
    if (hands) await pressA(wordsOn ? 'approve-on' : 'approve-off');
    else await waitOwner(`tap "They match: approve, words ${wordsOn ? 'on' : 'off'}" on A`);
    const yes = await until('A', m => (markOf(m, 'approve-said') ?? '').startsWith('approved:'), args.dry ? 60_000 : 600_000);
    if (markOf(yes.last, 'approve-said') !== `approved:${wordsOn ? 'on' : 'off'}`) return [`A's approval: ${markOf(yes.last, 'approve-said') ?? 'none'}`];
    // B's tap and its last steps: dry behind A again (bringing B's user to the front restarts B's page, and the join
    // it holds lives only in that page); live on the tablet, where the owner taps
    if (args.standIn) pressB('join-match');          // the stand-in's tap on the tablet, where the owner would tap
    const ended = args.dry ? await joinBehindA() : await joinOnScreen();
    if (ended !== 'join:Joined') return [`B's join: ${ended ?? 'none'}`];
    await toFront('B');
    // the lock screen: a device without the words offers no passphrase
    if (!lockScreenShown(textsOf(screenB.dump()))) screenB.waitFor(/^locked$/i, 30_000);
    const lockNodes = screenB.dump();
    const passphraseOffered = textsOf(lockNodes).some(t => /^Use your passphrase$/i.test(t));
    await openB();
    const inStep = await until('B', m => markOf(m, 'sync-status') === 'in-step', 300_000);
    if (!inStep.ok) problems.push(`B not in step: ${shownMarks(inStep.last)}`);
    if (!wordsOn) problems.push(...wordsOffProblems(inStep.last ?? new Map(), passphraseOffered));
    else if (markOf(inStep.last, 'sync-kind') !== 'full') problems.push('B says it holds no words');
    await takeFrom(userB);
    say(`  B joined, words ${wordsOn ? 'on' : 'off'}; ${args.dry ? `${filesInFolder()} file(s) in the folder` : 'in step'}`);
    return problems;
  };

  const digestOf = async (side: 'A' | 'B'): Promise<string | undefined> => {
    if (side === 'A') {
      await openA();
      await pressA('digest');
      return markOf((await until('A', m => m.has('sync-digest'), 30_000)).last, 'sync-digest');
    }
    await openB();
    pressB('digest');
    return markOf((await until('B', m => m.has('sync-digest'), 30_000)).last, 'sync-digest');
  };

  // ---- the run ----
  const started = Date.now();
  let failed = false;
  let booted = false;
  let ownerAt: PairStep | undefined;
  const fromIndex = PAIR_STEPS.indexOf(args.from);
  const step = async (name: PairStep, body: () => Promise<string[]>): Promise<boolean> => {
    if (PAIR_STEPS.indexOf(name) < fromIndex) return true;
    const t0 = Date.now();
    let problems: string[];
    try {
      await ownerSays(name);
      problems = await body();
    } catch (err) {
      problems = [err instanceof Error ? err.message : 'failed'];
      if (err instanceof OwnerNeeded) ownerAt = name;
    }
    for (const p of problems) say(`  problem: ${p}`);
    say(`${ownerAt === name ? 'OWNER' : problems.length ? 'FAIL' : 'PASS'} ${name} (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
    if (problems.length) failed = true;
    if (ownerAt === name) throw new OwnerNeeded(`stopped for the owner at "${name}"`);
    return problems.length === 0;
  };

  try {
    say(`two-device pass (${args.dry ? 'dry: both sides on the emulator, the folder carried by the host' : 'live: the emulator and the tablet\'s Tests user, the tests Google account'}); free memory before the emulator: ${(freemem() / GB).toFixed(1)} GB`);
    await step('brief', async () => []);
    booted = await startEmulator(undefined, args.dry ? {} : { window: true });
    if (!booted) throw new Error('the emulator did not start');
    adbOnTestPhone(['root'], 60_000);
    adbOnTestPhone(['wait-for-device'], 120_000);
    if (sh('getprop ro.build.type').trim() !== 'userdebug') throw new Error('side A is driven through devtools, which needs a userdebug image');
    sh('am wait-for-broadcast-idle', 180_000);

    if (!(await step('A ready', async () => {
      const problems: string[] = [];
      await smokeSteps({ releaseApk: TESTS_APK, releaseSigned: true, checkEdge: false }, (s, ok, detail) => {
        if (!ok) problems.push(`smoke: ${s}${detail ? ` (${detail})` : ''}`);
      });
      if (problems.length) return problems;
      sh(`am force-stop ${APP_ID}`);
      sh(`pm clear ${APP_ID}`);
      made = await seed(Date.now(), { shown: 0, private: 2 });
      secrets.push(made.passphrase, made.recoveryCode, ...Object.values(made.canaries));
      pushSeed(ctx, SEED_NAME);
      launch(phone, true);
      if (!phone.waitFor(/Restore from a backup instead/i, 60_000)) return ['the welcome screen did not offer restore'];
      restoreSeed(phone, ctx, SEED_NAME, true);
      front = 'A';
      await loadInto(0);
      if (!args.dry) {
        // the reset above (pm clear) makes Play services forget the account the tests app chose, and Google names none
        // for a drive.appdata-only grant: one silent ask naming the emulator's one Google account sets it again
        const { account, line } = runAccount();
        say(`  ${line}`);
        const v = afterResetVerdict(await pageIn(0, authorizeScopes(account), 60_000));
        say(`  ${v.line}`);
        if (v.problems.length > 0) return v.problems;
      }
      openSettings(phone, ctx);
      if ((await pageIn(0, panelTurnOn(made.passphrase))) !== 'pressed') return ['Turn sync on was not pressed'];
      const on = await until('A', m => markOf(m, 'sync-said') === 'on:On' && markOf(m, 'sync-status') === 'in-step', 300_000);
      if (!on.ok) return [`A did not turn sync on: ${shownMarks(on.last)}`];
      await takeFrom(0);
      if (args.dry) {
        // side B: the emulator's second Android user, standing for the tablet's Tests user
        sh(`settings put global hide_error_dialogs 1`);
        const max = Number(/(\d+)/.exec(sh('pm get-max-users'))?.[1] ?? '1');
        if (max < 2) sh('setprop fw.max_users 4');
        const listed = sh('pm list users');
        const known = new RegExp(`UserInfo\\{(\\d+):${DRY_USER_NAME}:`).exec(listed);
        if (known?.[1] !== undefined) userB = Number(known[1]);
        else {
          const madeUser = /created user id (\d+)/i.exec(sh(`pm create-user ${DRY_USER_NAME}`));
          if (madeUser?.[1] === undefined) return ['the emulator could not make a second Android user'];
          userB = Number(madeUser[1]);
        }
        sh(`settings --user ${userB} put secure user_setup_complete 1`);
        sh(`settings --user ${userB} put global device_provisioned 1`);
        sh(`am start-user ${userB}`, 120_000);
        sh(`pm install-existing --user ${userB} ${TESTS_ID}`, 120_000);
        say(`  side B: the emulator's Android user ${userB}`);
      } else {
        say('  side B: the tablet\'s Tests user; the tests app must be installed there (npm run phone -- --tests --serial <tablet>)');
      }
      say(`  A in step${args.dry ? `; ${filesInFolder()} file(s) in the folder` : ''}`);
      return [];
    }))) throw new Error('stopped: side A is not ready');

    if (!(await step('B joins (words on)', () => joinByApproval(true)))) throw new Error('stopped: B did not join');

    await step('same record', async () => {
      const b = await digestOf('B');
      const a = await digestOf('A');
      const p = digestProblem(a, b, false);
      say(`  digests: ${p === undefined ? 'the same record on both' : p}`);
      return p === undefined ? [] : [p];
    });

    await step('Step 2 by hand', async () => {
      if (args.dry) {
        say('  dry: these edits are made by hand in the live sitting (the app\'s own screens); nothing to do here');
        return [];
      }
      await waitOwner('make the Step 2 edits on both devices as listed');
      const b = await digestOf('B');
      const a = await digestOf('A');
      const p = digestProblem(a, b, false);
      say(`  digests after the edits: ${p === undefined ? 'the same record on both' : p}`);
      return p === undefined ? [] : [p];
    });

    await step('remove B', async () => {
      await openA();
      await pressA('devices-show');
      const listed = await until('A', m => (m.get('device-row') ?? []).length >= 2, 60_000);
      const rows = listed.last?.get('device-row') ?? [];
      say(`  devices: ${rows.join(', ')}`);
      if (!rows.includes('full') || !rows.includes('me')) return [`A lists ${rows.join(', ') || 'no devices'}`];
      await pressA('device-remove');
      const ask = await until('A', m => m.has('remove-ask'), 20_000);
      if (markOf(ask.last, 'remove-ask') !== 'full') return ['the remove screen did not name a device that holds the words'];
      await pressA('remove-confirm');
      const done = await until('A', m => (markOf(m, 'remove-said') ?? '').startsWith('removed:'), 120_000);
      if (markOf(done.last, 'remove-said') !== 'removed:Removed') return [`removing B: ${markOf(done.last, 'remove-said') ?? 'no answer'}`];
      await takeFrom(0);
      await openB();
      const off = await until('B', m => markOf(m, 'sync-status') === 'off' && (m.get('sync-note') ?? []).includes('removed-here'), 300_000);
      return off.ok ? [] : [`B does not say it was removed: ${shownMarks(off.last)}`];
    });

    let digestA: string | undefined;
    if (await step('B joins again (words off)', () => joinByApproval(false))) {
      await step('a forced delete is refused', async () => {
        await openB();
        const beforeForce = args.dry ? folderOf(await pageIn(userB, pageFolder())) : undefined;
        pressB('force-delete');
        const forced = await until('B', m => (markOf(m, 'test-said') ?? '').startsWith('force:'), 30_000);
        if (markOf(forced.last, 'test-said') !== 'force:Saved') return [`the forced line: ${markOf(forced.last, 'test-said') ?? 'no answer'}`];
        // B pushes a few seconds after the write goes quiet: dry, its folder is carried only once that push is in it
        if (args.dry && !(await folderMoved(userB, beforeForce, 120_000))) return ['B did not push the forced line'];
        await until('B', m => markOf(m, 'sync-status') === 'in-step', 120_000);
        await takeFrom(userB);
        await openA();
        const seen = await until('A', m => (m.get('sync-note') ?? []).includes('refused'), 300_000);
        const p = refusedOnceProblem(seen.last?.get('sync-note') ?? []);
        await pressA('digest');
        digestA = markOf((await until('A', m => m.has('sync-digest'), 30_000)).last, 'sync-digest');
        return p === undefined ? [] : [p];
      });
    }

    await step('passphrase join from Drive alone', async () => {
      if (digestA === undefined) digestA = await digestOf('A');
      if (front === 'A' && args.dry) await toFront('B');   // A stays in the background, locked: "off" from here
      await freshB();
      if (hands) {
        typeB('join-code-input', B_CODE);
        typeB('join-secret', ctx.seed.passphrase);
        pressB('join-passphrase');
      }
      const joined = await joinOnScreen(args.dry ? 300_000 : 900_000);
      if (joined !== 'join:Joined') return [`B's passphrase join: ${joined ?? 'none'}`];
      await openB();
      const inStep = await until('B', m => markOf(m, 'sync-status') === 'in-step', 300_000);
      if (!inStep.ok) return [`B not in step: ${shownMarks(inStep.last)}`];
      pressB('digest');
      const b = markOf((await until('B', m => m.has('sync-digest'), 30_000)).last, 'sync-digest');
      const p = digestProblem(digestA, b, false);
      say(`  digests: ${p === undefined ? 'the whole record came back from Drive' : p}`);
      return p === undefined ? [] : [p];
    });

    await step('release', async () => []);
  } catch (err) {
    if (!(err instanceof OwnerNeeded)) say(`FAIL ${err instanceof Error ? err.message : 'setup'}`);
    failed = true;
  } finally {
    if (booted) {
      try { if (args.dry) sh('am switch-user 0'); } catch { /* the emulator may already be gone */ }
      try { sh(`am force-stop ${APP_ID}`); } catch { /* gone */ }
      try { sh(`rm -f /sdcard/Download/${SEED_NAME}`); } catch { /* gone */ }
      const stopped = await stopEmulator();
      say(stopped ? 'emulator stopped' : 'FAIL emulator stop');
      if (!stopped) failed = true;
    }
  }
  const wall = ((Date.now() - started) / 60_000).toFixed(1);
  say(pairEndLine({ failed, ownerAt, wall }));
  return ownerAt !== undefined ? 3 : failed ? 1 : 0;
}
