import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appSync, type AppSync } from '../../src/app/sync.ts';
import { appJoin, passphraseDoor, RECENT_REJOIN_MS, type AppJoin, type JoinHow } from '../../src/app/syncJoin.ts';
import { lockMachine, screenOf, type LockMachine } from '../../src/app/lockMachine.ts';
import { settingsReady, showNewRecord } from '../../src/app/newRecord.ts';
import { removeWords } from '../../src/app/syncWords.ts';
import { openRecord, type RecordCore } from '../../src/record/core.ts';
import type { RecordDb } from '../../src/record/db.ts';
import { exportBackup } from '../../src/record/backup/export.ts';
import { restore } from '../../src/record/backup/restore.ts';
import { firstRun } from '../../src/record/ops/firstRun.ts';
import { createHabit } from '../../src/record/ops/habits.ts';
import { readSetup, syncStore } from '../../src/record/ops/sync.ts';
import { vaultRows } from '../../src/record/ops/vault.ts';
import { parseName, type ParsedName } from '../../src/sync/format/names.ts';
import { backupCipher } from '../../src/vault/backupCipher.ts';
import type { Secret } from '../../src/vault/cipher.ts';
import { decodeDataCopy } from '../../src/vault/dataCopy.ts';
import { fromBase64url } from '../../src/vault/encoding.ts';
import { createVault, importMaster, openKeys } from '../../src/vault/keys.ts';
import { systemRandom } from '../../src/vault/random.ts';
import { sessionCiphers, withRawMasterKey } from '../../src/vault/vault.ts';
import { freshDb } from '../record/helpers.ts';
import { memoryFiles } from '../record/memoryFiles.ts';
import { SETTINGS, testClock } from '../record/fixtures.ts';
import { guarded, guardedBackup } from '../record/txGuard.ts';
import { fakePlugin } from '../vault/fakePlugin.ts';
import { FakeDrive } from './fakeDrive.ts';
import { openSession } from '../../src/record/ops/session.ts';
import { saveEntry, trashEntry } from '../../src/record/ops/words.ts';
import { forceDeleteLine, modelDigests, sweepWithTestClock } from '../../src/settings/syncTestsActions.ts';

// The join, approval and removal as the screens drive them (plan Task 6.2's needs; ledger R5-2, R5-6, R5-9, R5-10,
// K2 part 3, D-53): a new device joins through the app's own join wiring (its device unlock set up on a stand-in
// phone, then opened by the lock machine with no copy of M), an approving device holds its approval only until it
// locks, a recent re-join asks to be sure, finished joins' files go at the approver's next run, a device without the
// words confirms a new sync key into its copy, and a full device lists the devices and removes one with the D-53
// words. Invented data only.

const PASSPHRASE = 'CANARY passphrase';
const PASS: Secret = { method: 'passphrase', text: PASSPHRASE };
const CODE = '24681357';
const never = { set: () => 0, clear: () => {} };

/** A device that opens with the passphrase, as the first device and the approver do in these tests. */
interface Full {
  readonly core: RecordCore;
  readonly db: RecordDb;
  readonly sync: AppSync;
  secret: Uint8Array<ArrayBuffer>;
}

/** A device set up through the app's join: its stand-in phone, its lock machine and its sync. */
interface Joined {
  readonly core: RecordCore;
  readonly db: RecordDb;
  readonly sync: AppSync;
  readonly join: AppJoin;
  readonly phone: ReturnType<typeof fakePlugin>;
  readonly machine: LockMachine;
}

function world() {
  const clock = testClock('2026-01-05T09:00:00Z');
  const drive = new FakeDrive();
  return { clock, drive };
}
type World = ReturnType<typeof world>;

