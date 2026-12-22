// Insights' numbers (src/rules/insights.ts): recorded facts into counts and series. All data here is invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fc from 'fast-check';
import {
  bookedByWeekday, booksAndKinds, buckets, byDevice, byWeekday, cells, commitmentFigures, commitmentMonth, eventsWithNote, hoursBooked, lastEndedDay,
  lastSealedDay, lengthOf, longerAverage, longestEntries, longestWritingRun, monthFacts, offered, opens, ownByTitle, sentence, series, shapeOfMonths, sittingSeries,
  tagCounts, together, weeklyLine, whenIWrite, whenTicked, writingDays, writingFigures,
  type DayFact, type Fact, type InsightsInput, type Sitting, type WritingEntry, type WritingInput,
} from '../../src/rules/insights.ts';
import { INSIGHTS, SENTENCE_FORMS, type SentenceForm } from '../../src/rules/insightsData.ts';
import { monthsField, trend } from '../../src/look-back/lookView.ts';
import type { DayRecord, HabitRecord } from '../../src/record/model.ts';
import type { RulesInput } from '../../src/record/read.ts';
import { uuidv7 } from '../../src/record/ids.ts';
import { listRows, type Entry } from '../../src/rules/diary.ts';
import { indexObservations } from '../../src/rules/state.ts';
import { doneAndAsked, habitNumbers } from '../../src/rules/stats.ts';
import { goesWellTogether } from '../../src/rules/patterns.ts';
import { heatLevel } from '../../src/rules/heat.ts';
import { addDays, datesFrom } from '../../src/rules/dates.ts';
import type { LocalDate, Observation } from '../../src/rules/types.ts';
import type { BlockRow } from '../../src/rules/timetable.ts';
import { arbCell, arbTracked, habit, history, mood, read, reps, rise, scheduled, START, tri, walk, WEEKDAYS } from './fixtures.ts';

// What the record already hands the rules is, as it is, part of what Insights takes; a stored day and a diary entry fit too.
const _fits: readonly [Pick<InsightsInput, 'habits' | 'index'>, DayFact, WritingEntry] = [{} as RulesInput, {} as DayRecord, {} as Entry];
void _fits;

const RUNS = { numRuns: 200 };
const TODAY = '2026-03-18';                                              // a Wednesday; START is Monday 5 January
const FLAGS = { writingInInsights: true, writingRunNow: false, pairingsInInsights: true };
type Over = Partial<Omit<InsightsInput, 'index'>> & { readonly seen?: readonly (Observation & { loggedAt?: number })[] };
function input({ seen = [], ...over }: Over = {}): InsightsInput {
  return { habits: [], index: indexObservations(seen), today: TODAY, start: START, tz: 'Europe/London', days: [], blocks: [], calDays: [], flags: FLAGS, ...over };
}
const words = (over: Partial<WritingInput> = {}): WritingInput =>
  ({ entries: [], oldPages: [], sessions: [], continued: [], tags: [], photos: [], diaryBook: 'diary', ...over });
const own = (key: string, date: LocalDate, start: number, end: number, more: Partial<BlockRow> = {}): BlockRow =>
  ({ key, localDate: date, start, end, kind: end > start ? 'stretch' : 'moment', title: key, ...more });
const day = (date: LocalDate, more: Partial<DayFact> = {}): DayFact => ({ date, restDay: false, ...more });
const google = (date: LocalDate, gN: number, gMin: number) => ({ date, gN, gMin });
const fact = (facts: readonly Fact[], noun: Fact['noun']) => facts.find(f => f.noun === noun);
const utc = (date: LocalDate, h: number, m = 0) => Date.parse(`${date}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00Z`);
const at = (n: number) => addDays(START, n);
const week = { from: START, to: at(6) };

// ---------------------------------------------------------------- days, buckets, opening

test('the last ended day is yesterday, and the last sealed day the day before that', () => {
  assert.equal(lastEndedDay('2026-03-01'), '2026-02-28');
  assert.equal(lastSealedDay('2026-03-01'), '2026-02-27');
});

test('a period is cut into days, weeks from Monday or months, and ends at the last day given', () => {
  assert.deepEqual(buckets({ from: '2026-01-07', to: '2026-01-13' }, 'week', '2026-01-12'),
    [{ from: '2026-01-07', to: '2026-01-11' }, { from: '2026-01-12', to: '2026-01-12' }]);
  assert.deepEqual(buckets({ from: '2026-01-30', to: '2026-02-02' }, 'month', '2026-12-31'),
    [{ from: '2026-01-30', to: '2026-01-31' }, { from: '2026-02-01', to: '2026-02-02' }]);
  assert.deepEqual(buckets({ from: '2026-01-07', to: '2026-01-08' }, 'day', '2026-12-31'),
    [{ from: '2026-01-07', to: '2026-01-07' }, { from: '2026-01-08', to: '2026-01-08' }]);
  assert.deepEqual(buckets({ from: '2026-01-07', to: '2026-01-09' }, 'day', '2026-01-06'), []);
});

test('a chart opens at its count of days; before that it says how many are left, never fewer than one', () => {
  for (const chart of INSIGHTS) {
    const n = chart.opensAfterDays;
    assert.deepEqual(opens(chart, n), { open: true }, chart.id);
    assert.deepEqual(opens(chart, n + 30), { open: true }, chart.id);
    if (n > 0) assert.deepEqual(opens(chart, n - 1), { open: false, daysLeft: 1 }, chart.id);
    if (n > 0) assert.deepEqual(opens(chart, 0), { open: false, daysLeft: n }, chart.id);
  }
});

test('without the words, or with the flag off on a full device, no writing chart and no K3 is offered', () => {
  const all = INSIGHTS.map(c => c.id);
  const none = all.filter(id => !id.startsWith('W') && id !== 'K3');
  const ids = (i: InsightsInput) => offered(i).map(c => c.id);
  assert.deepEqual(ids(input()), none);
  assert.deepEqual(ids(input({ writing: words(), flags: { ...FLAGS, writingInInsights: false } })), none);
  assert.deepEqual(ids(input({ writing: words() })), all);
});

test('Together is offered only with its flag', () => {
  const ids = offered(input({ writing: words(), flags: { ...FLAGS, pairingsInInsights: false } })).map(c => c.id);
  assert.deepEqual(ids, INSIGHTS.map(c => c.id).filter(id => id !== 'C13'));
});

// ---------------------------------------------------------------- one commitment as a series

const minutes = habit({ id: 'read', kind: 'min', target: { bar: 15 }, schedule: scheduled(WEEKDAYS) });
/** In the plan, asked and in Focus since before the first day of the record. */
const KEPT_EARLIER = habit({ id: 'read', kind: 'min', target: { bar: 15 }, periods: [{ from: '2025-12-01' }], schedule: scheduled(WEEKDAYS).map(s => ({ ...s, from: '2025-12-01' })), tierHistory: [{ tier: 'focus', from: '2025-12-01' }] });

test('a rest day, a planned day, a day not asked, a day outside the plan and a day with no answer are gaps, never 0', () => {
  const h = { ...minutes, periods: [{ from: START, until: '2026-01-09' }] };
  const seen = [
    { habitId: 'read', date: '2026-01-04', value: 10 },                  // before the record began
    { habitId: 'read', date: START, value: 20 },
    { habitId: 'read', date: '2026-01-06', planned: 'rest' as const, keepsRun: true },
    { habitId: 'read', date: '2026-01-07', planned: 'meeting' as const },
    { habitId: 'read', date: '2026-01-09', value: 30 },                  // left the plan that day
  ];
  assert.deepEqual(series(input({ habits: [h], seen }), 'habit:read', { from: '2026-01-04', to: '2026-01-10' }, 'day'),
    [undefined, 20, undefined, undefined, undefined, undefined, undefined]);
  const early = input({ habits: [KEPT_EARLIER], seen: [{ habitId: 'read', date: '2026-01-02', value: 20 }] });
  assert.deepEqual(series(early, 'habit:read', { from: '2026-01-02', to: START }, 'day'), [undefined, undefined, undefined, undefined], 'a day before the record began is a gap whatever is kept for it');
  assert.deepEqual(cells(early, 'read', { from: '2026-01-02', to: '2026-01-02' }), [{ date: '2026-01-02', mark: 'blank' }]);
});

test('a stored 0 stays 0, and a week with nothing recorded is a gap', () => {
  const inp = input({ habits: [minutes], seen: history('read', [{ value: 0 }, { value: 'not' }, { value: 25 }, { value: 10 }]) });
  assert.deepEqual(series(inp, 'habit:read', { from: START, to: at(3) }, 'day'), [0, undefined, 25, 10]);
  assert.deepEqual(series(inp, 'habit:read', { from: START, to: at(13) }, 'week'), [35, undefined]);
  assert.deepEqual(series(inp, 'habit:read', { from: START, to: '2026-02-10' }, 'month'), [35, undefined]);
  assert.deepEqual(series(input({ habits: [minutes], seen: history('read', [{ value: 0 }]) }), 'habit:read', week, 'week'), [0]);
});

test('a "not today" and a day never answered give the same numbers', () => {
  const answered = input({ habits: [walk], seen: history('walk', tri('dnpnd')) });
  const silent = input({ habits: [walk], seen: history('walk', tri('d.p.d')) });
  for (const what of ['habit:walk', 'partly:walk'] as const) assert.deepEqual(series(answered, what, week, 'day'), series(silent, what, week, 'day'));
  assert.deepEqual(cells(answered, 'walk', week), cells(silent, 'walk', week));
  assert.deepEqual(series(answered, 'habit:walk', week, 'day'), [1, undefined, undefined, undefined, 1, undefined, undefined]);
});

test('days done and days done in part are two series, never one', () => {
  const inp = input({ habits: [walk, minutes], seen: [...history('walk', tri('dpddp')), ...history('read', [{ value: 5 }])] });
  assert.deepEqual(series(inp, 'habit:walk', week, 'week'), [3]);
  assert.deepEqual(series(inp, 'partly:walk', week, 'week'), [2]);
  assert.deepEqual(series(inp, 'partly:read', week, 'week'), [undefined], 'minutes under the bar are minutes, not a partly');
  assert.deepEqual(series(inp, 'habit:read', week, 'week'), [5]);
});

test('no series, cell, bar or hour holds today or a day after it, whatever period is asked for', () => {
  const seen = [-1, 0, 1].map(n => ({ habitId: 'walk', date: addDays(TODAY, n), value: 'did' as const, loggedAt: utc(TODAY, 9) }));
  const blocks = [own('a', TODAY, 600, 660, { done: { state: 'did', loggedAt: utc(TODAY, 9) } })];
  const inp = input({ habits: [walk], seen, blocks, days: [day(TODAY, { lightsOut: 1380 })] });
  const period = { from: addDays(TODAY, -2), to: addDays(TODAY, 3) };
  assert.deepEqual(series(inp, 'habit:walk', period, 'day'), [undefined, 1]);
  assert.deepEqual(series(inp, 'habit:walk', period, 'week'), [1]);
  assert.deepEqual(series(inp, 'lightsOut', period, 'day'), [undefined, undefined]);
  assert.deepEqual(series(inp, 'plannedMinutes', period, 'day'), [undefined, undefined]);
  assert.deepEqual(cells(inp, 'walk', period).map(c => c.date), ['2026-03-16', '2026-03-17']);
  assert.equal(byWeekday(inp, 'walk', period).reduce((n, d) => n + d.asked, 0), 2);
  assert.equal(whenTicked(inp, period)[9], 1);
  assert.deepEqual(ownByTitle(inp, period), []);
  assert.equal(commitmentMonth(inp, '2026-03')[0]!.cells.at(-1)!.date, '2026-03-17');
  assert.equal(shapeOfMonths(inp, period)[0]!.days.at(-1)!.date, '2026-03-17');
});

test('a clock time is a value a day; a week of them has one figure only, the weekly line\'s', () => {
  const inp = input({ habits: [rise], seen: history('rise', [{ value: 400 }, { value: 460 }, { value: 410 }]), days: [day(START, { lightsOut: 1380 })] });
  assert.deepEqual(series(inp, 'habit:rise', { from: START, to: at(3) }, 'day'), [400, 460, 410, undefined]);
  for (const grain of ['week', 'month'] as const) {
    assert.deepEqual(series(inp, 'habit:rise', week, grain), []);
    assert.deepEqual(series(inp, 'lightsOut', week, grain), []);
  }
});

test('lights-out is a dot a day, past midnight on its own evening, and a day without one is a gap', () => {
  const inp = input({ days: [day(START, { lightsOut: 1380 }), day(at(2), { lightsOut: 1470 }), day(at(3))] });
  assert.deepEqual(series(inp, 'lightsOut', { from: START, to: at(3) }, 'day'), [1380, undefined, 1470, undefined]);
});

// ---------------------------------------------------------------- the weekly line and the longer average

test('the weekly line is the middle of each seven days from the first, once all seven have ended, from day 21', () => {
  const seen = history('rise', datesFrom(START, at(25)).map((_, i) => ({ value: 400 + i })));
  const line = (today: LocalDate) => weeklyLine(input({ habits: [rise], seen, today }), 'habit:rise');
  assert.deepEqual(line(at(19)), [], 'day 20: not open yet');
  assert.deepEqual(line(at(20)).map(p => p.value), [403, 410], 'day 21: the third week still has today in it');
  assert.deepEqual(line(at(21)), [{ date: at(3), value: 403 }, { date: at(10), value: 410 }, { date: at(17), value: 417 }]);
});

