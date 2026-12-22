// The calendar's rules (src/rules/calendar.ts): each day of a month or a week as data, worked out from
// the record. All data here is invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fc from 'fast-check';
import {
  commitmentsCalendar, isEmpty, monthDays, plannerCalendar, recordedDays, weekDays, type CalDay, type DayFacts,
} from '../../src/rules/calendar.ts';
import type { DayModel } from '../../src/rules/dayPage.ts';
import type { CalendarSource } from '../../src/rules/modules.ts';
import { diaryCalendar } from '../../src/rules/diary.ts';
import { instanceKey, type BlockRow, type ShapeVersion } from '../../src/rules/timetable.ts';
import { indexObservations } from '../../src/rules/state.ts';
import { addDays, weekdayOf } from '../../src/rules/dates.ts';
import type { Habit, LocalDate, Observation } from '../../src/rules/types.ts';
import { habit, mood, read, scheduled, START, walk, WEEKDAYS } from './fixtures.ts';

const RUNS = { numRuns: 200 };
const TODAY = '2026-01-21';                                              // a Wednesday; START is Monday 5 January
const NONE: ReadonlySet<LocalDate> = new Set();
const facts = (o: Partial<DayFacts> = {}): DayFacts => ({ start: START, today: TODAY, restDays: NONE, recorded: NONE, ...o });
const own = (key: string, date: LocalDate, start: number, end: number, more: Partial<BlockRow> = {}): BlockRow =>
  ({ key, localDate: date, start, end, kind: end > start ? 'stretch' : 'moment', title: key, ...more });
const model = (rows: readonly BlockRow[], o: { versions?: readonly ShapeVersion[]; habits?: readonly Habit[]; seen?: readonly Observation[] } = {}): DayModel & { today: LocalDate } =>
  ({ versions: o.versions ?? [], rows, input: { habits: o.habits ?? [], index: indexObservations(o.seen ?? []) }, today: TODAY });
const day = (days: readonly CalDay[], date: LocalDate): CalDay => days.find(d => d.date === date)!;

// ---------------------------------------------------------------- the grid

test('a month is whole weeks from Monday, the days around it marked as not its own', () => {
  const days = monthDays('2026-01', [], facts());                        // 1 January 2026 is a Thursday, the 31st a Saturday
  assert.equal(days.length, 35);
  assert.deepEqual([days[0]!.date, days.at(-1)!.date], ['2025-12-29', '2026-02-01']);
  assert.deepEqual(days.filter(d => !d.inMonth).map(d => d.date), ['2025-12-29', '2025-12-30', '2025-12-31', '2026-02-01']);
  assert.equal(monthDays('2027-02', [], facts()).length, 28, 'a February that starts on a Monday is four weeks');
  assert.equal(monthDays('2026-08', [], facts()).length, 42, 'and some months touch six');
  assert.equal(monthDays('2028-02', [], facts()).filter(d => d.inMonth).length, 29);
  assert.equal(monthDays('2026-12', [], facts()).at(-1)!.date, '2027-01-03');
});

test('any month: every one of its days once, in order, in full weeks', () => {
  fc.assert(fc.property(fc.integer({ min: 2020, max: 2060 }), fc.integer({ min: 1, max: 12 }), (y, m) => {
    const name = `${y}-${String(m).padStart(2, '0')}`;
    const days = monthDays(name, [], facts());
    assert.equal(days.length % 7, 0);
    assert.equal(weekdayOf(days[0]!.date), 0);
    days.forEach((d, i) => assert.equal(d.date, addDays(days[0]!.date, i)));
    const mine = days.filter(d => d.inMonth);
    assert.deepEqual(mine.map(d => d.date.slice(0, 7)), mine.map(() => name));
    assert.equal(mine.length, new Date(Date.UTC(y, m, 0)).getUTCDate());
    assert.ok(days.findIndex(d => d.inMonth) < 7 && days.length - 1 - days.findLastIndex(d => d.inMonth) < 7, 'no week with none of its days');
  }), RUNS);
});

