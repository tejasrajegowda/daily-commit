// The third write kind (design §5.5, F17): lines received from another device are stored once, as they are,
// folded into rows by the merge rules, in one transaction, and never logged again as this device's own. And the
// merge registers can be thrown away and rebuilt from the log at any time (plan ruling P3). Invented data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LOG_BASELINE, openLine, sealLine, type ChangeLine } from '../../src/record/changes.ts';
import { HLC_LAST, storedHlc } from '../../src/record/clock.ts';
import { OWN_LAST_AT, type RecordCore } from '../../src/record/core.ts';
import type { ApplyOptions } from '../../src/record/apply.ts';
import { openRegister, rebuildRegisters, type Halves } from '../../src/record/registers.ts';
import type { ChangeRow } from '../../src/record/rows.ts';
import { createHabit, editHabit, type NewHabit } from '../../src/record/ops/habits.ts';
import { logObservation, planDay } from '../../src/record/ops/observations.ts';
import { closeDay, reopenDay, saveDayWords } from '../../src/record/ops/days.ts';
import { saveEntry, saveNotYet, sweepTrash, trashEntry, trashNotYet, TRASH_MS } from '../../src/record/ops/words.ts';
import { deleteCue, saveCue } from '../../src/record/ops/cues.ts';
import { judgedNow } from '../../src/record/ops/common.ts';
import { openSession } from '../../src/record/ops/session.ts';
import { restDayCounts } from '../../src/record/counted.ts';
import { DRIFT_MS } from '../../src/sync/merge/hlc.ts';
import { freshDb, openedRecord } from './helpers.ts';
import { armedFailure } from './faults.ts';
import { stubCipher } from './stubCipher.ts';
import { stubBackup } from './stubBackup.ts';
import { guarded, guardedBackup } from './txGuard.ts';

const walk: NewHabit = {
  id: 'h-walk', name: 'CANARY-TEST walk', kind: 'tri', days: [0, 1, 2, 3, 4, 5, 6], asked: 'evening', target: {}, tier: 'focus', startedOn: '2026-01-01',
};

type Device = Awaited<ReturnType<typeof openedRecord>>;

const idOf = (d: Device): string => d.core.session!.deviceId;

/** The highest storing number on a device. */
async function lastSeq(core: RecordCore): Promise<number> {
  return (await core.db.changes.orderBy('seq').last())?.seq ?? 0;
}

/** A device's lines stored after `after`, in storing order, as they travel: without this device's storing number. */
async function linesAfter(core: RecordCore, after = 0): Promise<ChangeRow[]> {
  const rows = (await core.db.changes.toArray()).filter(r => (r.seq ?? 0) > after).sort((x, y) => (x.seq ?? 0) - (y.seq ?? 0));
  return rows.map(({ seq: _seq, ...row }) => row);
}

/** Everything a device stores, table by table. */
async function dump(core: RecordCore): Promise<Record<string, unknown[]>> {
  return Object.fromEntries(await Promise.all(core.db.tables.map(async t => [t.name, await t.toArray()] as const)));
}

/** Every device trusted, words on; lines may come from any of them. */
const trusting = (origin: string): ApplyOptions => ({ originOf: () => ({ wordsOn: true }), expect: { kind: 'relay' }, originDevice: origin });

async function mustSave(pending: Promise<{ readonly kind: string }>, what = 'write'): Promise<void> {
  const r = await pending;
  if (r.kind !== 'Saved') throw new Error(`${what}: ${r.kind}`);
}

/** Device A's own work after its first run: a habit, and a minute later its log for A's today. Returns the lines it made. */
async function aWorks(a: Device): Promise<ChangeRow[]> {
  const from = await lastSeq(a.core);
  await mustSave(createHabit(a.core, walk), 'habit');
  a.clock.advance(60_000);
  const today = judgedNow(a.core, a.core.session!, undefined).today;
  await mustSave(logObservation(a.core, { habitId: 'h-walk', date: today, value: 'did' }), 'log');
  return linesAfter(a.core, from);
}

/** The applied outcome, or a failure naming what came back. */
async function applied(core: RecordCore, rows: readonly ChangeRow[], opts: ApplyOptions) {
  const result = await core.apply(rows, opts);
  if (result.kind !== 'Saved') throw new Error(`apply: ${result.kind}`);
  return result.value;
}

