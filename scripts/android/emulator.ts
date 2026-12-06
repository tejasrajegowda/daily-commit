// The test phone on the emulator, behind the memory gate. Only a dc- test phone, on its own port
// (another project uses 5554), with no snapshot, no window, a software GPU and 3 GB. It is started
// detached. Stopping it talks to emulator-5556, then stops only the process this script started.
// node scripts/android/emulator.ts start|stop
import { APP_ID, dataDir } from './appId.ts';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { EMULATOR_SERIAL, runAdb } from './adbGate.ts';
import { childEnv, toolchain, toolPaths } from './env.ts';
import { waitForRoom } from './memory.ts';
import { runSync, startChild } from './proc.ts';

export const PORT = 5556;
export const SERIAL = EMULATOR_SERIAL;
export const AVD = 'dc-api33';

const BOOT_WAIT_MS = 5 * 60_000;
const STOP_WAIT_MS = 60_000;
const POLL_MS = 5_000;
const LOG_DIR = join('.local', 'logs');

/** The emulator process this script started. Absent when this script did not start one. */
let emulatorPid: number | undefined;
let stopSignalsArmed = false;
let stopInFlight: Promise<boolean> | undefined;
let interruptExit = false;

/** True only when emulator-5556 is not listed and the process this script started is gone. */
export function emulatorStopped(state: { readonly serialListed: boolean; readonly ourPidAlive: boolean }): boolean {
  return !state.serialListed && !state.ourPidAlive;
}

/** The process tree is stopped only for a pid this script stored, and only while that pid is alive. */
export function shouldStopProcessTree(state: { readonly pid: number | undefined; readonly alive: boolean }): boolean {
  return state.pid !== undefined && state.alive;
}

/** taskkill of one pid and its children. An argument list, never a shell command. */
export function taskkillArgs(pid: number): string[] {
  return ['/PID', String(pid), '/T', '/F'];
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return typeof err === 'object' && err !== null && 'code' in err && err.code === 'EPERM';
  }
}

/** True while the stored pid exists. A dead pid is forgotten so a later stop cannot hit a recycled one. */
function ourPidAlive(): boolean {
  const pid = emulatorPid;
  if (pid === undefined) return false;
  if (pidAlive(pid)) return true;
  emulatorPid = undefined;
  return false;
}

function armStopSignals(): void {
  if (stopSignalsArmed) return;
  process.on('SIGINT', onStopSignal);
  process.on('SIGTERM', onStopSignal);
  stopSignalsArmed = true;
}

function disarmStopSignals(): void {
  if (!stopSignalsArmed) return;
  process.off('SIGINT', onStopSignal);
  process.off('SIGTERM', onStopSignal);
  stopSignalsArmed = false;
}

function onStopSignal(): void {
  if (interruptExit) return;
  interruptExit = true;
  void stopEmulator().finally(() => {
    process.exit(130);
  });
}

function tools(): { emulator: string; env: Record<string, string> } {
  const tc = toolchain(process.env);
  return { emulator: toolPaths(tc).emulator, env: childEnv(tc, process.env) };
}

/**
 * The fill file may be removed only when the name command succeeded and its first line is a dc- phone.
 * smoke.ts imports this file, so that rule is repeated here instead of imported.
 */
export function mayRemoveFill(avdNameOutput: string, code: number): boolean {
  if (code !== 0) return false;
  const name = avdNameOutput.split(/\r?\n/).map(line => line.trim()).find(line => line !== '') ?? '';
  return name.startsWith('dc-');
}

/** Whether `rm -fv` removed a file: it names each one it removed, and says nothing when there was none (-f). */
export function fillRemoved(rmOut: string): boolean {
  return rmOut.trim() !== '';
}

/**
 * True once a window other than the boot-time FallbackHome has the focus. sys.boot_completed comes
 * first: an app started then loses the focus to the launcher a few seconds later.
 */