test('a week is the seven days from Monday that hold the date, none of them set apart', () => {
  for (const date of ['2026-01-26', '2026-01-29', '2026-02-01']) {
    const days = weekDays(date, [], facts());
    assert.deepEqual([days.length, days[0]!.date, days[6]!.date], [7, '2026-01-26', '2026-02-01']);
    assert.ok(days.every(d => d.inMonth));
  }
});

// ---------------------------------------------------------------- what kind of day

test('each day is one of six kinds', () => {
  const f = facts({ restDays: new Set(['2026-01-10', '2026-01-24']), recorded: new Set(['2026-01-09', '2026-01-10', TODAY, '2026-01-01']) });
  const days = monthDays('2026-01', [], f);
  const is = (date: LocalDate) => day(days, date).status;
  assert.equal(is('2026-01-04'), 'before-start');
  assert.equal(is('2026-01-01'), 'before-start', 'whatever was recorded before the first day');
  assert.equal(is(START), 'empty', 'the first day is a day like any other');
  assert.equal(is('2026-01-09'), 'recorded');
  assert.equal(is('2026-01-10'), 'rest', 'also when something was recorded on it');
  assert.equal(is(TODAY), 'today');
  assert.equal(is('2026-01-22'), 'future');
  assert.equal(is('2026-01-24'), 'future', 'a rest day ahead is still ahead');
});

test('an empty day is a past one with nothing recorded; today, a day ahead and a rest day never are', () => {
  const f = facts({ restDays: new Set(['2026-01-10']), recorded: new Set(['2026-01-09']) });
  assert.deepEqual(['2026-01-04', '2026-01-08', '2026-01-09', '2026-01-10', '2026-01-20', TODAY, '2026-01-22'].map(d => isEmpty(d, f)),
    [false, true, false, false, true, false, false]);
});

test('recorded: an answer, a plan, a tick on a row of the day, or a closed day; an untouched row is not', () => {
  const seen: Observation[] = [{ habitId: 'walk', date: '2026-01-06', value: 'not' }, { habitId: 'walk', date: '2026-01-07', planned: 'rest' }, { habitId: 'walk', date: '2026-01-08' }];
  const rows: BlockRow[] = [
    own('a', '2026-01-09', 600, 660, { done: { state: 'partly' } }), own('b', '2026-01-12', 600, 660, { title: 'planned only' }),
    { key: instanceKey('2026-01-13', 'work'), done: { state: 'did' } }, { key: instanceKey('2026-01-14', 'work'), title: 'renamed' },
    { key: instanceKey('2026-01-15', 'work'), done: { state: 'did' }, hidden: true }, { key: instanceKey('2026-01-16', 'work'), done: { state: 'did' }, deleted: true },
  ];
  assert.deepEqual([...recordedDays(indexObservations(seen), rows, ['2026-01-19'])].sort(),
    ['2026-01-06', '2026-01-07', '2026-01-09', '2026-01-13', '2026-01-19']);
});

// ---------------------------------------------------------------- the planner in a cell

const work: ShapeVersion = {
  id: 'v', from: START, stamp: [1, 0, 'a'], weekend: [],
  weekday: [{ tk: 'up', kind: 'moment', start: 360, end: 360, label: 'Up', counts: true }, { tk: 'office', kind: 'stretch', start: 600, end: 1080, label: 'Office', counts: true },
    { tk: 'tea', kind: 'stretch', start: 480, end: 495, label: 'Tea' }, { tk: 'study', kind: 'stretch', start: 540, end: 600, label: 'Study', counts: true }],
};

test('key rows: the day’s own first, in order of time, then the template’s counted stretches; three, and how many more', () => {
  const rows = [own('late', TODAY, 1200, 1260), own('early', TODAY, 420, 420)];
  const cell = (r: readonly BlockRow[]) => { const d = day(monthDays('2026-01', [plannerCalendar(model(r, { versions: [work] }))], facts()), TODAY); return [d.keyRows.map(k => k.title), d.more]; };
  assert.deepEqual(cell(rows), [['early', 'late', 'Study'], 1]);
  assert.deepEqual(cell([]), [['Study', 'Office'], 0]);
  assert.deepEqual(cell([own('found', TODAY, 700, 730, { origin: 'log' }), ...rows, own('x', TODAY, 1300, 1310)]), [['early', 'found', 'late'], 3], 'a thing added afterwards is one of the day’s own');
});