async function first(w: World): Promise<Full> {
  const db = freshDb();
  const core = openRecord({ db, now: w.clock.now });
  const sync = appSync({ core, drive: async () => w.drive, random: systemRandom, timers: never });
  const made = await createVault(PASSPHRASE, systemRandom, w.clock.now());
  const { cipher, backup } = sessionCiphers(made.keys);
  assert.equal((await firstRun(core, { cipher: guarded(cipher), backup: guardedBackup(backup), vault: made.vault, wrappers: made.wrappers, settings: SETTINGS })).kind, 'Saved');
  const raw = await withRawMasterKey((await vaultRows(core))!, PASS, async m => m.slice());
  assert.equal(raw.kind, 'Done');
  const d: Full = { core, db, sync, secret: raw.kind === 'Done' ? raw.value : new Uint8Array(32) };
  assert.equal((await sync.turnOn(PASS)).kind, 'On');
  await sync.settled();
  await closeFull(d);
  return d;
}

async function openFull(d: Full): Promise<void> {
  const keys = await openKeys(d.secret.slice(), (await d.db.vault.get('main'))!);
  const { cipher, backup } = sessionCiphers(keys);
  await openSession(d.core, guarded(cipher), guardedBackup(backup));
  d.sync.unlocked({ sync: keys.sync });
  await d.sync.settled();
}

async function closeFull(d: Full): Promise<void> {
  let end!: () => void;
  d.sync.locking(new Promise<void>(res => { end = res; }));
  await d.sync.settled();
  end();
  await d.core.lock();
}

/** A new device: an empty record, a stand-in phone, the app's join, the lock machine and sync, wired as compose does. */
function newDevice(w: World, db: RecordDb = freshDb()): Joined {
  const core = openRecord({ db, now: w.clock.now });
  const phone = fakePlugin();
  const sync = appSync({ core, drive: async () => w.drive, random: systemRandom, timers: never, plugin: phone.plugin });
  const join = appJoin({ core, drive: async () => w.drive, plugin: phone.plugin, random: systemRandom, tokens: () => sync.tokens() });
  const files = memoryFiles().files;
  const machine = lockMachine({ core, plugin: phone.plugin, close: { files, sleep: () => new Promise<void>(() => {}), appVersion: '0.2.0' }, answerMs: 60_000, sync });
  return { core, db, sync, join, phone, machine };
}

const HOW: JoinHow = { mode: 'own-code', code: CODE };

/** Opens a joined device as the app does: the lock machine asks the phone, then the code opens it; sync's run settles. */
async function openJoined(d: Joined): Promise<void> {
  await d.machine.resume();
  assert.deepEqual(await d.machine.unlock({ mode: 'own-code', code: CODE }), { kind: 'Open' });
  await d.sync.settled();
}

async function closeJoined(d: Joined): Promise<void> {
  await d.machine.leave();
  await d.sync.settled();
}

/** An approval join over Drive as the screens drive it: B asks, A shows the code, both tap, A approves. */
async function approveJoin(_w: World, a: Full, b: Joined, wordsOn: boolean, how: JoinHow = HOW): Promise<void> {
  await openFull(a);
  const ap = await a.sync.approving(passphraseDoor(a.core, PASS));
  assert.ok(ap, 'A can approve');
  const tags = await b.join.vaults();
  assert.ok(Array.isArray(tags) && tags.length === 1, `one vault to join: ${JSON.stringify(tags)}`);
  const s = await b.join.start((tags as string[])[0]!, how);
  assert.ok('step' in s, 'the join started');
  await ap.step();
  await s.step();
  await ap.step();
  assert.ok(s.code() !== undefined && s.code() === ap.code(), 'the same code on both');
  await s.confirm();
  assert.equal((await ap.approve({ wordsOn }) as { kind: string }).kind, 'approved');
  await s.step();
  assert.equal(s.state().kind, 'joined');
  assert.deepEqual(await s.keep(), { kind: 'Joined', mode: 'new' });
  await closeFull(a);
}

const files = (w: World, kind?: ParsedName['kind']) => [...w.drive.files()].map(([id, f]) => ({ id, ...parseName(f.name)! })).filter(f => kind === undefined || f.kind === kind);
const habits = (core: RecordCore) => [...core.session!.model.habits.keys()].sort();

async function habit(w: World, core: RecordCore, sync: AppSync, id: string): Promise<void> {
  w.clock.advance(60_000);
  const r = await createHabit(core, { id, name: `CANARY-TEST ${id}`, kind: 'tri', days: [0, 1, 2, 3, 4, 5, 6], asked: 'evening', target: {}, tier: 'focus', startedOn: '2026-01-05' });
  assert.equal(r.kind, 'Saved');
  sync.wrote();
}