test('a week needs three times for its point; an even count takes the upper middle, as Look back does', () => {
  const cellsOf = (...weeks: (number | null)[][]) => weeks.flatMap(w => Array.from({ length: 7 }, (_, i) => (w[i] == null ? null : { value: w[i]! })));
  const seen = history('rise', cellsOf([400, 410], [400, 430, 420], [400, 440, 420, 410]));
  assert.deepEqual(weeklyLine(input({ habits: [rise], seen, today: at(21) }), 'habit:rise').map(p => p.value), [undefined, 420, 420]);
});

test('the weekly line is Look back\'s trend without the week that has not ended', () => {
  fc.assert(fc.property(fc.array(arbCell('time'), { minLength: 50, maxLength: 50 }), fc.integer({ min: 0, max: 60 }), (days, n) => {
    const inp = input({ habits: [rise], seen: history('rise', days), today: at(n) });
    const theirs = trend(inp as unknown as RulesInput, rise as HabitRecord, START, at(n)).line
      .filter(p => p.day - (p.day % 7) + 6 < n).map(p => ({ date: at(p.day), value: p.minute }));
    assert.deepEqual(weeklyLine(inp, 'habit:rise').filter(p => p.value !== undefined), theirs);
  }), RUNS);
});

test('lights-out has the same weekly line, and only a clock time has one', () => {
  const days = datesFrom(START, at(20)).map((d, i) => day(d, { lightsOut: 1380 + i }));
  assert.deepEqual(weeklyLine(input({ days, today: at(21) }), 'lightsOut').map(p => p.value), [1383, 1390, 1397]);
  assert.deepEqual(weeklyLine(input({ habits: [read], seen: history('read', datesFrom(START, at(20)).map(() => ({ value: 20 }))) }), 'habit:read'), []);
  assert.deepEqual(weeklyLine(input(), 'habit:gone'), []);
});

test('the longer average waits for eight weeks with a value, inside the weeks it looks at', () => {
  const eight = [2, 4, 6, 8, 10, 12, 14, 16];
  assert.equal(longerAverage(eight.slice(1), 12), undefined);
  assert.equal(longerAverage([...eight.slice(1), undefined], 12), undefined, 'a week with no point is not one of the eight');
  assert.equal(longerAverage(eight, 12), 9);
  assert.equal(longerAverage([100, undefined, ...eight], 8), 9, 'the last eight weeks');
  assert.equal(longerAverage([...eight, undefined, undefined, undefined, undefined, 100], 10), undefined, 'never an old record\'s few recent weeks');
  assert.equal(longerAverage(eight, 7), undefined);
});

// ---------------------------------------------------------------- lifetime figures

test('the lifetime figures are habitNumbers\' own, with the real today: a tick made today is already in the total', () => {
  const seen = [...history('walk', tri('ddd')), { habitId: 'walk', date: TODAY, value: 'did' as const }, { habitId: 'walk', date: addDays(TODAY, -1), value: 'did' as const }];
  assert.deepEqual(commitmentFigures(input({ habits: [walk], seen }), 'walk'), { did: 5, longestRun: 3, runNow: 2, focusSince: START });
  fc.assert(fc.property(arbTracked('h', 40), fc.integer({ min: 0, max: 45 }), (t, n) => {
    const focus = { ...t.habit, tierHistory: [{ tier: 'focus' as const, from: START }] };
    const inp = input({ habits: [focus], seen: history('h', t.cells), today: at(n) });
    const figures = commitmentFigures(inp, 'h');
    if (focus.kind === 'mood') { assert.equal(figures, undefined); return; }
    const theirs = habitNumbers(focus, inp.index, START, at(n));
    assert.deepEqual([figures!.did, figures!.longestRun, figures!.runNow ?? 0], [theirs.did, theirs.longestRun, theirs.currentRun]);
    assert.equal(figures!.minutes, focus.kind === 'min' ? theirs.minutes : undefined);
  }), RUNS);
});

test('today is never held against a run, and a run that has ended gives no "run now" at all, not a 0', () => {
  const run = commitmentFigures(input({ habits: [walk], seen: history('walk', tri('dd')), today: at(2) }), 'walk');
  assert.equal(run!.runNow, 2);
  const ended = commitmentFigures(input({ habits: [walk], seen: history('walk', tri('dd')) }), 'walk')!;
  assert.deepEqual(ended, { did: 2, longestRun: 2, focusSince: START });
  assert.ok(!('runNow' in ended));
});

test('a tick made today is already in the lifetime figures', () => {
  assert.deepEqual(commitmentFigures(input({ habits: [walk], seen: history('walk', tri('d.dd')), today: at(3) }), 'walk'), { did: 3, longestRun: 2, runNow: 2, focusSince: START });
});

test('"in Focus since" is the day this stay in Focus began', () => {
  const since = (...tierHistory: { tier: 'focus' | 'log'; from: LocalDate }[]) =>
    commitmentFigures(input({ habits: [{ ...walk, tierHistory }] }), 'walk')?.focusSince;
  assert.equal(since({ tier: 'focus', from: START }, { tier: 'log', from: at(10) }, { tier: 'focus', from: at(20) }), at(20));
  assert.equal(since({ tier: 'focus', from: START }, { tier: 'focus', from: at(20) }), START);
  assert.equal(since({ tier: 'focus', from: at(5) }, { tier: 'log', from: addDays(TODAY, 1) }), at(5), 'a change still ahead has not happened');
});

test('a commitment in Log today has its days and cells, and no total, no run, no bars and no weekly line', () => {
  const logged = habit({ id: 'rise', kind: 'time', tierHistory: [{ tier: 'focus', from: START }, { tier: 'log', from: TODAY }] });
  const inp = input({ habits: [logged], seen: history('rise', datesFrom(START, at(30)).map(() => ({ value: 400 }))) });
  assert.equal(commitmentFigures(inp, 'rise'), undefined);
  assert.deepEqual(weeklyLine(inp, 'habit:rise'), []);
  assert.deepEqual(byWeekday(inp, 'rise', week), []);
  assert.equal(series(inp, 'habit:rise', week, 'day')[0], 400);
  assert.equal(cells(inp, 'rise', week)[0]!.mark, 'blank', 'a time with no aim is judged as nothing');
  const loggedWalk = { ...walk, tierHistory: logged.tierHistory };
  const other = input({ habits: [loggedWalk], seen: history('walk', tri('dd')) });
  assert.deepEqual(series(other, 'habit:walk', week, 'week'), []);
  assert.deepEqual(series(other, 'partly:walk', week, 'month'), []);
  assert.deepEqual(cells(other, 'walk', week).map(c => c.mark).slice(0, 3), ['done', 'done', 'blank']);
  assert.equal(commitmentMonth(other, '2026-01').length, 1);
  const tomorrow = input({ ...other, habits: [loggedWalk], seen: history('walk', tri('dd')), today: addDays(TODAY, -1) });
  assert.deepEqual(series(tomorrow, 'habit:walk', week, 'week'), [2], 'the day before it moved it was still in Focus');
});

test('a mood commitment gives no series, figure, cell, bar or hour outside Together', () => {
  const seen = history('mood', datesFrom(START, at(30)).map(() => ({ value: 3 }))).map(o => ({ ...o, loggedAt: utc(o.date, 9) }));
  const inFocus = { ...mood, tierHistory: walk.tierHistory };
  const inp = input({ habits: [inFocus], seen });
  for (const grain of ['day', 'week', 'month'] as const) assert.deepEqual(series(inp, 'habit:mood', week, grain), []);
  assert.deepEqual(cells(inp, 'mood', week), []);
  assert.deepEqual(weeklyLine(inp, 'habit:mood'), []);
  assert.deepEqual(byWeekday(inp, 'mood', week), []);
  assert.equal(commitmentFigures(inp, 'mood'), undefined);
  assert.deepEqual(commitmentMonth(inp, '2026-01'), []);
  assert.deepEqual(whenTicked(inp, week), Array(24).fill(undefined));
  assert.deepEqual(whenTicked(inp, week, 'mood'), Array(24).fill(undefined));
  assert.ok(shapeOfMonths(inp)[0]!.days.every(d => d.done === 0));
  assert.deepEqual(monthFacts(inp, '2026-01', TODAY), []);
});

// ---------------------------------------------------------------- cells, weekdays, hours

test('the month of commitments has four marks; a rest day or a day planned off is rest, never a blank', () => {
  const h = { ...walk, schedule: scheduled(WEEKDAYS) };
  const seen = [
    ...history('walk', [{ value: 'did' }, { value: 'partly' }, { planned: 'rest' }, { planned: 'travelling' }, { value: 'not' }]),
    { habitId: 'walk', date: '2026-01-10', planned: 'rest' as const },     // a Saturday: not asked, and a rest day
  ];
  const [row] = commitmentMonth(input({ habits: [h], seen }), '2026-01');
  assert.equal(row!.habit, 'walk');
  assert.deepEqual(row!.cells.slice(4, 12).map(c => c.mark), ['done', 'partly', 'rest', 'rest', 'blank', 'rest', 'blank', 'blank']);
  assert.deepEqual(row!.cells.slice(0, 4).map(c => c.mark), ['blank', 'blank', 'blank', 'blank'], 'before the record began');
  assert.deepEqual([row!.cells[0]!.date, row!.cells.at(-1)!.date], ['2026-01-01', '2026-01-31']);
  const [before] = commitmentMonth(input({ habits: [{ ...h, periods: [{ from: '2026-01-01' }], schedule: scheduled(WEEKDAYS, '2026-01-01') }], seen: [{ habitId: 'walk', date: '2026-01-02', value: 'did' }] }), '2026-01');
  assert.equal(before!.cells[1]!.mark, 'blank', 'whatever is kept for a day before the first');
});

test('the month of commitments: one row for each that was part of the plan in it, in the list\'s order', () => {
  const of = (id: string, order: number, periods = [{ from: START } as { from: LocalDate; until?: LocalDate }]) => ({ ...habit({ id, kind: 'tri', periods }), order });
  const habits = [of('c', 1), of('b', 0), of('a', 1), of('gone', 2, [{ from: START, until: '2026-02-01' }]), of('later', 3, [{ from: '2026-03-17' }]), of('ahead', 4, [{ from: '2026-03-18' }])];
  assert.deepEqual(commitmentMonth(input({ habits }), '2026-02').map(r => r.habit), ['b', 'a', 'c']);
  assert.deepEqual(commitmentMonth(input({ habits }), '2026-01').map(r => r.habit), ['b', 'a', 'c', 'gone']);
  assert.deepEqual(commitmentMonth(input({ habits }), '2026-03').map(r => r.habit), ['b', 'a', 'c', 'later'], 'one that joins today has no ended day yet');
});

test('by weekday: how often it was done and how often it was asked, two counts and no share', () => {
  const inp = input({ habits: [walk], seen: history('walk', tri('dp.....d.....r')) });
  const days = byWeekday(inp, 'walk', { from: START, to: at(13) });
  assert.deepEqual(days.map(d => d.weekday), [0, 1, 2, 3, 4, 5, 6]);
  assert.deepEqual(days[0], { weekday: 0, done: 2, asked: 2 });
  assert.deepEqual(days[1], { weekday: 1, done: 0, asked: 2 }, 'partly is not done, and it was asked');
  assert.deepEqual(days[6], { weekday: 6, done: 0, asked: 1 }, 'a rest day is not a day it was asked');
  assert.deepEqual(byWeekday(inp, 'walk', { from: START, to: START })[1], { weekday: 1, asked: 0 }, 'a weekday it was never asked on has no count of done');
  assert.equal(byWeekday(input({ habits: [KEPT_EARLIER] }), 'read', { from: addDays(START, -7), to: START })[0]!.asked, 1, 'from the first day of the record');
});

test('by weekday adds up to the days done and asked of the same period', () => {
  fc.assert(fc.property(arbTracked('h', 40), (t) => {
    const focus = { ...t.habit, tierHistory: walk.tierHistory };
    if (focus.kind === 'mood') return;
    const inp = input({ habits: [focus], seen: history('h', t.cells) });
    const days = byWeekday(inp, 'h', { from: START, to: at(39) });
    assert.deepEqual({ done: days.reduce((n, d) => n + (d.done ?? 0), 0), asked: days.reduce((n, d) => n + d.asked, 0) }, doneAndAsked(focus, inp.index, START, at(39)));
  }), RUNS);
});