test('a private row in a cell has no title where the words are not', () => {
  const { title: _title, ...noTitle } = own('p', TODAY, 600, 660, { private: true });
  const [cell] = weekDays(TODAY, [plannerCalendar(model([noTitle]))], facts()).filter(d => d.date === TODAY);
  assert.deepEqual(cell!.keyRows, [{ ref: 'blocks|p', title: undefined }]);
});

test('the strip says when the day’s stretches sit, in order; moments and deadlines are not on it', () => {
  const rows = [own('b', TODAY, 900, 960), own('a', TODAY, 600, 660), own('m', TODAY, 700, 700), own('by', TODAY, 500, 1000, { kind: 'by' }), own('night', TODAY, 1320, 1500)];
  const strip = plannerCalendar(model(rows)).strip!(TODAY);
  assert.deepEqual(strip.map(s => [s.from, s.to]), [[600, 660], [900, 960], [1320, 1500]]);
  const added = plannerCalendar(model([...rows, own('found', TODAY, 800, 830, { origin: 'log' })])).strip!(TODAY);
  assert.deepEqual(added.map(s => s.from), [600, 800, 900, 1320], 'what was added afterwards sat somewhere too');
});

test('the strip starts at the waking row: what lies before it is cut off', () => {
  const up = habit({ id: 'rise', kind: 'time', schedule: scheduled([0, 1, 2, 3, 4, 5, 6], START, 'morning') });
  const rows = [own('up', TODAY, 360, 360, { habitId: 'rise' }), own('over', TODAY, 300, 400), own('before', TODAY, 200, 260), own('ends', TODAY, 330, 360)];
  assert.deepEqual(plannerCalendar(model(rows, { habits: [up] })).strip!(TODAY).map(s => [s.from, s.to]), [[360, 400]]);
});

test('what was added afterwards is on the strip whole, also before the first row that was planned', () => {
  const rows = [own('plan', TODAY, 840, 900), own('walk', TODAY, 420, 480, { origin: 'log' }), own('call', TODAY, 810, 870, { origin: 'log' })];
  const spans = (r: readonly BlockRow[]) => plannerCalendar(model(r)).strip!(TODAY).map(s => [s.from, s.to]);
  assert.deepEqual(spans(rows), [[420, 480], [810, 870], [840, 900]]);
  assert.deepEqual(spans(rows.slice(1)), [[420, 480], [810, 870]], 'as with nothing planned');
});

test('the strip says done for a day that is over, never for today or a day ahead', () => {
  const at = (date: LocalDate) => plannerCalendar(model([own('a', date, 600, 660, { done: { state: 'did' } }), own('b', date, 700, 760, { done: { state: 'partly' } }), own('c', date, 800, 860)])).strip!(date).map(s => s.done);
  assert.deepEqual(at('2026-01-20'), [true, true, false]);
  assert.deepEqual(at(TODAY), [false, false, false]);
  assert.deepEqual(at('2026-01-22'), [false, false, false]);
});

// ---------------------------------------------------------------- the Focus dots

test('a Focus dot is did, partly, or nothing came of it; none where there is nothing to say yet', () => {
  const on = (o: Partial<Observation>, date = '2026-01-20', h: Habit = walk) =>
    commitmentsCalendar(model([], { habits: [h], seen: [{ habitId: h.id, date, ...o }] })).marks!(date).map(m => m.state);
  assert.deepEqual(on({ value: 'did' }), ['did']);
  assert.deepEqual(on({ value: 'partly' }), ['partly']);
  assert.deepEqual(on({ value: 5 }, '2026-01-20', read), ['partly'], 'minutes are judged as everywhere');
  assert.deepEqual(on({ value: 'not' }), ['not']);
  assert.deepEqual(on({}), ['not'], 'never answered and “not today” are deliberately the same');
  assert.deepEqual(on({ planned: 'rest' }), ['none']);
  assert.deepEqual(on({}, '2026-01-18', { ...walk, schedule: scheduled(WEEKDAYS) }), ['none'], 'a day it is not asked');
  assert.deepEqual([on({}, TODAY), on({ value: 'not' }, TODAY), on({ value: 'did' }, TODAY), on({}, '2026-01-22')], [['none'], ['none'], ['did'], ['none']], 'a day is not judged before it is over');
});

