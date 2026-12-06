import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lockMachine } from '../../src/app/lockMachine.ts';
import { appSync, type AppSync } from '../../src/app/sync.ts';
import { closeSession } from '../../src/record/ops/session.ts';
import { createHabit } from '../../src/record/ops/habits.ts';
import { readPublished, readSetup, syncStore } from '../../src/record/ops/sync.ts';
import { replaceWrapper } from '../../src/record/ops/vault.ts';
import { readManifest } from '../../src/sync/format/manifest.ts';
import { parseName, vaultTag, type ParsedName } from '../../src/sync/format/names.ts';
import { readSegment } from '../../src/sync/format/segment.ts';
import { readVaultFile } from '../../src/sync/format/vaultFile.ts';
import { readCertFile } from '../../src/sync/format/certFile.ts';
import { enableSync, openSyncKeys } from '../../src/sync/keys/syncKeys.ts';
import { startSync, QUIET_MS, type LifecycleDeps, type RunContext, type Timers } from '../../src/sync/engine/lifecycle.ts';
import type { PullResult } from '../../src/sync/engine/pull.ts';
import type { PushResult } from '../../src/sync/engine/push.ts';
import { lockGated, type DriveTransport } from '../../src/sync/engine/transport.ts';
import type { Secret } from '../../src/vault/cipher.ts';
import { importMaster } from '../../src/vault/keys.ts';
import { systemRandom } from '../../src/vault/random.ts';
import { changePassphrase, unlockWithSecret, withRawMasterKey } from '../../src/vault/vault.ts';
import { memoryFiles } from '../record/memoryFiles.ts';
import { openedRecord } from '../record/helpers.ts';
import { guarded, guardedBackup } from '../record/txGuard.ts';
import { stubCipher } from '../record/stubCipher.ts';
import { stubBackup } from '../record/stubBackup.ts';
import { fakePlugin } from '../vault/fakePlugin.ts';
import { PASSPHRASE, realRecord, rowsOf } from '../app/realRecord.ts';
import { FakeDrive } from './fakeDrive.ts';

// When sync runs (design §6.1; plan Task 5.3, P12): only while unlocked. On unlock a pull, then a push; after writes,
// one push once 5 s have passed with no other write; at lock one push inside the lock's own budget, never holding the
// lock back, and whatever doesn't fit goes next time. With sync off nothing ever reaches the transport. Invented data only.

const PASS: Secret = { method: 'passphrase', text: PASSPHRASE };

/** Timers the test moves by hand. */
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
    get now() { return now; },
    pending: () => due.size,
    /** moves time on, running every timer that falls due, in order */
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

/** A transport any call to which fails the test. */
const throwing = (): DriveTransport => new Proxy({} as DriveTransport, {
  get: (_t, call) => () => { throw new Error(`the transport was called: ${String(call)}`); },
});

const done: PullResult = { end: 'done', status: 'in-step', notes: [], vaultChanged: false };
const okDrive = { authorize: async () => 'ready' as const } as unknown as DriveTransport;

/** The lifecycle over stand-ins: what ran, and when. */
function stubbed(opts: { begin?: () => Promise<RunContext | 'removed' | undefined>; push?: (signal: AbortSignal | undefined) => Promise<PushResult>; pull?: () => Promise<PullResult> } = {}) {
  const t = fakeTimers();
  const ran: string[] = [];
  const deps: LifecycleDeps = {
    begin: opts.begin ?? (async () => ({ drive: okDrive }) as unknown as RunContext),
    pull: async () => { ran.push(`pull@${t.now}`); return (await opts.pull?.()) ?? done; },
    push: async ctx => { ran.push(`push@${t.now}`); return (await opts.push?.(ctx.signal)) ?? 'done'; },
    timers: t.timers,
  };
  return { t, ran, handle: startSync(deps) };
}

// ---- the lifecycle ----