test('when it is ticked is the hour in the home zone, whatever zone the machine is in', () => {
  const seen = [
    { habitId: 'walk', date: START, value: 'did' as const, loggedAt: utc(START, 12, 30) },
    { habitId: 'read', date: START, value: 20, loggedAt: utc(START, 12, 59) },
    { habitId: 'walk', date: at(1), value: 'not' as const, loggedAt: utc(at(1), 3) },
    { habitId: 'read', date: at(1), value: 0, loggedAt: utc(at(1), 4) },
    { habitId: 'walk', date: at(2), planned: 'rest' as const, loggedAt: utc(at(2), 5) },
  ];
  const blocks = [
    own('a', START, 600, 660, { done: { state: 'did', loggedAt: utc(START, 12, 45) } }),
    own('b', START, 600, 660), own('c', START, 700, 760, { done: { state: 'partly' } }),
  ];
  for (const [tz, hour] of [['Europe/London', 12], ['Asia/Tokyo', 21], ['America/New_York', 7]] as const) {
    const inp = input({ habits: [walk, read], seen, blocks, tz });
    const bars = whenTicked(inp, week);
    assert.equal(bars.length, 24);
    assert.deepEqual(bars.flatMap((n, h) => (n === undefined ? [] : [[h, n]])), [[hour, 3]], `${tz}: "not today" and a plan are not ticks`);
    assert.equal(whenTicked(inp, week, 'walk')[hour], 1, 'one commitment\'s own ticks');
  }
  const summer = input({ habits: [walk], seen: [{ habitId: 'walk', date: '2026-07-01', value: 'did', loggedAt: utc('2026-07-01', 12) }], today: '2026-08-01' });
  assert.equal(whenTicked(summer, { from: '2026-07-01', to: '2026-07-01' })[13], 1, 'the zone\'s own summer time');
});

test('a late wake-up is a tick too, and a tick counts for the day it was made for', () => {
  const inp = input({ habits: [rise], seen: [{ habitId: 'rise', date: at(6), value: 700, loggedAt: utc(at(7), 8) }] });
  assert.equal(whenTicked(inp, week)[8], 1);
  assert.equal(whenTicked(input({ habits: [rise], seen: [{ habitId: 'rise', date: at(1), value: 0, loggedAt: utc(at(1), 5) }] }), week)[5], 1, 'up at 00:00 is a time, not a nothing');
  assert.equal(whenTicked(inp, { from: at(7), to: at(9) })[8], undefined);
  assert.equal(whenTicked(inp, { from: START, to: at(5) })[8], undefined);
});

// ---------------------------------------------------------------- together, and the shape of months

test('Together is the monthly review\'s own reading, over the whole record to the last ended day', () => {
  const pattern = Array.from({ length: 70 }, (_, i) => (i % 2 === 0 ? 'd' : '.')).join('');
  const jot = habit({ id: 'jot', kind: 'tri' });
  const logged = habit({ id: 'logged', kind: 'tri', tierHistory: [{ tier: 'log', from: START }] });
  const habits = [walk, reps, mood, jot, logged];
  const seen = [
    ...history('walk', tri(pattern)), ...history('jot', tri(pattern.replaceAll('.', 'n'))), ...history('logged', tri(pattern)),
    ...history('reps', [...pattern].map(c => ({ value: c === 'd' ? 20 : 5 }))),
    ...history('mood', [...pattern].map(c => ({ value: c === 'd' ? 4 : 2 }))),
  ];
  const today = at(70);
  const inp = input({ habits, seen, today });
  const pairs = together(inp);
  const theirs = goesWellTogether(habits, inp.index,
    ['jot', 'reps', 'walk'].flatMap(w => ['jot', 'logged', 'mood', 'reps', 'walk'].filter(t => t !== w).map(t => ({ when: w, then: t }))), START, at(69), 71);
  assert.deepEqual(pairs.map(p => [p.when, p.then, p.withDays, p.withoutDays]), theirs.map(p => [p.when, p.then, p.withDays, p.withoutDays]));
  assert.deepEqual(pairs.find(p => p.when === 'walk' && p.then === 'mood'), { when: 'walk', then: 'mood', withDays: 35, withoutDays: 35, withValue: 4, withoutValue: 2 });
  assert.ok(pairs.every(p => p.when !== 'mood' && p.when !== 'logged'));
  const moodInFocus = habits.map(h => (h.id === 'mood' ? { ...h, tierHistory: walk.tierHistory } : h));
  assert.ok(together({ ...inp, habits: moodInFocus }).every(p => p.when !== 'mood'), 'a mood is never what comes first');
});

test('Together never hands out an average of did and partly, which would be a share: it counts the days', () => {
  const jot = habit({ id: 'jot', kind: 'tri' });
  const inp = input({ habits: [walk, jot], seen: [...history('walk', tri('d'.repeat(30) + '.'.repeat(30) + 'rr')), ...history('jot', tri('d'.repeat(20) + 'p'.repeat(5) + '.'.repeat(3) + 'rr' + 'd'.repeat(4) + 'p'.repeat(26) + 'dd'))], today: at(62) });
  assert.deepEqual(together(inp).find(p => p.when === 'walk'), { when: 'walk', then: 'jot', withDays: 28, withoutDays: 30, withDone: 20, withoutDone: 4 }, 'a day off is on neither side');
});

test('Together drops a did / partly pair whose counts say the opposite of the pattern', () => {
  const jot = habit({ id: 'jot', kind: 'tri' });
  const pair = (jots: string) => together(input({ habits: [walk, jot], seen: [...history('walk', tri('d'.repeat(30) + '.'.repeat(32))), ...history('jot', tri(jots))], today: at(62) })).find(p => p.when === 'walk');
  assert.equal(pair('p'.repeat(30) + 'ddd' + '.'.repeat(29)), undefined, 'partly on every day with it: 0 of 30 done with, 3 of 32 without');
  assert.equal(pair('p'.repeat(30) + '.'.repeat(32)), undefined, 'and with none done on either side there is nothing to count');
  assert.deepEqual(pair('d'.repeat(4) + 'p'.repeat(26) + 'ddd' + '.'.repeat(29)), { when: 'walk', then: 'jot', withDays: 30, withoutDays: 32, withDone: 4, withoutDone: 3 });
});

test('Together says nothing before day 60, and nothing at all without its flag', () => {
  const pattern = 'd.'.repeat(35);
  const seen = [...history('walk', tri(pattern)), ...history('reps', [...pattern].map(c => ({ value: c === 'd' ? 20 : 5 })))];
  const on = (today: LocalDate, flags = FLAGS) => together(input({ habits: [walk, reps], seen, today, flags })).length;
  assert.equal(on(at(58)), 0, 'day 59');
  assert.equal(on(at(59)), 2, 'day 60');
  assert.equal(on(at(59), { ...FLAGS, pairingsInInsights: false }), 0);
});

test('the shape of months: each day at its own shade, the first one under its weekday', () => {
  const [january, february] = shapeOfMonths(input({ habits: [walk], seen: history('walk', tri('d.')), today: '2026-02-02' }));
  assert.deepEqual([january!.month, january!.lead, february!.month, february!.lead], ['2026-01', 0, '2026-02', 6], '5 January is a Monday, 1 February a Sunday');
  assert.deepEqual(january!.days.slice(0, 2), [{ date: START, level: heatLevel(1), done: 1 }, { date: at(1), level: heatLevel(0), done: 0 }]);
  assert.notEqual(heatLevel(1), heatLevel(0));
});

test('the shape of months is Look back\'s months field, cut at the last ended day', () => {
  fc.assert(fc.property(fc.array(fc.integer({ min: 0, max: 2 }).chain(i => arbTracked(`h${i}`, 45)), { minLength: 1, maxLength: 3 }), fc.integer({ min: 1, max: 60 }), (world, n) => {
    const habits = [...new Map(world.map(t => [t.habit.id, t.habit])).values()];
    const inp = input({ habits, seen: world.flatMap(t => history(t.habit.id, t.cells)), today: at(n) });
    const theirs = monthsField(inp as unknown as RulesInput, START, at(n - 1)).map(m => ({ lead: m.lead, days: m.days.map(({ date, level, done }) => ({ date, level, done })) }));
    assert.deepEqual(shapeOfMonths(inp).map(({ lead, days }) => ({ lead, days })), theirs);
  }), RUNS);
  const inp = input({ habits: [walk] });
  assert.deepEqual(shapeOfMonths(inp).map(m => [m.month, m.lead]), [['2026-01', 0], ['2026-02', 6], ['2026-03', 6]]);
  assert.deepEqual(shapeOfMonths(inp, { from: '2026-02-27', to: '2026-03-02' }).map(m => [m.lead, m.days.length]), [[4, 2], [6, 2]]);
  assert.equal(shapeOfMonths(inp, { from: '2025-12-01', to: START })[0]!.days.length, 1, 'never before the record began');
});

// ---------------------------------------------------------------- own events: done and planned, by title

const EVENTS: readonly BlockRow[] = [
  own('a', START, 600, 720, { title: 'Study', done: { state: 'did' } }),
  own('b', at(1), 600, 660, { title: 'Study', done: { state: 'partly', didStart: 610, didEnd: 630 } }),
  own('c', at(1), 700, 760, { title: 'Study ' }),
  own('d', at(2), 600, 690, { title: 'Studio', origin: 'log', done: { state: 'did' } }),
  own('e', at(2), 800, 800, { title: 'Bell', done: { state: 'did' } }),
  own('f', at(3), 600, 660, { title: 'Repair', done: { state: 'partly' } }),
  own('g', at(3), 600, 900, { title: 'Form', kind: 'by', done: { state: 'did' } }),
  own('t.2026-01-08.wd.0', at(3), 600, 660, { title: 'From a template' }),
];
const four = { from: START, to: at(3) };

test('the hours planned are the events themselves; done, planned and written afterwards are three numbers', () => {
  const inp = input({ blocks: EVENTS });
  assert.deepEqual(series(inp, 'plannedMinutes', four, 'day'), [120, 120, undefined, 60]);
  assert.deepEqual(series(inp, 'doneMinutes', four, 'day'), [120, 20, undefined, undefined], 'partly with no times said adds no guess');
  assert.deepEqual(series(inp, 'unplannedMinutes', four, 'day'), [undefined, undefined, 90, undefined]);
  assert.deepEqual(series(inp, 'plannedMinutes', four, 'week'), [300]);
  assert.deepEqual(series(inp, 'doneMinutes', four, 'week'), [140]);
});

test('an event nobody ticked is not done, and one written afterwards counts once it is ticked', () => {
  const inp = input({ blocks: [own('a', START, 600, 660), own('b', START, 700, 760, { origin: 'log' })] });
  assert.deepEqual(series(inp, 'doneMinutes', week, 'week'), [undefined]);
  assert.deepEqual(series(inp, 'unplannedMinutes', week, 'week'), [undefined]);
});

test('a done event is as long as was said, and as long as it was planned when only one end was said', () => {
  const done = (didStart?: number, didEnd?: number) => series(input({ blocks: [own('a', START, 600, 660, { done: { state: 'did', ...(didStart !== undefined && { didStart }), ...(didEnd !== undefined && { didEnd }) } })] }), 'doneMinutes', week, 'week')[0];
  assert.deepEqual([done(), done(630, 720), done(630), done(undefined, 720), done(700, 650)], [60, 90, 60, 60, 0]);
});

test('an event tied to a commitment shows the commitment\'s answer, as the day page does', () => {
  const tied = [own('a', START, 600, 660, { habitId: 'walk' }), own('b', at(1), 600, 660, { habitId: 'walk', done: { state: 'did', loggedAt: utc(at(1), 9) } })];
  const inp = input({ habits: [walk], blocks: tied, seen: history('walk', tri('dn')).map(o => ({ ...o, loggedAt: utc(o.date, 9) })) });
  assert.deepEqual(series(inp, 'doneMinutes', { from: START, to: at(1) }, 'day'), [60, undefined]);
  assert.equal(whenTicked(inp, week)[9], 1, 'one tick, not one for each of the two');
});

test('by title: the longest first, each with its own counts, never beside a row that holds no hours', () => {
  assert.deepEqual(ownByTitle(input({ blocks: EVENTS }), week), [
    { title: 'Study', done: 140, planned: 240 },
    { title: 'Studio', unplanned: 90 },
    { title: 'Repair', planned: 60 },
  ]);
  assert.deepEqual(ownByTitle(input({ blocks: EVENTS }), { from: at(1), to: at(1) }), [{ title: 'Study', done: 20, planned: 120 }]);
  const tie = [own('z', START, 600, 660, { title: 'B' }), own('y', START, 600, 660, { title: 'A' }), own('x', START, 600, 700, { title: 'C' }), own('w', START, 600, 660, { title: '  ' })];
  assert.deepEqual(ownByTitle(input({ blocks: tie }), week).map(r => r.title), ['C', undefined, 'A', 'B']);
});

test('a private event is "Private" where the words are not held, and keeps its title where they are', () => {
  const { title: _none, ...untitled } = own('b', START, 700, 760, { private: true });
  const blocks = [own('a', START, 600, 660, { title: 'CANARY-TEST', private: true }), untitled, own('c', START, 800, 900, { title: 'Open' })];
  assert.deepEqual(ownByTitle(input({ blocks }), week), [{ title: 'Private', planned: 120 }, { title: 'Open', planned: 100 }]);
  const full = { blocks, writing: words() };
  assert.deepEqual(ownByTitle(input(full), week).map(r => r.title), ['Open', 'CANARY-TEST', 'Private']);
  assert.deepEqual(ownByTitle(input({ ...full, flags: { ...FLAGS, writingInInsights: false } }), week).map(r => r.title), ['Open', 'CANARY-TEST', 'Private'],
    'the flag is about counting the writing, not about whether the words are here');
});

// ---------------------------------------------------------------- the month in counts