// ---- the joining device ----

test('a full device joins through the app: its own code holds M, the lock machine opens it with no copy of M yet, and it ends with the record', async () => {
  const w = world();
  const a = await first(w);
  await openFull(a);
  await habit(w, a.core, a.sync, 'h-a1');
  await closeFull(a);
  const b = newDevice(w);
  await approveJoin(w, a, b, true);
  assert.deepEqual((await b.phone.plugin.status()).flavours, { 'own-code': 'master' });
  await b.machine.resume();
  assert.deepEqual(b.machine.state, { kind: 'Locked', offered: ['own-code'], passphrase: false }, 'no copy of M yet: the passphrase is not offered');
  await openJoined(b);
  assert.deepEqual(habits(b.core), ['h-a1']);
  assert.equal(b.sync.view().status, 'in-step');
  await closeJoined(b);
  await b.machine.resume();
  assert.deepEqual(b.machine.state, { kind: 'Locked', offered: ['own-code'] }, 'its first run adopted the copies of M: the passphrase opens it now');
});

test('a kept join hands over to the lock screen at once, as a restore does: the note cleared, the record known, the phone asked', async () => {
  const w = world();
  const a = await first(w);
  const b = newDevice(w);
  await approveJoin(w, a, b, true);
  assert.notEqual(screenOf(b.machine.state), 'lock', 'nothing has asked the phone yet: with the app in front the screen would stay blank');
  const said: string[] = [];
  await showNewRecord({ clearNote: () => said.push('cleared'), knowRecord: () => said.push('known'), machine: b.machine });
  assert.deepEqual(said, ['cleared', 'known']);
  assert.equal(screenOf(b.machine.state), 'lock');
  assert.deepEqual(b.machine.state, { kind: 'Locked', offered: ['own-code'], passphrase: false });
  await openJoined(b);
  await closeJoined(b);
});

test('a joined record has no settings until its first pull: the screens wait for them (Today reads the day boundary and the start)', async () => {
  const w = world();
  const a = await first(w);
  const b = newDevice(w);
  await approveJoin(w, a, b, true);
  await b.machine.resume();
  assert.deepEqual(await b.machine.unlock({ mode: 'own-code', code: CODE }), { kind: 'Open' });
  assert.equal(settingsReady({}), false, 'an empty record is not ready');
  await b.sync.settled();
  assert.equal(settingsReady(b.core.session!.model.settings), true, 'after the first pull the settings are there');
  await closeJoined(b);
});

test('a words-off device joins through the app: a data copy, no passphrase door, its unlock opens a words-off session, and its lock makes no backup', async () => {
  const w = world();
  const a = await first(w);
  const b = newDevice(w);
  await approveJoin(w, a, b, false, { mode: 'phone-lock' });
  assert.deepEqual((await b.phone.plugin.status()).flavours, { 'phone-lock': 'data' });
  await b.machine.resume();
  assert.deepEqual(b.machine.state, { kind: 'Locked', offered: ['phone-lock'], passphrase: false });
  assert.deepEqual(await b.machine.unlock({ mode: 'phone-lock' }), { kind: 'Open' });
  await b.sync.settled();
  assert.equal(b.core.session?.wordsOff, true);
  assert.equal(b.sync.view().status, 'in-step');
  assert.equal(await b.machine.leave(), 'unchanged', 'no backup at lock on a device without the words');
  assert.equal(await b.db.wrappers.count(), 0);
});

test('a passphrase join through the app, with the approver off: the device unlock is set up and opens the whole record', async () => {
  const w = world();
  const a = await first(w);
  await openFull(a);
  await habit(w, a.core, a.sync, 'h-a1');
  await closeFull(a);
  const b = newDevice(w);
  assert.deepEqual(await b.join.byPassphrase(PASS, HOW), { kind: 'Joined', mode: 'new' });
  await openJoined(b);
  assert.deepEqual(habits(b.core), ['h-a1']);
  assert.equal(b.sync.view().status, 'in-step');
});