test('received lines are stored once, as they are, after this device\'s own, and folded into rows; no local line is written', async () => {
  const a = await openedRecord(), b = await openedRecord();
  const lines = await aWorks(a);
  const before = await lastSeq(b.core);
  const out = await applied(b.core, lines, trusting(idOf(a)));
  assert.deepEqual(out, { kind: 'applied', stored: lines.length, skipped: 0, refused: 0 });
  // exactly the received lines were added: none of this device's own, no echo
  const added = await linesAfter(b.core, before);
  assert.deepEqual(added.map(r => r.id), lines.map(r => r.id));
  for (const row of added) {
    const line = await openLine(b.core.session!.cipher, row);
    assert.equal(line.device, idOf(a), 'kept with its own device');
  }
  const seqs = (await b.core.db.changes.toArray()).filter(r => lines.some(l => l.id === r.id)).map(r => r.seq).sort((x, y) => x! - y!);
  assert.deepEqual(seqs, lines.map((_, i) => before + 1 + i), 'the next storing numbers on this device');
  // the rows hold the merged values, stamped by the line that won
  const habit = b.core.session!.model.habits.get('h-walk');
  assert.equal(habit?.name, 'CANARY-TEST walk');
  assert.equal(b.core.session!.model.observations.get('h-walk|2026-01-05')?.value, 'did');
  const stored = (await b.core.db.habits.get('h-walk')) as { updated_by: string; updated_at: number } | undefined;
  assert.equal(stored?.updated_by, idOf(a));
  assert.equal(stored?.updated_at, (await a.core.db.habits.get('h-walk') as { updated_at: number }).updated_at);
  // and B's rows open the same as A's
  const bObs = (await b.core.db.observations.toArray()) as { updated_by: string }[];
  assert.equal(bObs.length, 1);
  assert.equal(bObs[0]?.updated_by, idOf(a));
});

test('a batch received again is skipped whole, and nothing changes', async () => {
  const a = await openedRecord(), b = await openedRecord();
  const lines = await aWorks(a);
  await applied(b.core, lines, trusting(idOf(a)));
  const before = await dump(b.core);
  const out = await applied(b.core, lines, trusting(idOf(a)));
  assert.deepEqual(out, { kind: 'applied', stored: 0, skipped: lines.length, refused: 0 });
  assert.deepEqual(await dump(b.core), before);
});

test('one line already stored among new ones: the new ones are stored, nothing aborts (F17)', async () => {
  const a = await openedRecord(), b = await openedRecord();
  const lines = await aWorks(a);
  await applied(b.core, lines.slice(0, 1), trusting(idOf(a)));
  const out = await applied(b.core, lines, trusting(idOf(a)));
  assert.deepEqual(out, { kind: 'applied', stored: lines.length - 1, skipped: 1, refused: 0 });
  assert.equal(b.core.session!.model.observations.get('h-walk|2026-01-05')?.value, 'did');
  // and a line twice in one batch is stored once
  const c = await openedRecord();
  const twice = await applied(c.core, [...lines, lines[0]!], trusting(idOf(a)));
  assert.deepEqual(twice, { kind: 'applied', stored: lines.length, skipped: 1, refused: 0 });
});

test('a change that arrives before its row was made shows nothing until the row comes, then the row shows with it', async () => {
  // A makes a habit, a page and a reminder; C gets them and edits each; B gets C's edits first (B applied C's lines
  // before A's in one round): a habit with no kind or schedule, a page with no date, or a reminder with no times is
  // no row at all, so B holds those edits in its registers and shows nothing of them until A's lines arrive
  const a = await openedRecord(), b = await openedRecord(), c = await openedRecord();
  const from = await lastSeq(a.core);
  await mustSave(createHabit(a.core, { ...walk, cues: [{ id: 'c-walk', text: 'CANARY-TEST cue', times: { at: [480] }, private: false }] }), 'habit');
  await mustSave(saveEntry(a.core, { id: 'e-page', body: 'CANARY-TEST page' }), 'page');
  await mustSave(saveNotYet(a.core, { id: 'n-later', text: 'CANARY-TEST later' }), 'not yet');
  const made = await linesAfter(a.core, from);
  await applied(c.core, made, trusting(idOf(a)));
  const cFrom = await lastSeq(c.core);
  c.clock.advance(60_000);
  await mustSave(editHabit(c.core, { id: 'h-walk', name: 'CANARY-TEST walk, renamed' }), 'rename');
  await mustSave(saveEntry(c.core, { id: 'e-page', body: 'CANARY-TEST page, edited' }), 'page edit');
  await mustSave(saveNotYet(c.core, { id: 'n-later', text: 'CANARY-TEST later, edited' }), 'not yet edit');
  await mustSave(saveCue(c.core, { id: 'c-walk', habitId: 'h-walk', kind: 'cue', text: 'CANARY-TEST cue', times: { at: [540] }, enabled: true, private: false }), 'cue edit');
  const edits = await linesAfter(c.core, cFrom);

  const before = await dump(b.core);
  const out = await applied(b.core, edits, trusting(idOf(a)));
  assert.deepEqual(out, { kind: 'applied', stored: edits.length, skipped: 0, refused: 0 });
  const m = b.core.session!.model;
  assert.equal(m.habits.has('h-walk'), false, 'no habit from a rename alone');
  assert.equal(m.entries.has('e-page'), false, 'no page from an edit alone');
  assert.equal(m.notyet.has('n-later'), false, 'no Not yet item from an edit alone');
  assert.equal(m.cues.has('c-walk'), false, 'no reminder from an edit alone');
  const after = await dump(b.core);
  for (const table of ['habits', 'entries', 'notyet', 'cues']) assert.deepEqual(after[table], before[table], `no ${table} row stored`);
  assert.equal(after.changes!.length, before.changes!.length + edits.length, 'the edits are kept');

  // once the rows arrive, B shows what C shows, in memory and as stored
  await applied(b.core, made, trusting(idOf(a)));
  for (const k of ['habits', 'entries', 'notyet', 'cues'] as const) {
    assert.deepEqual([...b.core.session!.model[k]], [...c.core.session!.model[k]], k);
  }
  await b.core.lock();
  await openSession(b.core, guarded(stubCipher()), guardedBackup(stubBackup()));
  assert.equal(b.core.session!.model.habits.get('h-walk')?.name, 'CANARY-TEST walk, renamed');
  assert.equal(b.core.session!.model.entries.get('e-page')?.body, 'CANARY-TEST page, edited');

  // a page is made by its record-key line (it carries the date): its words line alone, even the one that made it,
  // is no page yet; a Not yet item lives under the words key, so its words line makes it
  const d = await openedRecord();
  await applied(d.core, made.filter(r => r.w !== undefined), trusting(idOf(a)));
  assert.equal(d.core.session!.model.entries.has('e-page'), false, 'no page from its words line alone');
  assert.equal(d.core.session!.model.notyet.get('n-later')?.text, 'CANARY-TEST later');
  await applied(d.core, made.filter(r => r.w === undefined), trusting(idOf(a)));
  assert.equal(d.core.session!.model.entries.get('e-page')?.body, 'CANARY-TEST page');
});