test('only what was in Focus that day has a dot, three at most, never mood', () => {
  const later = habit({ id: 'later', kind: 'tri', tierHistory: [{ tier: 'log', from: START }, { tier: 'focus', from: '2026-01-15' }] });
  const gone = habit({ id: 'gone', kind: 'tri', periods: [{ from: START, until: '2026-01-10' }] });
  const refs = (habits: readonly Habit[], date: LocalDate) => commitmentsCalendar(model([], { habits })).marks!(date).map(m => m.ref);
  assert.deepEqual(refs([walk, later, gone], '2026-01-09'), ['habits|walk', 'habits|gone']);
  assert.deepEqual(refs([walk, later, gone], '2026-01-16'), ['habits|walk', 'habits|later']);
  assert.deepEqual(refs([{ ...mood, tierHistory: [{ tier: 'focus', from: START }] }], '2026-01-16'), []);
  const many = ['a', 'b', 'c', 'd'].map(id => habit({ id, kind: 'tri' }));
  const [cell] = weekDays('2026-01-12', [commitmentsCalendar(model([], { habits: many, seen: [{ habitId: 'b', date: '2026-01-12', value: 'did' }] }))], facts());
  assert.deepEqual(cell!.focus, ['not', 'did', 'not']);
});

// ---------------------------------------------------------------- the hand-over

test('the cells are the same whatever order the sources come in, and a new source needs no change here', () => {
  const m = model([own('a', TODAY, 600, 660), own('b', TODAY, 700, 760)], { versions: [work], habits: [walk, read] });
  const drinks: CalendarSource = { module: 'drinks', keyRows: d => (d === TODAY ? [{ ref: 'drinks|1', title: 'Tea' }] : []), strip: d => (d === TODAY ? [{ from: 650, to: 655, done: false }] : []) };
  const twin: CalendarSource = { module: 'drinks', keyRows: d => (d === TODAY ? [{ ref: 'drinks|2', title: 'Water' }] : []) };
  const sources = [plannerCalendar(m), commitmentsCalendar(m), diaryCalendar, drinks, twin];
  const want = monthDays('2026-01', sources, facts());
  assert.equal(day(want, TODAY).more, 3);
  assert.deepEqual(day(want, TODAY).strip.map(s => s.from), [480, 540, 600, 600, 650, 700]);
  fc.assert(fc.property(fc.shuffledSubarray(sources, { minLength: sources.length }), order => assert.deepEqual(monthDays('2026-01', order, facts()), want)), { numRuns: 60 });
  const water: CalendarSource = { module: 'water', keyRows: () => [{ ref: 'a|1', title: 'first by its ref' }] };
  for (const some of [[drinks, twin, water], [water, twin, drinks]]) {
    assert.deepEqual(day(monthDays('2026-01', some, facts()), TODAY).keyRows.map(k => k.ref), ['drinks|1', 'drinks|2', 'a|1'], 'by the tool’s name, then by what it gives');
  }
  const alone = monthDays('2026-01', [drinks], facts());
  assert.deepEqual(day(alone, TODAY).keyRows, [{ ref: 'drinks|1', title: 'Tea' }]);
});

test('nothing in a cell says that a day has a diary page', () => {
  const m = model([own('a', TODAY, 600, 660)], { habits: [walk] });
  const without = [plannerCalendar(m), commitmentsCalendar(m)];
  assert.deepEqual(monthDays('2026-01', [...without, diaryCalendar], facts()), monthDays('2026-01', without, facts()));
  const fields: Record<keyof CalDay, true> = { date: true, inMonth: true, status: true, keyRows: true, more: true, strip: true, focus: true };
  for (const d of monthDays('2026-01', without, facts())) assert.deepEqual(Object.keys(d).sort(), Object.keys(fields).sort());
});