test('R5-9 through the app: a join the record refuses to keep (a restored record of the same vault, joining without the words) undoes the device unlock', async () => {
  const w = world();
  const a = await first(w);
  await openFull(a);
  const keys = await openKeys(a.secret.slice(), (await a.db.vault.get('main'))!);
  void keys;
  const backup = await exportBackup(a.core, { appVersion: '0.2.0-test' });
  assert.equal(backup.kind, 'Saved');
  await closeFull(a);
  const db = freshDb();
  const b = newDevice(w, db);
  if (backup.kind !== 'Saved') return;
  assert.deepEqual(await restore(b.core, { file: backup.value.bytes, secret: PASS, backupCipher: backupCipher(), replace: { files: memoryFiles().files, appVersion: '0.2.0-test' } }), { kind: 'Restored' });
  await b.core.lock();
  const before = (await b.phone.plugin.status()).modes;
  await openFull(a);
  const ap = await a.sync.approving(passphraseDoor(a.core, PASS));
  const [tag] = await b.join.vaults() as string[];
  const s = await b.join.start(tag!, HOW);
  assert.ok('step' in s);
  await ap!.step(); await s.step(); await ap!.step(); await s.confirm();
  await ap!.approve({ wordsOn: false });
  await s.step();
  const kept = await s.keep();
  assert.equal(kept.kind, 'NotKept', 'a record that holds the words is never kept on a device without them');
  assert.deepEqual((await b.phone.plugin.status()).modes, before, 'the enrolment was undone');
  assert.equal((await readSetup(b.db))?.wordsOff ?? false, false);
});

// ---- the approving device ----

test('R5-2: an approval the screens hold is dropped at lock: nothing more of it runs and nothing reaches Drive', async () => {
  const w = world();
  const a = await first(w);
  await openFull(a);
  const ap = await a.sync.approving(passphraseDoor(a.core, PASS));
  assert.ok(ap);
  const b = newDevice(w);
  const [tag] = await b.join.vaults() as string[];
  const s = await b.join.start(tag!, HOW);
  assert.ok('step' in s);
  await ap.step();
  await s.step();
  await ap.step();
  assert.ok(ap.code());
  await closeFull(a);
  assert.equal(ap.state().kind, 'dropped');
  assert.equal(ap.code(), undefined, 'the code is gone with it');
  const calls = w.drive.calls.length;
  assert.equal(await ap.step(), 'Off');
  assert.equal(await ap.approve({ wordsOn: true }), 'Off');
  assert.equal(w.drive.calls.length, calls, 'no Drive call after the lock');
});

test('K2 part 3: a re-join of a device seen within the last days needs "it is really lost"; one not seen for longer does not', async () => {
  const w = world();
  const a = await first(w);
  const c = newDevice(w);
  await approveJoin(w, a, c, true);
  await openJoined(c);
  await closeJoined(c);
  await openFull(a);                                         // A sees C's manifest: C was active now
  await closeFull(a);
  // C loses its own unlock (the phone's copy gone) and asks to join again: its record is kept, so it is a re-join
  await c.phone.plugin.remove('own-code');
  const rejoin = async (): Promise<{ sure: unknown; plain: unknown }> => {
    await openFull(a);
    const ap = await a.sync.approving(passphraseDoor(a.core, PASS));
    const [tag] = await c.join.vaults() as string[];
    const s = await c.join.start(tag!, HOW);
    assert.ok('step' in s);
    await ap!.step(); await s.step(); await ap!.step(); await s.confirm();
    assert.ok(ap!.replaces(), 'the code says which device it replaces');
    const plain = ap!.recent();
    const first = await ap!.approve({ wordsOn: true });
    const sure = typeof first === 'string' ? await ap!.approve({ wordsOn: true, sure: true }) : first;
    await s.step();
    if (s.state().kind === 'joined') await s.keep();
    await closeFull(a);
    return { sure: { first, then: (sure as { kind?: string }).kind ?? sure }, plain };
  };
  const recent = await rejoin();
  assert.deepEqual(recent, { sure: { first: 'NeedsSure', then: 'approved' }, plain: true });
  await c.phone.plugin.remove('own-code');
  w.clock.advance(RECENT_REJOIN_MS + 60_000);
  const old = await rejoin();
  assert.equal((old.sure as { first: { kind: string } }).first.kind, 'approved', 'not seen for longer: approved at once');
  assert.equal(old.plain, false);
});

