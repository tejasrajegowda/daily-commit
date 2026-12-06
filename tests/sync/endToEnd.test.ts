import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appSync, joinDeps, type AppSync, type DeviceListed } from '../../src/app/sync.ts';
import { removeResultWords } from '../../src/app/syncWords.ts';
import { openRecord, type RecordCore } from '../../src/record/core.ts';
import type { RecordDb } from '../../src/record/db.ts';
import { exportBackup } from '../../src/record/backup/export.ts';
import { restore } from '../../src/record/backup/restore.ts';
import { firstRun } from '../../src/record/ops/firstRun.ts';
import { createHabit, editHabit } from '../../src/record/ops/habits.ts';
import { closeDay, reopenDay } from '../../src/record/ops/days.ts';
import { openLine } from '../../src/record/changes.ts';
import { openRegister, readRegister } from '../../src/record/registers.ts';
import { FIRST } from '../../src/sync/merge/rules.ts';
import { openSession } from '../../src/record/ops/session.ts';
import { keepJoin, NOT_LOCKED, readDeviceId, readSetup, syncStore, vouchBaseline, WORDS_HELD } from '../../src/record/ops/sync.ts';
import { vaultRows } from '../../src/record/ops/vault.ts';
import { saveEntry, sweepTrash, trashEntry, TRASH_MS } from '../../src/record/ops/words.ts';
import { uuidv7 } from '../../src/record/ids.ts';
import { finishJoin, folderView, localIdentity, vaultTagsIn, driveChannel, cleanJoins } from '../../src/sync/engine/joinOverDrive.ts';
import { fileName, parseName, type ParsedName } from '../../src/sync/format/names.ts';
import { signRemoved, writeRemovedFile, type RemovedEntry } from '../../src/sync/format/removed.ts';
import { sortedJson } from '../../src/vault/aad.ts';
import { openFile } from '../../src/sync/format/sealed.ts';
import { Joiner, type Approver, type JoinResult, type KeysAtRest, type LocalIdentity } from '../../src/sync/keys/joinFlow.ts';
import { passphraseJoin } from '../../src/sync/keys/passphraseJoin.ts';
import { openSyncKeys, type SyncKeys } from '../../src/sync/keys/syncKeys.ts';
import { backupCipher } from '../../src/vault/backupCipher.ts';
import type { Secret } from '../../src/vault/cipher.ts';
import { encodeDataCopy, openDataCopy } from '../../src/vault/dataCopy.ts';
import { createVault, importMaster, openKeys } from '../../src/vault/keys.ts';
import { systemRandom } from '../../src/vault/random.ts';
import { sessionCiphers, withRawMasterKey } from '../../src/vault/vault.ts';
import { fillRecord, freshDb } from '../record/helpers.ts';
import { memoryFiles } from '../record/memoryFiles.ts';
import { SETTINGS, testClock } from '../record/fixtures.ts';
import { guarded, guardedBackup } from '../record/txGuard.ts';
import { FakeDrive } from './fakeDrive.ts';
import type { Timers } from '../../src/sync/engine/lifecycle.ts';
import { comparable, wordsOffView } from './sim.ts';

// End to end over a stand-in Drive (design §3.4, §3.5, §5.6, §5.7, §6; plan Task 5.4): several simulated devices,
// each its own record behind the app's sync wiring (app/sync.ts), share one fake Drive folder. A device is opened as
// the app opens it (the record's session, then sync told of the keys) and closed as the app closes it (the lock's push,
// then the keys dropped). Whatever happens — joining by approval or by passphrase, a re-join, a removal, the folder
// lost, a restore, a wipe — every device ends with the same record once each has been opened. Invented data only.

const PASSPHRASE = 'CANARY passphrase';
const PASS: Secret = { method: 'passphrase', text: PASSPHRASE };
const never = { set: () => 0, clear: () => {} };

type Kind = 'full' | 'words-off';

interface Dev {
  readonly name: string;
  kind: Kind;
  readonly db: RecordDb;
  readonly core: RecordCore;
  readonly sync: AppSync;
  /** the stand-in for its own device unlock: a full device's M, a words-off device's copy */
  secret?: Uint8Array<ArrayBuffer>;
}

function world() {
  const clock = testClock('2026-01-05T09:00:00Z');
  const drive = new FakeDrive();
  const device = (name: string, kind: Kind = 'full', db: RecordDb = freshDb(), timers: Timers = never): Dev => {
    const core = openRecord({ db, now: clock.now });
    return { name, kind, db, core, sync: appSync({ core, drive: async () => drive, random: systemRandom, timers }) };
  };
  return { clock, drive, device };
}

type World = ReturnType<typeof world>;

/** The first device: a vault made by first run, then sync turned on with the passphrase. Left closed. */
async function first(w: World, name = 'A'): Promise<Dev> {
  const d = w.device(name);
  const made = await createVault(PASSPHRASE, systemRandom, w.clock.now());
  const { cipher, backup } = sessionCiphers(made.keys);
  const r = await firstRun(d.core, { cipher: guarded(cipher), backup: guardedBackup(backup), vault: made.vault, wrappers: made.wrappers, settings: SETTINGS });
  assert.equal(r.kind, 'Saved');
  const raw = await withRawMasterKey((await vaultRows(d.core))!, PASS, async m => m.slice());
  assert.equal(raw.kind, 'Done');
  if (raw.kind === 'Done') d.secret = raw.value;
  assert.equal((await d.sync.turnOn(PASS)).kind, 'On');
  await d.sync.settled();
  assert.equal(d.sync.view().status, 'in-step');
  await close(d);
  return d;
}

/** Opens the record as the app does, and lets sync's unlock run finish. */
async function open(d: Dev): Promise<void> {
  const row = (await d.db.vault.get('main'))!;
  if (d.kind === 'full') {
    const keys = await openKeys(d.secret!.slice(), row);
    const { cipher, backup } = sessionCiphers(keys);
    await openSession(d.core, guarded(cipher), guardedBackup(backup));
    d.sync.unlocked({ sync: keys.sync });
  } else {
    const keys = await openDataCopy(d.secret!.slice(), row);
    await openSession(d.core, { ...guarded(sessionCiphers(keys).cipher), wordsOff: true });
    d.sync.unlocked(keys);
  }
  await d.sync.settled();
}

/** Closes it as the app does: the lock's push inside its budget, then the keys dropped. */
async function close(d: Dev): Promise<void> {
  let end!: () => void;
  d.sync.locking(new Promise<void>(res => { end = res; }));
  await d.sync.settled();
  end();
  await d.core.lock();
}

/** Opens, lets it sync, closes. */
async function visit(d: Dev): Promise<void> {
  await open(d);
  await close(d);
}

async function habit(w: World, d: Dev, id: string): Promise<void> {
  w.clock.advance(60_000);
  const r = await createHabit(d.core, { id, name: `CANARY-TEST ${id}`, kind: 'tri', days: [0, 1, 2, 3, 4, 5, 6], asked: 'evening', target: {}, tier: 'focus', startedOn: '2026-01-05' });
  assert.equal(r.kind, 'Saved', `${d.name} writes ${id}`);
  d.sync.wrote();
}

const deviceId = async (d: Dev): Promise<string> => (await readDeviceId(d.db))!;
const habits = (d: Dev): string[] => [...d.core.session!.model.habits.keys()].sort();
const lineIds = async (d: Dev): Promise<string[]> => (await d.db.changes.toCollection().primaryKeys()).map(String).sort();
const files = (w: World, kind?: ParsedName['kind']) => [...w.drive.files()].map(([id, f]) => ({ id, ...parseName(f.name)!, bytes: f.bytes })).filter(f => kind === undefined || f.kind === kind);

/** What the join gave, kept as the device's own unlock (the stand-in for enrolling the phone's copy). */
const enrolInto = (d: Dev) => async (atRest: KeysAtRest): Promise<boolean> => {
  if (atRest.kind === 'full') {
    d.secret = atRest.master.slice();
    d.kind = 'full';
  } else {
    d.secret = encodeDataCopy(atRest.copy);
    d.kind = 'words-off';
  }
  return true;
};

