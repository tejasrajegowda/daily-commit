// Lines about a table this app has no rules for (0.3.0 asks A1, A2, A3; design §5.5 step 5): a newer app's device
// may send them. They are stored, sealed and unapplied, marked as waiting for a newer app with their origin's
// words-on state at arrival, and every other line keeps applying. The first unlock after an update whose rules know
// the table folds them, judging each again by the newer rules' authority, and the rows equal a fresh replay. A wipe
// is honoured by ref whatever the table. Invented data only; a table missing from the "older" rules stands in for a
// table only a newer app knows.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openLine, sealLine, type ChangeLine } from '../../src/record/changes.ts';
import { openRecord, type RecordCore } from '../../src/record/core.ts';
import type { RecordDb } from '../../src/record/db.ts';
import type { ApplyOptions } from '../../src/record/apply.ts';
import { REFUSED_AFTER_UPDATE, WAITING_PREFIX, waitingCount } from '../../src/record/waiting.ts';
import type { ChangeRow } from '../../src/record/rows.ts';
import { openSession } from '../../src/record/ops/session.ts';
import { createHabit, editHabit, type NewHabit } from '../../src/record/ops/habits.ts';
import { deleteCue, saveCue } from '../../src/record/ops/cues.ts';
import { RULES, type MergeRules } from '../../src/sync/merge/rules.ts';
import { openedRecord } from './helpers.ts';
import { stubCipher } from './stubCipher.ts';
import { stubBackup } from './stubBackup.ts';
import { guarded, guardedBackup } from './txGuard.ts';
import { close, idsIn } from './logFiles.ts';
import { memoryFiles } from './memoryFiles.ts';
import { LATEST } from '../../src/record/backup/snapshot.ts';
import { LOG_DIR } from '../../src/record/backup/monthLog.ts';
import { LOG_FORMAT } from '../../src/record/backup/format.ts';
import { readRows } from '../sync/fixtures/rows.ts';
import type { Secret } from '../../src/vault/cipher.ts';
import { exportBackup } from '../../src/record/backup/export.ts';
import { restore } from '../../src/record/backup/restore.ts';
import { STUB_SECRETS } from './stubBackup.ts';

const WORDS_OFF = 'dev-words-off';

/** Rules without one table: an older app, among devices whose app knows that table. */
function without(rules: MergeRules, table: string): MergeRules {
  const drop = <V>(o: Readonly<Record<string, V>>) => Object.fromEntries(Object.entries(o).filter(([k]) => k !== table));
  return {
    fields: drop(rules.fields), words: drop(rules.words), crossing: drop(rules.crossing), authority: drop(rules.authority),
    composites: Object.fromEntries(Object.entries(rules.composites).filter(([, c]) => c.table !== table)),
  };
}
const OLDER = without(RULES, 'cues');

type Device = { readonly db: RecordDb; readonly clock: { now(): number; advance(ms: number): void }; core: RecordCore };

/** A record of the vault, opened by an app running `rules` (today's when none). */
async function device(rules?: MergeRules): Promise<Device> {
  const d = await openedRecord();
  await d.core.lock();
  return { ...d, core: await reopened(d, rules) };
}

/** The same record opened by another app (an update): a new core on the same storage, unlocked as the app does. */
async function reopened(d: Pick<Device, 'db' | 'clock'> & { core: RecordCore }, rules?: MergeRules): Promise<RecordCore> {
  if (d.core.session) await d.core.lock();
  const core = openRecord({ db: d.db, now: d.clock.now, ...(rules !== undefined && { rules }) });
  await openSession(core, guarded(stubCipher()), guardedBackup(stubBackup()));
  return core;
}

const relay = (origin: string): ApplyOptions => ({ originOf: d => ({ wordsOn: d !== WORDS_OFF }), expect: { kind: 'relay' }, originDevice: origin });

