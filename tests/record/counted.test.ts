import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { createHabit, editHabit, type NewHabit } from '../../src/record/ops/habits.ts';
import { clearObservation, logObservation, planDay } from '../../src/record/ops/observations.ts';
import { closeDay, reopenDay } from '../../src/record/ops/days.ts';
import { openSession } from '../../src/record/ops/session.ts';
import { restMarks } from '../../src/record/mapping.ts';
import { rulesInput } from '../../src/record/read.ts';
import { countWrites, planKeepsRun, reopenCounts, restDayCounts } from '../../src/record/counted.ts';
import type { ChangeLine, StoredLine } from '../../src/record/changes.ts';
import type { Model } from '../../src/record/model.ts';
import { isAsked } from '../../src/rules/state.ts';
import { countedDays } from '../../src/rules/counted.ts';
import type { RecordCore } from '../../src/record/core.ts';
import { openedRecord } from './helpers.ts';
import { stubCipher } from './stubCipher.ts';
import { stubBackup } from './stubBackup.ts';
import { guarded, guardedBackup } from './txGuard.ts';

// Counted days are worked out from the log (D-40 rev3) and must show exactly what one device stored when each mark
// was saved: the single-device equality. Invented habits and dates only.

const habit = (over: Partial<NewHabit> = {}): NewHabit => ({
  id: 'h-walk', name: 'CANARY-TEST walk', kind: 'tri', days: [0, 1, 2, 3, 4, 5, 6], asked: 'evening', target: {}, tier: 'log', startedOn: '2026-01-01', ...over,
});

/** The rule as one device stored it, before D-40 rev3: the stored `keeps_run` and the rest days marked in advance. */
function storedMarks(model: Model): string[] {
  const days = new Set<string>();
  for (const d of model.days.values()) if (d.restDay && d.restInAdvance === true) days.add(d.date);
  for (const o of model.observations.values()) {
    if (o.planned === undefined || o.keepsRun !== true) continue;
    const h = model.habits.get(o.habitId);
    if (h && isAsked(h, o.date)) days.add(o.date);
  }
  return [...days].sort();
}

/** Asserts that what is worked out from the log is what was stored: every plan, every rest day, the month's count and the runs' input. */
function assertSameAsStored(model: Model, where: string): void {
  assert.deepEqual(restMarks(model), storedMarks(model), `${where}: counted days`);
  for (const o of model.observations.values()) {
    if (o.planned !== undefined && o.value === undefined) assert.equal(planKeepsRun(model, o), o.keepsRun === true, `${where}: ${o.habitId}|${o.date}`);
  }
  for (const d of model.days.values()) if (d.restDay && d.restInAdvance === true) assert.equal(restDayCounts(model, d), true, `${where}: rest ${d.date}`);
  const index = rulesInput(model).index;
  for (const o of model.observations.values()) {
    if (o.planned !== undefined && o.value === undefined) assert.equal(index.get(`${o.habitId}|${o.date}`)?.keepsRun === true, o.keepsRun === true, `${where}: runs read ${o.habitId}|${o.date}`);
  }
}

async function reopen(core: RecordCore): Promise<Model> {
  await core.lock();
  await openSession(core, guarded(stubCipher()), guardedBackup(stubBackup()));
  return core.session!.model;
}

test('the one-device counterexample (10th, 20th, 25th, 28th): what is worked out is what was stored, live and after unlocking', async () => {
  const { core } = await openedRecord();
  await createHabit(core, habit());
  await planDay(core, { date: '2026-01-10', restDay: true });
  await planDay(core, { date: '2026-01-20', restDay: true });
  await planDay(core, { date: '2026-01-25', plans: [{ habitId: 'h-walk', reason: 'chose' }] });
  await planDay(core, { date: '2026-01-20', restDay: false });
  assert.equal((await planDay(core, { date: '2026-01-28', restDay: true })).kind, 'Saved');
  const model = core.session!.model;
  assert.deepEqual(restMarks(model), ['2026-01-10', '2026-01-28']);
  assert.equal(planKeepsRun(model, model.observations.get('h-walk|2026-01-25')!), false);
  assertSameAsStored(model, 'live');
  const again = await reopen(core);
  assert.deepEqual(restMarks(again), ['2026-01-10', '2026-01-28']);
  assertSameAsStored(again, 'after unlock');
});