/** A join by approval over the Drive folder: the approver is opened for it; both tap that the codes match. */
async function approveJoin(w: World, approver: Dev, joiner: Dev, wordsOn: boolean, local?: LocalIdentity): Promise<{ result: JoinResult; ap: Approver }> {
  await open(approver);
  const ap = await approver.sync.approval(async job => ({ kind: 'Done', value: await job(approver.secret!.slice()) }));
  assert.ok(ap, 'the approver can approve');
  const [tag] = await vaultTagsIn(w.drive);
  const j = new Joiner({ channel: driveChannel(w.drive), clock: w.clock.now, newDeviceId: () => uuidv7(w.clock.now()), ...(local !== undefined ? { local } : {}) });
  await j.start(tag!);
  await ap.step();
  await j.step();
  await ap.step();
  assert.ok(j.code());
  assert.equal(ap.code(), j.code(), 'the same code on both');
  await j.confirm();
  assert.equal((await ap.approve({ wordsOn })).kind, 'approved');
  await j.step();
  const result = j.result();
  assert.ok(result, `the joiner ended ${JSON.stringify(j.state())}`);
  const kept = await finishJoin(await joinDeps(joiner.core, w.drive, enrolInto(joiner)), result);
  assert.equal(kept.kind, 'Joined');
  await close(approver);
  return { result, ap };
}

/** Every full device holds the same lines and opens to the same record; a words-off one to its words-off view. All must be open. */
async function assertSame(full: readonly Dev[], wordsOff: readonly Dev[] = []): Promise<void> {
  const [a, ...rest] = full;
  const model = comparable(a!.core.session!.model);
  const ids = await lineIds(a!);
  for (const d of rest) {
    assert.deepEqual(await lineIds(d), ids, `${d.name} holds the lines ${a!.name} holds`);
    assert.deepEqual(comparable(d.core.session!.model), model, `${d.name} opens to ${a!.name}'s record`);
  }
  const rLines = (await a!.db.changes.toArray()).filter(r => r.w === undefined).map(r => r.id).sort();
  for (const d of wordsOff) {
    assert.deepEqual(await lineIds(d), rLines, `${d.name} holds every record-key line and no words line`);
    assert.deepEqual(comparable(d.core.session!.model), wordsOffView(model), `${d.name} opens to the record-key part of the record`);
  }
}

/** Nothing of the words on a device: no copy of M, no words line, no words slot in any row. */
async function assertNoWords(d: Dev): Promise<void> {
  assert.equal(await d.db.wrappers.count(), 0, `${d.name} holds no copy of M`);
  for (const t of d.db.tables) {
    if (t.name === 'vault' || t.name === 'device' || t.name === 'wrappers') continue;
    for (const row of await t.toArray() as Record<string, unknown>[]) assert.equal(row.w, undefined, `${d.name} holds words in ${t.name}`);
  }
  assert.equal((await readSetup(d.db))?.wordsOff, true);
}

/** The keys a full device holds, to read what the folder holds as any device of the vault would. */
async function keysOf(d: Dev): Promise<SyncKeys> {
  const row = (await d.db.vault.get('main'))!;
  return openSyncKeys((await importMaster(d.secret!.slice())).master, row);
}

/** Every line in every segment and relay file in the folder. */
async function linesInDrive(w: World, keys: SyncKeys): Promise<{ id: string; ref?: string; w?: unknown }[]> {
  const out: { id: string; ref?: string; w?: unknown }[] = [];
  for (const f of files(w).filter(x => x.kind === 'seg' || x.kind === 'relay')) {
    const { content } = await openFile(f.bytes, { s: id => keys.s.get(id) });
    out.push(...(content as { lines: { id: string; ref?: string; w?: unknown }[] }).lines);
  }
  return out;
}

// ---- joining ----

test('approval joins over Drive, words on and words off: both end with the record; the words-off device holds no words anywhere and no passphrase door', async () => {
  const w = world();
  const a = await first(w);
  await open(a);
  await habit(w, a, 'h-a1');
  await close(a);

  const c = w.device('C');
  await approveJoin(w, a, c, true);
  const b = w.device('B');
  await approveJoin(w, a, b, false);
  assert.equal(c.kind, 'full');
  assert.equal(b.kind, 'words-off');

  await open(c);                                    // its first run: everything in, its certificate and manifest up, A's copies of M adopted
  assert.deepEqual(c.sync.view().notes, [], 'learning the copies of M at its first run is no passphrase change');
  await close(c);
  await open(b);
  await habit(w, b, 'h-b1');                        // a words-off device writes what holds no words
  await close(b);
  await open(c);
  await habit(w, c, 'h-c1');
  await close(c);
  for (const d of [a, b, c]) await open(d);
  await assertSame([a, c], [b]);
  assert.deepEqual(habits(a), ['h-a1', 'h-b1', 'h-c1']);
  for (const d of [a, b, c]) assert.equal(d.sync.view().status, 'in-step', `${d.name} in step`);

  // the words-off device: no copy of M, no words line, no words slot, so the passphrase door can't even be reached
  await assertNoWords(b);
  await assert.rejects(vaultRows(b.core), /incomplete/);
  // the full device joined by approval adopted the copies of M from A's vault file: the passphrase opens it now
  assert.equal(await c.db.wrappers.count(), 2);
  const opened = await withRawMasterKey((await vaultRows(c.core))!, PASS, async raw => raw.length);
  assert.equal(opened.kind, 'Done');
  // each joined device put up its certificate and manifest; only the full ones a vault file
  assert.equal(files(w, 'cert').length, 3);
  assert.equal(files(w, 'manifest').length, 3);
  assert.equal(files(w, 'vault').length, 2);
  // the join files went at the runs of the devices that can approve, once the new devices' manifests were up; an
  // explicit cleanup then finds nothing left
  assert.equal(files(w, 'join').length, 0);
  const ap = await a.sync.approval(async job => ({ kind: 'Done', value: await job(a.secret!.slice()) }));
  assert.ok(ap);
  assert.equal(await cleanJoins(ap, w.drive, files(w, 'manifest')[0]!.tag, w.clock.now()), 0);
});

test('passphrase join from Drive alone, with no other device online: the whole record comes back', async () => {
  const w = world();
  const a = await first(w);
  await open(a);
  await habit(w, a, 'h-a1');
  await habit(w, a, 'h-a2');
  await close(a);                                    // A is off from here on

  const d = w.device('D');
  const joined = await passphraseJoin(folderView(w.drive), PASS, systemRandom, { newDeviceId: () => uuidv7(w.clock.now()) });
  assert.equal(joined.kind, 'Saved');
  if (joined.kind !== 'Saved') return;
  assert.equal((await finishJoin(await joinDeps(d.core, w.drive, enrolInto(d)), joined.value)).kind, 'Joined');
  await open(d);
  assert.deepEqual(habits(d), ['h-a1', 'h-a2']);
  assert.equal(d.sync.view().status, 'in-step');
  assert.equal(await d.db.wrappers.count(), 2, 'the copies of M from the vault file');
  await habit(w, d, 'h-d1');
  await close(d);
  await open(a);
  await open(d);
  await assertSame([a, d]);
});

test('a re-join of a known device keeps its record, its name id and its unsent lines, which then reach the others', async () => {
  const w = world();
  const a = await first(w);
  const c = w.device('C');
  await approveJoin(w, a, c, true);
  await visit(c);
  const nameBefore = (await syncStore(c.core).state())!.nameId;

  // C writes while sync can't run (its session never told sync), then loses its own unlock
  const row = (await c.db.vault.get('main'))!;
  const keys = await openKeys(c.secret!.slice(), row);
  await openSession(c.core, guarded(sessionCiphers(keys).cipher), guardedBackup(sessionCiphers(keys).backup));
  await habit(w, c, 'h-unsent');
  const local = await localIdentity(syncStore(c.core), await deviceId(c), row);
  await c.core.lock();
  assert.ok(local);
  assert.equal(local.wordsOn, true);
  c.secret = undefined;

  const { result } = await approveJoin(w, a, c, true, local);
  assert.equal(result.rejoin, true);
  assert.equal(result.cert.serial, 2, 'a certificate one serial up');
  await open(c);
  assert.equal((await syncStore(c.core).state())!.nameId, nameBefore, 'the same name id');
  assert.ok(habits(c).includes('h-unsent'), 'its record kept');
  await close(c);
  await open(a);
  assert.ok(habits(a).includes('h-unsent'), 'its unsent line reached A');
  await open(c);
  await assertSame([a, c]);
  assert.equal(files(w, 'cert').length, 2, 'the certificate file replaced in place');
});

