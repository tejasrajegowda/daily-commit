// Counted days after a merge (design §5.3, D-40 rev3, RF1): which days use the month's two is replayed from the log,
// and a mark exists in the replay exactly while the merged record shows it. Tested through `apply` with real lines
// from two devices, every delivery order, against what the opened model shows (review R1 M1, M2, M3, M9).
// Invented habits and dates only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { RecordCore } from '../../src/record/core.ts';
import type { ApplyOptions } from '../../src/record/apply.ts';
import type { ChangeRow } from '../../src/record/rows.ts';
import type { Model } from '../../src/record/model.ts';
import { restMarks } from '../../src/record/mapping.ts';
import { planKeepsRun, restDayCounts } from '../../src/record/counted.ts';
import { createHabit, type NewHabit } from '../../src/record/ops/habits.ts';
import { logObservation, planDay } from '../../src/record/ops/observations.ts';
import { openSession } from '../../src/record/ops/session.ts';
import { openedRecord } from './helpers.ts';
import { stubCipher } from './stubCipher.ts';
import { stubBackup } from './stubBackup.ts';
import { guarded, guardedBackup } from './txGuard.ts';

const walk: NewHabit = {
  id: 'h-walk', name: 'CANARY-TEST walk', kind: 'tri', days: [0, 1, 2, 3, 4, 5, 6], asked: 'evening', target: {}, tier: 'log', startedOn: '2026-01-01',
};
type Device = Awaited<ReturnType<typeof openedRecord>>;
const trusting: ApplyOptions = { originOf: () => ({ wordsOn: true }), expect: { kind: 'relay' }, originDevice: 'dev-origin' };

async function mustSave(pending: Promise<{ readonly kind: string }>, what: string): Promise<void> {
  const r = await pending;
  if (r.kind !== 'Saved') throw new Error(`${what}: ${r.kind}`);
}

async function lastSeq(core: RecordCore): Promise<number> {
  return (await core.db.changes.orderBy('seq').last())?.seq ?? 0;
}

/** A device's own lines stored after `after`, as they travel. */
async function ownAfter(d: Device, after = 0): Promise<ChangeRow[]> {
  const rows = (await d.core.db.changes.toArray()).filter(r => (r.seq ?? 0) > after).sort((x, y) => (x.seq ?? 0) - (y.seq ?? 0));
  return rows.map(({ seq: _seq, ...row }) => row);
}

async function give(to: Device, rows: readonly ChangeRow[]): Promise<void> {
  const r = await to.core.apply(rows, trusting);
  if (r.kind !== 'Saved' || r.value.kind !== 'applied' || r.value.refused > 0) throw new Error(`apply: ${JSON.stringify(r)}`);
}

/** What a device shows about the count: the counted days, and for each rest day and plan whether it counts. */
function shown(model: Model) {
  return {
    counted: restMarks(model),
    rests: [...model.days.values()].filter(d => d.restDay).map(d => [d.date, restDayCounts(model, d)] as const).sort(),
    plans: [...model.observations.values()].filter(o => o.planned !== undefined && o.value === undefined).map(o => [`${o.habitId}|${o.date}`, planKeepsRun(model, o)] as const).sort(),
  };
}

/** At most the month's two counted days in every month. */
function assertAtMostTwo(model: Model, where: string): void {
  const byMonth = new Map<string, number>();
  for (const d of restMarks(model)) byMonth.set(d.slice(0, 7), (byMonth.get(d.slice(0, 7)) ?? 0) + 1);
  for (const [month, n] of byMonth) assert.ok(n <= 2, `${where}: ${month} has ${n}`);
}

/** Every plan a model shows is known to the replay: its answer never comes from the stored `keeps_run` (R1 F9). */
function assertReplayKnowsEveryPlan(model: Model, where: string): void {
  const flipped: Model = { ...model, observations: new Map([...model.observations].map(([k, o]) => [k, { ...o, keepsRun: o.keepsRun !== true }])) };
  for (const [k, o] of model.observations) {
    if (o.planned === undefined || o.value !== undefined) continue;
    assert.equal(planKeepsRun(flipped, flipped.observations.get(k)!), planKeepsRun(model, o), `${where}: ${k} is worked out, not read as stored`);
  }
}