type Op =
  | { readonly op: 'plan' | 'unplan' | 'clear'; readonly habit: string; readonly date: string }
  | { readonly op: 'swap'; readonly habit: string; readonly other: string; readonly date: string }
  | { readonly op: 'rest' | 'unrest'; readonly date: string }
  | { readonly op: 'days'; readonly habit: string; readonly days: readonly (0 | 1 | 2 | 3 | 4 | 5 | 6)[] }
  | { readonly op: 'log'; readonly habit: string }
  | { readonly op: 'next' };

const HABITS = ['h-walk', 'h-read', 'h-stretch'];
// Wednesdays, Saturdays and Sundays, mostly in one month, so marks compete for the two and schedule edits move them
const DATES = ['2026-01-07', '2026-01-10', '2026-01-11', '2026-01-14', '2026-01-18', '2026-01-25', '2026-01-28', '2026-02-01'];
const weekdays = fc.constantFrom<(0 | 1 | 2 | 3 | 4 | 5 | 6)[]>([0, 1, 2, 3, 4, 5, 6], [0, 1, 3, 4, 5, 6], [0, 1, 2, 3, 4, 5], [0, 1, 2, 3, 4, 6], [0, 1, 3, 4]);
const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 6, arbitrary: fc.record({ op: fc.constantFrom('plan' as const, 'unplan' as const, 'clear' as const), habit: fc.constantFrom(...HABITS), date: fc.constantFrom(...DATES) }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant('swap' as const), habit: fc.constantFrom(...HABITS), other: fc.constantFrom(...HABITS), date: fc.constantFrom(...DATES) }) },
  { weight: 5, arbitrary: fc.record({ op: fc.constantFrom('rest' as const, 'unrest' as const), date: fc.constantFrom(...DATES) }) },
  { weight: 3, arbitrary: fc.record({ op: fc.constant('days' as const), habit: fc.constantFrom(...HABITS), days: weekdays }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('log' as const), habit: fc.constantFrom(...HABITS) }) },
  { weight: 1, arbitrary: fc.constant({ op: 'next' as const }) },
);

async function run(core: RecordCore, clock: { advance: (ms: number) => void; now: () => number }, o: Op): Promise<void> {
  switch (o.op) {
    case 'plan': await planDay(core, { date: o.date, plans: [{ habitId: o.habit, reason: 'chose' }] }); break;
    case 'unplan': await planDay(core, { date: o.date, unplan: [o.habit] }); break;
    case 'clear': await clearObservation(core, { habitId: o.habit, date: o.date }); break;
    case 'swap': if (o.habit !== o.other) await planDay(core, { date: o.date, plans: [{ habitId: o.habit, reason: 'meeting' }], unplan: [o.other] }); break;
    case 'rest': await planDay(core, { date: o.date, restDay: true }); break;
    case 'unrest': await planDay(core, { date: o.date, restDay: false }); break;
    case 'days': await editHabit(core, { id: o.habit, days: [...o.days] }); break;
    case 'log': {
      const today = new Date(clock.now() - 4 * 3_600_000).toISOString().slice(0, 10);
      await logObservation(core, { habitId: o.habit, date: today, value: 'did' });
      break;
    }
    case 'next': clock.advance(86_400_000); break;
  }
}

test('single device: over generated sequences of plans, take-backs, clears, rest days, schedule edits and days passing, counted days are what was stored', async () => {
  await fc.assert(fc.asyncProperty(fc.array(opArb, { minLength: 1, maxLength: 24 }), async ops => {
    const { core, clock } = await openedRecord();
    for (const id of HABITS) await createHabit(core, habit({ id, name: `CANARY-TEST ${id}` }));
    for (const [i, o] of ops.entries()) {
      await run(core, clock, o);
      assertSameAsStored(core.session!.model, `after op ${i}`);
    }
    const live = restMarks(core.session!.model);
    const again = await reopen(core);
    assertSameAsStored(again, 'after unlock');
    assert.deepEqual(restMarks(again), live);
  }), { numRuns: 80 });
});