test('a month in counts: your hours and Google\'s are two facts, and there is no sum of them', () => {
  const facts = monthFacts(input({
    blocks: [own('a', '2026-02-01', 600, 720), own('b', '2026-02-28', 600, 660, { origin: 'log' }), own('c', '2026-02-03', 600, 600), own('x', '2026-01-31', 1, 9), own('y', '2026-03-01', 1, 9)],
    calDays: datesFrom('2026-01-31', '2026-03-01').map((d, i) => google(d, i === 1 ? 2 : 0, i === 1 ? 90 : 0)),
    days: [day('2026-02-01', { closedAt: 1 }), day('2026-02-28', { closedAt: 1 }), day('2026-02-05', { restDay: true }), day('2026-01-31', { restDay: true, closedAt: 1 }), day('2026-03-01', { restDay: true, closedAt: 1 })],
  }), '2026-02', TODAY);
  assert.deepEqual(facts, [
    { noun: 'daysClosed', count: 2, unit: 'days' }, { noun: 'restDays', count: 1, unit: 'days' },
    { noun: 'events', count: 5 }, { noun: 'addedAfterwards', count: 1 },
    { noun: 'ownMinutes', count: 180, unit: 'minutes' }, { noun: 'googleMinutes', count: 90, unit: 'minutes' },
  ]);
});

test('a stored 0 from Google is a fact, and a thing with nothing recorded has no line', () => {
  const zero = monthFacts(input({ calDays: [google('2026-02-01', 0, 0)] }), '2026-02', TODAY);
  assert.equal(fact(zero, 'googleMinutes')!.count, 0);
  assert.equal(fact(zero, 'ownMinutes'), undefined);
  assert.deepEqual(monthFacts(input({ blocks: [own('a', '2026-02-02', 600, 600)] }), '2026-02', TODAY).map(f => f.noun), ['events'], 'a moment is an event and holds no hours');
  assert.deepEqual(monthFacts(input(), '2026-02', TODAY), []);
});

test('days Google\'s count is not known for are said, never taken as nothing booked', () => {
  const rows = [google('2026-02-10', 1, 30), google('2026-02-11', 1, 30), google('2026-02-14', 1, 30)];
  const facts = monthFacts(input({ calDays: rows, blocks: [own('a', '2026-02-01', 600, 660)] }), '2026-02', TODAY);
  assert.equal(fact(facts, 'googleMinutes')!.notCounted, 16, 'from the first count on: the 12th, the 13th and the 15th to the 28th');
  assert.equal(fact(facts, 'events')!.notCounted, 16);
  assert.equal(fact(facts, 'ownMinutes')!.notCounted, undefined);
  const march = monthFacts(input({ calDays: rows, blocks: [own('a', '2026-03-02', 600, 660)] }), '2026-03', TODAY);
  assert.equal(fact(march, 'events')!.notCounted, 16, 'a later month with no count at all: its sixteen sealed days');
  assert.equal(fact(march, 'googleMinutes'), undefined);
  assert.equal(fact(monthFacts(input({ blocks: [own('a', '2026-02-01', 600, 660)] }), '2026-02', TODAY), 'events')!.notCounted, undefined, 'where Google was never linked there is nothing to miss');
});

test('the calendar\'s facts end at the last sealed day and say so while the month runs; the rest end at the last ended day', () => {
  const facts = monthFacts(input({
    blocks: [own('a', addDays(TODAY, -2), 600, 660), own('b', addDays(TODAY, -1), 600, 660, { origin: 'log' }), own('c', TODAY, 600, 660)],
    calDays: [google(addDays(TODAY, -2), 2, 45), google(addDays(TODAY, -1), 1, 30)],
    days: [day(addDays(TODAY, -1), { closedAt: 1, restDay: true }), day(TODAY, { closedAt: 1, restDay: true })],
  }), '2026-03', TODAY);
  const upTo = '2026-03-16', since = upTo;
  assert.deepEqual(facts, [
    { noun: 'daysClosed', count: 1, unit: 'days' }, { noun: 'restDays', count: 1, unit: 'days' },
    { noun: 'events', count: 3, since, upTo }, { noun: 'ownMinutes', count: 60, unit: 'minutes', since, upTo }, { noun: 'googleMinutes', count: 45, unit: 'minutes', since, upTo },
  ]);
  const last = { blocks: [own('a', '2026-02-20', 600, 660)] };
  assert.equal(fact(monthFacts(input(last), '2026-02', '2026-03-01'), 'events')!.upTo, '2026-02-27', 'on the 1st, the month before still has a day to seal');
  assert.equal(fact(monthFacts(input(last), '2026-02', '2026-03-02'), 'events')!.upTo, undefined);
});

test('a thing whose record began inside the month says from when; a full month has no label, and a month before it no fact', () => {
  const blocks = [own('a', '2026-02-20', 600, 660), own('b', '2026-03-05', 600, 660, { origin: 'log' }), own('c', '2026-02-10', 600, 600)];
  const inp = input({ blocks, calDays: [google('2026-02-15', 1, 30)], days: [day('2026-02-09', { closedAt: 1 }), day('2026-02-14', { restDay: true })] });
  const february = monthFacts(inp, '2026-02', TODAY);
  const since = (facts: readonly Fact[]) => Object.fromEntries(facts.map(f => [f.noun, f.since]));
  assert.deepEqual(since(february), { daysClosed: undefined, restDays: undefined, events: '2026-02-10', ownMinutes: '2026-02-10', googleMinutes: '2026-02-15' },
    'days were recorded from the first day of the record on, whichever of them was closed or a rest day first');
  assert.deepEqual(since(monthFacts(inp, '2026-03', TODAY)), { events: undefined, addedAfterwards: undefined, ownMinutes: undefined });
  assert.deepEqual(since(monthFacts(input({ days: [day('2026-01-09', { closedAt: 1 }), day('2026-01-20', { restDay: true })] }), '2026-01', TODAY)), { daysClosed: START, restDays: START });
  assert.equal(monthFacts(input({ start: '2026-02-01', days: [day('2026-02-09', { closedAt: 1 })] }), '2026-02', TODAY)[0]!.since, undefined, 'a record that began on the 1st holds the full month');
  assert.deepEqual(monthFacts(inp, '2026-01', TODAY), []);
  assert.deepEqual(monthFacts(inp, '2026-04', TODAY), []);
});

test('the month is told for the day given, or for the input\'s own', () => {
  const inp = input({ days: [day('2026-03-01', { closedAt: 1 }), day('2026-03-17', { closedAt: 1 })] });
  assert.equal(monthFacts(inp, '2026-03')[0]!.count, 2);
  assert.equal(monthFacts(inp, '2026-03', '2026-03-17')[0]!.count, 1);
  const noted = writes({ entries: [entry('e', '2026-03-10', { event: 'a' }), entry('f', '2026-03-15', { event: 'b' })], lengths: new Map([['e', 10], ['f', 20]]) }, { blocks: [own('a', '2026-03-10', 600, 660), own('b', '2026-03-15', 600, 660)] });
  const told = (today: LocalDate) => monthFacts(noted, '2026-03', today, { wordsLong: true }).filter(f => ['wordsLong', 'eventsWithNote'].includes(f.noun)).map(f => f.count);
  assert.deepEqual([told(TODAY), told('2026-03-13')], [[30, 2], [10, 1]]);
});

// ---------------------------------------------------------------- writing

const entry = (id: string, date: LocalDate, more: Partial<WritingEntry> = {}): WritingEntry =>
  ({ id, date, book: 'diary', startedAt: utc(date, 9), kind: 'free', closed: false, ...more });
/** A sitting that began at `h`:`m` UTC on a date and lasted `mins` minutes. */
const sat = (date: LocalDate, h: number, m: number, mins: number, wordsFrom: number, wordsTo: number, more: Partial<Sitting> = {}): Sitting =>
  ({ entry: 'e', from: utc(date, h, m), to: utc(date, h, m) + mins * 60_000, wordsFrom, wordsTo, ...more });
/** The id a page from before 0.3.0 has: the instant it was started is inside it. */
const oldId = (date: LocalDate, h: number, m = 0) => uuidv7(utc(date, h, m), new Uint8Array(16).fill(7));
const writes = (w: Partial<WritingInput>, over: Over = {}) => input({ writing: words(w), ...over });
const WRITING_NOUNS = ['entries', 'wordsAdded', 'minutesAtPage', 'writingDays', 'photos', 'wordsLong', 'eventsWithNote'];
const FULL: Partial<WritingInput> = {
  entries: [entry('e', START, { event: 'a' }), entry('f', at(1), { book: 'stories', kind: 'gratitude' })], oldPages: [{ id: oldId(at(2), 8), date: at(2) }],
  sessions: [sat(START, 9, 0, 30, 0, 200, { on: 'pc' })], continued: [{ entry: 'e', date: at(3) }],
  tags: [{ entry: 'e', tag: 'walks' }], photos: [{ entry: 'e' }], lengths: new Map([['f', 50]]),
};

test('writing exists only where the words do: without them no fact, no figure and no list, and nothing throws', () => {
  const all = { from: START, to: TODAY };
  const say = (inp: InsightsInput) => ({
    facts: monthFacts(inp, '2026-01', TODAY, { wordsLong: true }).filter(f => WRITING_NOUNS.includes(f.noun)), days: writingDays(inp, all), run: longestWritingRun(inp),
    figures: writingFigures(inp), words: series(inp, 'wordsAdded', all, 'week'), minutes: sittingSeries(inp, 'minutesAtPage', all, 'week'), hours: whenIWrite(inp, all),
    books: booksAndKinds(inp, all), tags: tagCounts(inp, all), devices: byDevice(inp, all), longest: longestEntries(inp, all), length: lengthOf('e', inp), notes: eventsWithNote(inp, all),
  });
  const nothing = {
    facts: [], days: [], run: undefined, figures: undefined, words: [], minutes: { points: [] }, hours: undefined,
    books: { books: [], kinds: [] }, tags: [], devices: [], longest: [], length: undefined, notes: undefined,
  };
  const blocks = [own('a', START, 600, 660)];
  assert.deepEqual(say(input({ blocks })), nothing);
  assert.deepEqual(say(writes(FULL, { blocks, flags: { ...FLAGS, writingInInsights: false } })), nothing, 'the same with the flag off on a full device');
  const full = say(writes(FULL, { blocks }));
  assert.deepEqual(full.facts.map(f => f.noun), WRITING_NOUNS);
  for (const [name, value] of Object.entries(full)) assert.notDeepEqual(value, nothing[name as keyof typeof nothing], `${name} says something where the words are`);
});

test('words added by week is the sum of what each sitting added, and nothing else', () => {
  const page = oldId('2019-05-06', 8);
  const inp = writes({
    oldPages: [{ id: page, date: '2019-05-06' }], lengths: new Map([[page, 5000]]), entries: [entry('e', at(7))],
    sessions: [sat(START, 9, 0, 10, 0, 300), sat(at(6), 9, 0, 10, 300, 350), sat(at(6), 10, 0, 10, 350, 100), sat(at(14), 9, 0, 10, 100, 100)],
  });
  assert.deepEqual(series(inp, 'wordsAdded', { from: START, to: at(20) }, 'week'), [350, undefined, 0], 'words taken out never lower it; a week with no sitting is a gap');
  assert.deepEqual(series(inp, 'wordsAdded', { from: '2019-05-06', to: '2019-05-12' }, 'week'), [undefined], 'an old page is not words written that week');
  assert.deepEqual(writingFigures(inp), { entries: 2, wordsAdded: { count: 350, since: START }, minutesAtPage: { count: 40, since: START } });
});

test('the three figures of writing: entries of all time, and words and minutes from the first sitting; today is in none', () => {
  const seen = { entries: [entry('e', TODAY), entry('f', addDays(TODAY, -1))], oldPages: [{ id: oldId('2025-11-01', 8), date: '2025-11-01' }] };
  assert.deepEqual(writingFigures(writes(seen)), { entries: 2 }, 'with no sitting yet, neither has a figure');
  assert.deepEqual(writingFigures(writes({ ...seen, sessions: [sat(TODAY, 9, 0, 10, 0, 50)] })), { entries: 2 });
  assert.deepEqual(writingFigures(writes({ ...seen, sessions: [sat(TODAY, 9, 0, 10, 0, 50), sat(at(9), 9, 0, 10, 0, 50), sat(at(4), 9, 0, 10, 0, 50)] })),
    { entries: 2, wordsAdded: { count: 100, since: at(4) }, minutesAtPage: { count: 20, since: at(4) } });
});

test('time at the page, words by day and the hours of writing say since when: the first sitting\'s day', () => {
  const inp = writes({ entries: [entry('e', START)], sessions: [sat(at(9), 9, 0, 25, 0, 10), sat(at(4), 9, 0, 20, 0, 10), sat(at(4), 10, 0, 10, 10, 40)] });
  assert.deepEqual(sittingSeries(inp, 'minutesAtPage', { from: START, to: at(13) }, 'week'), { since: at(4), points: [30, 25] });
  assert.deepEqual(sittingSeries(inp, 'wordsAdded', { from: at(3), to: at(5) }, 'day'), { since: at(4), points: [undefined, 40, undefined] }, 'a day with no sitting is a gap, never 0');
  assert.equal(whenIWrite(inp, { from: at(8), to: at(9) })!.since, at(4));
  assert.deepEqual(sittingSeries(writes({}), 'wordsAdded', week, 'week'), { points: [undefined] });
  assert.deepEqual(sittingSeries(writes({ sessions: [sat(TODAY, 9, 0, 10, 0, 5)] }), 'wordsAdded', { from: TODAY, to: TODAY }, 'day'), { points: [] });
});