test('a delete that arrives before its row was made leaves a tombstone, and the row never shows when it comes', async () => {
  const a = await openedRecord(), b = await openedRecord(), c = await openedRecord();
  const from = await lastSeq(a.core);
  await mustSave(saveNotYet(a.core, { id: 'n-later', text: 'CANARY-TEST later' }), 'not yet');
  await mustSave(saveCue(a.core, { id: 'k-one', habitId: null, kind: 'checkin', text: 'CANARY-TEST check-in', times: { at: [600] }, enabled: true, private: false }), 'check-in');
  const made = await linesAfter(a.core, from);
  await applied(c.core, made, trusting(idOf(a)));
  const cFrom = await lastSeq(c.core);
  c.clock.advance(60_000);
  await mustSave(trashNotYet(c.core, { id: 'n-later' }), 'trash');
  await mustSave(deleteCue(c.core, { id: 'k-one' }), 'delete');
  await applied(b.core, await linesAfter(c.core, cFrom), trusting(idOf(a)));
  assert.equal(b.core.session!.model.cues.has('k-one'), false);
  assert.equal(b.core.session!.model.notyet.has('n-later'), false, 'a move to the trash alone is no item');
  await applied(b.core, made, trusting(idOf(a)));
  assert.equal(b.core.session!.model.cues.has('k-one'), false, 'the delete saw the reminder: it stays deleted');
  assert.deepEqual(b.core.session!.model.notyet.get('n-later'), c.core.session!.model.notyet.get('n-later'));
});

/** A writes a page, trashes it, and its 7 days pass: the lines before the sweep, and the sweep's own. */
async function pageWiped(a: Device): Promise<{ readonly early: ChangeRow[]; readonly late: ChangeRow[] }> {
  const from = await lastSeq(a.core);
  await mustSave(saveEntry(a.core, { id: 'e-page', body: 'CANARY-TEST page' }), 'page');
  a.clock.advance(60_000);
  await mustSave(trashEntry(a.core, { id: 'e-page' }), 'trash');
  const early = await linesAfter(a.core, from);
  const mid = await lastSeq(a.core);
  a.clock.advance(TRASH_MS + 60_000);
  const swept = await sweepTrash(a.core);
  assert.equal(swept.kind === 'Saved' && swept.value, 1);
  return { early, late: await linesAfter(a.core, mid) };
}

const wordsOf = async (core: RecordCore, ref: string) => (await core.db.changes.toArray()).filter(r => r.ref === ref && r.w !== undefined);