test('a device joined by approval takes no manifest older than its approver had read: a folder rolled back is waited for', async () => {
  const w = world();
  const a = await first(w);
  const [man] = files(w, 'manifest');
  const old = man!.bytes;
  await open(a);
  await habit(w, a, 'h-a1');
  await close(a);
  const c = w.device('C');
  await approveJoin(w, a, c, true);
  const now = w.drive.files().get(man!.id)!.bytes;
  w.drive.overwrite(man!.id, old);                  // whoever controls the folder puts A's older manifest back
  await open(c);
  assert.equal(c.sync.view().status, 'catching-up');
  assert.deepEqual(c.sync.view().notes, [], 'waited for, not reported');
  assert.ok(!habits(c).includes('h-a1'));
  await close(c);
  w.drive.overwrite(man!.id, now);
  await open(c);
  assert.ok(habits(c).includes('h-a1'));
  assert.equal(c.sync.view().status, 'in-step');
  await open(a);
  await assertSame([a, c]);
});

test('joining with a record of another vault: replaced only once its locked export is saved', async () => {
  const w = world();
  const a = await first(w);
  const other = world();
  const elsewhere = await first(other, 'E');       // a record of its own vault, synced to another folder
  await open(elsewhere);
  await habit(other, elsewhere, 'h-elsewhere');
  await close(elsewhere);
  // the same device, now signed in to this folder
  const e: Dev = { ...w.device('E', 'full', elsewhere.db), secret: elsewhere.secret! };
  const ap = async (exportLocked: () => Promise<'Saved' | 'Cancelled'>) => {
    await open(a);
    const approver = await a.sync.approval(async job => ({ kind: 'Done', value: await job(a.secret!.slice()) }));
    const [tag] = await vaultTagsIn(w.drive);
    const j = new Joiner({ channel: driveChannel(w.drive), clock: w.clock.now, newDeviceId: () => uuidv7(w.clock.now()) });
    await j.start(tag!);
    await approver!.step(); await j.step(); await approver!.step();
    await j.confirm();
    await approver!.approve({ wordsOn: true });
    await j.step();
    await close(a);
    const eRaw = e.secret;
    const r = await finishJoin(await joinDeps(e.core, w.drive, enrolInto(e), exportLocked), j.result()!);
    if (r.kind !== 'Joined') e.secret = eRaw;
    return r;
  };
  assert.deepEqual(await ap(async () => 'Cancelled'), { kind: 'NotExported', outcome: 'Cancelled' });
  await open(e);
  assert.deepEqual(habits(e), ['h-elsewhere'], 'nothing replaced');
  await close(e);
  const exported: string[] = [];
  assert.deepEqual(await ap(async () => { exported.push('saved'); return 'Saved'; }), { kind: 'Joined', mode: 'replace' });
  assert.deepEqual(exported, ['saved']);
  await open(e);
  await open(a);
  await assertSame([a, e]);
  assert.ok(!habits(e).includes('h-elsewhere'));
});

test('a words-off join is never kept on a record of the same vault that holds the words: it is refused and nothing changes (K8, design §3.3)', async () => {
  const w = world();
  const d = w.device('D');
  const made = await createVault(PASSPHRASE, systemRandom, w.clock.now());
  const { cipher, backup } = sessionCiphers(made.keys);
  assert.equal((await firstRun(d.core, { cipher: guarded(cipher), backup: guardedBackup(backup), vault: made.vault, wrappers: made.wrappers, settings: SETTINGS })).kind, 'Saved');
  const row = (await d.db.vault.get('main'))!;
  assert.equal(await d.db.wrappers.count(), 2);
  const rows = { vault: row, deviceId: await deviceId(d), nameId: 'c'.repeat(32), cert: { body: 'CANARY', sig: 'TEST' }, wordsOff: true, removed: [], removedBlobs: [], removedCerts: [], seen: {} };
  assert.deepEqual(await keepJoin(d.core, rows, 'same-vault'), { kind: 'Invalid', reason: NOT_LOCKED }, 'never while the record is open');
  await d.core.lock();
  // its rows and lines hold the words (sealed under W): "not even the locked copy is stored" on a device without them
  assert.deepEqual(await keepJoin(d.core, rows, 'same-vault'), { kind: 'Invalid', reason: WORDS_HELD });
  assert.equal(await d.db.wrappers.count(), 2, 'nothing changed');
  assert.equal(await readSetup(d.db), undefined);
});

// ---- removing ----

test('removing the words-off device: a new S, it reads nothing new, its lines still reach a device that joins afterwards; no revoke, and the others still sync', async () => {
  const w = world();
  const a = await first(w);
  const b = w.device('B');
  await approveJoin(w, a, b, false);
  const c = w.device('C');
  await approveJoin(w, a, c, true);
  await open(b);
  await habit(w, b, 'h-b1');
  await close(b);
  await visit(c);
  await open(a);
  assert.ok(habits(a).includes('h-b1'));
  const bId = await deviceId(b);
  const sBefore = (await a.db.vault.get('main'))!.keys.s!.length;

  const removed = await a.sync.remove(bId);
  assert.equal(removed.kind, 'Removed');
  assert.equal((await a.db.vault.get('main'))!.keys.s!.length, sBefore + 1, 'S′ in the row');
  assert.equal(files(w, 'removed').length, 1);
  assert.equal(files(w, 'skey').length, 1);
  assert.ok(files(w, 'relay').length >= 1, 'B\'s lines relayed under A');
  await habit(w, a, 'h-after');
  await close(a);

  // B finds itself removed: sync stops there, and nothing new reaches it
  await open(b);
  assert.equal(b.sync.view().status, 'off');
  assert.ok(b.sync.view().notes.some(n => n.kind === 'removed-here'));
  assert.ok(!habits(b).includes('h-after'));
  await close(b);
  // its own files are gone from the folder, its certificate stays (its relayed lines are judged by it)
  const bCert = (await readSetup(b.db))!;
  assert.ok(files(w, 'cert').some(f => f.nameId === bCert.nameId));
  assert.ok(!files(w).some(f => f.nameId === bCert.nameId && f.kind !== 'cert'));

  // C takes S′ from the skey file, reads A's new lines and writes under S′
  const before = new Map(files(w).map(f => [f.id, f.bytes]));
  const sameBytes = (x: Uint8Array, y: Uint8Array) => x.length === y.length && x.every((b, i) => b === y[i]);
  await open(c);
  assert.ok(habits(c).includes('h-after'));
  assert.equal((await c.db.vault.get('main'))!.keys.s!.length, sBefore + 1);
  await habit(w, c, 'h-c-after');
  await close(c);
  // nothing written since the removal opens with what B holds
  const bKeys = await openDataCopy(b.secret!.slice(), (await b.db.vault.get('main'))!);
  // new files, or files written again (a manifest keeps its id): C's first manifest went up already at its first run
  const fresh = files(w).filter(f => (f.kind === 'seg' || f.kind === 'manifest') && !(before.has(f.id) && sameBytes(before.get(f.id)!, f.bytes)));
  assert.ok(fresh.length >= 2, 'C wrote a segment and its manifest');
  for (const f of fresh) await assert.rejects(openFile(f.bytes, { s: id => bKeys.s.get(id) }), `B can't open C's new ${f.kind}`);
  // a device joining afterwards gets B's lines through A's relays
  const e = w.device('E');
  await approveJoin(w, a, e, true);
  await open(e);
  assert.ok(habits(e).includes('h-b1'), 'B\'s line reached the device that joined afterwards');
  assert.ok(habits(e).includes('h-c-after'));
  await close(e);
  for (const d of [a, c, e]) await open(d);
  await assertSame([a, c, e]);
  for (const d of [a, c, e]) assert.equal(d.sync.view().status, 'in-step', `${d.name} in step`);
  // ruling T0-6: nobody revoked Google's grant
  assert.ok(!w.drive.calls.includes('forget'));
});

