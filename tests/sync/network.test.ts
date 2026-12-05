import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backoffMs, BACKOFF_MS, NETWORK_SETTLE_MS, QUIET_MS, startSync, type LifecycleDeps, type RunContext, type Timers } from '../../src/sync/engine/lifecycle.ts';
import type { PullResult } from '../../src/sync/engine/pull.ts';
import type { PushResult } from '../../src/sync/engine/push.ts';
import { statusOf } from '../../src/sync/engine/status.ts';
import { driveErrorOf, type DriveTransport } from '../../src/sync/engine/transport.ts';
import { DriveFailed } from '../../src/device/drive.ts';
import { lockMachine } from '../../src/app/lockMachine.ts';
import { appSync, type AppSync } from '../../src/app/sync.ts';
import { INSPECTED_NOTICE } from '../../src/app/syncWords.ts';
import { readSync } from '../../src/record/ops/sync.ts';
import type { Secret } from '../../src/vault/cipher.ts';
import { systemRandom } from '../../src/vault/random.ts';
import { memoryFiles } from '../record/memoryFiles.ts';
import { fakePlugin } from '../vault/fakePlugin.ts';
import { PASSPHRASE, realRecord } from '../app/realRecord.ts';
import { FakeDrive } from './fakeDrive.ts';

// D-52 REVISED / D-52a: a network that inspects secure traffic fails the pinned handshake. Sync then says one calm
// status (never offline, never red, no count), is not tried again by itself on that network, and runs again by
// itself when the phone moves to another network, heard only while the record is unlocked. R5-10 / R4-10/11:
// automatic runs back off after Google's side failed. Invented data only.

/** Timers the test moves by hand, and the clock they run on. */
function fakeTimers() {
  let now = 0;
  let next = 1;
  const due = new Map<number, { at: number; fn: () => void }>();
  const timers: Timers = {
    set(fn, ms) {
      const id = next++;
      due.set(id, { at: now + ms, fn });
      return id;
    },
    clear(id) {
      due.delete(id as number);
    },
  };
  return {
    timers,
    clock: () => now,
    get now() { return now; },
    advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const first = [...due.entries()].filter(([, d]) => d.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (first === undefined) break;
        now = first[1].at;
        due.delete(first[0]);
        first[1].fn();
      }
      now = end;
    },
  };
}

const done: PullResult = { end: 'done', status: 'in-step', notes: [], vaultChanged: false };
const okDrive = { authorize: async () => 'ready' as const } as unknown as DriveTransport;

/** A network watch the test drives: how often it was started and stopped, and a way to say "the phone moved". */
function fakeWatch() {
  let listener: ((network: string) => void) | undefined;
  const w = {
    started: 0,
    stopped: 0,
    get on() { return listener !== undefined; },
    watch: (onChange: (network: string) => void) => {
      w.started++;
      listener = onChange;
      return () => { w.stopped++; listener = undefined; };
    },
    /** the phone is on `network` now (heard only while watched) */
    move(network: string) { listener?.(network); },
  };
  return w;
}

function stubbed(opts: { begin?: () => Promise<RunContext | 'removed' | undefined>; push?: () => Promise<PushResult>; pull?: () => Promise<PullResult> } = {}) {
  const t = fakeTimers();
  const ran: string[] = [];
  const watch = fakeWatch();
  const inspected: (string | undefined)[] = [];
  const deps: LifecycleDeps = {
    begin: opts.begin ?? (async () => ({ drive: okDrive }) as unknown as RunContext),
    pull: async () => { ran.push(`pull@${t.now}`); return (await opts.pull?.()) ?? done; },
    push: async () => { ran.push(`push@${t.now}`); return (await opts.push?.()) ?? 'done'; },
    timers: t.timers,
    now: t.clock,
    watchNetwork: watch.watch,
    onInspected: network => { inspected.push(network); },
  };
  return { t, ran, watch, inspected, handle: startSync(deps) };
}

test('the inspected kind is a Drive failure of its own, and its status is its own calm one: never offline', () => {
  assert.equal(driveErrorOf(new DriveFailed('inspected')), 'inspected');
  assert.equal(statusOf('inspected'), 'inspected');
  assert.equal(statusOf('inspected', { updateApp: true }), 'inspected', 'nothing moves on this network, whatever else is known');
  assert.equal(statusOf('offline'), 'offline');
});