async function reopened(d: Device): Promise<Model> {
  await d.core.lock();
  await openSession(d.core, guarded(stubCipher()), guardedBackup(stubBackup()));
  return d.core.session!.model;
}

/** Every receiver gets the same lines in another order; each shows the same, before and after unlocking. */
async function sameEverywhere(batches: readonly (readonly ChangeRow[])[], want: ReturnType<typeof shown>): Promise<void> {
  const orders = [batches, [...batches].reverse()];
  for (const [i, order] of orders.entries()) {
    const r = await openedRecord();
    for (const b of order) await give(r, b);
    assert.deepEqual(shown(r.core.session!.model), want, `receiver ${i}`);
    assertAtMostTwo(r.core.session!.model, `receiver ${i}`);
    assertReplayKnowsEveryPlan(r.core.session!.model, `receiver ${i}`);
    assert.deepEqual(shown(await reopened(r)), want, `receiver ${i} after unlock`);
  }
}

test('M2: a plan replaced by a concurrent log on another device spends none of the month\'s two', async () => {
  const tablet = await openedRecord();                                      // 5 Jan
  await mustSave(createHabit(tablet.core, walk), 'habit');
  const habit = await ownAfter(tablet);
  const phone = await openedRecord('2026-01-10T09:00:00Z');                // offline since: never sees the plan
  await give(phone, habit);
  const tMark = await lastSeq(tablet.core);
  await mustSave(planDay(tablet.core, { date: '2026-01-10', plans: [{ habitId: 'h-walk', reason: 'chose' }] }), 'plan in advance');
  const plan = await ownAfter(tablet, tMark);
  const pMark = await lastSeq(phone.core);
  await mustSave(logObservation(phone.core, { habitId: 'h-walk', date: '2026-01-10', value: 'did' }), 'log');
  phone.clock.advance(60_000);
  await mustSave(planDay(phone.core, { date: '2026-01-15', restDay: true }), 'rest 15');
  phone.clock.advance(60_000);
  await mustSave(planDay(phone.core, { date: '2026-01-20', restDay: true }), 'rest 20');
  const phoneLines = await ownAfter(phone, pMark);
  // both devices after the exchange
  await give(tablet, phoneLines);
  await give(phone, plan);
  for (const d of [tablet, phone]) {
    const m = d.core.session!.model;
    assert.equal(m.observations.get('h-walk|2026-01-10')?.value, 'did', 'the log shows (B-2)');
    assert.deepEqual(restMarks(m), ['2026-01-15', '2026-01-20'], 'both rest days count: the beaten plan holds no slot');
  }
  await sameEverywhere([habit, plan, phoneLines], shown(phone.core.session!.model));
});

test('M1: a take-back of a far-ahead device\'s mark is replayed after it, so the slot it frees is free (RF1)', async () => {
  const ahead = await openedRecord('2026-01-25T09:00:00Z');                // twenty days ahead
  const here = await openedRecord();                                        // 5 Jan
  await mustSave(planDay(ahead.core, { date: '2026-02-10', restDay: true }), 'rest 10 Feb');
  ahead.clock.advance(60_000);
  await mustSave(planDay(ahead.core, { date: '2026-02-20', restDay: true }), 'rest 20 Feb');
  const aheadLines = await ownAfter(ahead);
  await give(here, aheadLines);
  assert.deepEqual(restMarks(here.core.session!.model), ['2026-02-10', '2026-02-20']);
  const from = await lastSeq(here.core);
  here.clock.advance(60_000);
  await mustSave(planDay(here.core, { date: '2026-02-10', restDay: false }), 'take back 10 Feb');
  assert.deepEqual(restMarks(here.core.session!.model), ['2026-02-20'], 'the take-back frees its slot at once');
  here.clock.advance(60_000);
  await mustSave(planDay(here.core, { date: '2026-02-25', restDay: true }), 'rest 25 Feb: one is left');
  assert.deepEqual(restMarks(here.core.session!.model), ['2026-02-20', '2026-02-25']);
  const hereLines = await ownAfter(here, from);
  await give(ahead, hereLines);
  assert.deepEqual(shown(ahead.core.session!.model), shown(here.core.session!.model));
  await sameEverywhere([aheadLines, hereLines], shown(here.core.session!.model));
});