test('a sitting belongs to the app day it began on: after midnight it is still the evening before', () => {
  const inp = writes({ sessions: [sat(at(1), 0, 30, 20, 0, 60), sat(at(1), 23, 50, 60, 60, 90), sat(at(2), 4, 0, 5, 90, 95)] });
  assert.deepEqual(series(inp, 'wordsAdded', { from: START, to: at(2) }, 'day'), [60, 30, 5]);
  assert.deepEqual(series({ ...inp, boundary: 0 }, 'wordsAdded', { from: START, to: at(2) }, 'day'), [undefined, 90, 5]);
  assert.deepEqual(series({ ...writes({ sessions: [sat(START, 20, 0, 5, 0, 7)] }), tz: 'Asia/Tokyo' }, 'wordsAdded', { from: START, to: at(1) }, 'day'), [undefined, 7], 'in the home zone');
});

test('minutes at the page are added first and rounded once', () => {
  const short = (n: number) => ({ ...sat(START, 9, n, 0, 0, 1), to: utc(START, 9, n) + 24_000 });
  assert.deepEqual(series(writes({ sessions: [short(0), short(5), short(10), short(15), short(20)] }), 'minutesAtPage', week, 'week'), [2]);
});

test('writing days are an entry\'s own day and every day it was continued, each once; a trashed entry has none', () => {
  const inp = writes({
    entries: [entry('e', at(2)), entry('f', at(2)), entry('gone', at(4), { trashedAt: 1 })], oldPages: [{ id: oldId(START, 8), date: START }, { id: oldId(at(1), 8), date: at(1), trashedAt: 1 }],
    continued: [{ entry: 'e', date: at(5) }, { entry: 'f', date: at(5) }, { entry: 'e', date: at(2) }, { entry: 'f', date: at(-3) }, { entry: 'gone', date: at(6) }, { entry: 'unknown', date: at(6) }, { entry: oldId(START, 8), date: at(3) }],
  });
  assert.deepEqual(writingDays(inp, { from: at(-9), to: TODAY }), [START, at(2), at(3), at(5)], 'nothing is continued before its own day');
  assert.deepEqual(writingDays(inp, { from: at(2), to: at(3) }), [at(2), at(3)]);
  assert.deepEqual(longestWritingRun(inp), { total: 4, longest: 2 });
});

test('today is never a writing day here, in the year or in the figures', () => {
  const inp = writes({ entries: [entry('e', addDays(TODAY, -1)), entry('f', TODAY)], continued: [{ entry: 'e', date: TODAY }] });
  assert.deepEqual(writingDays(inp, { from: START, to: addDays(TODAY, 5) }), [addDays(TODAY, -1)]);
  assert.deepEqual(longestWritingRun(inp), { total: 1, longest: 1 });
});

test('no run of writing in progress is given, unless its flag is on, and then only from 1', () => {
  const entries = [-9, -8, -7, -6, -3, -2, -1, 0].map(n => entry(`e${n}`, addDays(TODAY, n)));
  const on = { flags: { ...FLAGS, writingRunNow: true } };
  assert.deepEqual(longestWritingRun(writes({ entries })), { total: 7, longest: 4 });
  assert.deepEqual(longestWritingRun(writes({ entries }, on)), { total: 7, longest: 4, now: 3 });
  assert.deepEqual(longestWritingRun(writes({ entries: entries.slice(0, 6) }, on)), { total: 6, longest: 4 }, 'nothing yesterday: no run, and no 0');
  assert.deepEqual(longestWritingRun(writes({}, on)), { total: 0, longest: 0 });
});

test('when I write: each sitting at the hour it began, in the home zone, and each old page once, at the hour it was started', () => {
  const page = oldId(at(1), 21, 30), other = oldId(at(2), 6);
  const inp = (tz: string) => writes({
    entries: [entry('e', START, { startedAt: utc(START, 3) })], oldPages: [{ id: page, date: at(1) }, { id: other, date: at(2) }, { id: 'no-instant-inside', date: at(2) }, { id: '019b8f2e-0c00-4abc-8def-0123456789ab', date: at(2) }, { id: oldId(TODAY, 5), date: TODAY }],
    sessions: [sat(START, 9, 59, 30, 0, 5), sat(at(1), 9, 0, 5, 0, 5), sat(at(7), 11, 0, 5, 0, 5)],
  }, { tz });
  const bars = (tz: string, period = week) => whenIWrite(inp(tz), period)!.hours.flatMap((n, h) => (n === undefined ? [] : [[h, n]]));
  assert.deepEqual(bars('Europe/London'), [[6, 1], [9, 2], [21, 1]], 'a new entry is there through its sittings alone');
  assert.deepEqual(bars('Asia/Tokyo'), [[6, 1], [15, 1], [18, 2]]);
  assert.deepEqual(bars('Europe/London', { from: START, to: TODAY }), [[6, 1], [9, 2], [11, 1], [21, 1]]);
  assert.equal(whenIWrite(inp('Europe/London'), week)!.hours.length, 24);
});

// An old page changed since 0.3.0 has a row in both tables, under one id (N36). It is one entry, everywhere.
const ADOPTED = oldId(at(1), 21);
const adopted = (over: Partial<WritingInput> = {}, more: Partial<WritingEntry> = {}) => writes({
  oldPages: [{ id: ADOPTED, date: at(1) }], entries: [entry(ADOPTED, at(1), { adopts: ADOPTED, book: 'stories', kind: 'log', startedAt: utc(at(1), 21), ...more })], lengths: new Map([[ADOPTED, 700]]), ...over,
});
const only = <T>(xs: readonly T[]): T => { assert.equal(xs.length, 1); return xs[0]!; };

test('an adopted page is one entry in the month', () => {
  assert.deepEqual(monthFacts(adopted(), '2026-01', TODAY, { wordsLong: true }).map(f => [f.noun, f.count]), [['entries', 1], ['writingDays', 1], ['wordsLong', 700]]);
});
test('an adopted page is one entry in the figures of writing', () => assert.deepEqual(writingFigures(adopted()), { entries: 1 }));
test('an adopted page is one writing day, in the year and in the longest run', () => {
  assert.deepEqual(writingDays(adopted(), week), [at(1)]);
  assert.deepEqual(longestWritingRun(adopted()), { total: 1, longest: 1 });
});
test('an adopted page is at one hour', () => {
  assert.deepEqual(whenIWrite(adopted(), week)!.hours.flatMap((n, h) => (n === undefined ? [] : [[h, n]])), [[21, 1]]);
});
test('an adopted page is in one book and of one kind: those set on it since', () => {
  assert.deepEqual(booksAndKinds(adopted(), week), { books: [{ book: 'stories', entries: 1, words: 700 }], kinds: [{ kind: 'Log', entries: 1 }] });
});
test('an adopted page is once among the longest', () => assert.equal(only(longestEntries(adopted(), week)).words, 700));
test('an adopted page keeps its own day, and the trash is the old page\'s to say, as in the Diary\'s list', () => {
  assert.deepEqual(writingDays(adopted({}, { date: at(4) }), week), [at(1)]);
  assert.equal(writingFigures(adopted({ oldPages: [{ id: ADOPTED, date: at(1), trashedAt: 1 }] }))!.entries, 0);
  assert.equal(writingFigures(adopted({ oldPages: [] }))!.entries, 0, 'its old page is gone: the diary doesn\'t list it either');
});
/** What the Diary lists of the same rows: its days, books and kinds. */
const listed = (inp: InsightsInput) =>
  listRows({ entries: inp.writing!.entries, oldPages: inp.writing!.oldPages, diaryBook: inp.writing!.diaryBook, tz: inp.tz }).filter(r => r.date < inp.today);
const tally = (xs: readonly string[]) => Object.fromEntries([...new Set(xs)].sort().map(x => [x, xs.filter(y => y === x).length]));

test('an entry is what the Diary lists as one, however its rows are paired', () => {
  const { adopts: _adopts, ...unsaid } = entry(ADOPTED, at(1), { book: 'stories' });
  const second = entry('0', at(1), { adopts: ADOPTED, book: 'letters', kind: 'dream' }), third = entry('zz', at(2), { adopts: ADOPTED, book: 'poems', kind: 'log' });
  for (const inp of [adopted(), adopted({ entries: [unsaid] }), adopted({}, { trashedAt: 1 }), adopted({ entries: [third, second] }), adopted({ entries: [second, third] }), adopted({ entries: [third], oldPages: [] })]) {
    const { books, kinds } = booksAndKinds(inp, week), rows = listed(inp);
    assert.deepEqual(Object.fromEntries(books.map(b => [b.book, b.entries])), tally(rows.map(r => r.book)));
    assert.deepEqual(Object.fromEntries(kinds.map(k => [k.kind, k.entries])), tally(rows.map(r => r.kindWord)));
    assert.deepEqual([writingFigures(inp)!.entries, writingDays(inp, week)], [rows.length, rows.map(r => r.date)]);
  }
});
test('an adopted page closed since gives its tags to nobody, and its event has a note', () => {
  const tags = [{ entry: ADOPTED, tag: 'walks' }];
  assert.deepEqual([tagCounts(adopted({ tags }), week).length, tagCounts(adopted({ tags }, { closed: true }), week).length], [1, 0]);
  const event = adopted({}, { event: 'a' });
  assert.equal(eventsWithNote({ ...event, blocks: [own('a', at(1), 600, 660)] }, week)!.withNote, 1);
});
test('an old page nobody changed is an entry of the month', () => {
  assert.deepEqual(monthFacts(writes({ oldPages: [{ id: ADOPTED, date: at(1) }] }), '2026-01').map(f => [f.noun, f.count]), [['entries', 1], ['writingDays', 1]]);
});

test('how long a page is, and how much was added to it, are two measures', () => {
  const before = [sat(START, 9, 0, 60, 0, 5000)], cut = sat(at(8), 9, 0, 5, 5000, 4600);
  const page = { entries: [entry('e', START)], lengths: new Map([['e', 12]]) };
  const one = writes({ ...page, sessions: before }), two = writes({ ...page, sessions: [cut, ...before] });
  const bars = (i: InsightsInput) => series(i, 'wordsAdded', { from: START, to: at(6) }, 'week');
  assert.deepEqual([lengthOf('e', one), lengthOf('e', two)], [5000, 4600]);
  assert.equal(only(longestEntries(two, week)).words, 4600);
  assert.deepEqual([bars(one), bars(two)], [[5000], [5000]]);
  assert.equal(writingFigures(two)!.wordsAdded!.count, 5000);
});

test('a page\'s length: its latest sitting\'s, else the caller\'s count, else unknown and never 0', () => {
  const inp = writes({ entries: [entry('e', START), entry('f', START), entry('g', START), entry('h', START)], sessions: [sat(at(2), 9, 0, 5, 40, 90), sat(at(1), 9, 0, 5, 0, 40), sat(at(3), 9, 0, 5, 3, 0, { entry: 'h' })], lengths: new Map([['e', 7], ['f', 0]]) });
  assert.deepEqual(['e', 'f', 'g', 'h'].map(id => lengthOf(id, inp)), [90, 0, undefined, 0]);
  const same = [sat(START, 9, 0, 5, 0, 40), { ...sat(START, 9, 1, 4, 0, 60) }];
  assert.equal(lengthOf('e', writes({ sessions: same })), 60, 'two that end together: the one that began last');
});

test('books and kinds: entries counted by each, the most first; a page of unknown length is said, never a 0', () => {
  const inp = writes({
    entries: [entry('a', START), entry('b', START, { book: 'stories', kind: 'gratitude' }), entry('c', at(1), { book: 'stories', kind: 'CANARY-kind' }), entry('d', at(1), { book: 'stories', kind: 'gratitude' }), entry('x', at(9)), entry('y', at(-1)), entry('t', START, { trashedAt: 1 })],
    oldPages: [{ id: 'old', date: at(2) }], lengths: new Map([['a', 100], ['old', 20], ['b', 5], ['x', 1000]]),
  });
  assert.deepEqual(booksAndKinds(inp, week), {
    books: [{ book: 'stories', entries: 3, words: 5, notCounted: 2 }, { book: 'diary', entries: 2, words: 120 }],
    kinds: [{ kind: 'Free page', entries: 2 }, { kind: 'Gratitude', entries: 2 }, { kind: 'CANARY-kind', entries: 1 }],
  }, 'a kind this build doesn\'t know is under its own word');
  const tied = [entry('a', START, { book: 'z', kind: 'own' }), entry('b', START, { book: 'b', kind: 'dream' }), entry('c', START, { book: 'm', kind: 'log' })];
  for (const entries of [tied, tied.toReversed()]) {
    const { books, kinds } = booksAndKinds(writes({ entries }), week);
    assert.deepEqual(books.map(b => b.book), ['b', 'm', 'z'], 'as many entries: by name');
    assert.deepEqual(kinds.map(k => k.kind), kinds.map(k => k.kind).toSorted());
  }
  assert.deepEqual(booksAndKinds(writes({ entries: [entry('a', START), entry('b', START, { kind: ' ' })] }), week),
    { books: [{ book: 'diary', entries: 2, notCounted: 2 }], kinds: [{ kind: 'Free page', entries: 2 }] });
});