test('a run that ends inspected says so once and is not tried again by itself on that network', async () => {
  const { t, ran, handle } = stubbed({ push: async () => 'inspected' });
  await handle.onUnlock();
  await handle.settled();
  assert.equal(handle.status().status, 'inspected');
  assert.deepEqual(handle.status().notes, [], 'a status, not a note with a count');
  t.advance(24 * 3600_000);
  await handle.settled();
  assert.deepEqual(ran, ['pull@0', 'push@0'], 'no loop: nothing runs by itself on the same network');
});

test('a new network runs sync again by itself, pull then push, once it settles; the first network heard is the one it is on', async () => {
  const { t, ran, watch, handle } = stubbed();
  await handle.onUnlock();
  await handle.settled();
  assert.equal(watch.started, 1);
  watch.move('net-a');                     // the network the phone is on at the start: the unlock's run covers it
  t.advance(60_000);
  await handle.settled();
  assert.deepEqual(ran, ['pull@0', 'push@0']);
  watch.move('net-b');
  watch.move('net-a');                     // a flap: one run, after the last move settles
  t.advance(NETWORK_SETTLE_MS - 1);
  await handle.settled();
  assert.equal(ran.length, 2);
  t.advance(1);
  await handle.settled();
  assert.deepEqual(ran, ['pull@0', 'push@0', `pull@${60_000 + NETWORK_SETTLE_MS}`, `push@${60_000 + NETWORK_SETTLE_MS}`]);
  // the same network joined again (lost, then back) is a move too: offline, then online, syncs by itself
  watch.move('net-a');
  t.advance(NETWORK_SETTLE_MS);
  await handle.settled();
  assert.equal(ran.length, 6);
});

test('the network is heard only while unlocked with sync on: the watch stops at lock, and a move while locked runs nothing', async () => {
  const { t, ran, watch, handle } = stubbed();
  await handle.onUnlock();
  await handle.settled();
  watch.move('net-a');
  await handle.onLock(Promise.resolve());
  await handle.settled();
  assert.equal(watch.stopped, 1);
  assert.equal(watch.on, false);
  const before = ran.length;
  watch.move('net-b');
  t.advance(3600_000);
  await handle.settled();
  assert.equal(ran.length, before, 'nothing runs while locked');
  await handle.onUnlock();
  await handle.settled();
  assert.equal(watch.started, 2, 'heard again from the next unlock');
  // sync off: never watched
  const off = stubbed({ begin: async () => undefined });
  await off.handle.onUnlock();
  await off.handle.settled();
  assert.equal(off.watch.started, 0);
  // removed: never watched; a pull that finds it removed stops the watch
  const removed = stubbed({ begin: async () => 'removed' });
  await removed.handle.onUnlock();
  assert.equal(removed.watch.started, 0);
  const ending = stubbed({ pull: async () => ({ ...done, status: 'off', notes: [{ kind: 'removed-here' }] }) });
  await ending.handle.onUnlock();
  await ending.handle.settled();
  assert.equal(ending.watch.started, 1);
  assert.equal(ending.watch.stopped, 1);
});

test('inspected: the app hears it with the network it happened on; a new network clears the wait and runs again', async () => {
  let pushAnswer: PushResult = 'inspected';
  const { t, ran, watch, inspected, handle } = stubbed({ push: async () => pushAnswer });
  await handle.onUnlock();
  watch.move('net-office');
  await handle.settled();
  assert.deepEqual(inspected, ['net-office']);
  // a write on the same network waits (the backoff); it is not a loop of handshakes
  handle.onWrite();
  t.advance(QUIET_MS);
  await handle.settled();
  assert.deepEqual(ran, ['pull@0', 'push@0'], 'the write waits for the inspected backoff');
  pushAnswer = 'done';
  watch.move('net-home');
  t.advance(NETWORK_SETTLE_MS);
  await handle.settled();
  assert.deepEqual(ran.slice(2), [`pull@${QUIET_MS + NETWORK_SETTLE_MS}`, `push@${QUIET_MS + NETWORK_SETTLE_MS}`], 'a new network runs at once, whatever the wait');
  assert.equal(handle.status().status, 'in-step');
  assert.deepEqual(inspected, ['net-office'], 'told about once');
});