test('cleanJoins at each run: the files of a finished join go at the next run of the approver once the manifest of the new device is up; a request not answered stays', async () => {
  const w = world();
  const a = await first(w);
  const b = newDevice(w);
  await approveJoin(w, a, b, false);                         // a device without the words can't approve, so it cleans nothing
  await openJoined(b);                                        // its first manifest goes up
  await closeJoined(b);
  assert.ok(files(w, 'join').length > 0);
  // a second request, not answered yet
  const c = newDevice(w);
  const [tag] = await c.join.vaults() as string[];
  const s = await c.join.start(tag!, HOW);
  assert.ok('step' in s);
  await openFull(a);                                          // A's unlock run: pull, push, the tidy, then the join cleanup
  const left = files(w, 'join');
  assert.ok(left.length > 0, 'the request not answered stays');
  assert.ok(left.every(f => f.joinId === s.joinId()), 'only the files of that request are left');
  await closeFull(a);
});

// ---- a device without the words, after a removal ----

test('R5-6: a device without the words confirms a new sync key into its copy with its own unlock, then reads and writes under it', async () => {
  const w = world();
  const a = await first(w);
  const b = newDevice(w);
  await approveJoin(w, a, b, false);
  await openJoined(b);
  await closeJoined(b);
  const c = newDevice(w);
  await approveJoin(w, a, c, true);
  await openJoined(c);
  await closeJoined(c);
  const cId = (await readSetup(c.db))!;
  void cId;
  await openFull(a);
  const listed = await a.sync.devices();
  assert.ok(Array.isArray(listed));
  const target = (listed as readonly { device: string; wordsOn: boolean; me: boolean }[]).find(x => !x.me && x.wordsOn)!;
  assert.equal((await a.sync.remove(target.device)).kind, 'Removed');   // S′ made, boxed to A and B
  await habit(w, a.core, a.sync, 'h-after');
  await closeFull(a);

  await openJoined(b);
  assert.ok(b.sync.view().notes.some(n => n.kind === 'new-key-waits'), 'it says a new key waits');
  assert.deepEqual(await b.sync.confirmNewKey({ mode: 'own-code', code: CODE }), { kind: 'Confirmed' });
  await b.sync.settled();
  assert.ok(!b.sync.view().notes.some(n => n.kind === 'new-key-waits'));
  assert.ok(habits(b.core).includes('h-after'), 'what A wrote under the new key reached it');
  const stored = b.phone.copies.get('own-code')!;
  const copy = decodeDataCopy(fromBase64url(stored));
  assert.equal(copy.s.length, 2, 'its copy holds the new key beside the old');
  await closeJoined(b);
  await openJoined(b);                                         // the next unlock holds S′ from its own copy
  assert.ok(!b.sync.view().notes.some(n => n.kind === 'new-key-waits'));
  assert.equal(b.sync.view().status, 'in-step');
  assert.deepEqual(await b.sync.confirmNewKey({ mode: 'own-code', code: CODE }), { kind: 'Nothing' });
});