test('on unlock a pull, then a push; a burst of writes is one push, 5 s after the last of them', async () => {
  const { t, ran, handle } = stubbed();
  await handle.onUnlock();
  await handle.settled();
  assert.deepEqual(ran, ['pull@0', 'push@0']);
  assert.equal(QUIET_MS, 5000);
  for (let i = 0; i < 5; i++) {
    handle.onWrite();
    t.advance(1000);
  }
  await handle.settled();
  assert.deepEqual(ran, ['pull@0', 'push@0'], 'nothing while writes keep coming');
  t.advance(QUIET_MS - 1000 - 1);
  await handle.settled();
  assert.equal(ran.length, 2);
  t.advance(1);
  await handle.settled();
  assert.deepEqual(ran, ['pull@0', 'push@0', 'push@9000'], 'one push, 5 s after the last write');
  assert.equal(handle.status().status, 'in-step');
});

test('sync off: nothing runs and nothing reaches Drive, at unlock, after writes or at lock', async () => {
  const { t, ran, handle } = stubbed({ begin: async () => undefined });
  await handle.onUnlock();
  handle.onWrite();
  t.advance(60_000);
  await handle.onLock(Promise.resolve());
  await handle.settled();
  assert.deepEqual(ran, []);
  assert.equal(t.pending(), 0);
  assert.equal(handle.status().status, 'off');
});

test('nothing runs while locked: a write after the lock starts no timer and no push', async () => {
  const { t, ran, handle } = stubbed();
  await handle.onUnlock();
  await handle.settled();
  handle.onWrite();
  await handle.onLock(Promise.resolve());
  await handle.settled();
  ran.length = 0;
  handle.onWrite();
  t.advance(60_000);
  await handle.settled();
  assert.deepEqual(ran, [], 'the write timer was dropped at lock, and none starts while locked');
  assert.equal(t.pending(), 0);
  assert.equal(handle.holding(), false, 'nothing of the session is held');
});

test('the lock push gets the lock\'s budget and no more: when the budget ends it is stopped, and the lock never waited for it', async () => {
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  let seen: AbortSignal | undefined;
  let hold = false;
  const { handle } = stubbed({ push: async signal => {
    if (!hold) return 'done';                     // the unlock's own push goes through
    seen = signal;
    await gate;
    return signal?.aborted ? 'stopped' : 'done';
  } });
  await handle.onUnlock();
  await handle.settled();
  hold = true;
  handle.onWrite();
  let endBudget!: () => void;
  const budget = new Promise<void>(r => { endBudget = r; });
  const locking = handle.onLock(budget);
  assert.equal(handle.holding(), false, 'the session is dropped at once');
  endBudget();
  await locking;                                  // resolves with the budget, the push still under way
  assert.equal(seen?.aborted, true, 'stopped when the budget ended');
  release();
  await handle.settled();
});

test('each unlock starts with no notes; a pull\'s notes are kept for that unlock only; a push failure says a calm status', async () => {
  let pushAnswer: PushResult = 'done';
  const { t, handle } = stubbed({
    pull: async () => ({ ...done, notes: [{ kind: 'refused', device: 'dev-canary' }] }),
    push: async () => pushAnswer,
  });
  await handle.onUnlock();
  await handle.settled();
  assert.deepEqual(handle.status().notes, [{ kind: 'refused', device: 'dev-canary' }]);
  pushAnswer = 'offline';
  handle.onWrite();
  t.advance(QUIET_MS);
  await handle.settled();
  assert.equal(handle.status().status, 'offline');
  await handle.onLock(Promise.resolve());
  pushAnswer = 'quota';
  await handle.onUnlock();
  await handle.settled();
  assert.equal(handle.status().status, 'quota-full');
  assert.deepEqual(handle.status().notes, [{ kind: 'refused', device: 'dev-canary' }], 'said again in a new unlock, once');
});

// ---- the app's wiring, over a real record and the stand-in Drive ----