test('tags: how many entries carry each, the most first, one tag however it was typed, and none of a closed entry', () => {
  const inp = writes({
    entries: [entry('a', START), entry('b', START), entry('c', at(1), { closed: true }), entry('t', START, { trashedAt: 1 }), entry('late', at(9))],
    oldPages: [{ id: 'old', date: at(2) }],
    tags: [['a', 'walks'], ['a', 'Walks '], ['b', 'walks'], ['b', 'zoo'], ['a', 'art'], ['old', 'Walks'], ['c', 'CANARY-TEST'], ['t', 'gone'], ['late', 'zoo'], ['none', 'zoo'], ['a', ' ']].map(([entry, tag]) => ({ entry: entry!, tag: tag! })),
  });
  assert.deepEqual(tagCounts(inp, week), [{ tag: 'Walks', entries: 3 }, { tag: 'art', entries: 1 }, { tag: 'zoo', entries: 1 }]);
});

test('by device: sittings and minutes for each kind, the longest first; one with no kind kept is still counted', () => {
  const inp = writes({ sessions: [sat(START, 9, 0, 10, 0, 1, { on: 'phone' }), sat(at(1), 9, 0, 10, 0, 1, { on: 'phone' }), sat(at(1), 10, 0, 45, 0, 1, { on: 'pc' }), sat(at(2), 9, 0, 5, 0, 1), sat(at(9), 9, 0, 500, 0, 1, { on: 'phone' })] });
  assert.deepEqual(byDevice(inp, week), [{ on: 'pc', sittings: 1, minutes: 45 }, { on: 'phone', sittings: 2, minutes: 20 }, { sittings: 1, minutes: 5 }]);
  const tied = [sat(START, 9, 0, 10, 0, 1, { on: 'phone' }), sat(START, 10, 0, 10, 0, 1, { on: 'pc' }), sat(START, 11, 0, 4, 0, 1, { on: 'pad' }), sat(START, 12, 0, 6, 0, 1, { on: 'pad' })];
  for (const sessions of [tied, tied.toReversed()]) assert.deepEqual(byDevice(writes({ sessions }), week).map(d => d.on), ['pad', 'pc', 'phone'], 'as many minutes: more sittings, then by name');
});

test('the longest entries: five, by how long they are, with nothing of what they say', () => {
  const sizes = [30, 70, 50, 10, 70, 90, 20];
  const inp = writes({
    entries: [...sizes.map((_, i) => ({ ...entry(`e${i}`, at(i % 6), { closed: i === 5 }), title: 'CANARY-TEST' })), entry('unknown', START), entry('gone', START, { trashedAt: 1 }), entry('late', at(9))],
    lengths: new Map([...sizes.map((n, i) => [`e${i}`, n] as const), ['gone', 999], ['late', 999]]),
  });
  assert.deepEqual(longestEntries(inp, week), [
    { entry: 'e5', date: at(5), book: 'diary', words: 90 }, { entry: 'e4', date: at(4), book: 'diary', words: 70 }, { entry: 'e1', date: at(1), book: 'diary', words: 70 },
    { entry: 'e2', date: at(2), book: 'diary', words: 50 }, { entry: 'e0', date: START, book: 'diary', words: 30 },
  ]);
  assert.deepEqual(longestEntries(writes({ entries: [entry('a', START), entry('b', START)], lengths: new Map([['b', 0]]) }), week).map(e => [e.entry, e.words]), [['b', 0]], 'a length nobody knows is not in the list');
});

test('the month\'s writing in counts, in order, each thing once', () => {
  const page = oldId('2026-02-01', 8);
  const inp = writes({
    entries: [entry('e', '2026-02-03', { event: 'a' }), entry('f', '2026-02-28', { event: 'g1' }), entry('t', '2026-02-04', { trashedAt: 1, event: 'g2' }), entry('m', '2026-03-01')], oldPages: [{ id: page, date: '2026-02-01' }],
    sessions: [sat('2026-02-20', 9, 0, 90, 0, 400), sat('2026-02-28', 9, 0, 30, 400, 380), sat('2026-03-02', 9, 0, 30, 0, 9)], continued: [{ entry: 'e', date: '2026-02-05' }],
    photos: [{ entry: 'f' }, { entry: 'f' }, { entry: 't' }, { entry: 'm' }], lengths: new Map([[page, 30], ['e', 12]]),
  }, { blocks: [own('a', '2026-02-03', 600, 660), own('b', '2026-01-20', 600, 660)], calDays: datesFrom('2026-01-20', '2026-03-16').map(d => google(d, 0, 0)) });
  const facts = monthFacts(inp, '2026-02', TODAY, { wordsLong: true });
  assert.deepEqual(facts.filter(f => WRITING_NOUNS.includes(f.noun)), [
    { noun: 'entries', count: 3 }, { noun: 'wordsAdded', count: 400, since: '2026-02-20' }, { noun: 'minutesAtPage', count: 120, unit: 'minutes', since: '2026-02-20' },
    { noun: 'writingDays', count: 4, unit: 'days' }, { noun: 'photos', count: 2, since: '2026-02-28' }, { noun: 'wordsLong', count: 39, notCounted: 1 }, { noun: 'eventsWithNote', count: 2 },
  ]);
  assert.ok(!monthFacts(inp, '2026-02', TODAY).some(f => f.noun === 'wordsLong'), 'how long the pages are only when asked');
  assert.deepEqual(fact(monthFacts(writes({ entries: [entry('e', '2026-03-10', { event: 'a' })] }, { blocks: [own('a', '2026-03-10', 600, 660)] }), '2026-03', TODAY), 'eventsWithNote'),
    { noun: 'eventsWithNote', count: 1, since: '2026-03-10', upTo: '2026-03-16' }, 'as the events it is about');
  assert.deepEqual(monthFacts(inp, '2026-02', TODAY).map(f => f.noun), ['entries', 'wordsAdded', 'minutesAtPage', 'writingDays', 'photos', 'events', 'ownMinutes', 'googleMinutes', 'eventsWithNote']);
  assert.equal(fact(monthFacts(inp, '2026-03', TODAY), 'entries')!.since, undefined);
  assert.deepEqual(monthFacts(writes({ entries: [entry('e', START)] }), '2026-01', TODAY, { wordsLong: true }).map(f => f.noun), ['entries', 'writingDays'], 'a length nobody knows is no line');
});

test('the month\'s writing ends at the last ended day', () => {
  const inp = writes({ entries: [entry('e', addDays(TODAY, -1)), entry('f', TODAY)], sessions: [sat(addDays(TODAY, -1), 9, 0, 10, 0, 5), sat(TODAY, 9, 0, 10, 0, 7)], photos: [{ entry: 'f' }], continued: [{ entry: 'e', date: TODAY }] });
  assert.deepEqual(monthFacts(inp, '2026-03', TODAY).map(f => [f.noun, f.count]), [['entries', 1], ['wordsAdded', 5], ['minutesAtPage', 10], ['writingDays', 1]]);
});

// ---------------------------------------------------------------- the calendar

test('hours booked: yours and Google\'s are two numbers, and both end at the last sealed day', () => {
  const inp = input({
    blocks: [own('a', '2026-03-09', 600, 660), own('b', '2026-03-10', 600, 630), own('c', '2026-03-16', 600, 640), own('d', '2026-03-17', 600, 900), own('e', TODAY, 600, 900)],
    calDays: [...datesFrom('2026-03-09', '2026-03-15').map((d, i) => google(d, 1, i === 0 ? 45 : 0)), google('2026-03-16', 0, 0), google('2026-03-17', 9, 900)],
  });
  const period = { from: '2026-03-02', to: addDays(TODAY, 9) };
  assert.deepEqual(hoursBooked(inp, period), [
    { from: '2026-03-02', to: '2026-03-08', notRecorded: 7 }, { from: '2026-03-09', to: '2026-03-15', own: 90, google: 45, notRecorded: 0 }, { from: '2026-03-16', to: '2026-03-16', own: 40, google: 0, notRecorded: 0 },
  ]);
  assert.deepEqual(series(inp, 'ownMinutes', period, 'week'), [undefined, 90, 40]);
  assert.deepEqual(series(inp, 'googleMinutes', period, 'week'), [undefined, 45, 0]);
  assert.deepEqual(hoursBooked(inp, { from: '2026-03-16', to: '2026-03-17' }, 'day').length, 1);
});

test('a day with no count of Google\'s is not recorded, and a count of 0 is 0: two different things', () => {
  const inp = input({ blocks: [own('a', START, 600, 660)], calDays: [google(at(1), 0, 0)] });
  assert.deepEqual(series(inp, 'googleMinutes', { from: START, to: at(1) }, 'day'), [undefined, 0]);
  assert.deepEqual(hoursBooked(inp, { from: START, to: at(1) }, 'day'), [{ from: START, to: START, own: 60, notRecorded: 1 }, { from: at(1), to: at(1), google: 0, notRecorded: 0 }]);
  assert.deepEqual(hoursBooked(inp, week), [{ ...week, own: 60, google: 0, notRecorded: 6 }]);
  const moment = input({ blocks: [own('m', START, 600, 600)] });
  assert.deepEqual(hoursBooked(moment, week), [{ ...week, notRecorded: 7 }], 'a moment holds no hours, which is not 0 hours');
  assert.deepEqual(series(moment, 'ownMinutes', week, 'week'), [undefined]);
});

test('by weekday: the middle of the hours booked on it, over sealed days, yours and Google\'s apart', () => {
  const mondays = [0, 7, 14, 21, 28].map(at);
  const inp = input({
    blocks: [own('a', mondays[0]!, 600, 660), own('a2', mondays[0]!, 700, 730), own('b', mondays[1]!, 600, 720), own('c', mondays[2]!, 600, 630), own('t', at(1), 600, 660)],
    calDays: [google(mondays[0]!, 1, 30), google(mondays[2]!, 1, 90), google(mondays[4]!, 2, 60)],
  });
  const days = bookedByWeekday(inp, { from: START, to: at(34) });
  assert.deepEqual(days.map(d => d.weekday), [0, 1, 2, 3, 4, 5, 6]);
  assert.deepEqual(days[0], { weekday: 0, own: 30, google: 60 }, 'yours over all five Mondays, two of them with nothing booked; Google\'s over the three it was counted on');
  assert.deepEqual(days[1], { weekday: 1, own: 0 }, 'one Tuesday of five had an event, and Google\'s was never counted on one');
  assert.deepEqual(bookedByWeekday(inp, { from: START, to: at(6) })[0], { weekday: 0, own: 90, google: 30 }, 'the events of one day are added');
});

test('by weekday starts at the calendar\'s first day and ends at the last sealed one', () => {
  const edge = (over: Over) => bookedByWeekday(input(over), { from: START, to: addDays(TODAY, 7) }).flatMap(d => (d.own === undefined && d.google === undefined ? [] : [d]));
  assert.deepEqual(edge({ blocks: [own('a', '2026-03-15', 600, 660), own('b', '2026-03-17', 600, 660)] }), [{ weekday: 0, own: 0 }, { weekday: 6, own: 60 }], 'only Sunday the 15th and Monday the 16th');
  assert.deepEqual(edge({ calDays: [google('2026-03-16', 1, 30), google('2026-03-17', 1, 30)] }), [{ weekday: 0, own: 0, google: 30 }]);
  assert.deepEqual(edge({}), []);
  assert.deepEqual(edge({ blocks: [own('b', '2026-03-17', 600, 660)] }), []);
});

test('events with a note: distinct events, however many notes one has, of the events of the sealed days', () => {
  const inp = writes({
    entries: [entry('1', START, { event: 'a' }), entry('2', START, { event: 'a' }), entry('3', at(1), { event: 'g|x' }), entry('4', at(1), { event: 'g|x' }), entry('5', at(1)), entry('6', at(2), { event: 'c', trashedAt: 1 }), entry('7', START, { event: 'blocks|b' }), entry('8', at(3), { event: 'blocks|a' }), entry('9', at(8), { event: 'g|x' })],
  }, { blocks: [own('a', START, 600, 660), own('b', START, 700, 700), own('c', at(2), 600, 660)], calDays: [google(START, 0, 0), google(at(1), 4, 60), ...[2, 3, 4, 5, 6].map(n => google(at(n), 0, 0))] });
  assert.deepEqual(eventsWithNote(inp, week), { withNote: 3, events: 7 });
  assert.deepEqual(eventsWithNote(inp, { from: at(1), to: at(1) }), { withNote: 1, events: 4 });
  assert.equal(eventsWithNote(inp, { from: at(7), to: at(9) })!.withNote, 0, 'a second note about an event is not a second event');
  assert.deepEqual(eventsWithNote({ ...inp, calDays: [google(START, 0, 0), google(at(1), 4, 60)] }, week), { withNote: 3, events: 7, notCounted: 5 });
});

test('a note counts for its event\'s own day, and nothing of a day that can still change', () => {
  const y = addDays(TODAY, -1);
  const inp = writes({ entries: [entry('1', at(3), { event: 'later' }), entry('2', at(1), { event: 'ahead' }), entry('3', y, { event: 'g|y' }), entry('4', y, { event: 'late note' }), entry('5', addDays(TODAY, -2), { event: 'g|s' })] },
    { blocks: [own('later', at(8), 600, 660), own('ahead', TODAY, 600, 660), own('late note', at(8), 700, 760)], calDays: [google(y, 3, 30), google(addDays(TODAY, -2), 3, 30)] });
  assert.deepEqual(eventsWithNote(inp, week), { withNote: 0, events: 0 });
  assert.deepEqual(eventsWithNote(inp, { from: at(7), to: at(13) }), { withNote: 1, events: 2 });
  assert.deepEqual(eventsWithNote(inp, { from: START, to: TODAY }), { withNote: 2, events: 5 });
});