// ---- losing the folder ----

test('the whole folder deleted: every device uploads its own lines again, numbering goes on, and all converge', async () => {
  const w = world();
  const a = await first(w);
  const b = w.device('B');
  await approveJoin(w, a, b, false);
  const c = w.device('C');
  await approveJoin(w, a, c, true);
  for (const d of [b, c]) {
    await open(d);
    await habit(w, d, `h-${d.name}`);
    await close(d);
  }
  await visit(a);
  const highest = (name: string | undefined) => Math.max(0, ...files(w, 'seg').filter(f => f.nameId === name).map(f => f.n!));
  const names = new Map<Dev, string>();
  for (const d of [a, b, c]) names.set(d, (await readSetup(d.db))!.nameId);
  const before = new Map([...names].map(([d, n]) => [d, highest(n)] as const));

  for (const id of w.drive.files().keys()) await w.drive.remove(id);
  assert.equal(w.drive.files().size, 0);

  for (const d of [a, b, c]) await visit(d);
  for (const d of [a, b, c]) {
    const segs = files(w, 'seg').filter(f => f.nameId === names.get(d));
    assert.ok(segs.length > 0, `${d.name} uploaded its lines again`);
    assert.ok(segs.every(f => f.n! > before.get(d)!), `${d.name}'s numbers go on from its counter`);
  }
  assert.equal(files(w, 'manifest').length, 3);
  assert.equal(files(w, 'cert').length, 3);
  assert.equal(files(w, 'vault').length, 2);
  await open(a);
  await habit(w, a, 'h-after-loss');
  await close(a);
  for (const d of [a, b, c]) await open(d);
  await assertSame([a, c], [b]);
  assert.ok(habits(c).includes('h-after-loss'));
  for (const d of [a, b, c]) assert.equal(d.sync.view().status, 'in-step', `${d.name} in step`);
});

test('a removed device\'s lines survive a lost folder: a full device relays them again, with its certificate', async () => {
  const w = world();
  const a = await first(w);
  const b = w.device('B');
  await approveJoin(w, a, b, false);
  await open(b);
  await habit(w, b, 'h-b1');
  await close(b);
  await open(a);
  const bId = await deviceId(b);
  assert.equal((await a.sync.remove(bId)).kind, 'Removed');
  await close(a);
  for (const id of w.drive.files().keys()) await w.drive.remove(id);
  await visit(a);
  const e = w.device('E');
  const joined = await passphraseJoin(folderView(w.drive), PASS, systemRandom, { newDeviceId: () => uuidv7(w.clock.now()) });
  assert.equal(joined.kind, 'Saved');
  if (joined.kind !== 'Saved') return;
  assert.equal((await finishJoin(await joinDeps(e.core, w.drive, enrolInto(e)), joined.value)).kind, 'Joined');
  await open(e);
  assert.ok(habits(e).includes('h-b1'));
  assert.ok((await syncStore(e.core).removed()).some(r => r.device === bId), 'the removal learnt from A\'s vault file');
  await habit(w, e, 'h-e1');                        // and it can write: a version of S it knows no removed device holds
  await close(e);
  await open(a);
  assert.ok(habits(a).includes('h-e1'));
  await open(e);
  await assertSame([a, e]);
  assert.equal(e.sync.view().status, 'in-step');
});

test('6.3: a later release\'s files in the folder (attachment pieces, a new kind) survive a removal, the tidies after it and a lost-folder recovery', async () => {
  const w = world();
  const a = await first(w);
  const b = w.device('B');
  await approveJoin(w, a, b, true);
  await visit(b);
  const tag = files(w, 'cert')[0]!.tag;
  const aName = (await readSetup(a.db))!.nameId, bName = (await readSetup(b.db))!.nameId;
  const future = [aName, bName].flatMap(n => [`dc1.${tag}.${n}.att.${'e'.repeat(32)}.0001`, `dc1.${tag}.${n}.att.${'e'.repeat(32)}`]).concat(`dc1.${tag}.blobs`);
  for (const name of future) w.drive.plant(name, new Uint8Array([7]));
  const left = () => [...w.drive.files().values()].map(f => f.name);
  await open(a);
  assert.equal((await a.sync.remove(await deviceId(b))).kind, 'Removed');
  await close(a);
  await visit(a);
  assert.equal(files(w).filter(f => f.nameId === bName && f.kind !== 'cert' && f.kind !== undefined).length, 0, 'the removed device\'s own files went');
  for (const name of future) assert.ok(left().includes(name), `after the removal: ${name}`);
  // the folder lost, but for the later release's files: A puts its own files up again and touches nothing else
  for (const [id, f] of w.drive.files()) if (parseName(f.name) !== undefined) await w.drive.remove(id);
  await visit(a);
  await visit(a);
  assert.equal(files(w, 'manifest').filter(f => f.nameId === aName).length, 1, 'A recovered');
  for (const name of future) assert.ok(left().includes(name), `after the recovery: ${name}`);
  await open(a);
  assert.equal(a.sync.view().status, 'in-step', 'a later release\'s files alone never make a status');
  await close(a);
});

// ---- a restore on a synced device ----

test('an in-app restore on a synced device: new ids, certified again by passphrase, and its lost lines come back', async () => {
  const w = world();
  const a = await first(w);
  await open(a);
  await habit(w, a, 'h-kept');
  const backup = await exportBackup(a.core, { appVersion: '0.2.0-test' });
  assert.equal(backup.kind, 'Saved');
  await habit(w, a, 'h-lost');                        // after the backup: only Drive holds it
  await close(a);
  const oldId = await deviceId(a);
  const oldName = (await readSetup(a.db))!.nameId;

  await open(a);
  a.sync.locking(Promise.resolve());
  await a.sync.settled();
  if (backup.kind !== 'Saved') return;
  const restored = await restore(a.core, { file: backup.value.bytes, secret: PASS, backupCipher: backupCipher(), replace: { files: memoryFiles().files, appVersion: '0.2.0-test' } });
  assert.deepEqual(restored, { kind: 'Restored' });
  const newId = await deviceId(a);
  assert.notEqual(newId, oldId);
  assert.equal(await readSetup(a.db), undefined, 'every sync row cleared');

  const joined = await passphraseJoin(folderView(w.drive), PASS, systemRandom, { newDeviceId: () => newId });
  assert.equal(joined.kind, 'Saved');
  if (joined.kind !== 'Saved') return;
  assert.deepEqual(await finishJoin(await joinDeps(a.core, w.drive, enrolInto(a)), joined.value), { kind: 'Joined', mode: 'same-vault' });
  await open(a);
  assert.notEqual((await readSetup(a.db))!.nameId, oldName, 'a new name id');
  assert.ok(habits(a).includes('h-kept'));
  assert.ok(habits(a).includes('h-lost'), 'its lost line came back through the merge');
  assert.equal(a.sync.view().status, 'in-step');
  await close(a);
});

test('a restore of a backup made before sync was on, onto a synced device: the folder\'s newer vault row brings the sync keys back (K9)', async () => {
  const w = world();
  const d = w.device('A');
  const made = await createVault(PASSPHRASE, systemRandom, w.clock.now());
  const { cipher, backup } = sessionCiphers(made.keys);
  assert.equal((await firstRun(d.core, { cipher: guarded(cipher), backup: guardedBackup(backup), vault: made.vault, wrappers: made.wrappers, settings: SETTINGS })).kind, 'Saved');
  await habit(w, d, 'h-before-sync');
  const early = await exportBackup(d.core, { appVersion: '0.2.0-test' });
  assert.equal(early.kind, 'Saved');
  const raw = await withRawMasterKey((await vaultRows(d.core))!, PASS, async m => m.slice());
  if (raw.kind === 'Done') d.secret = raw.value;
  assert.equal((await d.sync.turnOn(PASS)).kind, 'On');
  await d.sync.settled();
  await habit(w, d, 'h-synced');
  await close(d);

  await open(d);
  d.sync.locking(Promise.resolve());
  await d.sync.settled();
  if (early.kind !== 'Saved') return;
  assert.deepEqual(await restore(d.core, { file: early.value.bytes, secret: PASS, backupCipher: backupCipher(), replace: { files: memoryFiles().files, appVersion: '0.2.0-test' } }), { kind: 'Restored' });
  assert.equal((await d.db.vault.get('main'))!.keys.s, undefined, 'the backup\'s row holds no sync keys');
  const newId = await deviceId(d);
  const joined = await passphraseJoin(folderView(w.drive), PASS, systemRandom, { newDeviceId: () => newId });
  assert.equal(joined.kind, 'Saved');
  if (joined.kind !== 'Saved') return;
  assert.deepEqual(await finishJoin(await joinDeps(d.core, w.drive, enrolInto(d)), joined.value), { kind: 'Joined', mode: 'same-vault' });
  assert.ok((await d.db.vault.get('main'))!.keys.s !== undefined, 'the folder\'s row, with S and VK, taken');
  await open(d);
  assert.deepEqual(habits(d), ['h-before-sync', 'h-synced']);
  assert.equal(d.sync.view().status, 'in-step');
  await close(d);
});