/** A real record behind the lock machine, with sync wired in as the app wires it, and the stand-in Drive. */
async function app(opts: { drive?: () => Promise<DriveTransport | undefined> } = {}) {
  const r = await realRecord();
  const m = memoryFiles();
  const f = fakePlugin();
  const t = fakeTimers();
  const drive = new FakeDrive();
  const made: number[] = [];
  const sync: AppSync = appSync({
    core: r.core, random: systemRandom, timers: t.timers,
    drive: opts.drive ?? (async () => { made.push(1); return drive; }),
  });
  let endBudget: () => void = () => {};
  const machine = lockMachine({
    core: r.core, plugin: f.plugin, answerMs: 60_000,
    close: { files: m.files, sleep: () => new Promise<void>(res => { endBudget = res; }), appVersion: '0.2.0-test' },
    sync,
  });
  return { ...r, m, t, drive, made, sync, machine, endBudget: () => endBudget() };
}

type App = Awaited<ReturnType<typeof app>>;

async function habit(a: App, id: string): Promise<void> {
  a.clock.advance(60_000);
  const r = await createHabit(a.core, { id, name: `CANARY-TEST ${id}`, kind: 'tri', days: [0, 1, 2, 3, 4, 5, 6], asked: 'evening', target: {}, tier: 'focus', startedOn: '2026-01-01' });
  if (r.kind !== 'Saved') throw new Error(r.kind);
  a.sync.wrote();
}

const files = (a: App, kind: ParsedName['kind']) => [...a.drive.files()].map(([id, f]) => ({ id, ...parseName(f.name)!, bytes: f.bytes })).filter(f => f.kind === kind);

/** What the folder's manifest names, read as another device would, with every segment's line ids. */
async function published(a: App): Promise<{ ids: string[]; segs: number }> {
  const row = (await a.db.vault.get('main'))!;
  const keys = await withRawMasterKey(await rowsOf(a.core), PASS, async raw => openSyncKeys((await importMaster(raw.slice())).master, row));
  if (keys.kind !== 'Done') throw new Error('no keys');
  const s = keys.value;
  const tag = await vaultTag(row.vault_id);
  const [certFile] = files(a, 'cert');
  const c = await readCertFile(certFile!.bytes, { tag, nameIdFromFile: certFile!.nameId!, s, vkPub: s.vkPub, vaultId: row.vault_id });
  if ('refused' in c) throw new Error('cert');
  const [man] = files(a, 'manifest');
  const m = await readManifest(man!.bytes, { tag, nameIdFromFile: man!.nameId!, certByName: () => c.cert, s, lastSeq: undefined });
  if ('refused' in m) throw new Error(`manifest ${m.refused}`);
  const ids: string[] = [];
  for (const e of m.entries) {
    const rows = await readSegment(a.drive.files().get(e.fileId)!.bytes, e, s, { tag, nameId: c.cert.nameId });
    if ('refused' in rows) throw new Error('segment');
    ids.push(...rows.map(x => x.id));
  }
  return { ids, segs: files(a, 'seg').length };
}

const logIds = async (a: App): Promise<string[]> => (await a.db.changes.orderBy('seq').toArray()).map(x => x.id);

test('with sync off, the app never even makes a transport: unlock, writes and lock reach nothing', async () => {
  const made: number[] = [];
  const a = await app({ drive: async () => { made.push(1); return throwing(); } });
  await a.machine.leave();
  await a.machine.resume();
  assert.deepEqual(await a.machine.unlock(PASS), { kind: 'Open' });
  await habit(a, 'h-off');
  a.t.advance(60_000);
  await a.sync.settled();
  const leaving = a.machine.leave();
  a.endBudget();
  await leaving;
  await a.sync.settled();
  assert.deepEqual(made, [], 'no transport was made');
  assert.equal(a.sync.view().status, 'off');
});

test('turned on in the app: in step; then a burst of writes is one new segment, 5 s after the last, and the manifest names it', async () => {
  const a = await app();
  const r = await a.sync.turnOn(PASS);
  assert.equal(r.kind, 'On');
  await a.sync.settled();
  assert.equal(a.sync.view().status, 'in-step');
  const before = await published(a);
  assert.deepEqual(before.ids, await logIds(a));
  a.drive.calls.length = 0;
  await habit(a, 'h-1');
  a.t.advance(2000);
  await habit(a, 'h-2');
  a.t.advance(2000);
  await habit(a, 'h-3');
  a.t.advance(QUIET_MS - 1);
  await a.sync.settled();
  assert.ok(!a.drive.calls.includes('create'), 'nothing before 5 s of quiet');
  a.t.advance(1);
  await a.sync.settled();
  const after = await published(a);
  assert.equal(after.segs, before.segs + 1, 'one segment for the whole burst');
  assert.deepEqual(after.ids, await logIds(a));
  assert.equal(a.sync.view().status, 'in-step');
});