async function mustSave(pending: Promise<{ readonly kind: string }>, what: string): Promise<void> {
  const r = await pending;
  if (r.kind !== 'Saved') throw new Error(`${what}: ${r.kind}`);
}
const lastSeq = async (core: RecordCore) => (await core.db.changes.orderBy('seq').last())?.seq ?? 0;
async function linesAfter(core: RecordCore, after = 0): Promise<ChangeRow[]> {
  const rows = (await core.db.changes.toArray()).filter(r => (r.seq ?? 0) > after).sort((x, y) => (x.seq ?? 0) - (y.seq ?? 0));
  return rows.map(({ seq: _seq, ...row }) => row);
}
async function applied(core: RecordCore, rows: readonly ChangeRow[], opts: ApplyOptions) {
  const result = await core.apply(rows, opts);
  if (result.kind !== 'Saved') throw new Error(`apply: ${result.kind}`);
  return result.value;
}
async function sent(id: string, line: ChangeLine, slot: 'r' | 'w' = 'r'): Promise<ChangeRow> {
  return { id, at: line.changed_at, ...(line.ref !== undefined && { ref: line.ref }), [slot]: await sealLine(stubCipher(), id, slot, line) };
}
const v2 = (device: string, t: number, rest: Omit<Partial<ChangeLine>, 'kind' | 'table'> & { kind: string; ref: string; table: string }): ChangeLine =>
  ({ v: 2, changed_at: t, device, hlc: [t, 0], pv: 1, base: {}, ...rest } as ChangeLine);

const walk: NewHabit = {
  id: 'h-walk', name: 'CANARY-TEST walk', kind: 'tri', days: [0, 1, 2, 3, 4, 5, 6], asked: 'evening', target: {}, tier: 'focus', startedOn: '2026-01-01',
};
const isMark = (key: unknown) => String(key).startsWith(WAITING_PREFIX);

test('A1: a line about a table with no rules is stored and waits; the lines before and after it apply', async () => {
  const a = await openedRecord();
  const origin = a.core.session!.deviceId;
  const mid = await lastSeq(a.core);
  await mustSave(createHabit(a.core, walk), 'habit');
  const made = await linesAfter(a.core, mid);
  a.clock.advance(60_000);
  const planner = await sent('line-planner-1', v2(origin, a.clock.now(), { kind: 'create', ref: 'planner|p-1', table: 'planner', field_changes: { slot: { new: 1 } } }));
  a.clock.advance(60_000);
  const mid2 = await lastSeq(a.core);
  await mustSave(editHabit(a.core, { id: 'h-walk', name: 'CANARY-TEST walk far' }), 'edit');
  const edited = await linesAfter(a.core, mid2);

  const b = await device();
  const out = await applied(b.core, [...made, planner, ...edited], relay(origin));
  assert.deepEqual(out, { kind: 'applied', stored: made.length + 1 + edited.length, skipped: 0, refused: 0, waiting: 1 });
  assert.equal(b.core.session!.model.habits.get('h-walk')?.name, 'CANARY-TEST walk far', 'the line after the waiting one applied');
  assert.ok(await b.db.changes.get('line-planner-1'), 'stored as it came');
  assert.deepEqual(await b.db.device.get(`${WAITING_PREFIX}line-planner-1`), { key: `${WAITING_PREFIX}line-planner-1`, value: true });
  assert.equal(await waitingCount(b.db), 1);
  assert.equal(await b.db.registers.get('planner|p-1'), undefined, 'nothing folded for it');
  // the same line again is skipped, not marked twice; an unlock by the same app leaves it waiting
  assert.deepEqual(await applied(b.core, [planner], relay(origin)), { kind: 'applied', stored: 0, skipped: 1, refused: 0 });
  b.core = await reopened(b);
  assert.equal(await waitingCount(b.db), 1);
});