test('a wipe is terminal: a words line arriving after it is never stored', async () => {
  const a = await openedRecord(), b = await openedRecord();
  const { early, late } = await pageWiped(a);
  const records = early.filter(r => r.w === undefined), words = early.filter(r => r.w !== undefined);
  assert.ok(words.length >= 2, 'the page and its trash are words lines');
  await applied(b.core, [...records, ...late], trusting(idOf(a)));
  const out = await applied(b.core, words, trusting(idOf(a)));
  assert.deepEqual(out, { kind: 'applied', stored: 0, skipped: words.length, refused: 0 });
  assert.deepEqual(await wordsOf(b.core, 'entries|e-page'), []);
  const row = (await b.core.db.entries.get('e-page')) as { deleted_at?: number; w?: unknown } | undefined;
  assert.ok(row?.deleted_at !== undefined && row.w === undefined, 'a tombstone');
  assert.equal(b.core.session!.model.entries.has('e-page'), false);
});

test('a wipe arriving after the words: the stored words lines go in the same write', async () => {
  const a = await openedRecord(), b = await openedRecord();
  const { early, late } = await pageWiped(a);
  await applied(b.core, early, trusting(idOf(a)));
  assert.equal(b.core.session!.model.entries.get('e-page')?.body, 'CANARY-TEST page');
  assert.ok((await wordsOf(b.core, 'entries|e-page')).length >= 2);
  const out = await applied(b.core, late, trusting(idOf(a)));
  assert.deepEqual(out, { kind: 'applied', stored: late.length, skipped: 0, refused: 0 });
  assert.deepEqual(await wordsOf(b.core, 'entries|e-page'), []);
  assert.equal(b.core.session!.model.entries.has('e-page'), false);
  // the register keeps no words either
  const reg = await b.core.db.registers.get('entries|e-page');
  const halves = await openRegister(b.core.session!.cipher, reg!);
  assert.equal(halves.w, undefined);
  assert.equal(halves.r?.wiped, true);
});

test('a Not yet item wiped by the trash is a tombstone stamped by its wipe, as on the device that wiped it', async () => {
  // a Not yet item holds only words, so once its words lines are gone the wipe is the only line left about it
  const a = await openedRecord(), b = await openedRecord();
  const from = await lastSeq(a.core);
  await mustSave(saveNotYet(a.core, { id: 'n-later', text: 'CANARY-TEST later' }), 'not yet');
  a.clock.advance(60_000);
  await mustSave(trashNotYet(a.core, { id: 'n-later' }), 'trash');
  a.clock.advance(TRASH_MS + 60_000);
  const swept = await sweepTrash(a.core);
  assert.equal(swept.kind === 'Saved' && swept.value, 1);
  const left = await linesAfter(a.core, from);
  assert.deepEqual(left.filter(r => r.ref === 'notyet|n-later').map(r => r.w === undefined), [true], 'only the wipe is left');
  await applied(b.core, left, trusting(idOf(a)));
  const stamps = (row: unknown) => {
    const { updated_at, updated_by, deleted_at, w } = row as Record<string, unknown>;
    return { updated_at, updated_by, deleted_at, w };
  };
  const mine = stamps(await a.core.db.notyet.get('n-later'));
  assert.equal(mine.deleted_at, a.clock.now());
  assert.deepEqual(stamps(await b.core.db.notyet.get('n-later')), mine);
});

test('a row from before the log, replayed from its baseline lines alone, keeps the stamps it carries', async () => {
  const a = await openedRecord(), b = await openedRecord();
  await mustSave(createHabit(a.core, walk), 'habit');
  await mustSave(saveEntry(a.core, { id: 'e-page', body: 'CANARY-TEST page' }), 'page');
  const stamps = async (core: RecordCore, table: 'habits' | 'entries', id: string) => {
    const { updated_at, updated_by } = (await core.db.table(table).get(id)) as Record<string, unknown>;
    return { updated_at, updated_by };
  };
  const habit = await stamps(a.core, 'habits', 'h-walk'), page = await stamps(a.core, 'entries', 'e-page');
  // as a record from before the log: no line, no register; the next unlock, an hour later, writes the baseline
  await a.core.lock();
  await a.db.changes.clear();
  await a.db.registers.clear();
  await a.db.device.put({ key: LOG_BASELINE, value: '' });
  a.clock.advance(3_600_000);
  await openSession(a.core, guarded(stubCipher()), guardedBackup(stubBackup()));
  const lines = await linesAfter(a.core);
  const baseline = await openLine(a.core.session!.cipher, lines.find(r => r.ref === 'habits|h-walk')!);
  assert.equal(baseline.kind, 'baseline');
  assert.equal(baseline.changed_at, a.clock.now(), 'the line itself is the baseline\'s, made at the unlock');
  assert.deepEqual(baseline.detail, { stamp_at: habit.updated_at, stamp_by: habit.updated_by }, 'and it says when the row was written');
  await applied(b.core, lines, trusting(idOf(a)));
  assert.deepEqual(await stamps(b.core, 'habits', 'h-walk'), habit);
  assert.deepEqual(await stamps(b.core, 'entries', 'e-page'), page, 'a row with words lines too');
  // a later change shows over the baseline, with its own stamps
  a.clock.advance(60_000);
  const from = await lastSeq(a.core);
  await mustSave(editHabit(a.core, { id: 'h-walk', name: 'CANARY-TEST walk far' }), 'edit');
  await applied(b.core, await linesAfter(a.core, from), trusting(idOf(a)));
  assert.deepEqual(await stamps(b.core, 'habits', 'h-walk'), await stamps(a.core, 'habits', 'h-walk'));
  assert.equal((await stamps(b.core, 'habits', 'h-walk')).updated_at, a.clock.now());
});