// ---------------------------------------------------------------- the sentences

const WRITING_FORMS: readonly SentenceForm[] = ['writingWeeks', 'timeAtPage', 'wordsByDay', 'writingYear', 'whenIWrite', 'booksKinds', 'tags', 'devices', 'writingDays', 'longestEntries', 'eventsWithNote'];
const WAITING = 'Your counts will show here after a few days.';

test('each chart has its one line, in plain counts', () => {
  const says: readonly [SentenceForm, Record<string, number>, string][] = [
    ['month', { month: 11 }, 'Counts for November. Not a grade.'],
    ['month', { month: 13 }, 'Counts for this month. Not a grade.'],
    ['commitment', { did: 42, longestRun: 9, runNow: 3 }, 'Done on 42 days. The longest run is 9 days. The run now is 3 days.'],
    ['commitment', { did: 1, longestRun: 1 }, 'Done on 1 day. The longest run is 1 day.'],
    ['yearGrid', { done: 1200, partly: 14, rest: 1 }, 'Done on 1,200 days, partly on 14 days, 1 day planned off.'],
    ['yearGrid', { rest: 3 }, '3 days planned off.'],
    ['yearGrid', { done: 0, partly: 2, rest: 0 }, 'Partly on 2 days.'],
    ['commitmentMonth', { commitments: 3, days: 17 }, '3 commitments over 17 days.'],
    ['byWeekday', { weekday: 0, done: 9, asked: 12 }, 'Done most often on Mondays: 9 times, asked 12 times.'],
    ['byWeekday', { weekday: 6, done: 1 }, 'Done most often on Sundays: 1 time.'],
    ['byWeekday', { weekday: 7, done: 9, asked: 12 }, WAITING],
    ['whenTicked', { hour: 23 }, 'Ticked most often between 23:00 and 00:00.'],
    ['whenTicked', { hour: 24 }, WAITING],
    ['wakeLights', { middle: 400, longer: 412.4 }, 'The middle of the last full week is 06:40. Your longer average is 06:52.'],
    ['wakeLights', { middle: 1470 }, 'The middle of the last full week is 00:30.'],
    ['wakeLights', { middle: 0 }, 'The middle of the last full week is 00:00.'],
    ['doneAgainstPlan', { done: 690, planned: 840, weeks: 12 }, '11 h 30 done and 14 h planned over the last twelve weeks.'],
    ['doneAgainstPlan', { planned: 45, weeks: 1 }, '45 min planned over the last week.'],
    ['byTitle', { done: 125, titles: 4 }, '2 h 05 done, under 4 titles.'],
    ['together', { withDays: 35, withoutDays: 20 }, 'These two tend to go together: 35 days with, 20 days without. A pattern, not proof.'],
    ['months', { days: 63 }, 'Something in Focus was done on 63 days.'],
    ['writingWeeks', { words: 19300, weeks: 12 }, 'About 1,600 words a week over the last twelve weeks.'],
    ['writingWeeks', { words: 5, weeks: 52 }, '5 words added over the last 52 weeks.'],
    ['timeAtPage', { minutes: 1590, weeks: 12 }, 'About 2 h 10 a week at the page over the last twelve weeks.'],
    ['timeAtPage', { minutes: 1, weeks: 12 }, '1 min at the page over the last twelve weeks.'],
    ['wordsByDay', { words: 6400, days: 14 }, '6,400 words added on 14 days.'],
    ['writingYear', { days: 140 }, 'Writing on 140 days.'],
    ['whenIWrite', { hour: 7 }, 'You begin most often between 07:00 and 08:00.'],
    ['booksKinds', { entries: 152, books: 2, words: 61000 }, '152 entries in 2 books, 61,000 words long together.'],
    ['booksKinds', { entries: 1, books: 1 }, '1 entry in 1 book.'],
    ['booksKinds', { entries: 1, books: 1, words: 300 }, '1 entry in 1 book, 300 words long.'],
    ['tags', { tags: 12, entries: 31 }, '12 tags. The most used is on 31 entries.'],
    ['tags', { tags: 1, entries: 1 }, '1 tag, on 1 entry.'],
    ['devices', { sittings: 201, devices: 2 }, '201 sittings on 2 kinds of device.'],
    ['devices', { sittings: 1, devices: 1 }, '1 sitting on 1 kind of device.'],
    ['writingDays', { total: 140, longest: 12 }, 'Writing on 140 days. The longest run is 12 days.'],
    ['writingDays', { total: 140, longest: 12, now: 2 }, 'Writing on 140 days. The longest run is 12 days. The run now is 2 days.'],
    ['longestEntries', { words: 1840 }, 'The longest is 1,840 words long.'],
    ['hoursBooked', { own: 6480, google: 4320, weeks: 12 }, 'About 9 h a week of your own and 6 h a week from Google over the last twelve weeks, up to the day before yesterday.'],
    ['hoursBooked', { google: 60, weeks: 1 }, '1 h from Google over the last week, up to the day before yesterday.'],
    ['hoursBooked', { own: 5, google: 600, weeks: 12 }, '5 min of your own and 10 h from Google over the last twelve weeks, up to the day before yesterday.'],
    ['hoursBooked', { own: 6480, google: 4320, weeks: 12, notRecorded: 5 },
      '108 h of your own and 72 h from Google over the last twelve weeks, up to the day before yesterday. Google\u2019s part is not recorded on 5 days.'],
    ['hoursBooked', { own: 0, google: 4320, weeks: 12 }, 'About 6 h a week from Google over the last twelve weeks, up to the day before yesterday.'],
    ['hoursBooked', { own: 6480, weeks: 12, notRecorded: 84 }, 'About 9 h a week of your own over the last twelve weeks, up to the day before yesterday.'],
    ['weekdayHours', { weekday: 6, own: 180, google: 0 }, 'On Sundays the middle value is 3 h of your own.'],
    ['weekdayHours', { weekday: 0, own: 180, google: 95 }, 'On Mondays the middle value is 3 h of your own and 1 h 35 from Google.'],
    ['eventsWithNote', { withNote: 7, events: 41 }, '7 of 41 events have a note.'],
    ['eventsWithNote', { withNote: 1, events: 1 }, '1 of 1 event has a note.'],
    ['eventsWithNote', { withNote: 1, events: 0 }, '1 event has a note.'],
    ['eventsWithNote', { withNote: 7, events: 6 }, '7 events have a note.'],
    ['eventsWithNote', { withNote: 7, events: 41, notCounted: 3 }, '7 events have a note.'],
    ['eventsWithNote', { withNote: 0, events: 41 }, '41 events on the calendar.'],
    ['eventsWithNote', { withNote: 0, events: 41, notCounted: 3 }, 'At least 41 events on the calendar.'],
  ];
  for (const [form, numbers, words] of says) assert.equal(sentence(form, numbers), words);
  assert.deepEqual([...new Set(says.map(([form]) => form))].sort(), [...SENTENCE_FORMS].sort(), 'every form is said once here');
});

test('with nothing to count, a line says that counts will come, and never that there was none', () => {
  for (const form of SENTENCE_FORMS) {
    if (form === 'month') continue;
    const zeros = Object.fromEntries(['did', 'longestRun', 'done', 'partly', 'rest', 'asked', 'planned', 'withDays', 'withoutDays', 'days', 'words', 'minutes', 'entries', 'books', 'tags', 'sittings', 'devices', 'total', 'longest', 'own', 'google', 'withNote', 'events', 'commitments', 'titles'].map(k => [k, 0]));
    assert.equal(sentence(form, zeros), WAITING, form);
    assert.equal(sentence(form, {}), WAITING, form);
  }
});

const KEYS = ['month', 'did', 'longestRun', 'runNow', 'done', 'partly', 'rest', 'commitments', 'days', 'weekday', 'asked', 'hour', 'middle', 'longer', 'planned', 'weeks', 'titles', 'withDays', 'withoutDays',
  'words', 'minutes', 'entries', 'books', 'tags', 'sittings', 'devices', 'total', 'longest', 'now', 'own', 'google', 'withNote', 'events', 'notRecorded', 'notCounted'];

test('no line holds a share, blame, a comparison with a day or a word that belittles, whatever the numbers', () => {
  const number = fc.oneof(fc.nat(30), fc.nat(100_000), fc.double({ min: 0, max: 5000, noNaN: true }), fc.constantFrom(NaN, Infinity, -1, 1e300));
  fc.assert(fc.property(fc.constantFrom(...SENTENCE_FORMS), fc.dictionary(fc.constantFrom(...KEYS), number, { minKeys: 0, maxKeys: KEYS.length }), (form, numbers) => {
    const line = sentence(form, numbers);
    assert.match(line, /^[A-Z0-9].*\.$/);
    for (const word of ['%', 'streak', 'missed', 'behind', 'should', '!', 'percent', 'than', 'NaN', 'undefined', 'Infinity', 'e+', '-']) assert.ok(!line.includes(word), `${form}: ${line}`);
    if (WRITING_FORMS.includes(form)) for (const word of ['only', 'just', 'down', 'less than', 'without', 'no ', 'none', 'not ', 'empty']) assert.ok(!line.toLowerCase().includes(word), `${form}: ${line}`);
    assert.ok(!/(^|[^\d,:.])0 (?!min)/.test(line), `never a count of 0: ${line}`);
  }), { numRuns: 3000 });
});

// ---------------------------------------------------------------- whatever the record holds

const CANARY = 'CANARY-TEST';
const WHOLE = { numRuns: 40 };                                           // each run asks for every number of a whole record
const arbDate = (min: number, max: number) => fc.integer({ min, max }).map(at);
const KEPT_DAYS = 45;

const arbRecord = fc.record({
  n: fc.integer({ min: 3, max: 50 }),
  world: fc.tuple(arbTracked('h0', KEPT_DAYS), arbTracked('h1', KEPT_DAYS), arbTracked('h2', KEPT_DAYS)),
  days: fc.uniqueArray(fc.record({ date: arbDate(0, 52), closedAt: fc.option(fc.constant(1), { nil: undefined }), lightsOut: fc.option(fc.integer({ min: 1300, max: 1600 }), { nil: undefined }), restDay: fc.boolean() }), { selector: d => d.date, maxLength: 40 }),
  blocks: fc.array(fc.record({
    date: arbDate(0, 52), start: fc.integer({ min: 300, max: 1200 }), length: fc.constantFrom(0, 30, 75), by: fc.boolean(), log: fc.boolean(), private: fc.boolean(), title: fc.constantFrom('A', 'B', undefined),
    done: fc.option(fc.record({ state: fc.constantFrom('did' as const, 'partly' as const), said: fc.option(fc.nat(90), { nil: undefined }), hour: fc.nat(23) }), { nil: undefined }),
    habit: fc.constantFrom(undefined, undefined, 'h0'),
  }), { maxLength: 14 }),
  calDays: fc.uniqueArray(fc.record({ date: arbDate(0, 52), gN: fc.nat(5), gMin: fc.nat(300) }), { selector: c => c.date, maxLength: 40 }),
  entries: fc.array(fc.record({ date: arbDate(-20, 52), book: fc.constantFrom('diary', 'stories'), kind: fc.constantFrom('free', 'log', 'own'), closed: fc.boolean(), event: fc.constantFrom(undefined, 'b0', 'b1', 'g1', 'g2'), trashed: fc.nat(5), adopts: fc.nat(3) }), { maxLength: 10 }),
  oldPages: fc.array(fc.record({ date: arbDate(-20, 10), hour: fc.nat(23), trashed: fc.nat(5) }), { maxLength: 5 }),
  sessions: fc.array(fc.record({ entry: fc.nat(9), date: arbDate(-5, 52), hour: fc.nat(23), mins: fc.nat(50), wordsFrom: fc.nat(500), wordsTo: fc.nat(500), on: fc.constantFrom('pc', 'phone', undefined) }), { maxLength: 14 }),
  continued: fc.array(fc.record({ entry: fc.nat(9), date: arbDate(0, 52) }), { maxLength: 8 }),
  tags: fc.array(fc.record({ entry: fc.nat(9), tag: fc.constantFrom('walks', 'Walks', 'art') }), { maxLength: 8 }),
  photos: fc.array(fc.nat(9), { maxLength: 6 }),
  lengths: fc.array(fc.tuple(fc.nat(9), fc.nat(2000)), { maxLength: 6 }),
  tz: fc.constantFrom('Europe/London', 'Asia/Tokyo'),
});
type Made = Parameters<Parameters<typeof arbRecord.map>[0]>[0];