test('A1: the first unlock after an update whose rules know the table folds the waiting lines, and the rows equal a fresh replay', async () => {
  const a = await openedRecord();
  const origin = a.core.session!.deviceId;
  await mustSave(createHabit(a.core, {
    ...walk, cues: [
      { id: 'c-1', text: 'CANARY-TEST one', times: { at: [480] }, private: false },
      { id: 'c-2', text: 'CANARY-TEST two', times: { at: [540] }, private: true },
    ],
  }), 'habit');
  a.clock.advance(60_000);
  const c1 = a.core.session!.model.cues.get('c-1')!;
  await mustSave(saveCue(a.core, { ...c1, text: 'CANARY-TEST one edited' }), 'edit');
  a.clock.advance(60_000);
  await mustSave(deleteCue(a.core, { id: 'c-2' }), 'delete for good');
  const all = (await linesAfter(a.core)).filter(r => r.ref === undefined || !r.ref.startsWith('settings|'));
  const cueLines = all.filter(r => r.ref?.startsWith('cues|')).length;

  const older = await device(OLDER);
  const out = await applied(older.core, all, relay(origin));
  assert.equal(out.kind, 'applied');
  assert.equal(out.waiting, cueLines, 'every reminder line waits');
  assert.equal(older.core.session!.model.cues.size, 0, 'no reminder shows on the older app');
  assert.ok(older.core.session!.model.habits.has('h-walk'), 'the habit applied');

  const fresh = await device();
  await applied(fresh.core, all, relay(origin));
  assert.equal(fresh.core.session!.model.cues.size, 1);

  older.core = await reopened(older);                       // the update
  assert.equal(await waitingCount(older.db), 0, 'folded, the marks go');
  assert.equal((await older.db.device.toCollection().primaryKeys()).filter(isMark).length, 0);
  const cues = async (core: RecordCore) => new Map([...await readRows(core)].filter(([ref]) => ref.startsWith('cues|')));
  assert.deepEqual(await cues(older.core), await cues(fresh.core), 'the rows are the replay of the same lines');
  assert.deepEqual(older.core.session!.model.cues, fresh.core.session!.model.cues);
  // the registers too: a write on each after the update starts from the same heads
  for (const ref of ['cues|c-1', 'cues|c-2']) assert.ok(await older.db.registers.get(ref), `${ref} has its registers`);
  older.core = await reopened(older);
  assert.deepEqual(await cues(older.core), await cues(fresh.core), 'and stay so');
});

test('A3: a waiting line the newer rules forbid from its words-off origin is refused when folded, and reported once', async () => {
  const older = await device(OLDER);
  const t = older.clock.now();
  const flip = await sent('line-off-private', v2(WORDS_OFF, t, { kind: 'update', ref: 'cues|c-x', table: 'cues', field_changes: { private: { old: false, new: true } } }));
  const edit = await sent('line-off-text', v2(WORDS_OFF, t + 1, { kind: 'update', ref: 'cues|c-x', table: 'cues', field_changes: { text: { old: 'a', new: 'CANARY-TEST b' } } }));
  const out = await applied(older.core, [flip, edit], relay('dev-origin'));
  assert.deepEqual(out, { kind: 'applied', stored: 2, skipped: 0, refused: 0, waiting: 2 });
  assert.equal((await older.db.device.get(`${WAITING_PREFIX}line-off-private`))?.value, false, 'its origin was words-off at arrival');

  // the app that knows the table refuses the same line on arrival
  const fresh = await device();
  assert.deepEqual(await applied(fresh.core, [flip, edit], relay('dev-origin')), { kind: 'applied', stored: 1, skipped: 0, refused: 1 });

  older.core = await reopened(older);
  assert.equal(await older.db.changes.get('line-off-private'), undefined, 'refused at the fold: not kept');
  assert.ok(await older.db.changes.get('line-off-text'), 'the line its origin may send is kept');
  assert.equal(await waitingCount(older.db), 0);
  assert.equal((await older.db.device.get(REFUSED_AFTER_UPDATE))?.value, 1, 'reported for the sync status to say once');
  assert.deepEqual((await older.db.changes.toCollection().primaryKeys()).map(String).filter(id => id.startsWith('line-off')).sort(),
    (await fresh.db.changes.toCollection().primaryKeys()).map(String).filter(id => id.startsWith('line-off')).sort(), 'the same log as the app that knew the table');
});