test('a words-off device\'s lines about a row holding words are refused and counted, a wipe included (§3.6)', async () => {
  const a = await openedRecord(), b = await openedRecord();
  const { early, late } = await pageWiped(a);
  const sent = [...early.filter(r => r.w === undefined), ...late];
  const out = await applied(b.core, sent, { ...trusting(idOf(a)), originOf: () => ({ wordsOn: false }) });
  assert.deepEqual(out, { kind: 'applied', stored: 0, skipped: 0, refused: sent.length });
  assert.equal(await b.core.db.entries.get('e-page'), undefined);
  // the same device's habit lines are its to send
  const habit = await aWorks(a);
  assert.deepEqual(await applied(b.core, habit, { ...trusting(idOf(a)), originOf: () => ({ wordsOn: false }) }), { kind: 'applied', stored: habit.length, skipped: 0, refused: 0 });
});

test('a words-off device may not touch a reminder\'s privacy or text, nor delete a private one (R2-23)', async () => {
  const a = await openedRecord(), b = await openedRecord();
  const from = await lastSeq(a.core);
  await mustSave(createHabit(a.core, {
    ...walk, cues: [{ id: 'c-walk', text: 'CANARY-TEST stretch', times: { every: 60, from: 420, to: 1320 }, private: false }],
  }), 'habit');
  const made = await linesAfter(a.core, from);
  await applied(b.core, made, trusting(idOf(a)));
  const cue = [...a.core.session!.model.cues.values()][0];
  assert.ok(cue, 'the habit made a reminder');
  const mid = await lastSeq(a.core);
  a.clock.advance(60_000);
  await mustSave(saveCue(a.core, { ...cue, private: true }), 'made private');
  const flip = await linesAfter(a.core, mid);
  const out = await applied(b.core, flip.filter(r => r.w === undefined), { ...trusting(idOf(a)), originOf: () => ({ wordsOn: false }) });
  assert.equal(out.kind === 'applied' && out.refused, flip.filter(r => r.w === undefined).length);
});

test('an own segment holding another device\'s line: that line is refused, the rest applied (R2-5)', async () => {
  const a = await openedRecord(), b = await openedRecord(), c = await openedRecord();
  const lines = await aWorks(a);
  const from = await lastSeq(c.core);
  await mustSave(createHabit(c.core, { ...walk, id: 'h-read', name: 'CANARY-TEST read' }), 'other habit');
  const stray = (await linesAfter(c.core, from))[0]!;
  const out = await applied(b.core, [...lines, stray], { ...trusting(idOf(a)), expect: { kind: 'own', device: idOf(a) } });
  assert.deepEqual(out, { kind: 'applied', stored: lines.length, skipped: 0, refused: 1 });
  assert.equal(await b.core.db.changes.get(stray.id), undefined);
  assert.equal(b.core.session!.model.habits.has('h-read'), false);
});

test('lines from an unknown device, past a removed device\'s watermark, damaged, or v1 from another device are refused', async () => {
  const a = await openedRecord(), b = await openedRecord();
  const lines = await aWorks(a);
  assert.deepEqual(await applied(b.core, lines, { ...trusting(idOf(a)), originOf: () => undefined }), { kind: 'applied', stored: 0, skipped: 0, refused: lines.length });
  // the watermark: the removed device's lines up to its last accepted reading stay valid, later ones are refused
  const first = await openLine(a.core.session!.cipher, lines[0]!);
  const upTo = first.hlc![0];
  const early = [];
  for (const row of lines) if ((await openLine(a.core.session!.cipher, row)).hlc![0] <= upTo) early.push(row);
  assert.ok(early.length > 0 && early.length < lines.length);
  const out = await applied(b.core, lines, { ...trusting(idOf(a)), originOf: () => ({ wordsOn: true, watermark: upTo }) });
  assert.deepEqual(out, { kind: 'applied', stored: early.length, skipped: 0, refused: lines.length - early.length });
  // a line whose plain ref differs from the one sealed inside it
  const c = await openedRecord();
  const moved = { ...lines[0]!, ref: 'habits|h-other' };
  assert.deepEqual(await applied(c.core, [moved], trusting(idOf(a))), { kind: 'applied', stored: 0, skipped: 0, refused: 1 });
  // a v1 line is read only from the vault's origin device (§5.2)
  const at = a.clock.now();
  const v1: ChangeLine = {
    v: 1, kind: 'create', ref: 'habits|h-old', table: 'habits', field_changes: { name: { new: 'CANARY-TEST old' } }, first_logged_at: at, changed_at: at, device: idOf(a),
  };
  const row: ChangeRow = { id: 'line-v1-test', at, ref: 'habits|h-old', r: await sealLine(stubCipher(), 'line-v1-test', 'r', v1) };
  assert.deepEqual(await applied(c.core, [row], trusting('the-origin-device')), { kind: 'applied', stored: 0, skipped: 0, refused: 1 });
  assert.deepEqual(await applied(c.core, [row], trusting(idOf(a))), { kind: 'applied', stored: 1, skipped: 0, refused: 0 });
  assert.equal(c.core.session!.model.habits.get('h-old')?.name, 'CANARY-TEST old');
});