// ---- a restore of a backup made before sync was ever on, then sync turned on (design §5.7) ----

/**
 * A record made on device A and backed up before sync was ever on, restored on device R: R is a new writer, and every
 * line the record holds is A's, a device with no certificate in the vault. R is left open, sync off.
 */
async function restoredBeforeSync(w: World, fill: (a: Dev) => Promise<void>): Promise<Dev> {
  const a = w.device('A');
  const made = await createVault(PASSPHRASE, systemRandom, w.clock.now());
  const { cipher, backup } = sessionCiphers(made.keys);
  assert.equal((await firstRun(a.core, { cipher: guarded(cipher), backup: guardedBackup(backup), vault: made.vault, wrappers: made.wrappers, settings: SETTINGS })).kind, 'Saved');
  await fill(a);
  const exported = await exportBackup(a.core, { appVersion: '0.1.0-test' });
  if (exported.kind !== 'Saved') throw new Error(`export: ${exported.kind}`);
  await a.core.lock();
  const r = w.device('R');
  assert.deepEqual(await restore(r.core, { file: exported.value.bytes, secret: PASS, backupCipher: backupCipher() }), { kind: 'Restored' });
  const raw = await withRawMasterKey((await vaultRows(r.core))!, PASS, async m => m.slice());
  if (raw.kind !== 'Done') throw new Error(`open M: ${raw.kind}`);
  r.secret = raw.value;
  await open(r);
  assert.notEqual(await deviceId(r), await deviceId(a), 'the restore made a new writer');
  return r;
}

/** A passphrase join from the folder alone, opened. */
async function joinByPassphrase(w: World, name: string): Promise<Dev> {
  const d = w.device(name);
  const joined = await passphraseJoin(folderView(w.drive), PASS, systemRandom, { newDeviceId: () => uuidv7(w.clock.now()) });
  assert.equal(joined.kind, 'Saved');
  if (joined.kind !== 'Saved') throw new Error('join');
  assert.equal((await finishJoin(await joinDeps(d.core, w.drive, enrolInto(d)), joined.value)).kind, 'Joined');
  await open(d);
  return d;
}

/** What a device opens to, less the raw lines the count reads (a restored device keeps its old writer's lines to itself). */
const shown = (d: Dev) => ({ ...d.core.session!.model, countLog: undefined });

/** Baseline lines in the log written by `device`. */
async function baselinesBy(d: Dev, device: string): Promise<number> {
  let n = 0;
  for (const row of await d.db.changes.toArray()) {
    const line = await openLine(d.core.session!.cipher, row);
    if (line.kind === 'baseline' && line.device === device) n++;
  }
  return n;
}

test('a record restored from a backup made before sync was ever on: turned on, a passphrase joiner gets every habit, day, page and review', async () => {
  const w = world();
  const r = await restoredBeforeSync(w, async a => {
    await fillRecord(a.core, w.clock);
    await habit(w, a, 'h-old');
    for (let i = 0; i < 2; i++) {
      assert.equal((await closeDay(a.core, { date: '2026-01-06' })).kind, 'Saved');
      assert.equal((await reopenDay(a.core, { date: '2026-01-06' })).kind, 'Saved');
    }
  });
  // the new writer changes a row the old one started, before sync is on
  w.clock.advance(60_000);
  assert.equal((await editHabit(r.core, { id: 'h-old', name: 'CANARY-TEST renamed' })).kind, 'Saved');
  assert.equal((await r.sync.turnOn(PASS)).kind, 'On');
  await r.sync.settled();
  assert.equal(r.sync.view().status, 'in-step');
  await close(r);

  const e = await joinByPassphrase(w, 'E');
  assert.equal(e.sync.view().status, 'in-step');
  await open(r);
  assert.deepEqual(habits(e), ['h-old', 'h-walk']);
  assert.equal(e.core.session!.model.habits.get('h-old')?.name, 'CANARY-TEST renamed');
  assert.deepEqual([...e.core.session!.model.entries.keys()], ['e-page']);
  assert.equal(r.core.session!.model.days.get('2026-01-06')?.reopenedCount, 2, 'the restored device counts each reopening once');
  assert.equal(e.core.session!.model.days.get('2026-01-06')?.reopenedCount, 2);
  assert.deepEqual(shown(e), shown(r), 'the joiner opens to the restored record');
  // and it goes on syncing both ways
  await habit(w, e, 'h-e');
  await close(e);
  await close(r);
  await open(r);
  assert.ok(habits(r).includes('h-e'));
  await close(r);
});

test('a large record restored from before sync goes up in several segments and reaches a joiner whole', async () => {
  const w = world();
  // as the emulator's large seed (scripts/android/checks/seed.ts): 150 pages of 20 KiB of hex, which compresses only
  // about 2:1 (some 1.75 MB), more than one segment holds
  const PAGES = 150;
  const body = (i: number) => `CANARY-BULK-${i} ${Array.from(systemRandom(10_240), b => b.toString(16).padStart(2, '0')).join('')}`;
  const bodies = new Map<string, string>();
  const r = await restoredBeforeSync(w, async a => {
    for (let i = 0; i < PAGES; i++) {
      w.clock.advance(1_000);
      const id = `e-bulk-${i}`;
      bodies.set(id, body(i));
      assert.equal((await saveEntry(a.core, { id, body: bodies.get(id)! })).kind, 'Saved');
    }
  });
  assert.equal((await r.sync.turnOn(PASS)).kind, 'On');
  await r.sync.settled();
  assert.equal(r.sync.view().status, 'in-step');
  await close(r);
  assert.ok(files(w, 'seg').length >= 2, `the pages went up in ${files(w, 'seg').length} segment(s)`);

  const e = await joinByPassphrase(w, 'E');
  const entries = e.core.session!.model.entries;
  assert.equal(entries.size, PAGES, 'every page reached the joiner');
  for (const [id, text] of bodies) assert.equal(entries.get(id)?.body, text, `${id} whole`);
  await close(e);
});

test('the baseline for an old writer\'s rows is written once: again, and at a turn-on after it, it writes nothing more', async () => {
  const w = world();
  const r = await restoredBeforeSync(w, async a => {
    await habit(w, a, 'h-1');
    await habit(w, a, 'h-2');
  });
  const me = await deviceId(r);
  const once = await vouchBaseline(r.core);
  assert.equal(once.kind, 'Saved');
  assert.ok(once.kind === 'Saved' && once.value > 0, 'the old writer\'s rows get this device\'s baseline');
  const lines = await lineIds(r);
  const ours = await baselinesBy(r, me);
  // the baseline replaces the old writer's versions here: each register it touches holds the baseline's alone, so a
  // later change made elsewhere over it leaves nothing of the old writer showing on this device only (when the row was
  // first logged is no such register: the lowest stamp keeps it, never a base)
  const held = await openRegister(r.core.session!.cipher, (await readRegister(r.db, 'habits|h-1'))!);
  const regs = Object.entries(held.r!.fields).filter(([name]) => name !== FIRST).map(([, reg]) => reg);
  assert.ok(regs.length > 0);
  for (const reg of regs) assert.deepEqual(reg.heads.map(h => h.device), [me], 'one head: the baseline of this device');
  assert.deepEqual(await vouchBaseline(r.core), { kind: 'Saved', value: 0 }, 'a second run writes nothing');
  assert.equal((await r.sync.turnOn(PASS)).kind, 'On');
  await r.sync.settled();
  assert.deepEqual(await lineIds(r), lines, 'turning on wrote no line');
  assert.equal(await baselinesBy(r, me), ours);
  await close(r);

  // a record never restored: every line is this device's own, so nothing is written
  const n = await first(world(), 'N');
  await open(n);
  assert.deepEqual(await vouchBaseline(n.core), { kind: 'Saved', value: 0 });
  await close(n);
});