test('A1: a restore marks again the waiting lines it brings back, as from a words-on origin (a backup carries no origin\'s state); stale marks go', async () => {
  const b = await device(OLDER);
  const t = b.clock.now();
  const off = await sent('line-pl-off', v2(WORDS_OFF, t, { kind: 'update', ref: 'planner|p-3', table: 'planner', field_changes: { size: { new: 2 } } }));
  const cue = await sent('line-cue-on', v2('dev-origin', t + 1, { kind: 'create', ref: 'cues|c-9', table: 'cues', field_changes: { kind: { new: 'checkin' } } }));
  assert.equal((await applied(b.core, [off, cue], relay('dev-origin'))).waiting, 2);
  assert.equal((await b.db.device.get(`${WAITING_PREFIX}line-pl-off`))?.value, false);
  const exported = await exportBackup(b.core, { appVersion: '0.1.0', iv: new Uint8Array(12).fill(7) });
  if (exported.kind !== 'Saved') throw new Error(exported.kind);

  const c = await device(OLDER);
  await c.db.device.bulkPut([{ key: `${WAITING_PREFIX}line-ghost`, value: true }, { key: REFUSED_AFTER_UPDATE, value: 3 }]);
  const pass: Secret = { method: 'passphrase', text: STUB_SECRETS.passphrase };
  assert.deepEqual(await restore(c.core, { file: exported.value.bytes, secret: pass, backupCipher: guardedBackup(stubBackup()), replace: { files: memoryFiles().files, appVersion: '0.1.0' } }), { kind: 'Restored' });
  const marks = (await c.db.device.toArray()).filter(r => isMark(r.key)).sort((x, y) => (x.key < y.key ? -1 : 1));
  assert.deepEqual(marks, [{ key: `${WAITING_PREFIX}line-cue-on`, value: true }, { key: `${WAITING_PREFIX}line-pl-off`, value: true }]);
  assert.equal(await c.db.device.get(REFUSED_AFTER_UPDATE), undefined);
  // the update then folds the one its rules know
  c.core = await reopened(c);
  assert.equal(await waitingCount(c.db), 1, 'the planner line still waits');
});

test('A2: a full device\'s wipe of a waiting row drops its words lines from the log and the next backup, and later ones on arrival; a words-off origin\'s wipe is refused', async () => {
  const b = await device();
  const t = b.clock.now();
  const origin = 'dev-origin';
  const made = await sent('line-pl-r', v2(origin, t, { kind: 'create', ref: 'planner|p-2', table: 'planner', field_changes: { size: { new: 1 } } }));
  const words = await sent('line-pl-w', v2(origin, t + 1, { kind: 'create', ref: 'planner|p-2', table: 'planner', field_changes: { title: { new: 'CANARY-TEST title' } } }), 'w');
  assert.equal((await applied(b.core, [made, words], relay(origin))).waiting, 2);
  const m = memoryFiles();
  await close(b.core, m);
  assert.ok((await idsIn(m.store.get(LATEST))).includes('line-pl-w'), 'the backup holds the waiting words line');
  b.core = await reopened(b);

  // a words-off origin never holds words to wipe: refused whatever the table
  const offWipe = await sent('line-off-wipe', v2(WORDS_OFF, t + 2, { kind: 'wiped', ref: 'planner|p-2', table: 'planner', detail: { lines: 1 } }));
  assert.deepEqual(await applied(b.core, [offWipe], relay(origin)), { kind: 'applied', stored: 0, skipped: 0, refused: 1 });
  assert.ok(await b.db.changes.get('line-pl-w'));

  const wipe = await sent('line-pl-wipe', v2(origin, t + 3, { kind: 'wiped', ref: 'planner|p-2', table: 'planner', detail: { lines: 1 } }));
  assert.deepEqual(await applied(b.core, [wipe], relay(origin)), { kind: 'applied', stored: 1, skipped: 0, refused: 0, waiting: 1 });
  assert.equal(await b.db.changes.get('line-pl-w'), undefined, 'its words line left the log');
  assert.equal(await b.db.device.get(`${WAITING_PREFIX}line-pl-w`), undefined, 'and its mark with it');
  assert.ok(await b.db.changes.get('line-pl-r'), 'the record-key line stays');
  // a words line of that ref arriving later is dropped on arrival
  const late = await sent('line-pl-w2', v2(origin, t + 4, { kind: 'update', ref: 'planner|p-2', table: 'planner', field_changes: { title: { new: 'CANARY-TEST late' } } }), 'w');
  assert.deepEqual(await applied(b.core, [words, late], relay(origin)), { kind: 'applied', stored: 0, skipped: 2, refused: 0 });
  // the next backup and every month file hold no words line of that ref
  await close(b.core, m);
  for (const [path, bytes] of m.store) {
    const held = path === LATEST ? await idsIn(bytes) : path.startsWith(`${LOG_DIR}/`) ? await idsIn(bytes, LOG_FORMAT) : [];
    assert.ok(!held.includes('line-pl-w') && !held.includes('line-pl-w2'), `${path} holds no wiped words line`);
  }
  // opened, every stored line still reads
  b.core = await reopened(b);
  for (const row of await b.db.changes.toArray()) await openLine(b.core.session!.cipher, row);
});