test('a line from a newer app stops the batch there: what came before is kept, nothing after is applied (§5.5 step 5)', async () => {
  const a = await openedRecord(), b = await openedRecord();
  const lines = await aWorks(a);
  const at = a.clock.now() + 1;
  // a field of a known table with no rule could change what a known row means: it stops (a table with no rules
  // waits instead, 0.3.0 ask A1: tests/record/waiting.test.ts)
  const newer: ChangeLine = {
    v: 2, kind: 'update', ref: 'habits|h-walk', table: 'habits', field_changes: { mood: { new: 3 } }, first_logged_at: at,
    changed_at: at, device: idOf(a), hlc: [at, 0], pv: 1, base: {},
  };
  const odd: ChangeRow = { id: 'line-newer-field', at, ref: 'habits|h-walk', r: await sealLine(stubCipher(), 'line-newer-field', 'r', newer) };
  const k = Math.floor(lines.length / 2);
  const batch = [...lines.slice(0, k), odd, ...lines.slice(k)];
  const before = await lastSeq(b.core);
  const result = await b.core.apply(batch, trusting(idOf(a)));
  assert.equal(result.kind, 'Saved');
  const out = result.kind === 'Saved' ? result.value : undefined;
  assert.equal(out?.kind, 'stopped');
  assert.deepEqual(out?.kind === 'stopped' && out.stop, { kind: 'unknown-field', line: 'line-newer-field' });
  assert.equal(out?.kind === 'stopped' && out.stored, k);
  assert.deepEqual((await linesAfter(b.core, before)).map(r => r.id), lines.slice(0, k).map(r => r.id));
  // a line of a newer line version stops too
  const v3: ChangeRow = { id: 'line-v3-test', at, ref: 'habits|h-walk', r: await sealLine(stubCipher(), 'line-v3-test', 'r', { ...newer, v: 3 as never }) };
  const r3 = await b.core.apply([v3, ...lines.slice(k)], trusting(idOf(a)));
  assert.deepEqual(r3.kind === 'Saved' && r3.value, { kind: 'stopped', stop: { kind: 'newer-line', line: 'line-v3-test' }, stored: 0, skipped: 0, refused: 0 });
});

/** A usage event as another device's app writes it (record/changes.ts eventRows): sealed under `r`, a random id, no plain time or ref. */
async function eventRow(device: string, at: number, event: object): Promise<ChangeRow> {
  const id = crypto.randomUUID();
  const line: ChangeLine = { v: 2, kind: 'event', changed_at: at, device, hlc: [at, 0], pv: 1, event };
  return { id, r: await sealLine(stubCipher(), id, 'r', line) };
}