// ---- a wipe ----

test('a wipe on one device: once each device has been opened, no file in Drive holds the wiped words', async () => {
  const w = world();
  const a = await first(w);
  const c = w.device('C');
  await approveJoin(w, a, c, true);
  await open(a);
  w.clock.advance(60_000);
  assert.equal((await saveEntry(a.core, { id: 'p-wipe', body: 'CANARY-TEST words' })).kind, 'Saved');
  assert.equal((await saveEntry(a.core, { id: 'p-keep', body: 'CANARY-TEST kept' })).kind, 'Saved');
  await close(a);
  await open(c);
  w.clock.advance(60_000);
  assert.equal((await saveEntry(c.core, { id: 'p-wipe', body: 'CANARY-TEST words, edited' })).kind, 'Saved');
  await close(c);
  await open(a);
  const refOf = async (d: Dev, id: string) => (await d.db.changes.toArray()).find(l => l.w !== undefined && l.ref?.endsWith(id))!.ref!;
  const ref = await refOf(a, 'p-wipe');
  const keepRef = await refOf(a, 'p-keep');
  assert.equal((await trashEntry(a.core, { id: 'p-wipe' })).kind, 'Saved');
  w.clock.advance(TRASH_MS + 86_400_000);
  assert.equal((await sweepTrash(a.core)).kind, 'Saved');
  await close(a);
  const keys = await keysOf(a);
  const wordsOf = async (r: string) => (await linesInDrive(w, keys)).filter(l => l.ref === r && l.w !== undefined);
  assert.ok((await wordsOf(ref)).length > 0, 'C has not been opened: its own file still holds its words');
  await visit(c);
  assert.deepEqual(await wordsOf(ref), [], 'no file holds the wiped words');
  assert.ok((await wordsOf(keepRef)).length > 0, 'other words are kept');
  for (const d of [a, c]) await open(d);
  await assertSame([a, c]);
});

// ---- R5 (review of step 5) ----

/** Timers a test fires by hand. */
function handTimers() {
  const due = new Map<number, () => void>();
  let next = 1;
  const timers: Timers = { set: fn => { due.set(next, fn); return next++; }, clear: h => { due.delete(h as number); } };
  return { timers, fire: () => { const fns = [...due.values()]; due.clear(); for (const fn of fns) fn(); }, pending: () => due.size };
}

test('R5-1: an in-app restore locks the record and sync with it: no keys held, and a write timer armed before it reaches no Drive', async () => {
  const w = world();
  const a = await first(w);
  const t = handTimers();
  const a2: Dev = { ...a, sync: appSync({ core: a.core, drive: async () => w.drive, random: systemRandom, timers: t.timers }) };
  await open(a2);
  await habit(w, a2, 'h-kept');
  t.fire();
  await a2.sync.settled();
  const backup = await exportBackup(a2.core, { appVersion: '0.2.0-test' });
  assert.equal(backup.kind, 'Saved');
  await habit(w, a2, 'h-timer');                  // a write: its push is armed for 5 s from now
  assert.equal(t.pending(), 1);
  if (backup.kind !== 'Saved') return;
  // the app's restore: no hand-made sync.locking before it
  const restored = await restore(a2.core, { file: backup.value.bytes, secret: PASS, backupCipher: backupCipher(), replace: { files: memoryFiles().files, appVersion: '0.2.0-test' } });
  assert.deepEqual(restored, { kind: 'Restored' });
  assert.equal(a2.sync.holding(), false, 'nothing of the session is held once the record locked');
  const calls = w.drive.calls.length;
  t.fire();
  await a2.sync.settled();
  assert.equal(w.drive.calls.length, calls, 'the timer armed before the restore reached no Drive');
});

test('R5-2: a lock during turning sync on stops it: nothing reaches Drive after the lock', async () => {
  const w = world();
  const d = w.device('A');
  const made = await createVault(PASSPHRASE, systemRandom, w.clock.now());
  const { cipher, backup } = sessionCiphers(made.keys);
  assert.equal((await firstRun(d.core, { cipher: guarded(cipher), backup: guardedBackup(backup), vault: made.vault, wrappers: made.wrappers, settings: SETTINGS })).kind, 'Saved');
  for (let i = 0; i < 2; i++) await habit(w, d, `h-${i}`);
  let lockedAt: number | undefined;
  w.drive.onCall = (call, index) => {
    if (call === 'create' && lockedAt === undefined) {
      lockedAt = index;
      d.sync.locking(Promise.resolve());
    }
  };
  const r = await d.sync.turnOn(PASS);
  await d.sync.settled();
  assert.ok(lockedAt !== undefined);
  assert.deepEqual(w.drive.calls.slice(lockedAt! + 1), [], `nothing after the lock (${r.kind})`);
  assert.equal(d.sync.holding(), false);
});

test('R5-3: a removal cut off after its keep finishes at the next run: B\'s files stay until its lines are relayed, then the removed list and S′ go up', async () => {
  const w = world();
  const a = await first(w);
  const b = w.device('B');
  await approveJoin(w, a, b, false);
  await open(b);
  await habit(w, b, 'h-b1');
  await close(b);
  await open(a);
  const bId = await deviceId(b);
  const bName = (await readSetup(b.db))!.nameId;
  w.drive.fail({ call: 'create', kind: 'offline' });     // the first relay
  const r = await a.sync.remove(bId);
  assert.equal(r.kind, 'Unfinished');
  assert.equal(files(w, 'removed').length, 0);
  assert.ok(files(w, 'seg').some(f => f.nameId === bName), 'B\'s segment is still there');
  // the next runs: the first again cut at its first create, then one that goes through
  w.drive.fail({ call: 'create', kind: 'offline' });
  await close(a);
  assert.ok(files(w, 'seg').some(f => f.nameId === bName), 'never deleted before its lines are relayed');
  await visit(a);
  assert.equal(files(w, 'removed').length, 1, 'the removed list went up');
  assert.equal(files(w, 'skey').length, 1, 'S′ went up');
  assert.ok(files(w, 'relay').length >= 1);
  assert.ok(!files(w).some(f => f.nameId === bName && f.kind !== 'cert'), 'then B\'s files went');
  const e = w.device('E');
  await approveJoin(w, a, e, true);
  await open(e);
  assert.ok(habits(e).includes('h-b1'), 'B\'s line reached the device that joined afterwards');
  await habit(w, e, 'h-e1');
  await close(e);
  await open(a);
  await open(e);
  await assertSame([a, e]);
  assert.equal(a.sync.view().status, 'in-step');
});

test('R5-4: after a lost folder, a run cut off at any create finishes its new S and relays at the next run, and a later joiner converges and writes', async () => {
  for (let skip = 0; ; skip++) {
    const w = world();
    const a = await first(w);
    const b = w.device('B');
    await approveJoin(w, a, b, false);
    await open(b);
    await habit(w, b, 'h-b1');
    await close(b);
    await open(a);
    assert.equal((await a.sync.remove(await deviceId(b))).kind, 'Removed');
    await close(a);
    for (const id of w.drive.files().keys()) await w.drive.remove(id);
    const from = w.drive.calls.length;
    w.drive.fail({ call: 'create', kind: 'offline', skip });
    await visit(a);
    const creates = w.drive.calls.slice(from).filter(c => c === 'create').length;
    await visit(a);
    const e = w.device('E');
    const joined = await passphraseJoin(folderView(w.drive), PASS, systemRandom, { newDeviceId: () => uuidv7(w.clock.now()) });
    assert.equal(joined.kind, 'Saved');
    if (joined.kind !== 'Saved') return;
    assert.equal((await finishJoin(await joinDeps(e.core, w.drive, enrolInto(e)), joined.value)).kind, 'Joined');
    await open(e);
    assert.ok(habits(e).includes('h-b1'), `cut at create ${skip}: B's line reached the joiner`);
    await habit(w, e, 'h-e1');
    await close(e);
    await open(a);
    assert.ok(habits(a).includes('h-e1'), `cut at create ${skip}: the joiner can write`);
    await open(e);
    await assertSame([a, e]);
    assert.equal(e.sync.view().status, 'in-step', `cut at create ${skip}`);
    // once the fault is no longer reached in the first visit, every create point of it was cut once
    if (creates <= skip) break;
    assert.ok(skip < 30);
  }
});