for (const at of ['status', 'enrol'] as const) test(`R6-4: a lock while a new sync key is being confirmed (the phone's ${at} under way) zero-fills every raw key the confirmation holds, and never stores a copy of zeros`, async () => {
  const w = world();
  const a = await first(w);
  const b = newDevice(w);
  await approveJoin(w, a, b, false);
  await openJoined(b);
  await closeJoined(b);
  const c = newDevice(w);
  await approveJoin(w, a, c, true);
  await openJoined(c);
  await closeJoined(c);
  await openFull(a);
  const listed = await a.sync.devices();
  assert.ok(Array.isArray(listed));
  const target = (listed as readonly { device: string; wordsOn: boolean; me: boolean }[]).find(x => !x.me && x.wordsOn)!;
  assert.equal((await a.sync.remove(target.device)).kind, 'Removed');
  await closeFull(a);
  await openJoined(b);
  assert.ok(b.sync.view().notes.some(n => n.kind === 'new-key-waits'));

  // the phone's call waits, as a real one does while it reads or writes its copies; the 32-byte buffers made meanwhile
  // are noted
  let enrolling!: () => void;
  const inEnrol = new Promise<void>(r => { enrolling = r; });
  let letGo!: () => void;
  const held = new Promise<void>(r => { letGo = r; });
  const plugin = b.phone.plugin as unknown as Record<typeof at, (...args: unknown[]) => Promise<unknown>>;
  const call = plugin[at].bind(plugin);
  plugin[at] = async (...args: unknown[]) => { enrolling(); await held; return call(...args); };
  const made: Uint8Array[] = [];
  const slice = Uint8Array.prototype.slice;
  Uint8Array.prototype.slice = function (this: Uint8Array, ...args: [number?, number?]) {
    const out = slice.apply(this, args) as Uint8Array;
    if (out.length === 32) made.push(out);
    return out;
  } as typeof slice;
  let confirming: Promise<unknown>;
  try {
    confirming = b.sync.confirmNewKey({ mode: 'own-code', code: CODE });
    await inEnrol;
  } finally {
    Uint8Array.prototype.slice = slice;
  }
  assert.ok(made.length >= 2, 'the confirmation made raw key copies (the copy\'s keys, the new key)');
  b.sync.locking(Promise.resolve());
  assert.deepEqual(made.filter(x => x.some(v => v !== 0)).length, 0, 'every raw key the confirmation holds is zeros once the lock returns');
  letGo();
  assert.deepEqual(await confirming, { kind: 'Off' }, 'locked meanwhile');
  // what the phone keeps is the copy as it was made before the lock: the new key beside the old, never zeros
  const copy = decodeDataCopy(fromBase64url(b.phone.copies.get('own-code')!));
  assert.equal(copy.s.length, 2);
  assert.ok(copy.s.every(s => s.key.some(v => v !== 0)) && copy.r.key.some(v => v !== 0));
  await b.machine.leave();
});

// ---- the devices list and the D-53 remove words ----