test('6.4: an event of a type this app doesn\'t know, and a known event carrying a field it doesn\'t know, are kept as they are and never stop the batch', async () => {
  const a = await openedRecord(), b = await openedRecord();
  const lines = await aWorks(a);
  const at = a.clock.now() + 1;
  // a later release's events: a new type, and a known type with a field added (a reminder event naming its row)
  const unknownType = { type: 'timer-started', length: 25 };
  const extraField = { type: 'reminder-shown', due: at, in_tray: true, ref: 'reminders|r-later' };
  const e1 = await eventRow(idOf(a), at, unknownType);
  const e2 = await eventRow(idOf(a), at + 1, extraField);
  const k = Math.floor(lines.length / 2);
  const batch = [e1, ...lines.slice(0, k), e2, ...lines.slice(k)];
  const before = await lastSeq(b.core);
  const out = await applied(b.core, batch, trusting(idOf(a)));
  assert.deepEqual(out, { kind: 'applied', stored: batch.length, skipped: 0, refused: 0 }, 'no stop, nothing refused');
  assert.deepEqual((await linesAfter(b.core, before)).map(r => r.id), batch.map(r => r.id), 'every line stored, in order');
  // kept whole, the unknown parts included, so a later app (and every relay) reads them as they were written
  for (const [row, event] of [[e1, unknownType], [e2, extraField]] as const) {
    const stored = await b.core.db.changes.get(row.id);
    assert.ok(stored, 'stored');
    const { seq: _seq, ...plain } = stored;
    assert.deepEqual(plain, row, 'stored as it came: no plain time or ref added');
    assert.deepEqual((await openLine(b.core.session!.cipher, stored)).event, event);
  }
  // the lines on either side apply as if the events weren't there
  assert.equal(b.core.session!.model.habits.get('h-walk')?.name, 'CANARY-TEST walk');
  assert.equal(b.core.session!.model.observations.get('h-walk|2026-01-05')?.value, 'did');
  // and the next unlock, which reads the log with them in it, opens the same record
  const model = structuredClone({ habits: [...b.core.session!.model.habits], observations: [...b.core.session!.model.observations] });
  await b.core.lock();
  await openSession(b.core, guarded(stubCipher()), guardedBackup(stubBackup()));
  assert.deepEqual({ habits: [...b.core.session!.model.habits], observations: [...b.core.session!.model.observations] }, model);
  // received again: skipped, not stored twice
  assert.deepEqual(await applied(b.core, [e1, e2], trusting(idOf(a))), { kind: 'applied', stored: 0, skipped: 2, refused: 0 });
});

test('received lines never move this device\'s own clock, "today", or whether it changed; the order clock follows them, capped (F7)', async () => {
  const a = await openedRecord('2026-01-15T09:00:00Z');                 // a device ten days ahead
  const b = await openedRecord();
  const lines = await aWorks(a);
  const s = b.core.session!;
  const before = { last: s.lastWriteMs, changed: s.changed, own: (await b.core.db.device.get(OWN_LAST_AT))?.value, today: judgedNow(b.core, s, undefined).today };
  await applied(b.core, lines, trusting(idOf(a)));
  assert.deepEqual({ last: s.lastWriteMs, changed: s.changed, own: (await b.core.db.device.get(OWN_LAST_AT))?.value, today: judgedNow(b.core, s, undefined).today }, before);
  // the order clock moved past what it saw, but no further than a day past this device's wall clock
  assert.equal(s.hlc?.t, b.clock.now() + DRIFT_MS);
  assert.deepEqual(await storedHlc(b.core.db), s.hlc);
  assert.ok((await b.core.db.device.get(HLC_LAST)) !== undefined);
  // the next local write is stamped by this device's own clock
  await mustSave(editHabit(b.core, { id: 'h-walk', name: 'CANARY-TEST walk, renamed' }), 'rename');
  assert.ok(s.lastWriteMs! < Date.parse('2026-01-06T00:00:00Z'));
  assert.equal(b.core.session!.model.habits.get('h-walk')?.name, 'CANARY-TEST walk, renamed', 'an edit that saw the far-ahead value replaces it');
});

test('a row is stamped by one rule on every device: an edit made after a far-ahead device\'s values stamps it as a receiver does', async () => {
  // with the order clock capped (drift guard), an edit that saw a far-ahead device's values carries a lower order
  // clock than the fields it left alone; the row's stamp is the change that shows last by the order clock, on the
  // device that wrote the edit and on every device that receives it alike
  const ahead = await openedRecord('2027-01-05T09:00:00Z');                 // a year ahead
  const here = await openedRecord();
  const lines = await aWorks(ahead);
  await applied(here.core, lines, trusting(idOf(ahead)));
  const from = await lastSeq(here.core);
  here.clock.advance(60_000);
  await mustSave(editHabit(here.core, { id: 'h-walk', name: 'CANARY-TEST walk, renamed' }), 'rename');
  await applied(ahead.core, await linesAfter(here.core, from), trusting(idOf(here)));
  const stamps = async (d: Device) => {
    const row = (await d.core.db.habits.get('h-walk')) as { updated_at: number; updated_by: string };
    return { at: row.updated_at, by: row.updated_by };
  };
  assert.equal(ahead.core.session!.model.habits.get('h-walk')?.name, 'CANARY-TEST walk, renamed');
  assert.deepEqual(await stamps(here), await stamps(ahead));
  // with clocks that agree, a local edit is the newest change, so it stamps the row with its own stamp, as always
  const from2 = await lastSeq(here.core);
  here.clock.advance(60_000);
  await mustSave(editHabit(here.core, { id: 'h-walk', name: 'CANARY-TEST walk, again' }), 'rename again');
  const other = await openedRecord();
  await applied(other.core, lines, trusting(idOf(ahead)));
  await applied(other.core, await linesAfter(here.core, 0), trusting(idOf(here)));
  assert.deepEqual(await stamps(other), await stamps(here));
  assert.ok(from2 > 0);
});