test('R5-5: a device that learnt it was removed writes nothing to Drive again: not after a write, not at lock, not at the next unlock', async () => {
  const w = world();
  const a = await first(w);
  const b = w.device('B');
  await approveJoin(w, a, b, true);
  await open(b);
  await habit(w, b, 'h-b1');
  await close(b);
  await open(a);
  assert.equal((await a.sync.remove(await deviceId(b))).kind, 'Removed');
  await close(a);
  const t = handTimers();
  const b2: Dev = { ...b, sync: appSync({ core: b.core, drive: async () => w.drive, random: systemRandom, timers: t.timers }) };
  await open(b2);
  assert.equal(b2.sync.view().status, 'off');
  const from = w.drive.calls.length;
  await habit(w, b2, 'h-b-after');
  t.fire();
  await b2.sync.settled();
  await close(b2);
  await open(b2);
  await close(b2);
  assert.deepEqual(w.drive.calls.slice(from), [], 'nothing reaches Drive from the removed device once it knows');
  await open(b2);
  assert.equal(b2.sync.view().status, 'off');
  assert.ok(b2.sync.view().notes.some(n => n.kind === 'removed-here'), 'it says why, at every unlock');
  await close(b2);
});

// ---- removing: the R6 ruling (C-1: a pull first, the honest watermark, the screen says when behind; C-2) ----

/** What a newer app does: the same sealed plain under a header with a higher format version. */
async function resealNewer(file: Uint8Array, s: SyncKeys): Promise<Uint8Array> {
  const hlen = new DataView(file.buffer, file.byteOffset).getUint32(0);
  const header = file.slice(4, 4 + hlen);
  const parsed = JSON.parse(new TextDecoder().decode(header)) as Record<string, unknown>;
  const key = s.s.get(parsed.s as string)!;
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: file.slice(4 + hlen, 16 + hlen), additionalData: header }, key, file.slice(16 + hlen)));
  const edited = new TextEncoder().encode(sortedJson({ ...parsed, f: 2 }));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: edited }, key, plain));
  const out = new Uint8Array(4 + edited.length + 12 + ct.length);
  new DataView(out.buffer).setUint32(0, edited.length);
  out.set(edited, 4);
  out.set(iv, 4 + edited.length);
  out.set(ct, 16 + edited.length);
  return out;
}

/** A removed list a newer app wrote (signed with VK, as any full device of the vault can), put in the folder. */
async function plantNewerRemoved(w: World, d: Dev): Promise<string> {
  const keys = await keysOf(d);
  const tag = files(w, 'cert')[0]!.tag;
  const entry: RemovedEntry = { device: 'device-canary-gone', nameId: 'c'.repeat(32), watermark: 0, lineWatermark: 0, at: [w.clock.now(), 0] };
  const list = await writeRemovedFile(await signRemoved([entry], keys.vkPriv!), tag, keys, [...keys.s.keys()][0]!);
  return w.drive.plant(fileName({ tag, kind: 'removed' }), await resealNewer(list, keys));
}

test('C-1 (R6-2): a removal pulls first: what the removed device published since this device last pulled is taken and relayed, and its watermark is that sequence', async () => {
  const w = world();
  const a = await first(w);
  const b = w.device('B');
  await approveJoin(w, a, b, true);
  await open(a);
  await open(b);
  await habit(w, b, 'h-b1');
  await close(b);
  assert.ok(!habits(a).includes('h-b1'), 'A has not pulled since B wrote');
  const bName = (await readSetup(b.db))!.nameId;
  assert.equal((await a.sync.remove(await deviceId(b))).kind, 'Removed');
  assert.ok(habits(a).includes('h-b1'), 'the removal pulled first');
  const peer = (await syncStore(a.core).state())!.peers[bName]!;
  const entry = (await syncStore(a.core).removed()).find(e => e.nameId === bName)!;
  assert.equal(peer.through, peer.seq, 'every manifest of B read here was applied whole');
  assert.equal(entry.watermark, peer.seq);
  await close(a);
  const e = w.device('E');
  await approveJoin(w, a, e, true);
  await open(e);
  assert.ok(habits(e).includes('h-b1'), 'B\'s last line reached a device that joined afterwards, through A\'s relay');
  await close(e);
});

test('C-1 (R6-2): a device whose last changes never reached here (a file its newest manifest names is gone): the list says so, the removal first asks again with the line, then removes it at the sequence applied whole', async () => {
  const w = world();
  const a = await first(w);
  const b = w.device('B');
  await approveJoin(w, a, b, true);
  await visit(b);
  await visit(a);
  const bName = (await readSetup(b.db))!.nameId;
  const bId = await deviceId(b);
  const segsBefore = new Set(files(w, 'seg').filter(f => f.nameId === bName).map(f => f.id));
  await open(b);
  await habit(w, b, 'h-b1');
  await close(b);
  const gone = files(w, 'seg').filter(f => f.nameId === bName && !segsBefore.has(f.id));
  assert.ok(gone.length > 0);
  for (const f of gone) await w.drive.remove(f.id);
  await open(a);
  const peer = (await syncStore(a.core).state())!.peers[bName]!;
  assert.ok((peer.through ?? 0) < peer.seq, 'A read B\'s newest manifest and could not apply it whole');
  const listed = await a.sync.devices() as readonly DeviceListed[];
  assert.equal(listed.find(d => d.device === bId)!.behind, true, 'the remove screen knows to say so');
  assert.equal(listed.find(d => d.me)!.behind, false);

  const sBefore = (await a.db.vault.get('main'))!.keys.s!.length;
  const folder = [...w.drive.files().keys()].sort();
  assert.deepEqual(await a.sync.remove(bId), { kind: 'Behind' }, 'not said yet: asked again, with the line');
  assert.deepEqual([...w.drive.files().keys()].sort(), folder, 'nothing written or deleted');
  assert.equal((await a.db.vault.get('main'))!.keys.s!.length, sBefore, 'no S′ kept');
  assert.deepEqual(await syncStore(a.core).removed(), []);

  assert.equal((await a.sync.remove(bId, { behindShown: true })).kind, 'Removed');
  const entry = (await syncStore(a.core).removed()).find(e => e.nameId === bName)!;
  assert.equal(entry.watermark, peer.through ?? 0, 'the sequence applied whole, never the one only seen');
  assert.ok(entry.watermark < peer.seq);
  await close(a);
});

test('C-2: a removal on a device that can\'t read a removed list in the folder (a newer format) is refused for an update, whether its pull first or its own read of the folder meets it: nothing kept or written', async () => {
  const w = world();
  const a = await first(w);
  const b = w.device('B');
  await approveJoin(w, a, b, true);
  await visit(b);
  await open(a);
  const bId = await deviceId(b);
  const planted = await plantNewerRemoved(w, a);
  const sBefore = (await a.db.vault.get('main'))!.keys.s!.length;
  const folder = [...w.drive.files().keys()].sort();
  const writes = (from: number) => w.drive.calls.slice(from).filter(c => c === 'generateIds' || c === 'create' || c === 'update' || c === 'remove');

  // listed only after the pull first: the removal's own read of the folder meets it
  w.drive.hide(planted, 1);
  let from = w.drive.calls.length;
  assert.deepEqual(await a.sync.remove(bId), { kind: 'Refused', reason: 'update-app' });
  assert.deepEqual(writes(from), []);
  // listed at once: the pull first meets it (and this session then sends nothing)
  from = w.drive.calls.length;
  assert.deepEqual(await a.sync.remove(bId), { kind: 'Refused', reason: 'update-app' });
  assert.deepEqual(writes(from), []);
  assert.equal(a.sync.view().status, 'update-app');

  assert.deepEqual([...w.drive.files().keys()].sort(), folder, 'nothing written or deleted');
  assert.equal((await a.db.vault.get('main'))!.keys.s!.length, sBefore, 'no S′ kept');
  assert.deepEqual(await syncStore(a.core).removed(), [], 'no removal kept here');
  await close(a);
});