test('D-53: the devices list names each device by kind; the remove words say what removing it does and does not do', async () => {
  const w = world();
  const a = await first(w);
  const b = newDevice(w);
  await approveJoin(w, a, b, false);
  await openJoined(b);
  await closeJoined(b);
  await openFull(a);
  const listed = await a.sync.devices();
  assert.ok(Array.isArray(listed));
  const list = listed as readonly { device: string; nameId: string; wordsOn: boolean; me: boolean; removed: boolean }[];
  assert.equal(list.length, 2);
  assert.deepEqual(list.map(x => [x.me, x.wordsOn, x.removed]).sort(), [[false, false, false], [true, true, false]]);
  const wordsOff = removeWords(false);
  const full = removeWords(true);
  assert.match(wordsOff.join(' '), /It reads no new changes after this\./);
  assert.match(full.join(' '), /doesn't lock it out/);
  for (const words of [wordsOff, full]) assert.match(words[0]!, /can't erase what that device already holds/i);
  const r = await a.sync.remove(list.find(x => !x.me)!.device);
  assert.equal(r.kind, 'Removed');
  const after = await a.sync.devices() as readonly { removed: boolean; me: boolean }[];
  assert.ok(after.find(x => !x.me)!.removed, 'the removed device is shown as removed');
  await closeFull(a);
  void importMaster; void syncStore;
});

// ---- the tests panel's actions the two-device pass drives (plan Task 6.2 Steps 2 and 3) ----

test('6.2 Step 3: a delete line forced from a device without the words is refused on the full device and reported once', async () => {
  const w = world();
  const a = await first(w);
  await openFull(a);
  w.clock.advance(60_000);
  assert.equal((await saveEntry(a.core, { id: 'e-1', body: 'CANARY-TEST page' })).kind, 'Saved');
  a.sync.wrote();
  await closeFull(a);
  const b = newDevice(w);
  await approveJoin(w, a, b, false);
  await openJoined(b);
  assert.equal(b.core.session?.wordsOff, true);
  assert.deepEqual(await forceDeleteLine(b.core), { kind: 'Saved', value: 'e-1' });
  await closeJoined(b);                                       // the lock's budget ends at once here: the line waits
  await openJoined(b);                                        // and goes up at the next unlock's run
  await closeJoined(b);
  await openFull(a);
  assert.ok(a.core.session!.model.entries.has('e-1'), 'the page is still there on the full device');
  const refused = a.sync.view().notes.filter(n => n.kind === 'refused');
  assert.equal(refused.length, 1, 'reported once');
  await closeFull(a);
  await openFull(a);
  assert.equal(a.sync.view().notes.filter(n => n.kind === 'refused').length, 0, 'not again at the next unlock');
  await closeFull(a);
});

test('6.2 Step 2: a page trashed and swept with the test clock on A is gone on the other device; the digests compare devices without showing anything', async () => {
  const w = world();
  const a = await first(w);
  await openFull(a);
  w.clock.advance(60_000);
  assert.equal((await saveEntry(a.core, { id: 'e-1', body: 'CANARY-TEST page' })).kind, 'Saved');
  await habit(w, a.core, a.sync, 'h-a1');
  await closeFull(a);
  const c = newDevice(w);
  await approveJoin(w, a, c, true);
  const b = newDevice(w);
  await approveJoin(w, a, b, false);
  await openJoined(c);
  await closeJoined(c);
  await openJoined(b);
  await closeJoined(b);
  await openFull(a);
  await openJoined(c);
  await openJoined(b);
  const da = await modelDigests(a.core.session!.model);
  const dc = await modelDigests(c.core.session!.model);
  const db = await modelDigests(b.core.session!.model);
  assert.match(da.full, /^[0-9a-f]{8}$/);
  assert.equal(dc.full, da.full, 'the full devices hold the same record');
  assert.equal(db.recordKey, da.recordKey, 'the device without the words holds its record-key part');
  assert.notEqual(da.full, da.recordKey);
  await closeJoined(c);
  await closeJoined(b);
  w.clock.advance(60_000);
  assert.equal((await trashEntry(a.core, { id: 'e-1' })).kind, 'Saved');
  assert.deepEqual(await sweepWithTestClock(a.core), { kind: 'Saved', value: 1 });
  assert.ok(!a.core.session!.model.entries.has('e-1'));
  a.sync.wrote();
  await closeFull(a);
  await openJoined(c);
  assert.ok(!c.core.session!.model.entries.has('e-1'), 'gone on the other full device');
  await closeJoined(c);
});

test('R5-9 through the app: once a re-join is kept, the copies its new device copy replaces are gone (one per device)', async () => {
  const w = world();
  const a = await first(w);
  const c = newDevice(w);
  await approveJoin(w, a, c, true);                           // its own code
  await openJoined(c);
  await closeJoined(c);
  // it joins again choosing the phone's lock: the code's copy (with the keys of before) must not stay beside it
  await openFull(a);
  const ap = await a.sync.approving(passphraseDoor(a.core, PASS));
  const [tag] = await c.join.vaults() as string[];
  const s = await c.join.start(tag!, { mode: 'phone-lock' });
  assert.ok('step' in s);
  await ap!.step(); await s.step(); await ap!.step(); await s.confirm();
  const yes = await ap!.approve({ wordsOn: true });
  if (yes === 'NeedsSure') await ap!.approve({ wordsOn: true, sure: true });
  await s.step();
  assert.deepEqual(await s.keep(), { kind: 'Joined', mode: 'rejoin' });
  await closeFull(a);
  assert.deepEqual((await c.phone.plugin.status()).modes, ['phone-lock']);
});

test('a restored record of the same vault joins through the app with its own device id, keeps its record, and is refused only when joining without the words', async () => {
  const w = world();
  const a = await first(w);
  await openFull(a);
  await habit(w, a.core, a.sync, 'h-a1');
  const backup = await exportBackup(a.core, { appVersion: '0.2.0-test' });
  await closeFull(a);
  if (backup.kind !== 'Saved') throw new Error('no backup');
  const b = newDevice(w);
  assert.deepEqual(await restore(b.core, { file: backup.value.bytes, secret: PASS, backupCipher: backupCipher(), replace: { files: memoryFiles().files, appVersion: '0.2.0-test' } }), { kind: 'Restored' });
  await b.core.lock();
  // words on: the record of the same vault is kept (design §5.7), under the device id the restore gave it
  await openFull(a);
  const ap = await a.sync.approving(passphraseDoor(a.core, PASS));
  const [tag] = await b.join.vaults() as string[];
  const s = await b.join.start(tag!, HOW);
  assert.ok('step' in s);
  await ap!.step(); await s.step(); await ap!.step(); await s.confirm();
  await ap!.approve({ wordsOn: true });
  await s.step();
  assert.deepEqual(await s.keep(), { kind: 'Joined', mode: 'same-vault' });
  await closeFull(a);
  await openJoined(b);
  assert.ok(habits(b.core).includes('h-a1'));
  assert.equal(b.sync.view().status, 'in-step');
});

// ---- a PC without the words keeps its sign-in refresh token in its own copy (design §9.3) ----

/** Google hands the token back at a sign-in on the device (as the PC's transport does: only when none is kept). */
function signsIn(w: World, d: Joined, token: string): void {
  w.drive.onCall = async call => {
    if (call === 'authorize' && (await d.sync.tokens()?.read()) === undefined) await d.sync.tokens()?.keep(token);
  };
}

test('a PC joining without the words puts the token Google gave at its sign-in into its first copy, and has it at every unlock', async () => {
  const w = world();
  const a = await first(w);
  const b = newDevice(w);
  signsIn(w, b, 'CANARY-refresh-join');
  await approveJoin(w, a, b, false);
  delete w.drive.onCall;
  const copy = decodeDataCopy(fromBase64url(b.phone.copies.get('own-code')!));
  assert.equal(copy.refresh?.length, 1);
  assert.equal(new TextDecoder().decode(copy.refresh![0]!.token), 'CANARY-refresh-join');
  await openJoined(b);
  assert.equal(await b.sync.tokens()?.read(), 'CANARY-refresh-join');
  assert.equal(b.sync.owesToken(), false);
  await closeJoined(b);
  await openJoined(b);
  assert.equal(await b.sync.tokens()?.read(), 'CANARY-refresh-join');
  assert.deepEqual(await b.sync.confirmNewKey({ mode: 'own-code', code: CODE }), { kind: 'Nothing' });
});

test('a new token on a PC without the words waits in memory until confirmed into its copy with its own unlock, then outlasts a lock', async () => {
  const w = world();
  const a = await first(w);
  const b = newDevice(w);
  await approveJoin(w, a, b, false);
  await openJoined(b);
  assert.equal(await b.sync.tokens()?.read(), undefined);
  await b.sync.tokens()?.keep('CANARY-refresh-new');
  assert.equal(b.sync.owesToken(), true);
  assert.equal(decodeDataCopy(fromBase64url(b.phone.copies.get('own-code')!)).refresh, undefined, 'not in the copy before the gesture');
  assert.deepEqual(await b.sync.confirmNewKey({ mode: 'own-code', code: CODE }), { kind: 'Confirmed' });
  assert.equal(b.sync.owesToken(), false);
  const copy = decodeDataCopy(fromBase64url(b.phone.copies.get('own-code')!));
  assert.equal(new TextDecoder().decode(copy.refresh![0]!.token), 'CANARY-refresh-new');
  assert.equal(copy.s.length, 1, 'the sync keys unchanged');
  await closeJoined(b);
  await openJoined(b);
  assert.equal(await b.sync.tokens()?.read(), 'CANARY-refresh-new');
});

test('a token not yet confirmed on a PC without the words is gone after a lock (it signs in again)', async () => {
  const w = world();
  const a = await first(w);
  const b = newDevice(w);
  await approveJoin(w, a, b, false);
  await openJoined(b);
  await b.sync.tokens()?.keep('CANARY-refresh-unconfirmed');
  await closeJoined(b);
  await openJoined(b);
  assert.equal(await b.sync.tokens()?.read(), undefined);
  assert.equal(b.sync.owesToken(), false);
});