test('received marks reach the count, and a day\'s reopen count is worked out from every device\'s lines', async () => {
  const a = await openedRecord(), b = await openedRecord();
  const from = await lastSeq(a.core);
  await mustSave(planDay(a.core, { date: '2026-01-07', restDay: true }), 'rest day');
  await mustSave(closeDay(a.core, { date: '2026-01-05' }), 'close');
  a.clock.advance(60_000);
  await mustSave(reopenDay(a.core, { date: '2026-01-05' }), 'reopen');
  await mustSave(saveDayWords(a.core, { date: '2026-01-05', intent: 'CANARY-TEST intent' }), 'intent');
  await applied(b.core, await linesAfter(a.core, from), trusting(idOf(a)));
  const m = b.core.session!.model;
  const rest = m.days.get('2026-01-07');
  assert.equal(rest?.restDay, true);
  assert.equal(restDayCounts(m, rest!), true);
  assert.ok(m.countLog?.some(w => w.device === idOf(a)), 'the received write joined the count');
  assert.equal(m.days.get('2026-01-05')?.reopenedCount, 1);
  assert.equal(m.days.get('2026-01-05')?.intent, 'CANARY-TEST intent');
});

test('a words-off session stores no words lines', async () => {
  const a = await openedRecord(), b = await openedRecord();
  const from = await lastSeq(a.core);
  await mustSave(saveEntry(a.core, { id: 'e-page', body: 'CANARY-TEST page' }), 'page');
  const lines = await linesAfter(a.core, from);
  const words = lines.filter(r => r.w !== undefined).length;
  assert.ok(words > 0);
  await b.core.lock();
  await b.core.unlock(guarded(stubCipher()), undefined, { wordsOff: true });
  const out = await applied(b.core, lines, trusting(idOf(a)));
  assert.deepEqual(out, { kind: 'applied', stored: lines.length - words, skipped: words, refused: 0 });
  assert.deepEqual(await wordsOf(b.core, 'entries|e-page'), []);
  for (const row of (await b.core.db.entries.toArray()) as { w?: unknown }[]) assert.equal(row.w, undefined);
});

test('nothing is applied while locked', async () => {
  const a = await openedRecord(), b = await openedRecord();
  const lines = await aWorks(a);
  await b.core.lock();
  assert.equal((await b.core.apply(lines, trusting(idOf(a)))).kind, 'Locked');
});

test('a failure part-way through the transaction leaves nothing stored, and memory as it was', async () => {
  const a = await openedRecord();
  const lines = await aWorks(a);
  for (const n of [1, 2, 5]) {
    const fault = armedFailure();
    const db = freshDb();
    db.use(fault.middleware);
    const b = await openedRecord(undefined, db);
    const before = await dump(b.core);
    fault.arm(n);
    await assert.rejects(b.core.apply(lines, trusting(idOf(a))), /injected failure/, `row ${n}`);
    assert.deepEqual(await dump(b.core), before, `row ${n}`);
    assert.equal(b.core.session!.model.habits.has('h-walk'), false);
    // and the same batch applies cleanly afterwards
    assert.deepEqual(await applied(b.core, lines, trusting(idOf(a))), { kind: 'applied', stored: lines.length, skipped: 0, refused: 0 });
  }
});

/** Every register a device stores, opened, by ref. */
async function registers(core: RecordCore): Promise<Map<string, Halves>> {
  const out = new Map<string, Halves>();
  for (const row of await core.db.registers.toArray()) out.set(row.ref, await openRegister(core.session!.cipher, row));
  return out;
}

test('registers thrown away are rebuilt from the log exactly', async () => {
  const a = await openedRecord(), b = await openedRecord();
  await applied(b.core, await aWorks(a), trusting(idOf(a)));
  const { early, late } = await pageWiped(a);
  await applied(b.core, [...early, ...late], trusting(idOf(a)));
  // B's own concurrent edit of the same habit, then A's
  await mustSave(editHabit(b.core, { id: 'h-walk', name: 'CANARY-TEST walk on B' }), 'B rename');
  const from = await lastSeq(a.core);
  await mustSave(editHabit(a.core, { id: 'h-walk', name: 'CANARY-TEST walk on A' }), 'A rename');
  await applied(b.core, await linesAfter(a.core, from), trusting(idOf(a)));
  const held = await registers(b.core);
  assert.ok(held.size > 0);
  await b.core.db.registers.clear();
  const n = await rebuildRegisters(b.core);
  assert.equal(n, held.size);
  assert.deepEqual(await registers(b.core), held);
});
