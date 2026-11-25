// Local writes write v2 change lines (design §5.2): every line carries its order clock `hlc`, the payload version its
// values were written in, and per register every head it replaced (`base`); every write keeps this device's clock and
// the touched rows' merge registers in its own transaction. Invented data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { CHANGE_LINE_VERSION, openLine, type ChangeLine } from '../../src/record/changes.ts';
import { HLC_LAST, storedHlc } from '../../src/record/clock.ts';
import { openRegister, type Halves } from '../../src/record/registers.ts';
import type { ChangeRow } from '../../src/record/rows.ts';
import type { RecordCore } from '../../src/record/core.ts';
import { openRecord } from '../../src/record/core.ts';
import { createHabit, editHabit, type NewHabit } from '../../src/record/ops/habits.ts';
import { clearObservation, logObservation, planDay } from '../../src/record/ops/observations.ts';
import { closeDay, reopenDay, saveDayWords } from '../../src/record/ops/days.ts';
import { saveEntry, saveNotYet, trashEntry } from '../../src/record/ops/words.ts';
import { deleteCue, saveCue } from '../../src/record/ops/cues.ts';
import { openSession } from '../../src/record/ops/session.ts';
import { writeUsage } from '../../src/record/ops/usage.ts';
import { storedRow } from '../../src/record/ops/common.ts';
import { countWrites } from '../../src/record/counted.ts';
import { settingToParts } from '../../src/record/mapping.ts';
import { LOCKED, OTHER_PLAIN, PAYLOAD_VERSION, openParts, plainOf } from '../../src/record/payload.ts';
import { compareHlc, type Hlc } from '../../src/sync/merge/hlc.ts';
import { foldLine, newValues, shownRow, type RowState } from '../../src/sync/merge/fold.ts';
import { FIELD_RULES, type MergeTable } from '../../src/sync/merge/rules.ts';
import type { LockedTable } from '../../src/vault/tags.ts';
import { filledRecord, openedRecord } from './helpers.ts';
import { stubCipher } from './stubCipher.ts';
import { stubBackup } from './stubBackup.ts';
import { guarded, guardedBackup } from './txGuard.ts';

const walk: NewHabit = {
  id: 'h-walk', name: 'CANARY-TEST walk', kind: 'tri', days: [0, 1, 2, 3, 4, 5, 6], asked: 'evening', target: {}, tier: 'focus', startedOn: '2026-01-01',
};
const read: NewHabit = { ...walk, id: 'h-read', name: 'CANARY-TEST read' };

type Opened = ChangeLine & { readonly id: string; readonly slot: 'r' | 'w'; readonly seq: number };

/** Every line in the log, opened, in storing order. */
async function log(core: RecordCore): Promise<Opened[]> {
  const rows = (await core.db.changes.toArray()).sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  const out: Opened[] = [];
  for (const row of rows) out.push({ ...(await openLine(core.session!.cipher, row)), id: row.id, slot: row.w ? 'w' : 'r', seq: row.seq ?? 0 });
  return out;
}

const hlcOf = (l: ChangeLine): Hlc => ({ t: l.hlc![0], c: l.hlc![1] });

/** The oracle: a ref's lines folded from nothing, each under its own key's half; a wipe empties the words half. */
function foldRef(lines: readonly Opened[]): Halves {
  let r: RowState | undefined, w: RowState | undefined;
  const fold = (row: RowState | undefined, l: Opened) => {
    const out = foldLine(row, l, newValues(l));
    if ('kind' in out) throw new Error(`a local line stopped the fold: ${out.kind}`);
    return out.row;
  };
  for (const l of lines) {
    if (l.kind === 'wiped') { r = fold(r, l); w = undefined; continue; }
    if (l.slot === 'w') w = fold(w, l); else r = fold(r, l);
  }
  return { ...(r && { r }), ...(w && { w }) };
}

/** JSON's view of a value: what a sealed register holds once opened (an undefined member is simply absent). */
const plainJson = (v: unknown): unknown => JSON.parse(JSON.stringify(v ?? null));

/** Every ref with a line: its stored register equals a fold of its lines from the log. Returns the refs checked. */
async function registersMatchLog(core: RecordCore, only?: readonly string[]): Promise<string[]> {
  const byRef = new Map<string, Opened[]>();
  for (const l of await log(core)) if (l.ref !== undefined && (only === undefined || only.includes(l.ref))) byRef.set(l.ref, [...(byRef.get(l.ref) ?? []), l]);
  for (const [ref, lines] of byRef) {
    const row = await core.db.registers.get(ref);
    assert.ok(row, `${ref} has lines but no register`);
    assert.deepEqual(plainJson(await openRegister(core.session!.cipher, row)), plainJson(foldRef(lines)), ref);
  }
  return [...byRef.keys()];
}