test('a lock during a push: the lock completes at once and the keys drop; the next unlock resumes, every line once', async () => {
  const a = await app();
  assert.equal((await a.sync.turnOn(PASS)).kind, 'On');
  await a.sync.settled();
  let release!: () => void;
  const gate = new Promise<void>(res => { release = res; });
  let reached!: () => void;
  const atCreate = new Promise<void>(res => { reached = res; });
  a.drive.onCall = async call => {
    if (call !== 'create') return;
    reached();
    await gate;
  };
  await habit(a, 'h-during');
  a.t.advance(QUIET_MS);
  await atCreate;                                        // the segment's create is under way, its answer not back
  const leaving = a.machine.leave();
  a.endBudget();                                         // the lock's budget ends (its seal had nothing to wait for)
  const outcome = await Promise.race([leaving, new Promise(res => setTimeout(() => res('held back'), 2000))]);
  assert.notEqual(outcome, 'held back', 'the lock did not wait for the push');
  assert.equal(a.core.session, undefined, 'the keys dropped');
  assert.equal(a.sync.holding(), false, 'sync holds nothing of the session');
  a.drive.onCall = undefined;
  release();
  await a.sync.settled();
  // the next unlock resumes: the landed create is found by its kept id and taken, nothing goes twice
  await a.machine.resume();
  assert.deepEqual(await a.machine.unlock(PASS), { kind: 'Open' });
  await a.sync.settled();
  assert.equal(a.sync.view().status, 'in-step');
  const after = await published(a);
  assert.deepEqual(after.ids, await logIds(a));
  assert.equal(new Set(after.ids).size, after.ids.length);
});

test('a passphrase changed here moves when the copies of M changed, and the next run puts up a new vault file and deletes the old', async () => {
  const a = await app();
  assert.equal((await a.sync.turnOn(PASS)).kind, 'On');
  await a.sync.settled();
  const [first] = files(a, 'vault');
  const heldBefore = (await readPublished(a.db, 'vault'))!;
  const rows = await rowsOf(a.core);
  const changed = await changePassphrase(rows, PASS, 'CANARY new passphrase', systemRandom, a.clock.now());
  if (changed.kind !== 'Done') throw new Error('no change');
  assert.equal((await replaceWrapper(a.core, changed.value)).kind, 'Saved');
  a.sync.wrote();
  a.t.advance(QUIET_MS);
  await a.sync.settled();
  const vaults = files(a, 'vault');
  assert.equal(vaults.length, 1, 'one vault file: the new one up, then the old one deleted');
  assert.notEqual(vaults[0]!.id, first!.id);
  const header = (await readVaultFile(vaults[0]!.bytes)).header;
  assert.equal(header.generation, (await a.db.vault.get('main'))!.generation);
  const heldAfter = (await readPublished(a.db, 'vault'))!;
  assert.ok(heldAfter.at![0] > heldBefore.at![0] || (heldAfter.at![0] === heldBefore.at![0] && heldAfter.at![1] > heldBefore.at![1]), 'a later reading');
});

test('the log holds every row before anything goes up: a row with no line yet gets its baseline line first, and it travels', async () => {
  const a = await app();
  await habit(a, 'h-unlogged');
  // a row whose lines are not in the log (as for a row from before the log), and the baseline not run since
  const ref = 'habits|h-unlogged';
  const lines = (await a.db.changes.toArray()).filter(x => x.ref === ref).map(x => x.id);
  assert.ok(lines.length > 0);
  await a.db.changes.bulkDelete(lines);
  await a.db.device.put({ key: 'log_baseline', value: '' });
  assert.equal((await a.sync.turnOn(PASS)).kind, 'On');
  await a.sync.settled();
  assert.equal((await a.db.device.get('log_baseline'))?.value, 'done');
  const logged = (await a.db.changes.toArray()).filter(x => x.ref === ref);
  assert.equal(logged.length, 1, 'its baseline line');
  const up = await published(a);
  assert.ok(up.ids.includes(logged[0]!.id), 'and it went up with the rest');
  assert.deepEqual(up.ids, await logIds(a));
});