export function homeReady(focusOut: string): boolean {
  const line = focusOut.split(/\r?\n/).find(l => l.includes('mCurrentFocus')) ?? '';
  return /mCurrentFocus=Window\{/.test(line) && !line.includes('FallbackHome') && !anrShown(line);
}

/** An "isn't responding" dialog has the focus. On a busy PC System UI can show one as the boot ends. */
export function anrShown(focusOut: string): boolean {
  return /mCurrentFocus=Window\{[^}]*Application Not Responding/.test(focusOut);
}

/**
 * Android's own switch for test devices: no "isn't responding" or crash dialog is shown. A busy PC makes System UI
 * answer slowly for about a minute after boot, and its dialog then takes the focus from the app well after the
 * home screen was ready. The test phone only; the owner's phone never gets it.
 */
export const QUIET_DIALOGS = ['shell', 'settings', 'put', 'global', 'hide_error_dialogs', '1'] as const;

/** One adb command on the test phone (or on adb itself with no serial); its output, never printed here. */
export function adb(args: readonly string[], timeoutMs = 120_000): { status: number; out: string } {
  const ran = runAdb('emulator', args, { timeoutMs, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { status: ran.status ?? 1, out: ran.out };
}

function listed(timeoutMs?: number): boolean {
  return adb(['devices'], timeoutMs).out.split(/\r?\n/).some(l => l.startsWith(`${SERIAL}\t`) || l.startsWith(`${SERIAL} `));
}

/** Starts it behind the memory gate ('emulator') and waits for sys.boot_completed and a real home screen (5 minutes at most). */
export async function startEmulator(avd: string = AVD, opts: { readonly window?: boolean } = {}): Promise<boolean> {
  const args = emulatorArgs(avd, opts);
  if (!(await waitForRoom('emulator'))) return false;
  const { emulator, env } = tools();
  // The emulator's own output goes to an ignored log, so a boot that stalls can be read afterwards.
  mkdirSync(LOG_DIR, { recursive: true });
  const now = new Date(Date.now() - new Date().getTimezoneOffset() * 60_000);   // local time, like the other logs
  const log = join(LOG_DIR, `emulator-${now.toISOString().replace(/\D/g, '').slice(0, 14)}.log`);
  const fd = openSync(log, 'w');
  const started = Date.now();
  const seconds = () => ((Date.now() - started) / 1000).toFixed(0);
  const child = startChild(emulator, args, { detached: true, stdio: ['ignore', fd, fd], env, windowsHide: true });
  let exited: number | null = null;
  child.on('error', () => { if (exited === null) exited = -1; });
  child.on('exit', code => { exited = code ?? exited ?? -1; });
  closeSync(fd);
  if (typeof child.pid === 'number') {
    emulatorPid = child.pid;
    armStopSignals();
  }
  child.unref();
  // Poll the boot property. A five-minute wait-for-device would hide a child that has already exited.
  const childGone = async (): Promise<boolean> => {
    await sleep(0);
    if (exited === null && child.exitCode !== null) exited = child.exitCode;
    return exited !== null;
  };
  let announced = false;
  let freed = false;
  let quiet = false;
  let ours = false;
  let known = false;                                   // the name has been read at least once
  while (Date.now() - started < BOOT_WAIT_MS) {
    if (await childGone()) break;
    if (!announced && listed(POLL_MS)) {
      console.log(`emulator: listed by adb after ${seconds()} s`);
      announced = true;
    }
    // A full shared volume from the check's own fill file stops boot before boot_completed.
    // An unreadable name is tried again. A phone that names itself something else is left alone.
    if (announced && !freed) {
      const named = adb(['-s', SERIAL, 'emu', 'avd', 'name'], 30_000);
      const readable = named.status === 0 && named.out.trim() !== '';
      if (readable) { known = true; ours = mayRemoveFill(named.out, named.status); }
      if (readable && ours) {
        const rm = adb(['-s', SERIAL, 'shell', 'rm', '-fv', '/data/local/tmp/dc-fill', `${dataDir(APP_ID)}/dc-fill`], 60_000);
        if (rm.status === 0) {
          adb(['-s', SERIAL, 'shell', 'sync'], 30_000);
          freed = true;
          if (fillRemoved(rm.out)) console.log('emulator: removed a leftover fill file');
        }
      } else if (readable) {
        freed = true;
      }
    }
    if (await childGone()) break;
    const polledAt = Date.now();
    const boot = adb(['-s', SERIAL, 'shell', 'getprop', 'sys.boot_completed'], POLL_MS);
    if (await childGone()) break;
    if (boot.out.trim() === '1') {
      // Only once the name check has said this is a dc- test phone, the same rule as the fill file.
      if (ours && !quiet) quiet = adb(['-s', SERIAL, ...QUIET_DIALOGS], 30_000).status === 0;
      const focus = adb(['-s', SERIAL, 'shell', 'dumpsys window | grep mCurrentFocus'], POLL_MS).out;
      // Booted only once the name is known, and on a dc- test phone only once the dialogs are quiet (else tried again).
      if (homeReady(focus) && known && (quiet || !ours)) {
        console.log(`emulator: booted in ${seconds()} s`);
        return true;
      }
      // The test phone only: closing the dialog lets the frozen part restart; the wait goes on.
      if (ours && anrShown(focus)) {
        adb(['-s', SERIAL, 'shell', 'am broadcast -a android.intent.action.CLOSE_SYSTEM_DIALOGS'], 30_000);
        console.log('emulator: closed a "not responding" dialog');
      }
    }
    const left = POLL_MS - (Date.now() - polledAt);
    if (left > 0) await sleep(left);
  }
  const where = exited !== null ? `the emulator exited (code ${exited}) after ${seconds()} s`
    : !listed() ? 'adb never listed it'
    : `listed, boot animation ${adb(['-s', SERIAL, 'shell', 'getprop', 'init.svc.bootanim'], 30_000).out.trim() || 'unknown'}`;
  console.log(`emulator: did not finish booting in 5 minutes (${where}); its output: ${log.split('\\').join('/')}`);
  await stopEmulator();
  return false;
}

async function waitUntilOursGone(): Promise<boolean> {
  const since = Date.now();
  for (;;) {
    if (emulatorStopped({ serialListed: listed(), ourPidAlive: ourPidAlive() })) return true;
    if (Date.now() - since >= STOP_WAIT_MS) return false;
    await sleep(2_000);
  }
}

function stopOurProcessTree(): void {
  const pid = emulatorPid;
  const alive = pid !== undefined && pidAlive(pid);
  if (pid === undefined || !shouldStopProcessTree({ pid, alive })) return;
  console.log('emulator: stopping the process this script started');
  runSync('taskkill', taskkillArgs(pid), { shell: false, windowsHide: true, stdio: 'ignore', timeout: 30_000 });
}

/** adb -s emulator-5556 emu kill, then up to 60 s. If the process this script started is still alive, stops that process tree only. */
export async function stopEmulator(): Promise<boolean> {
  if (stopInFlight) return stopInFlight;
  stopInFlight = stopEmulatorOnce();
  try {
    return await stopInFlight;
  } finally {
    stopInFlight = undefined;
  }
}

async function stopEmulatorOnce(): Promise<boolean> {
  adb(['-s', SERIAL, 'emu', 'kill'], 30_000);
  if (!(await waitUntilOursGone())) stopOurProcessTree();
  const gone = await waitUntilOursGone();
  if (gone) {
    console.log('emulator: stopped');
    disarmStopSignals();
    return true;
  }
  console.log(`emulator: ${listed() ? 'still listed' : 'its process still running'} 60 s after the stop`);
  return false;
}

/**
 * The emulator's arguments: its own port, no snapshot, no window, a software GPU, 3 GB. Only a dc- test phone.
 * `window` shows it, for a step the owner does by hand on it (the socket checks' one consent tap).
 */
export function emulatorArgs(avd: string, opts: { readonly window?: boolean } = {}): string[] {
  if (!avd.startsWith('dc-')) throw new Error('emulator: only a dc- test phone may be started');
  return ['-avd', avd, '-port', String(PORT), '-memory', '3072', '-no-snapshot',
    '-no-boot-anim', '-no-audio', ...(opts.window === true ? [] : ['-no-window']), '-gpu', 'swiftshader_indirect'];
}

if (import.meta.main) {
  const what = process.argv[2];
  if (what === 'start') process.exitCode = (await startEmulator()) ? 0 : 1;
  else if (what === 'stop') process.exitCode = (await stopEmulator()) ? 0 : 1;
  else {
    console.log('usage: node scripts/android/emulator.ts start|stop');
    process.exitCode = 2;
  }
}