/** A row's values as stored (both keys, its other plain fields), less what is derived. */
async function storedValues(core: RecordCore, table: LockedTable, row: Record<string, unknown>): Promise<Record<string, unknown>> {
  const plain = plainOf(table, row);
  const opened = await openParts(core.session!.cipher, table, plain, { r: row.r as never, w: row.w as never });
  const out: Record<string, unknown> = {};
  for (const f of OTHER_PLAIN[table]) if (plain[f] !== undefined) out[f] = plain[f];
  for (const slot of ['r', 'w'] as const) {
    for (const [f, v] of Object.entries(opened[slot] ?? {})) {
      if (f !== 'pv' && LOCKED[table][slot].includes(f) && FIELD_RULES[table as MergeTable][f] !== 'derived') out[f] = v;
    }
  }
  return out;
}

test('every line a write makes is a v2 line: its order clock, its payload version, what it replaced', async () => {
  const { core, clock } = await openedRecord();
  assert.equal(CHANGE_LINE_VERSION, 2);
  await createHabit(core, walk);
  clock.advance(60_000);
  await editHabit(core, { id: 'h-walk', name: 'CANARY-TEST walk far' });
  const lines = await log(core);
  for (const l of lines) {
    assert.equal(l.v, 2, l.kind);
    assert.equal(l.pv, PAYLOAD_VERSION, l.kind);
    assert.ok(l.hlc !== undefined && l.hlc[0] === l.changed_at, 'the clock follows the wall time while nothing was received');
  }
  const [made, edited] = lines.filter(l => l.ref === 'habits|h-walk');
  assert.deepEqual(made?.base, {}, 'a create replaced nothing');
  assert.deepEqual(edited?.base, { name: [[made!.hlc![0], made!.hlc![1], made!.device]] }, 'an edit names the value it replaced');
});

test('the order clock strictly increases over every line, across writes, a lock and a clock set back', async () => {
  const { core, clock, db } = await openedRecord();
  await createHabit(core, walk);
  await createHabit(core, read);
  await logObservation(core, { habitId: 'h-walk', date: '2026-01-05', value: 'did' });
  await writeUsage(core, [{ type: 'opened' }]);
  await core.lock();
  clock.set('2026-01-04T09:00:00Z');                                         // the wall clock went back a day
  await openSession(core, guarded(stubCipher()), guardedBackup(stubBackup()));
  await editHabit(core, { id: 'h-read', name: 'CANARY-TEST read more' });
  await logObservation(core, { habitId: 'h-read', date: '2026-01-05', value: 'did' });
  const lines = await log(core);
  for (let i = 1; i < lines.length; i++) {
    assert.ok(compareHlc(hlcOf(lines[i - 1]!), hlcOf(lines[i]!)) < 0, `line ${i} is after line ${i - 1}`);
  }
  // the clock is kept beside the lines, so a restart carries on past them
  const last = hlcOf(lines[lines.length - 1]!);
  assert.deepEqual(await storedHlc(db), last);
  assert.deepEqual(core.session?.hlc, last);
  const again = openRecord({ db, now: clock.now });
  await openSession(again, guarded(stubCipher()), guardedBackup(stubBackup()));
  assert.deepEqual(again.session?.hlc, last);
  assert.equal(HLC_LAST, 'hlc_last');
});

test('the lines of one write, each with its own clock reading, are still one write for the count', async () => {
  const { core } = await openedRecord();
  await createHabit(core, walk);
  await createHabit(core, read);
  await planDay(core, { date: '2026-01-09', plans: [{ habitId: 'h-walk', reason: 'unwell' }, { habitId: 'h-read', reason: 'unwell' }] });
  const plans = (await log(core)).filter(l => l.table === 'observations');
  assert.equal(plans.length, 2);
  assert.notDeepEqual(plans[0]!.hlc, plans[1]!.hlc);
  const writes = countWrites(plans);
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0]!.at, plans.map(l => l.hlc!).sort((a, b) => a[0] - b[0] || a[1] - b[1])[0]);
  assert.equal(writes[0]!.events.length, 2);
});

test('a quiet write ticks the order clock but leaves this device\'s last write alone', async () => {
  const { core, clock } = await openedRecord();
  await createHabit(core, walk);
  const before = core.session!.lastWriteMs;
  clock.advance(1000);
  assert.equal(await writeUsage(core, [{ type: 'opened' }]), true);
  const event = (await log(core)).at(-1)!;
  assert.equal(event.kind, 'event');
  assert.equal(event.v, 2);
  assert.deepEqual(core.session!.hlc, hlcOf(event));
  assert.equal(core.session!.lastWriteMs, before);
});