/** An invented record. Every text a real one could hold is there too, each with the canary in it. */
function made(r: Made, o: { readonly words?: boolean; readonly runNow?: boolean } = {}): InsightsInput {
  const old = r.oldPages.map((p, i) => ({ id: uuidv7(utc(p.date, p.hour), new Uint8Array(16).fill(i)), date: p.date, ...(p.trashed === 0 && { trashedAt: 1 }) }));
  const entries = r.entries.map((e, i) => {
    const page = e.adopts === 0 ? old[i] : undefined;
    return { ...entry(page?.id ?? `e${i}`, page?.date ?? e.date, { book: e.book, kind: e.kind, closed: e.closed }), ...(e.event !== undefined && { event: e.event }), ...(e.trashed === 0 && { trashedAt: 1 }), ...(page && { adopts: page.id }), title: CANARY, body: CANARY };
  });
  const id = (i: number) => entries[i]?.id ?? old[i - entries.length]?.id ?? `gone${i}`;
  if (old[0] && r.entries[0]?.adopts === 1) entries.push({ ...entry('second', at(1), { adopts: old[0].id, book: 'letters', kind: 'dream' }), title: CANARY, body: CANARY });
  return input({
    today: at(r.n), tz: r.tz, habits: r.world.map(t => t.habit), days: r.days.map(d => ({ ...d, intent: CANARY })), calDays: r.calDays,
    seen: r.world.flatMap(t => history(t.habit.id, t.cells)).map((x, i) => ({ ...x, loggedAt: utc(x.date, i % 24) })),
    blocks: [own('b0', START, 600, 660), own('b1', at(1), 600, 645), ...r.blocks.map((b, i) => own(`c${i}`, b.date, b.start, b.start + b.length, {
      ...(b.by && b.length > 0 && { kind: 'by' as const }), origin: b.log ? 'log' : 'plan', private: b.private, title: b.private ? CANARY : b.title, ...(b.habit !== undefined && { habitId: b.habit }),
      ...(b.done && { done: { state: b.done.state, loggedAt: utc(b.date, b.done.hour), ...(b.done.said !== undefined && { didStart: b.start, didEnd: b.start + b.done.said }) } }),
    }))],
    flags: { ...FLAGS, writingRunNow: o.runNow ?? true },
    ...(o.words !== false && { writing: words({
      entries, oldPages: old, sessions: r.sessions.map(s => sat(s.date, s.hour, 0, s.mins, s.wordsFrom, s.wordsTo, { entry: id(s.entry), ...(s.on !== undefined && { on: s.on }) })),
      continued: r.continued.map(c => ({ entry: id(c.entry), date: c.date })), tags: r.tags.map(t => ({ entry: id(t.entry), tag: t.tag })), photos: r.photos.map(i => ({ entry: id(i) })),
      lengths: new Map(r.lengths.map(([i, n]) => [id(i), n])),
    }) }),
  });
}

/** What the calendar says: everything here ends at the last sealed day. */
const ofCalendar = (i: InsightsInput) => {
  const all = { from: at(-20), to: at(60) };
  return {
    bars: hoursBooked(i, all), days: hoursBooked(i, { from: at(2), to: at(30) }, 'day'), months: hoursBooked(i, all, 'month'), weekdays: bookedByWeekday(i, all), notes: eventsWithNote(i, all),
    facts: ['2026-01', '2026-02'].map(m => monthFacts(i, m).filter(f => ['events', 'addedAfterwards', 'ownMinutes', 'googleMinutes', 'eventsWithNote'].includes(f.noun))),
  };
};
/** What the pages' lengths give: how long they are now. */
const ofLengths = (i: InsightsInput) => ({ longest: longestEntries(i, { from: at(-20), to: at(60) }), books: booksAndKinds(i, { from: at(-20), to: at(60) }).books, asked: monthFacts(i, '2026-01', i.today, { wordsLong: true }) });
/** Everything else but the lifetime figures: it ends at the last ended day. */
const ofEnded = (i: InsightsInput) => {
  const all = { from: at(-20), to: at(60) }, grains = ['day', 'week', 'month'] as const, ids = ['h0', 'h1', 'h2'];
  return {
    series: [...ids.flatMap(id => [`habit:${id}`, `partly:${id}`] as const), 'lightsOut', 'plannedMinutes', 'doneMinutes', 'unplannedMinutes', 'wordsAdded', 'minutesAtPage'].map(w => grains.map(g => series(i, w as Parameters<typeof series>[1], all, g))),
    lines: [weeklyLine(i, 'habit:h0'), weeklyLine(i, 'lightsOut')], cells: ids.map(id => cells(i, id, all)), month: commitmentMonth(i, '2026-01'), weekdays: ids.map(id => byWeekday(i, id, all)), ticked: whenTicked(i, all),
    together: together(i), shape: shapeOfMonths(i), titles: ownByTitle(i, all), facts: ['2025-12', '2026-01', '2026-02'].map(m => monthFacts(i, m)),
    writing: { days: writingDays(i, all), run: longestWritingRun(i), figures: writingFigures(i), hours: whenIWrite(i, all), kinds: booksAndKinds(i, all).kinds, tags: tagCounts(i, all), devices: byDevice(i, all) },
  };
};
const everything = (i: InsightsInput) => ({ ...ofEnded(i), calendar: ofCalendar(i), lengths: ofLengths(i), figures: ['h0', 'h1', 'h2'].map(id => commitmentFigures(i, id)), offered: offered(i).map(c => c.id) });

/** The record without anything dated on or after a day. */
function before(i: InsightsInput, date: LocalDate): InsightsInput {
  const w = i.writing;
  const early = <T extends { readonly date: LocalDate }>(xs: readonly T[]): T[] => xs.filter(x => x.date < date);
  return {
    ...i, index: indexObservations(early([...i.index.values()])), days: early(i.days), calDays: early(i.calDays), blocks: i.blocks.filter(b => b.localDate! < date),
    ...(w && { writing: { ...w, entries: early(w.entries), oldPages: early(w.oldPages), continued: early(w.continued), sessions: w.sessions.filter(s => s.from < utc(date, 4) - (i.tz === 'Asia/Tokyo' ? 9 * 3_600_000 : 0)) } }),
  };
}

test('today is in nothing: a record without today\'s rows, or any after them, says the same', () => {
  fc.assert(fc.property(arbRecord, r => {
    const inp = made(r);
    assert.deepEqual(ofEnded(before(inp, inp.today)), ofEnded(inp));
  }), WHOLE);
});

test('the calendar\'s numbers hold nothing of yesterday either: a day that can still change is in none of them', () => {
  fc.assert(fc.property(arbRecord, r => {
    const inp = made(r);
    assert.deepEqual(ofCalendar(before(inp, lastEndedDay(inp.today))), ofCalendar(inp));
  }), WHOLE);
});

test('the order the rows come in changes nothing', () => {
  fc.assert(fc.property(arbRecord, fc.infiniteStream(fc.nat(1_000_000)), (r, dice) => {
    const mix = <T>(xs: readonly T[]): T[] => xs.map(x => ({ x, k: dice.next().value as number })).sort((a, b) => a.k - b.k).map(p => p.x);
    const inp = made(r), w = inp.writing!;
    const mixed: InsightsInput = {
      ...inp, habits: mix(inp.habits), index: new Map(mix([...inp.index])), days: mix(inp.days), blocks: mix(inp.blocks), calDays: mix(inp.calDays),
      writing: { ...w, entries: mix(w.entries), oldPages: mix(w.oldPages), sessions: mix(w.sessions), continued: mix(w.continued), tags: mix(w.tags), photos: mix(w.photos), lengths: new Map(mix([...w.lengths!])) },
    };
    assert.deepEqual(everything(mixed), everything(inp));
  }), WHOLE);
});

/** Every number in an answer, with the name it is under. */
function numbersIn(value: unknown, name = ''): [string, number][] {
  if (typeof value === 'number') return [[name, value]];
  if (Array.isArray(value)) return value.flatMap(v => numbersIn(v, name));
  return value !== null && typeof value === 'object' ? Object.entries(value).flatMap(([k, v]) => numbersIn(v, k)) : [];
}
const namesIn = (value: unknown): string[] => (value !== null && typeof value === 'object' ? Object.entries(value).flatMap(([k, v]) => [k, ...namesIn(v)]) : []);

test('no answer holds a share: every number is a whole count, but for averages in a unit and Look back\'s halves', () => {
  fc.assert(fc.property(arbRecord, r => {
    const inp = { ...made(r), today: at(75) };                            // late enough for Together
    const all = everything(inp);
    const { shape, together: pairs, ...rest } = all;
    for (const [name, n] of numbersIn(rest)) assert.ok(Number.isInteger(n) && n >= 0, `${name}: ${n}`);
    for (const [name, n] of numbersIn(shape)) assert.ok(Number.isInteger(n * 2), `${name}: ${n}`);
    for (const p of pairs) {
      const then = inp.habits.find(h => h.id === p.then)!;
      assert.equal(p.withValue === undefined, then.kind === 'tri');
      assert.equal(p.withDone === undefined, then.kind !== 'tri');
      assert.ok((p.withDone ?? 0) <= p.withDays && (p.withoutDone ?? 0) <= p.withoutDays && Number.isInteger(p.withDone ?? 0));
    }
    assert.ok(!namesIn(all).some(k => /share|ratio|percent|rate|bookedMinutes/i.test(k)));
  }), WHOLE);
});

test('no words come out: not a title, a line or a tag of a closed entry, and a private event\'s title only where the words are', () => {
  fc.assert(fc.property(arbRecord, r => {
    assert.ok(!JSON.stringify(everything(made(r, { words: false }))).includes(CANARY));
    const { titles: _titles, ...rest } = everything(made(r));
    assert.ok(!JSON.stringify(rest).includes(CANARY));
  }), WHOLE);
});

// Nothing here takes text: the shapes that come in have no place for a title, a body or a caption.
type Texts<T> = Extract<keyof T, 'title' | 'body' | 'text' | 'caption' | 'intent' | 'remark'>;
const _noText: [Texts<InsightsInput>, Texts<WritingInput>, Texts<WritingEntry>, Texts<Sitting>, Texts<WritingInput['oldPages'][number]>, Texts<DayFact>] extends [never, never, never, never, never, never] ? true : false = true;
void _noText;

test('the same thing counted two ways is the same number', () => {
  fc.assert(fc.property(arbRecord, r => {
    const inp = made(r), all = { from: at(-20), to: inp.today };
    const total = (xs: readonly (number | undefined)[]) => xs.reduce<number>((s, x) => s + (x ?? 0), 0);
    const figures = writingFigures(inp)!, months = ['2025-12', '2026-01', '2026-02'].map(m => monthFacts(inp, m));
    const inMonths = (noun: Fact['noun']) => total(months.map(f => fact(f, noun)?.count));
    for (const what of ['wordsAdded', 'plannedMinutes', 'doneMinutes', 'ownMinutes', 'googleMinutes'] as const) {
      assert.equal(total(series(inp, what, all, 'day')), total(series(inp, what, all, 'week')), what);
      assert.equal(total(series(inp, what, all, 'day')), total(series(inp, what, all, 'month')), what);
    }
    assert.equal(total(series(inp, 'wordsAdded', all, 'week')), figures.wordsAdded?.count ?? 0);
    assert.equal(inMonths('wordsAdded'), figures.wordsAdded?.count ?? 0);
    assert.equal(inMonths('entries'), figures.entries);
    assert.equal(inMonths('writingDays'), longestWritingRun(inp)!.total);
    assert.equal(writingDays(inp, all).length, longestWritingRun(inp)!.total);
    assert.equal(inMonths('ownMinutes'), total(hoursBooked(inp, all).map(b => b.own)));
    assert.equal(inMonths('googleMinutes'), total(hoursBooked(inp, all).map(b => b.google)));
    assert.equal(inMonths('events'), eventsWithNote(inp, all)!.events);
    const { books, kinds } = booksAndKinds(inp, all);
    assert.deepEqual([total(books.map(b => b.entries)), total(kinds.map(k => k.entries))], [figures.entries, figures.entries]);
    assert.equal(total(byDevice(inp, all).map(d => d.minutes)), figures.minutesAtPage?.count ?? 0);
    const titles = ownByTitle(inp, all);
    assert.deepEqual([total(titles.map(t => t.planned)), total(titles.map(t => t.done)), total(titles.map(t => t.unplanned))],
      (['plannedMinutes', 'doneMinutes', 'unplannedMinutes'] as const).map(w => total(series(inp, w, all, 'week'))));
  }), WHOLE);
});

test('the entries counted are the ones the Diary lists', () => {
  fc.assert(fc.property(arbRecord, r => {
    const inp = made(r), all = { from: at(-20), to: at(60) }, rows = listed(inp), { books, kinds } = booksAndKinds(inp, all);
    assert.equal(writingFigures(inp)!.entries, rows.length);
    assert.deepEqual(Object.fromEntries(books.map(b => [b.book, b.entries]).sort()), tally(rows.map(row => row.book)));
    assert.deepEqual(Object.fromEntries(kinds.map(k => [k.kind, k.entries]).sort()), tally(rows.map(row => row.kindWord)));
    const days = new Set(writingDays(inp, all));
    assert.ok(rows.every(row => days.has(row.date)));
  }), RUNS);
});

test('an empty record has no number to show anywhere: gaps and empty lists, never a 0', () => {
  const inp = input({ writing: words() });
  const said = { ...ofEnded(inp), calendar: ofCalendar(inp), lengths: ofLengths(inp) };
  const zero = numbersIn(said).filter(([name]) => !['weekday', 'asked', 'lead', 'level', 'done', 'notRecorded', 'total', 'longest', 'entries', 'withNote', 'events'].includes(name));
  assert.deepEqual(zero, []);
  assert.deepEqual(said.facts, [[], [], []]);
});