test('when the network is heard only after the run ended inspected, the app hears that network then', async () => {
  const { watch, inspected, handle } = stubbed({ push: async () => 'inspected' });
  await handle.onUnlock();
  await handle.settled();
  assert.deepEqual(inspected, [undefined]);
  watch.move('net-office');
  assert.deepEqual(inspected, [undefined, 'net-office']);
});

test('backoff after Google\'s side failed: automatic runs wait 30 s, then 1, 2, 5, 15 and 30 min; a run that goes through clears it', async () => {
  assert.deepEqual([...BACKOFF_MS], [30_000, 60_000, 120_000, 300_000, 900_000, 1_800_000]);
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 50].map(backoffMs), [30_000, 60_000, 120_000, 300_000, 900_000, 1_800_000, 1_800_000, 1_800_000]);
  let pushAnswer: PushResult = 'server';
  const { t, ran, watch, handle } = stubbed({ push: async () => pushAnswer });
  await handle.onUnlock();
  await handle.settled();
  assert.equal(handle.status().status, 'catching-up');
  handle.onWrite();                        // 5 s of quiet would be at 5 s; the backoff holds it to 30 s
  t.advance(30_000 - 1);
  await handle.settled();
  assert.deepEqual(ran, ['pull@0', 'push@0']);
  t.advance(1);
  await handle.settled();
  assert.deepEqual(ran.slice(2), ['push@30000']);
  // a second failure: the next waits a minute; a new network doesn't skip Google's pacing
  watch.move('net-a');
  watch.move('net-b');
  t.advance(NETWORK_SETTLE_MS);
  await handle.settled();
  assert.equal(ran.length, 3, 'held by the backoff');
  t.advance(60_000 - NETWORK_SETTLE_MS);
  await handle.settled();
  assert.deepEqual(ran.slice(3), ['pull@90000', 'push@90000']);
  // it goes through: the backoff is gone, the next write is 5 s after it
  pushAnswer = 'done';
  handle.onWrite();
  t.advance(120_000);
  await handle.settled();
  assert.equal(ran.length, 6);
  handle.onWrite();
  t.advance(QUIET_MS);
  await handle.settled();
  assert.equal(ran.length, 7, 'back to 5 s of quiet');
  // the unlock and the lock push are never held: the person asked for them
  pushAnswer = 'server';
  handle.onWrite();
  t.advance(QUIET_MS);
  await handle.settled();
  await handle.onLock(Promise.resolve());
  await handle.settled();
  assert.equal(ran.filter(r => r.startsWith('push')).length, 7, 'the lock push ran inside its budget');
});

// ---- the app's wiring: told once per network, kept on this device across unlocks ----

const PASS: Secret = { method: 'passphrase', text: PASSPHRASE };

async function app() {
  const r = await realRecord();
  const m = memoryFiles();
  const f = fakePlugin();
  const t = fakeTimers();
  const drive = new FakeDrive();
  const watch = fakeWatch();
  const notices: string[] = [];
  let inspecting = false;
  drive.onCall = async call => {
    if (inspecting && call !== 'authorize') throw new DriveFailed('inspected');
  };
  const sync: AppSync = appSync({
    core: r.core, random: systemRandom, timers: t.timers, now: t.clock,
    drive: async () => drive,
    network: async () => watch,
    notify: async body => { notices.push(body); },
  });
  let endBudget: () => void = () => {};
  const machine = lockMachine({
    core: r.core, plugin: f.plugin, answerMs: 60_000,
    close: { files: m.files, sleep: () => new Promise<void>(res => { endBudget = res; }), appVersion: '0.2.0-test' },
    sync,
  });
  return {
    ...r, t, drive, watch, notices, sync, machine,
    inspect: (on: boolean) => { inspecting = on; },
    async relock() {
      const leaving = machine.leave();
      endBudget();
      await leaving;
      await sync.settled();
      await machine.resume();
      assert.deepEqual(await machine.unlock(PASS), { kind: 'Open' });
    },
  };
}