test('a write puts the clock and the registers it changed in its own transaction, or nothing at all', async () => {
  const { core, db } = await openedRecord();
  const hlc = await storedHlc(db);
  const registers = await db.registers.count();
  const lines = await db.changes.count();
  // a refusal inside the transaction stores nothing: no line, no clock, no register
  const refused = await core.write({
    tables: ['habits'],
    async prepare(s, stamp) {
      return { puts: [{ table: 'settings', row: await storedRow(s.cipher, 'settings', settingToParts('wakePlan', 400), stamp) }], check: () => ({ kind: 'Sealed' } as const), apply: () => {}, value: undefined };
    },
  });
  assert.equal(refused.kind, 'Sealed');
  assert.deepEqual(await storedHlc(db), hlc);
  assert.equal(await db.registers.count(), registers);
  assert.equal(await db.changes.count(), lines);
  assert.deepEqual(core.session?.hlc, hlc, 'a refused write moves no clock');
});

test('the same row put twice in one write: the second line names the first, never itself', async () => {
  const { core } = await openedRecord();
  const result = await core.write({
    tables: ['settings'],
    async prepare(s, stamp) {
      return {
        puts: [
          { table: 'settings', row: await storedRow(s.cipher, 'settings', settingToParts('wakePlan', 400), stamp) },
          { table: 'settings', row: await storedRow(s.cipher, 'settings', settingToParts('wakePlan', 410), stamp) },
        ],
        apply: () => {}, value: undefined,
      };
    },
  });
  assert.equal(result.kind, 'Saved');
  const ref = (await log(core)).filter(l => l.kind === 'update');
  assert.equal(ref.length, 2);
  const [one, two] = ref;
  assert.deepEqual(two?.base?.value, [[one!.hlc![0], one!.hlc![1], one!.device]]);
  assert.ok(compareHlc(hlcOf(one!), hlcOf(two!)) < 0);
  await registersMatchLog(core);
});

test('the registers after every write equal a fold of the log, and show what the rows hold', async () => {
  const { core, clock } = await filledRecord();
  clock.advance(60_000);
  await planDay(core, { date: '2026-01-08', plans: [{ habitId: 'h-walk', reason: 'unwell' }] });
  await planDay(core, { date: '2026-01-08', restDay: true });
  await saveDayWords(core, { date: '2026-01-06', intent: 'CANARY-TEST intent', remark: 'CANARY-TEST remark' });
  await saveDayWords(core, { date: '2026-01-06', intent: 'CANARY-TEST intent two' });
  await closeDay(core, { date: '2026-01-05' });
  await reopenDay(core, { date: '2026-01-05' });
  await editHabit(core, { id: 'h-walk', name: 'CANARY-TEST walk far' });
  await logObservation(core, { habitId: 'h-walk', date: '2026-01-06', value: 'did' });   // a new life after the clear
  await saveEntry(core, { id: 'e-two', body: 'CANARY-TEST page two' });
  await trashEntry(core, { id: 'e-two' });
  await saveNotYet(core, { id: 'n-two', text: 'CANARY-TEST soon', why: 'CANARY-TEST why' });
  await saveCue(core, { id: 'c-two', habitId: 'h-walk', kind: 'cue', text: 'CANARY-TEST cue', times: { at: [600] }, enabled: true, private: true });
  await saveCue(core, { id: 'c-two', habitId: 'h-walk', kind: 'cue', text: 'CANARY-TEST cue', times: { at: [600] }, enabled: true, private: false });
  await deleteCue(core, { id: 'c-two' });
  const refs = await registersMatchLog(core);
  assert.ok(refs.length >= 15, `${refs.length} refs`);
  // and what the registers show is what each live row holds (a tombstone's register says it is gone)
  for (const ref of refs) {
    const table = ref.slice(0, ref.indexOf('|')) as LockedTable;
    const halves = await openRegister(core.session!.cipher, (await core.db.registers.get(ref))!);
    const r = halves.r && shownRow(table, halves.r), w = halves.w && shownRow(table, halves.w);
    const stored = (await core.db.table(table).toArray() as Record<string, unknown>[]).find(x => `${table}|${Object.values(plainOf(table, x)).slice(0, table === 'observations' ? 2 : 1).join('|')}` === ref);
    assert.ok(stored, ref);
    const alive = (r ?? w)!.alive && (w === undefined || w.alive);
    assert.equal(alive, stored.deleted_at === undefined, `${ref} alive`);
    if (!alive) continue;
    assert.deepEqual(plainJson({ ...r?.fields, ...w?.fields }), plainJson(await storedValues(core, table, stored)), ref);
  }
});