test('a passphrase change while sync is off keeps no reading of when the copies changed', async () => {
  const a = await app();
  const rows = await rowsOf(a.core);
  const changed = await changePassphrase(rows, PASS, 'CANARY new passphrase', systemRandom, a.clock.now());
  if (changed.kind !== 'Done') throw new Error('no change');
  assert.equal((await replaceWrapper(a.core, changed.value)).kind, 'Saved');
  assert.equal((await syncStore(a.core).copies()).held.at, undefined);
  assert.equal(await readSetup(a.db), undefined);
});

test('an unlock holds the master key\'s imports only for a vault with sync on, and they open its sync keys', async () => {
  const a = await app();
  const rows = await rowsOf(a.core);
  const off = await unlockWithSecret(rows, PASS);
  assert.equal(off.kind, 'Unlocked');
  if (off.kind === 'Unlocked') assert.equal(off.keys.sync, undefined, 'sync off: nothing beyond W, R and the backup key');
  const made = await enableSync(rows, PASS, 'device-canary', systemRandom, a.clock.now());
  if (made.kind !== 'Saved') throw new Error('no sync');
  const opened = await unlockWithSecret({ ...rows, vault: made.value }, PASS);
  if (opened.kind !== 'Unlocked') throw new Error('not opened');
  assert.ok(opened.keys.sync);
  await openSyncKeys(opened.keys.sync.master, made.value);
});

test('a device without the words makes no backup at lock; a full device does', async () => {
  for (const wordsOff of [true, false]) {
    const rec = await openedRecord();
    await rec.core.lock();
    if (wordsOff) await rec.core.unlock(guarded(stubCipher()), undefined, { wordsOff: true });
    else await rec.core.unlock(guarded(stubCipher()), guardedBackup(stubBackup()));
    const m = memoryFiles();
    const outcome = await closeSession(rec.core, { files: m.files, sleep: () => new Promise(() => {}), appVersion: '0.2.0-test' });
    if (wordsOff) {
      assert.equal(outcome, 'unchanged');
      assert.equal(m.store.size, 0, 'no snapshot and no month file');
    } else {
      assert.equal(outcome, 'written');
      assert.ok(m.store.size > 0);
    }
    assert.equal(rec.core.session, undefined);
  }
});

// ---- R5 (review of step 5) ----

test('R5-7: the lock\'s run is one push: it never pulls, even when the unlock\'s pull did not read through', async () => {
  let pulls = 0;
  const { ran, handle } = stubbed({ pull: async () => { pulls++; return { ...done, end: 'offline', status: 'offline' }; } });
  await handle.onUnlock();
  await handle.settled();
  assert.equal(pulls, 1);
  await handle.onLock(new Promise(() => {}).then(() => {}));   // a budget that never ends: the run decides alone
  await handle.settled();
  assert.equal(pulls, 1, 'no pull at lock');
  assert.ok(ran.at(-1)?.startsWith('push@'), 'the lock pushed');
});

test('R5-5: a pull that finds this device removed ends the session: no later write or lock reaches publish or push', async () => {
  let published = 0;
  const { t, ran, handle } = stubbed({
    begin: async () => ({ drive: okDrive, publish: async () => { published++; return 'done'; } }) as unknown as RunContext,
    pull: async () => ({ ...done, status: 'off', notes: [{ kind: 'removed-here' }] }),
  });
  await handle.onUnlock();
  await handle.settled();
  assert.equal(handle.status().status, 'off');
  handle.onWrite();
  t.advance(QUIET_MS);
  await handle.settled();
  await handle.onLock(Promise.resolve());
  await handle.settled();
  assert.deepEqual(ran, ['pull@0'], 'nothing after the pull that said removed');
  assert.equal(published, 0);
});