test('D-52a in the app: one notification per network, in the owner\'s words, never again for that network, not even after a lock', async () => {
  const a = await app();
  assert.equal((await a.sync.turnOn(PASS)).kind, 'On');
  await a.sync.settled();
  assert.equal(a.sync.view().status, 'in-step');
  assert.equal(a.watch.started, 1, 'heard once sync is on and the record is open');
  a.watch.move('0123456789abcdef0123456789abcdef');            // home: the network it is on
  // the phone joins a network that inspects secure traffic
  a.inspect(true);
  a.watch.move('feedfacefeedfacefeedfacefeedface');
  a.t.advance(NETWORK_SETTLE_MS);
  await a.sync.settled();
  assert.equal(a.sync.view().status, 'inspected');
  assert.deepEqual(a.notices, [INSPECTED_NOTICE]);
  // a lock and an unlock on the same network: the status again, the notification never again
  await a.relock();
  await a.sync.settled();                                      // the unlock's run ends inspected before the network is heard
  assert.equal(a.watch.started, 2, 'heard again from this unlock');
  assert.equal(a.sync.view().status, 'inspected');
  a.watch.move('feedfacefeedfacefeedfacefeedface');            // the network it is on: known told already
  await a.sync.settled();
  assert.equal(a.sync.view().status, 'inspected');
  assert.deepEqual(a.notices, [INSPECTED_NOTICE], 'said once per network, kept across unlocks');
  // another network that inspects: told once for it
  a.watch.move('0000aaaa0000aaaa0000aaaa0000aaaa');
  a.t.advance(NETWORK_SETTLE_MS);
  await a.sync.settled();
  assert.deepEqual(a.notices, [INSPECTED_NOTICE, INSPECTED_NOTICE]);
  // what is kept: the networks' digests, nothing else
  const kept = await readSync(a.db, 'told_networks');
  assert.deepEqual(JSON.parse(String(kept)), ['feedfacefeedfacefeedfacefeedface', '0000aaaa0000aaaa0000aaaa0000aaaa']);
  // home again: it syncs by itself
  a.inspect(false);
  a.watch.move('0123456789abcdef0123456789abcdef');
  a.t.advance(NETWORK_SETTLE_MS);
  await a.sync.settled();
  assert.equal(a.sync.view().status, 'in-step');
  assert.equal(a.notices.length, 2);
  // locked: nothing heard
  const leaving = a.machine.leave();
  await leaving;
  await a.sync.settled();
  assert.equal(a.watch.on, false);
});

// Ruling 5 Dec (~20:05 IST): a proxy that asks for a password (a 407 to the CONNECT) is its own calm status. Like an
// inspecting network, nothing reaches Google on it, so automatic runs wait for another network; it is never retried in
// a loop, and no notification is shown for it (the status alone says it).
test('a proxy that wants a password is a Drive failure of its own with its own calm status: never offline', () => {
  assert.equal(driveErrorOf(new DriveFailed('proxy-password')), 'proxy-password');
  assert.equal(statusOf('proxy-password'), 'proxy-password');
  assert.equal(statusOf('proxy-password', { updateApp: true }), 'proxy-password', 'nothing moves on this network');
  assert.equal(statusOf('auth'), 'needs-account', 'the account still comes first');
});

test('proxy-password: not tried again by itself on that network, no inspected word told; a new network clears the wait and runs again', async () => {
  let pushAnswer: PushResult = 'proxy-password';
  const { t, ran, watch, inspected, handle } = stubbed({ push: async () => pushAnswer });
  await handle.onUnlock();
  watch.move('net-office');
  await handle.settled();
  assert.equal(handle.status().status, 'proxy-password');
  assert.deepEqual(handle.status().notes, []);
  assert.deepEqual(inspected, [], 'not an inspecting network: no inspected notification');
  handle.onWrite();
  t.advance(QUIET_MS);
  await handle.settled();
  t.advance(BACKOFF_MS[0]! - QUIET_MS - 1);
  await handle.settled();
  assert.deepEqual(ran, ['pull@0', 'push@0'], 'the write waits for the backoff: no loop of refused tunnels');
  pushAnswer = 'done';
  watch.move('net-home');
  t.advance(NETWORK_SETTLE_MS);
  await handle.settled();
  assert.deepEqual(ran.slice(2), [`pull@${BACKOFF_MS[0]! - 1 + NETWORK_SETTLE_MS}`, `push@${BACKOFF_MS[0]! - 1 + NETWORK_SETTLE_MS}`], 'a new network runs at once, whatever the wait');
  assert.equal(handle.status().status, 'in-step');
});