test('a wipe leaves no words in the registers', async () => {
  const { core, clock } = await openedRecord();
  await saveEntry(core, { id: 'e-gone', body: 'CANARY-TEST page' });
  await saveCue(core, { id: 'c-gone', habitId: null, kind: 'checkin', text: 'CANARY-TEST private', times: { at: [600] }, enabled: true, private: true });
  await deleteCue(core, { id: 'c-gone' });
  await trashEntry(core, { id: 'e-gone' });
  clock.advance(8 * 86_400_000);
  await core.lock();
  await openSession(core, guarded(stubCipher()), guardedBackup(stubBackup()));   // the trash's sweep runs at unlock
  for (const ref of ['entries|e-gone', 'cues|c-gone']) {
    const halves = await openRegister(core.session!.cipher, (await core.db.registers.get(ref))!);
    assert.ok(!JSON.stringify(halves).includes('CANARY-TEST'), `${ref} kept words`);
    assert.equal(halves.r?.wiped, true, ref);
  }
  await registersMatchLog(core);
});

test('registers missing for a row (a record from before them) are worked out from its lines before the first edit', async () => {
  const { core } = await openedRecord();
  await createHabit(core, walk);
  await editHabit(core, { id: 'h-walk', name: 'CANARY-TEST walk two' });
  await core.db.registers.clear();
  await editHabit(core, { id: 'h-walk', name: 'CANARY-TEST walk three' });
  const edits = (await log(core)).filter(l => l.ref === 'habits|h-walk' && l.kind === 'update');
  assert.deepEqual(edits[1]?.base, { name: [[edits[0]!.hlc![0], edits[0]!.hlc![1], edits[0]!.device]] });
  assert.deepEqual(await registersMatchLog(core, ['habits|h-walk']), ['habits|h-walk']);
  assert.equal(await core.db.registers.count(), 1, 'only the row edited since gets its registers back');
});

test('property: any run of edits leaves registers equal to a fold of the log', async () => {
  await fc.assert(fc.asyncProperty(
    fc.array(fc.oneof(
      fc.record({ op: fc.constant('name' as const), n: fc.integer({ min: 0, max: 3 }) }),
      fc.record({ op: fc.constant('log' as const), day: fc.integer({ min: 5, max: 7 }), value: fc.constantFrom('did', 'partly', 'not') }),
      fc.record({ op: fc.constant('clear' as const), day: fc.integer({ min: 5, max: 7 }) }),
      fc.record({ op: fc.constant('plan' as const), day: fc.integer({ min: 8, max: 12 }) }),
      fc.record({ op: fc.constant('unplan' as const), day: fc.integer({ min: 8, max: 12 }) }),
      fc.record({ op: fc.constant('rest' as const), day: fc.integer({ min: 8, max: 12 }), on: fc.boolean() }),
      fc.record({ op: fc.constant('cue' as const), priv: fc.boolean(), n: fc.integer({ min: 0, max: 2 }) }),
    ), { minLength: 1, maxLength: 8 }),
    async ops => {
      const { core, clock } = await openedRecord('2026-01-07T09:00:00Z');
      await createHabit(core, walk);
      for (const o of ops) {
        clock.advance(1000);
        const date = (d: number) => `2026-01-${String(d).padStart(2, '0')}`;
        if (o.op === 'name') await editHabit(core, { id: 'h-walk', name: `CANARY-TEST walk ${o.n}` });
        else if (o.op === 'log') await logObservation(core, { habitId: 'h-walk', date: date(o.day), value: o.value });
        else if (o.op === 'clear') await clearObservation(core, { habitId: 'h-walk', date: date(o.day) });
        else if (o.op === 'plan') await planDay(core, { date: date(o.day), plans: [{ habitId: 'h-walk', reason: 'unwell' }] });
        else if (o.op === 'unplan') await planDay(core, { date: date(o.day), unplan: ['h-walk'] });
        else if (o.op === 'rest') await planDay(core, { date: date(o.day), restDay: o.on });
        else await saveCue(core, { id: 'c-p', habitId: 'h-walk', kind: 'cue', text: `CANARY-TEST cue ${o.n}`, times: { at: [600] }, enabled: true, private: o.priv });
      }
      await registersMatchLog(core);
    },
  ), { numRuns: 25 });
});

/** A line row as stored, for the type checker only. */
export type { ChangeRow };