test('review 2 through the record: a plan whose weekday leaves frees its day, the slot goes to the next mark, and its weekday coming back makes three', async () => {
  const { core } = await openedRecord();
  await createHabit(core, habit());
  await planDay(core, { date: '2026-01-07', plans: [{ habitId: 'h-walk', reason: 'meeting' }] });   // a Wednesday
  await editHabit(core, { id: 'h-walk', days: [0, 1, 3, 4, 5, 6] });
  assert.equal((await planDay(core, { date: '2026-01-10', restDay: true })).kind, 'Saved');
  assert.equal((await planDay(core, { date: '2026-01-11', restDay: true })).kind, 'Saved');            // the freed slot
  assertSameAsStored(core.session!.model, 'live');
  await editHabit(core, { id: 'h-walk', days: [0, 1, 2, 3, 4, 5, 6] });
  assert.deepEqual(restMarks(core.session!.model), ['2026-01-07', '2026-01-10', '2026-01-11']);   // as one device has always shown it
  assertSameAsStored(core.session!.model, 'weekday back');
  assertSameAsStored(await reopen(core), 'after unlock');
});

test('a plan left uncarried on a day that counts again is carried by the next plan for that day, not by a clear', async () => {
  const { core } = await openedRecord();
  await createHabit(core, habit());
  await createHabit(core, habit({ id: 'h-read', name: 'CANARY-TEST read' }));
  await createHabit(core, habit({ id: 'h-stretch', name: 'CANARY-TEST stretch' }));
  await planDay(core, { date: '2026-01-25', plans: [{ habitId: 'h-walk', reason: 'meeting' }] });    // a Sunday: counts
  await editHabit(core, { id: 'h-walk', days: [0, 1, 2, 3, 4, 5] });                                  // its Sundays leave
  await planDay(core, { date: '2026-01-10', restDay: true });
  await planDay(core, { date: '2026-01-12', restDay: true });
  await planDay(core, { date: '2026-01-25', plans: [{ habitId: 'h-read', reason: 'chose' }, { habitId: 'h-stretch', reason: 'chose' }] });
  await editHabit(core, { id: 'h-walk', days: [0, 1, 2, 3, 4, 5, 6] });                               // they come back
  const model = core.session!.model;
  assert.equal(model.observations.get('h-read|2026-01-25')?.keepsRun, false);
  assertSameAsStored(model, 'before');
  await clearObservation(core, { habitId: 'h-stretch', date: '2026-01-25' });                       // a clear carries nothing
  assert.equal(model.observations.get('h-read|2026-01-25')?.keepsRun, false);
  assertSameAsStored(model, 'after a clear');
  await planDay(core, { date: '2026-01-25', plans: [{ habitId: 'h-read', reason: 'unwell' }] });     // a re-save runs the day rule
  assert.equal(model.observations.get('h-read|2026-01-25')?.keepsRun, true);
  assertSameAsStored(model, 'after a re-save');
  assertSameAsStored(await reopen(core), 'after unlock');
});

test('the log read at unlock gives the same counted days as the live log', async () => {
  const { core } = await openedRecord();
  await createHabit(core, habit());
  await planDay(core, { date: '2026-01-10', restDay: true, plans: [{ habitId: 'h-walk', reason: 'chose' }] });
  await planDay(core, { date: '2026-01-12', plans: [{ habitId: 'h-walk', reason: 'meeting' }] });
  const live = [...countedDays(countWrites(core.session!.model.countLog ?? []))].sort();
  const model = await reopen(core);
  assert.deepEqual([...countedDays(countWrites(model.countLog ?? []))].sort(), live);
  assert.deepEqual(live, ['2026-01-10', '2026-01-12']);
});