test('C-5: a device whose newest manifest this app can\'t open (a newer format) is behind too: the list says so, the removal first asks again with the line, then removes it', async () => {
  const w = world();
  const a = await first(w);
  const b = w.device('B');
  await approveJoin(w, a, b, true);
  await visit(b);
  await visit(a);
  const bName = (await readSetup(b.db))!.nameId;
  const bId = await deviceId(b);
  await open(b);
  await habit(w, b, 'h-b1');
  await close(b);
  // B's newest manifest as a newer app writes it
  const manifest = files(w, 'manifest').find(f => f.nameId === bName)!;
  w.drive.overwrite(manifest.id, await resealNewer(w.drive.files().get(manifest.id)!.bytes, await keysOf(a)));
  await open(a);
  const peer = (await syncStore(a.core).state())!.peers[bName]!;
  assert.equal(peer.through, peer.seq, 'by the sequences alone, nothing is missing');
  const listed = await a.sync.devices() as readonly DeviceListed[];
  assert.equal(listed.find(d => d.device === bId)!.behind, true, 'the remove screen knows to say so');
  const folder = [...w.drive.files().keys()].sort();
  assert.deepEqual(await a.sync.remove(bId), { kind: 'Behind' }, 'not said yet: asked again, with the line');
  assert.deepEqual([...w.drive.files().keys()].sort(), folder, 'nothing written or deleted');
  assert.equal((await a.sync.remove(bId, { behindShown: true })).kind, 'Removed');
  assert.ok(!habits(a).includes('h-b1'), 'its last line never reached here, as the line said');
  await close(a);
});

test('C-6: a removal that changed nothing (its pull first, Google\'s token, or Drive\'s ids failing) says NotStarted, never "Removed here"', async () => {
  const w = world();
  const a = await first(w);
  const b = w.device('B');
  await approveJoin(w, a, b, true);
  await visit(b);
  await open(a);
  const bId = await deviceId(b);
  const folder = [...w.drive.files().keys()].sort();
  const sBefore = (await a.db.vault.get('main'))!.keys.s!.length;
  const unchanged = async (why: string): Promise<void> => {
    assert.deepEqual([...w.drive.files().keys()].sort(), folder, `${why}: nothing written or deleted`);
    assert.equal((await a.db.vault.get('main'))!.keys.s!.length, sBefore, `${why}: no S′ kept`);
    assert.deepEqual(await syncStore(a.core).removed(), [], `${why}: no removal kept here`);
  };

  w.drive.fail({ call: 'list', kind: 'offline' });   // the pull first
  assert.deepEqual(await a.sync.remove(bId), { kind: 'NotStarted', reason: 'offline' });
  await unchanged('pull first');
  w.drive.fail({ call: 'authorize', kind: 'auth' });   // the removal's own authorize (the session's is held)
  assert.deepEqual(await a.sync.remove(bId), { kind: 'NotStarted', reason: 'auth' });
  await unchanged('authorize');
  w.drive.fail({ call: 'generateIds', kind: 'offline' });
  assert.deepEqual(await a.sync.remove(bId), { kind: 'NotStarted', reason: 'offline' });
  await unchanged('generateIds');
  assert.equal(removeResultWords({ kind: 'NotStarted', reason: 'offline' }), 'Nothing changed. Try again.');

  // the note: a Drive failure in the removal's own listing, before anything is kept, is answered, never thrown
  const from = w.drive.calls.length;
  w.drive.fail({ call: 'list', kind: 'server', skip: 1 });   // the pull first's listing passes, the removal's fails
  assert.deepEqual(await a.sync.remove(bId), { kind: 'NotStarted', reason: 'server' });
  await unchanged('listing');
  // the pull first's reads, the same the next time (nothing new in the folder); the one after them is the removal's own
  const calls = w.drive.calls.slice(from);
  const pullReads = calls.slice(0, calls.lastIndexOf('list')).filter(c => c === 'read').length;
  w.drive.fail({ call: 'read', kind: 'offline', skip: pullReads });
  assert.deepEqual(await a.sync.remove(bId), { kind: 'NotStarted', reason: 'offline' });
  await unchanged('read');

  assert.equal((await a.sync.remove(bId)).kind, 'Removed', 'and then it goes through');
  await close(a);
});

test('the note: a lock during the removal\'s own reads, before anything is kept, answers NotStarted (stopped) and nothing more reaches Drive', async () => {
  const w = world();
  const a = await first(w);
  const b = w.device('B');
  await approveJoin(w, a, b, true);
  await visit(b);
  await open(a);
  const bId = await deviceId(b);
  const folder = [...w.drive.files().keys()].sort();
  let lists = 0;
  let lockedAt: number | undefined;
  w.drive.onCall = (call, index) => {
    if (call === 'list' && ++lists === 2) {   // the removal's own listing, after its pull first's
      lockedAt = index;
      a.sync.locking(Promise.resolve());
    }
  };
  assert.deepEqual(await a.sync.remove(bId), { kind: 'NotStarted', reason: 'stopped' });
  w.drive.onCall = undefined;
  assert.ok(lockedAt !== undefined);
  assert.deepEqual(w.drive.calls.slice(lockedAt! + 1), [], 'nothing after the lock');
  assert.deepEqual([...w.drive.files().keys()].sort(), folder, 'nothing written or deleted');
  assert.deepEqual(await syncStore(a.core).removed(), [], 'no removal kept here');
});

test('R5-6: a words-off device that remains after another device\'s removal says it needs its full unlock, never only "catching up"', async () => {
  const w = world();
  const a = await first(w);
  const b = w.device('B');
  await approveJoin(w, a, b, false);
  const c = w.device('C');
  await approveJoin(w, a, c, true);
  await visit(b);
  await visit(c);
  await open(a);
  assert.equal((await a.sync.remove(await deviceId(c))).kind, 'Removed');
  await close(a);
  await open(b);
  assert.ok(b.sync.view().notes.some(n => n.kind === 'new-key-waits'), JSON.stringify(b.sync.view()));
  await close(b);
});

test('R5-8: one listing that leaves out this device\'s own manifest is no Drive loss: nothing is uploaded again or deleted', async () => {
  const w = world();
  const a = await first(w);
  await open(a);
  await habit(w, a, 'h-a1');
  await close(a);
  const before = [...w.drive.files().keys()].sort();
  const manifest = files(w, 'manifest')[0]!;
  // every listing of the next visit leaves the manifest out, while the file is still there
  w.drive.onCall = call => { if (call === 'list') w.drive.hide(manifest.id, 1); };
  await visit(a);
  w.drive.onCall = undefined;
  assert.deepEqual([...w.drive.files().keys()].sort(), before, 'the same files, none added and none deleted');
});

test('R5-9: a join whose rows are not kept after the device unlock was enrolled undoes the enrolment', async () => {
  const w = world();
  const a = await first(w);
  const b = w.device('B');
  await open(a);
  const ap = await a.sync.approval(async job => ({ kind: 'Done', value: await job(a.secret!.slice()) }));
  assert.ok(ap);
  const [tag] = await vaultTagsIn(w.drive);
  const j = new Joiner({ channel: driveChannel(w.drive), clock: w.clock.now, newDeviceId: () => uuidv7(w.clock.now()) });
  await j.start(tag!);
  await ap.step();
  await j.step();
  await ap.step();
  await j.confirm();
  assert.equal((await ap.approve({ wordsOn: true })).kind, 'approved');
  await j.step();
  const result = j.result();
  assert.ok(result);
  let undone = 0;
  const deps = await joinDeps(b.core, w.drive, enrolInto(b));
  const kept = await finishJoin({ ...deps, keep: async () => ({ kind: 'Invalid', reason: 'CANARY refused' }), unenrol: async () => { undone++; } }, result);
  assert.equal(kept.kind, 'NotKept');
  assert.equal(undone, 1, 'the enrolment was undone');
  await close(a);
});