test('R6-1: a pull that met a removed list this app can\'t read sends nothing: no publish, push or tidy now, after writes, after a network move or at lock', async () => {
  const sent: string[] = [];
  let hear!: (network: string) => void;
  const t = fakeTimers();
  const ran: string[] = [];
  const handle = startSync({
    begin: async () => ({
      drive: okDrive,
      publish: async () => { sent.push('publish'); return 'done'; },
      after: async () => { sent.push('after'); return 'done'; },
    }) as unknown as RunContext,
    pull: async () => { ran.push('pull'); return { ...done, status: 'update-app', sendNothing: true }; },
    push: async () => { sent.push('push'); return 'done'; },
    timers: t.timers,
    watchNetwork: on => { hear = on; return () => {}; },
  });
  await handle.onUnlock();
  await handle.settled();
  assert.equal(handle.status().status, 'update-app');
  handle.onWrite();
  t.advance(QUIET_MS);
  await handle.settled();
  hear?.('net-1');
  hear?.('net-2');
  t.advance(60_000);
  await handle.settled();
  await handle.onLock(Promise.resolve());
  await handle.settled();
  assert.deepEqual(sent, [], 'nothing of this device is sealed or sent until the update');
  assert.equal(handle.status().status, 'update-app');
  // the next unlock pulls again (an update may have come): it is the pull that decides
  await handle.onUnlock();
  await handle.settled();
  assert.equal(ran.length >= 2, true);
  assert.deepEqual(sent, []);
});

test('C-1 (R6-2): an exclusive job\'s pull first is the session\'s own pull, taken as a run takes it: notes shown, a removed list this app can\'t read stops the session\'s sending, a device found removed ends it', async () => {
  let next: PullResult = done;
  const { t, ran, handle } = stubbed({ pull: async () => next });
  await handle.onUnlock();
  await handle.settled();
  ran.splice(0);
  const first = () => handle.exclusive(async (_signal, pullFirst) => pullFirst());

  next = { ...done, notes: [{ kind: 'passphrase-changed' }] };
  assert.equal(await first(), 'done');
  assert.deepEqual(ran, ['pull@0'], 'one pull, and nothing sent by it');
  assert.deepEqual(handle.status().notes, [{ kind: 'passphrase-changed' }], 'what it said is shown');

  next = { ...done, end: 'offline', status: 'offline' };
  assert.equal(await first(), 'offline', 'a pull Drive stopped answers how it ended');
  assert.equal(handle.status().status, 'offline');

  next = { ...done, status: 'update-app', sendNothing: true };
  assert.equal(await first(), 'send-nothing');
  assert.equal(handle.status().status, 'update-app');
  ran.splice(0);
  handle.onWrite();
  t.advance(QUIET_MS);
  await handle.settled();
  assert.deepEqual(ran, [], 'the session sends nothing more, as after a run\'s pull');
  assert.equal(await first(), 'send-nothing', 'asked again in that session: so, without pulling');
  assert.deepEqual(ran, []);
  await handle.onLock(Promise.resolve());
  assert.equal(await first(), 'stopped', 'after the lock: nothing pulled');
  assert.deepEqual(ran, []);
});

test('C-1: a pull first that finds this device removed ends the session; with sync off there is none to pull', async () => {
  const { ran, handle } = stubbed({ pull: async () => ({ ...done, status: 'off', notes: [{ kind: 'removed-here' }] }) });
  await handle.onUnlock();
  await handle.settled();
  assert.equal(await handle.exclusive(async (_signal, pullFirst) => pullFirst()), 'off');
  assert.equal(handle.status().status, 'off');
  assert.equal(handle.holding(), true);
  assert.equal(await handle.exclusive(async (_signal, pullFirst) => pullFirst()), 'off', 'nothing more is pulled in that session');
  assert.deepEqual(ran.filter(r => r.startsWith('push')), []);

  const off = stubbed({ begin: async () => undefined });
  await off.handle.onUnlock();
  assert.equal(await off.handle.exclusive(async (_signal, pullFirst) => pullFirst()), 'off');
  assert.deepEqual(off.ran, []);
});