test('lines become count events: a plan, a carry, a take-back by a value, a rest day and its take-back, a habit\'s days', () => {
  let n = 0;
  const at = (t: number, device = 'phone') => ({ v: 1 as const, changed_at: t, device, id: `line-${++n}` });
  const lines: StoredLine[] = [
    { ...at(1), kind: 'create', ref: 'habits|h-walk', table: 'habits', field_changes: { periods: { new: [{ from: '2026-01-01' }] }, schedule: { new: [{ from: '2026-01-01', days: [0, 1, 2, 3, 4, 5, 6], asked: 'evening' }] }, order: { new: 0 } } },
    { ...at(2), kind: 'create', ref: 'observations|h-walk|2026-01-12', table: 'observations', field_changes: { planned: { new: 'chose' }, in_advance: { new: true }, keeps_run: { new: false } } },
    { ...at(3), kind: 'update', ref: 'observations|h-walk|2026-01-12', table: 'observations', field_changes: { keeps_run: { old: false, new: true } } },
    { ...at(3), kind: 'create', ref: 'days|2026-01-12', table: 'days', field_changes: { rest_day: { new: true }, rest_in_advance: { new: true }, reopened_count: { new: 0 } } },
    { ...at(4), kind: 'update', ref: 'observations|h-walk|2026-01-12', table: 'observations', field_changes: { planned: { old: 'chose' }, value: { new: 'did' } } },
    { ...at(5), kind: 'update', ref: 'days|2026-01-12', table: 'days', field_changes: { rest_day: { old: true, new: false }, rest_in_advance: { old: true } } },
    { ...at(6), kind: 'update', ref: 'habits|h-walk', table: 'habits', field_changes: { name: { old: 'a', new: 'b' } } },
  ];
  assert.deepEqual(countWrites(lines).map(w => [w.at[0], w.events.map(e => e.kind)]), [
    [1, ['habit']], [2, ['plan']], [3, ['carried', 'rest']], [4, ['unplan']], [5, ['unrest']],
  ]);
});

test('reopen count: worked out equals stored on one device, after unlocking too', async () => {
  const { core } = await openedRecord();
  await closeDay(core, { date: '2026-01-05' });
  await reopenDay(core, { date: '2026-01-05' });
  await closeDay(core, { date: '2026-01-05' });
  await reopenDay(core, { date: '2026-01-05' });
  assert.equal(core.session!.model.days.get('2026-01-05')?.reopenedCount, 2);
  const model = await reopen(core);
  assert.equal(model.days.get('2026-01-05')?.reopenedCount, 2);
});

test('reopen count: two devices that each reopened the day once make 2, whatever order the lines come in', () => {
  const line = (device: string, t: number): ChangeLine => ({
    v: 1, kind: 'update', ref: 'days|2026-01-05', table: 'days', changed_at: t, device, field_changes: { closed_at: { old: 5 }, reopened_count: { old: 0, new: 1 } },
  });
  const create: ChangeLine = { v: 1, kind: 'create', ref: 'days|2026-01-05', table: 'days', changed_at: 1, device: 'phone', field_changes: { closed_at: { new: 5 }, reopened_count: { new: 0 } } };
  assert.equal(reopenCounts([create, line('phone', 10), line('tablet', 9)]).get('2026-01-05'), 2);
  assert.equal(reopenCounts([line('tablet', 9), create, line('phone', 10)]).get('2026-01-05'), 2);
  // a baseline line brings the count stored before the log
  const baseline: ChangeLine = { v: 1, kind: 'baseline', ref: 'days|2026-01-05', table: 'days', changed_at: 1, device: 'phone', field_changes: { reopened_count: { new: 3 } } };
  assert.equal(reopenCounts([baseline, line('phone', 10)]).get('2026-01-05'), 4);
});

test('reopen count: a baseline written after reopenings it saw holds them, so they are not counted twice', () => {
  const raise = (device: string, at: { t: number } | { hlc: [number, number] }): ChangeLine => ({
    ...('t' in at ? { v: 1 as const, changed_at: at.t } : { v: 2 as const, changed_at: at.hlc[0], hlc: at.hlc }),
    kind: 'update', ref: 'days|2026-01-05', table: 'days', device, field_changes: { closed_at: { old: 5 }, reopened_count: { old: 0, new: 1 } },
  });
  // an old writer reopened the day twice; a new writer's baseline, written after both, holds the 2; then one more reopening
  const old = [raise('old', { t: 10 }), raise('old', { t: 20 })];
  const baseline: ChangeLine = {
    v: 2, kind: 'baseline', ref: 'days|2026-01-05', table: 'days', changed_at: 30, hlc: [30, 0], device: 'new',
    field_changes: { reopened_count: { new: 2 } },
  };
  const later = raise('new', { hlc: [40, 0] });
  assert.equal(reopenCounts([...old, baseline]).get('2026-01-05'), 2, 'the device holding every line');
  assert.equal(reopenCounts([baseline]).get('2026-01-05'), 2, 'a device holding only the baseline');
  assert.equal(reopenCounts([later, baseline, ...old]).get('2026-01-05'), 3, 'whatever order the lines come in');
  assert.equal(reopenCounts([baseline, later]).get('2026-01-05'), 3);
});