test('M3: a carry made without seeing a take-back does not bring the plan back, and nothing counts for free', async () => {
  const phone = await openedRecord();
  await mustSave(createHabit(phone.core, walk), 'habit');
  await mustSave(planDay(phone.core, { date: '2026-01-07', restDay: true }), 'rest 7');
  await mustSave(planDay(phone.core, { date: '2026-01-08', restDay: true }), 'rest 8');
  await mustSave(planDay(phone.core, { date: '2026-01-10', plans: [{ habitId: 'h-walk', reason: 'chose' }] }), 'plan 10: none left');
  await mustSave(planDay(phone.core, { date: '2026-01-08', restDay: false }), 'take back 8: no promotion');
  assert.equal(planKeepsRun(phone.core.session!.model, phone.core.session!.model.observations.get('h-walk|2026-01-10')!), false);
  const shared = await ownAfter(phone);
  const tablet = await openedRecord();
  await give(tablet, shared);
  // offline, at the same time: the phone takes the plan back; the tablet marks its day a rest day, which carries it
  const pFrom = await lastSeq(phone.core), tFrom = await lastSeq(tablet.core);
  phone.clock.advance(60_000);
  await mustSave(planDay(phone.core, { date: '2026-01-10', unplan: ['h-walk'] }), 'take the plan back');
  tablet.clock.advance(120_000);
  await mustSave(planDay(tablet.core, { date: '2026-01-10', restDay: true }), 'rest 10 carries the plan');
  assert.equal(tablet.core.session!.model.observations.get('h-walk|2026-01-10')?.keepsRun, true, 'the tablet carried it');
  const pLines = await ownAfter(phone, pFrom), tLines = await ownAfter(tablet, tFrom);
  await give(phone, tLines);
  await give(tablet, pLines);
  for (const d of [phone, tablet]) {
    const m = d.core.session!.model;
    assert.equal(m.observations.has('h-walk|2026-01-10'), false, 'the plan taken back stays gone');
    assert.deepEqual(restMarks(m), ['2026-01-07', '2026-01-10']);
  }
  await sameEverywhere([shared, pLines, tLines], shown(phone.core.session!.model));
});

test('M9: plans made offline on two devices: the two made first count everywhere, and the third reads as made, never as its device stored it', async () => {
  const phone = await openedRecord();
  await mustSave(createHabit(phone.core, walk), 'habit');
  const habit = await ownAfter(phone);
  const tablet = await openedRecord();
  await give(tablet, habit);
  const pFrom = await lastSeq(phone.core), tFrom = await lastSeq(tablet.core);
  await mustSave(planDay(phone.core, { date: '2026-01-12', plans: [{ habitId: 'h-walk', reason: 'chose' }] }), 'plan 12');
  await mustSave(planDay(phone.core, { date: '2026-01-14', plans: [{ habitId: 'h-walk', reason: 'meeting' }] }), 'plan 14');
  tablet.clock.advance(60_000);
  await mustSave(planDay(tablet.core, { date: '2026-01-16', plans: [{ habitId: 'h-walk', reason: 'travelling' }] }), 'plan 16');
  assert.equal(tablet.core.session!.model.observations.get('h-walk|2026-01-16')?.keepsRun, true, 'the tablet counted it when saved');
  const pLines = await ownAfter(phone, pFrom), tLines = await ownAfter(tablet, tFrom);
  await give(phone, tLines);
  await give(tablet, pLines);
  for (const d of [phone, tablet]) {
    const m = d.core.session!.model;
    assert.deepEqual(restMarks(m), ['2026-01-12', '2026-01-14']);
    assert.equal(planKeepsRun(m, m.observations.get('h-walk|2026-01-16')!), false);
    assertReplayKnowsEveryPlan(m, 'after the exchange');
  }
  assert.deepEqual(shown(tablet.core.session!.model), shown(phone.core.session!.model));
  await sameEverywhere([habit, pLines, tLines], shown(phone.core.session!.model));
});