/** Whether `p` settles within `ms` of real time. */
const settlesWithin = (p: Promise<unknown>, ms: number): Promise<boolean> =>
  Promise.race([p.then(() => true, () => true), new Promise<boolean>(r => setTimeout(() => r(false), ms))]);

test('R6-5: a Drive call under way when the lock comes is let go of at once: the run ends without waiting for Drive\'s answer', async () => {
  let calledRead = false;
  const hanging = {
    authorize: async () => 'ready' as const,
    read: () => { calledRead = true; return new Promise<Uint8Array | undefined>(() => {}); },   // Drive never answers
  } as unknown as DriveTransport;
  const t = fakeTimers();
  const handle = startSync({
    begin: async () => ({ drive: hanging }) as unknown as RunContext,
    pull: async ctx => { await ctx.drive.read('file-canary'); return done; },
    push: async () => 'done',
    timers: t.timers,
  });
  await handle.onUnlock();
  await new Promise(r => setTimeout(r, 5));
  assert.equal(calledRead, true, 'the pull is inside its Drive call');
  await handle.onLock(Promise.resolve());
  assert.equal(handle.holding(), false);
  assert.equal(await settlesWithin(handle.settled(), 500), true, 'the run, and the keys its closure holds, are let go of at the lock');
});

test('R6-5: lockGated: a call under way rejects the moment the signal aborts, and a call after it never reaches Drive', async () => {
  let reached = 0;
  const drive = { read: () => { reached++; return new Promise<Uint8Array | undefined>(() => {}); }, list: async () => { reached++; return []; } } as unknown as DriveTransport;
  const gate = new AbortController();
  const gated = lockGated(drive, gate.signal);
  const under = gated.read('file-canary');
  gate.abort();
  assert.equal(await settlesWithin(under, 500), true, 'rejected at the abort, not when Drive answers');
  await assert.rejects(under);
  await assert.rejects(gated.list());
  assert.equal(reached, 1, 'nothing after the abort reached Drive');
  // a call that ends before any abort answers as Drive did
  const open = lockGated({ list: async () => [{ id: 'i', name: 'n', size: 1 }] } as unknown as DriveTransport, new AbortController().signal);
  assert.deepEqual(await open.list(), [{ id: 'i', name: 'n', size: 1 }]);
});

test('R5-5: an unlock that begins removed says off and removed-here, and runs nothing', async () => {
  const { ran, handle } = stubbed({ begin: async () => 'removed' });
  await handle.onUnlock();
  await handle.settled();
  assert.deepEqual(ran, []);
  assert.equal(handle.status().status, 'off');
  assert.deepEqual(handle.status().notes, [{ kind: 'removed-here' }]);
});

test('R5-2: an exclusive job waits for the run under way, the next run waits for it, and a lock aborts its signal at once', async () => {
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  let first = true;
  const { ran, handle } = stubbed({ push: async () => { if (first) { first = false; await gate; } return 'done'; } });
  await handle.onUnlock();
  let seen: AbortSignal | undefined;
  const job = handle.exclusive(async signal => {
    ran.push('job');
    seen = signal;
    await new Promise(r => setTimeout(r, 5));
    return 7;
  });
  await new Promise(r => setTimeout(r, 5));
  assert.deepEqual(ran, ['pull@0', 'push@0'], 'the job has not started while the run is under way');
  release();
  assert.equal(await job, 7);
  assert.deepEqual(ran, ['pull@0', 'push@0', 'job']);
  assert.equal(seen?.aborted, false);
  // a lock while a job is under way aborts its signal at once; a job asked for after the lock starts aborted
  let during: AbortSignal | undefined;
  let letGo!: () => void;
  const held = new Promise<void>(r => { letGo = r; });
  const second = handle.exclusive(async signal => { during = signal; await held; return signal.aborted; });
  await new Promise(r => setTimeout(r, 5));
  void handle.onLock(Promise.resolve());
  assert.equal(during?.aborted, true, 'aborted by the lock');
  letGo();
  assert.equal(await second, true);
  assert.equal(await handle.exclusive(async signal => signal.aborted), true, 'a job after the lock starts aborted');
  await handle.settled();
});
