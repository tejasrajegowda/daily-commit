// The day page's rules (src/rules/dayPage.ts): what was planned and what was done on one row, what is
// next, and what is still open in the evening. All data here is invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fc from 'fast-check';
import {
  commitmentsDay, dayView, nextWords, plannerDay, shownDone, untieWrite, type DayInput, type DayRow, type DayView,
} from '../../src/rules/dayPage.ts';
import { dayPlan, instanceKey, type BlockRow, type ShapeVersion, type TemplateRow } from '../../src/rules/timetable.ts';
import { dayEntries } from '../../src/rules/modules.ts';
import { indexObservations } from '../../src/rules/state.ts';
import { addDays } from '../../src/rules/dates.ts';
import type { Habit, LocalDate, Observation, TriValue } from '../../src/rules/types.ts';
import { habit, mood, read, rise, scheduled, START, walk, WEEKDAYS } from './fixtures.ts';

const RUNS = { numRuns: 300 };
const DAY = addDays(START, 1), SAT = addDays(START, 5);                  // a Tuesday and a Saturday
const wake = habit({ id: 'rise', kind: 'time', target: { band: 420, part: 450 }, schedule: scheduled([0, 1, 2, 3, 4, 5, 6], START, 'morning') });
const given = (habits: readonly Habit[] = [], observations: readonly Observation[] = []): DayInput => ({ habits, index: indexObservations(observations) });
const saw = (habitId: string, value: number | TriValue, date: LocalDate = DAY): Observation => ({ habitId, date, value });
const own = (key: string, start: number, end: number, more: Partial<BlockRow> = {}): BlockRow =>
  ({ key, localDate: DAY, start, end, kind: end > start ? 'stretch' : 'moment', title: key, ...more });
const view = (rows: readonly BlockRow[], o: { input?: DayInput; now?: number; date?: LocalDate; today?: LocalDate; versions?: readonly ShapeVersion[] } = {}): DayView => {
  const date = o.date ?? DAY;
  return dayView(dayPlan(o.versions ?? [], rows, date), rows, o.input ?? given(), date, o.today ?? DAY, o.now);
};
const refs = (rows: readonly DayRow[]) => rows.map(r => r.row.ref);

// ---------------------------------------------------------------- what a row shows as done

test('a tied row shows the commitment’s own answer when there is one, otherwise the row’s tick', () => {
  const ticked = own('a', 600, 660, { habitId: 'walk', done: { state: 'did', didStart: 610, didEnd: 650, loggedAt: 5 } });
  assert.deepEqual(shownDone(ticked, walk, saw('walk', 'partly')), { state: 'partly', from: 'habit' });
  assert.deepEqual(shownDone(ticked, walk, undefined), { state: 'did', didStart: 610, didEnd: 650, from: 'row' });
  assert.deepEqual(shownDone(ticked, walk, { habitId: 'walk', date: DAY, planned: 'rest' }), { state: 'did', didStart: 610, didEnd: 650, from: 'row' }, 'a plan is not an answer');
  assert.deepEqual(shownDone(ticked, undefined, undefined), { state: 'did', didStart: 610, didEnd: 650, from: 'row' });
  assert.equal(shownDone(undefined, walk, undefined), undefined);
  assert.equal(shownDone(own('b', 600, 660), undefined, undefined), undefined);
});

test('“not today” is an answer: an older tick in the row does not speak over it', () => {
  const ticked = own('a', 600, 660, { habitId: 'walk', done: { state: 'did' } });
  assert.equal(shownDone(ticked, walk, saw('walk', 'not')), undefined);
});

test('a commitment’s answer is judged as Today judges it: minutes by the bar, a time by its band', () => {
  const row = own('a', 600, 660);
  assert.deepEqual(shownDone(row, read, saw('read', 15)), { state: 'did', from: 'habit' });
  assert.deepEqual(shownDone(row, read, saw('read', 5)), { state: 'partly', from: 'habit' });
  assert.deepEqual(shownDone(row, rise, saw('rise', 415)), { state: 'did', didStart: 415, from: 'habit' }, 'and says when it really was');
  assert.deepEqual(shownDone(row, rise, saw('rise', 440)), { state: 'partly', didStart: 440, from: 'habit' });
  assert.equal(shownDone(row, rise, saw('rise', 600)), undefined);
});

test('a Saturday tick kept in the row still shows after Saturdays join the commitment’s days', () => {
  const rows = [own('a', 600, 660, { localDate: SAT, habitId: 'walk', done: { state: 'did' } })];
  const before = { ...walk, schedule: scheduled(WEEKDAYS) };
  for (const h of [before, walk]) {
    const [row] = view(rows, { input: given([h]), date: SAT, today: SAT }).rows;
    assert.deepEqual(row?.done, { state: 'did', from: 'row' });
  }
});

test('an answer given on a day that has since left the schedule still shows', () => {
  const rows = [own('a', 600, 660, { localDate: SAT, habitId: 'walk' })];
  const weekdaysNow = { ...walk, schedule: scheduled(WEEKDAYS) };
  const [row] = view(rows, { input: given([weekdaysNow], [saw('walk', 'did', SAT)]), date: SAT, today: SAT }).rows;
  assert.deepEqual(row?.done, { state: 'did', from: 'habit' });
  const leftSince = { ...walk, periods: [{ from: START, until: DAY }] };
  assert.deepEqual(shownDone(rows[0], leftSince, saw('walk', 'did', SAT)), { state: 'did', from: 'habit' }, 'nor when the commitment has left the plan');
});

test('untying a row changes nothing it shows; with no answer to copy it writes nothing', () => {
  assert.equal(untieWrite(walk, undefined), undefined);
  assert.equal(untieWrite(walk, { habitId: 'walk', date: DAY, planned: 'rest' }), undefined);
  assert.equal(untieWrite(undefined, saw('walk', 'did')), undefined);
  assert.deepEqual(untieWrite(rise, saw('rise', 415)), { done: { state: 'did', didStart: 415 } });
  assert.deepEqual(untieWrite(walk, saw('walk', 'not')), { done: undefined }, 'an older tick in the row is cleared');
  const answers = fc.option(fc.oneof(
    fc.constantFrom<TriValue>('did', 'partly', 'not').map(v => [walk, saw('walk', v)] as const),
    fc.integer({ min: 0, max: 60 }).map(v => [read, saw('read', v)] as const),
    fc.integer({ min: 300, max: 700 }).map(v => [rise, saw('rise', v)] as const)), { nil: undefined });
  const ticks = fc.option(fc.record({ state: fc.constantFrom('did' as const, 'partly' as const) }), { nil: undefined });
  fc.assert(fc.property(answers, ticks, (answer, done) => {
    const [h, obs] = answer ?? [walk, undefined];
    const tied = own('a', 600, 660, { habitId: h.id, ...(done && { done }) });
    const write = untieWrite(h, obs);
    const { done: _old, ...bare } = tied;
    const after: BlockRow = { ...(write ? { ...bare, ...(write.done && { done: write.done }) } : tied), habitId: null };
    const was = shownDone(tied, h, obs), is = shownDone(after, undefined, obs);
    assert.deepEqual(is && { ...is, from: 0 }, was && { ...was, from: 0 });
  }), RUNS);
});

// ---------------------------------------------------------------- the day

test('planned rows are in time order, each with its outcome; what was added afterwards stands apart', () => {
  const v = view([own('late', 1200, 1260), own('early', 480, 510, { done: { state: 'did' } }), own('found', 700, 730, { origin: 'log', done: { state: 'did' } })]);
  assert.deepEqual(refs(v.rows), ['early', 'late']);
  assert.deepEqual(v.rows.map(r => r.done?.state), ['did', undefined]);
  assert.deepEqual(refs(v.unplanned), ['found']);
  assert.equal(v.unplanned[0]?.done?.state, 'did');
});

test('now is on every stretch that is running, today only, never on a moment or a by-row', () => {
  const rows = [own('a', 600, 720), own('b', 660, 690), own('m', 660, 660), own('by', 600, 900, { kind: 'by' }), own('c', 720, 780)];
  const on = (o: Parameters<typeof view>[1]) => refs(view(rows, o).rows.filter(r => r.now));
  assert.deepEqual(on({ now: 660 }), ['a', 'b']);
  assert.deepEqual(on({ now: 720 }), ['c'], 'it ends as the next begins');
  assert.deepEqual(on({ now: 660, today: addDays(DAY, 1) }), []);
  assert.deepEqual(on({}), []);
});

test('next is the first row starting after now that nobody has answered', () => {
  const rows = [own('a', 480, 540), own('b', 600, 660, { done: { state: 'partly' } }), own('c', 720, 720), own('d', 900, 960)];
  assert.deepEqual(view(rows, { now: 400 }).next, { at: 480, title: 'a' });
  assert.deepEqual(view(rows, { now: 480 }).next, { at: 720, title: 'c' }, 'one that has begun is not next, and a done one is passed over');
  assert.deepEqual(view(rows, { now: 720 }).next, { at: 900, title: 'd' });
  assert.equal(view(rows, { now: 900 }).next, undefined, 'nothing after the last');
  assert.equal(view(rows, { now: 400, today: addDays(DAY, -1) }).next, undefined, 'only today has a next');
  assert.equal(view(rows).next, undefined);
  assert.equal(view([own('x', 900, 930, { origin: 'log' })], { now: 400 }).next, undefined);
});

test('a tied row that was answered “not today”, or planned off, is not next', () => {
  const rows = [own('w', 1000, 1030, { habitId: 'walk' }), own('z', 1100, 1130)];
  assert.equal(view(rows, { now: 900, input: given([walk]) }).next?.title, 'w');
  assert.equal(view(rows, { now: 900, input: given([walk], [saw('walk', 'not')]) }).next?.title, 'z');
  assert.equal(view(rows, { now: 900, input: given([walk], [{ habitId: 'walk', date: DAY, planned: 'rest' }]) }).next?.title, 'z');
});

test('a private row gives no title, and the words for next say only that there is something', () => {
  const rows = [{ key: 'p', localDate: DAY, start: 960, end: 1020, kind: 'stretch', private: true } satisfies BlockRow];
  assert.deepEqual(view(rows, { now: 900 }).next, { at: 960, title: undefined });
  const held = [own('p', 960, 1020, { private: true, title: 'CANARY-TEST' })];
  assert.deepEqual(view(held, { now: 900 }).next, { at: 960, title: undefined }, 'nor where the words are held');
  assert.equal(nextWords({ at: 960, title: undefined }), 'Next: something at 16:00');
  assert.equal(nextWords({ at: 960, title: 'study' }), 'Next: 16:00 study');
  assert.equal(nextWords({ at: 1470, title: 'lights out' }), 'Next: 00:30 lights out');
  assert.equal(nextWords(undefined), '');
});

test('still open: today’s rows whose time has passed with nothing said, never a commitment', () => {
  const rows = [
    own('passed', 600, 660), own('done', 600, 660, { done: { state: 'partly' } }), own('running', 1100, 1300), own('later', 1300, 1330),
    own('moment', 700, 700), own('by-past', 900, 1080, { kind: 'by' }), own('by-ahead', 900, 1260, { kind: 'by' }),
    own('tied', 600, 660, { habitId: 'walk' }), own('extra', 600, 660, { origin: 'log' }),
  ];
  const open = (o: Parameters<typeof view>[1]) => view(rows, { input: given([walk]), ...o }).stillOpen.map(r => r.ref);
  assert.deepEqual(open({ now: 1200 }), ['passed', 'moment', 'by-past']);
  assert.deepEqual(open({ now: 660 }), ['passed'], 'as soon as it ends');
  assert.deepEqual(open({ now: 1200, today: addDays(DAY, 1) }), [], 'yesterday’s are not asked about');
  assert.deepEqual(open({}), []);
});

test('a row tied to a commitment that is not asked that day behaves as a row of its own', () => {
  const rows = [own('a', 600, 660, { localDate: SAT, habitId: 'walk' })];
  const weekdays = { ...walk, schedule: scheduled(WEEKDAYS) };
  const open = (input: DayInput) => view(rows, { input, date: SAT, today: SAT, now: 900 }).stillOpen.map(r => r.ref);
  assert.deepEqual(open(given([weekdays])), ['a']);
  assert.deepEqual(open(given([walk])), []);
  assert.deepEqual(open(given([])), ['a'], 'a commitment this device does not know');
  assert.deepEqual(open(given([weekdays], [saw('walk', 'not', SAT)])), [], 'answered all the same');
});

test('the day spans from the waking row to the end of the last, past midnight', () => {
  const rows = [own('pill', 330, 330), own('up', 360, 360, { habitId: 'rise' }), own('late', 1320, 1500), own('out', 1470, 1470)];
  assert.deepEqual(view(rows, { input: given([wake]) }).span, { from: 360, to: 1500 });
  assert.deepEqual(view(rows).span, { from: 330, to: 1500 }, 'with no waking row, from the first');
  assert.deepEqual(view(rows, { input: given([rise]) }).span, { from: 330, to: 1500 }, 'a time asked in the evening is not waking');
  const earlyWalk = { ...walk, schedule: scheduled([0, 1, 2, 3, 4, 5, 6], START, 'morning') };
  assert.deepEqual(view([own('pill', 330, 330), own('w', 400, 430, { habitId: 'walk' })], { input: given([earlyWalk]) }).span, { from: 330, to: 430 }, 'nor is a morning commitment with no time');
  assert.equal(view([own('x', 600, 660, { origin: 'log' })]).span, undefined, 'nothing planned, no span of its own');
});

test('today, yesterday and the days ahead can be edited; anything older is sealed', () => {
  const can = (n: number) => view([], { today: addDays(DAY, n) }).canEdit;
  assert.deepEqual([-3, 0, 1, 2, 30].map(can), [true, true, true, false, false]);
});

test('the day holds no count, no fraction and no percentage', () => {
  // A new field has to be added here by hand, and none may be a number that adds the day up.
  type Fields = { [K in keyof Required<DayView>]: Required<DayView>[K] extends number ? 'a number' : 'fine' };
  const fields: Fields = { rows: 'fine', unplanned: 'fine', span: 'fine', next: 'fine', stillOpen: 'fine', canEdit: 'fine' };
  const v = view([own('a', 600, 660, { done: { state: 'did' } }), own('b', 700, 760)], { now: 900 });
  assert.deepEqual(Object.keys(v).filter(k => !(k in fields)), []);
  for (const value of Object.values(v)) assert.notEqual(typeof value, 'number');
});

// ---------------------------------------------------------------- the hand-over to the day page

test('a tied pair is one entry: the row stands for its commitment, and the others stand for themselves', () => {
  const rows = [own('a', 600, 660, { habitId: 'walk' }), own('b', 700, 760, { title: 'Dentist', done: { state: 'partly' } }), own('c', 800, 830, { origin: 'log', done: { state: 'did' } })];
  const m = { versions: [], rows, input: given([walk, read, mood], [saw('walk', 'did'), saw('read', 5)]) };
  const names = (id: string) => (id === 'read' ? 'Read' : undefined);
  assert.deepEqual(dayEntries([plannerDay(m), commitmentsDay(m, names)], DAY), [
    { module: 'commitments', kind: 'commitment', ref: 'habits|mood', date: DAY, words: false, place: 'plan', state: 'open' },
    { module: 'commitments', kind: 'commitment', ref: 'habits|read', date: DAY, title: 'Read', words: false, place: 'plan', state: 'partly' },
    { module: 'calendar', kind: 'row', ref: 'blocks|a', date: DAY, at: 600, end: 660, title: 'a', words: false, place: 'plan', state: 'done' },
    { module: 'calendar', kind: 'row', ref: 'blocks|b', date: DAY, at: 700, end: 760, title: 'Dentist', words: false, place: 'plan', state: 'partly' },
    { module: 'calendar', kind: 'row', ref: 'blocks|c', date: DAY, at: 800, end: 830, title: 'c', words: false, place: 'plan', state: 'done' },
  ]);
});

test('a private row’s entry says it holds words; a day planned off has no state; a commitment not asked is not there', () => {
  const m = { versions: [], rows: [own('p', 600, 660, { private: true, title: 'x' })], input: given([walk, { ...read, schedule: scheduled(WEEKDAYS) }], [{ habitId: 'walk', date: DAY, planned: 'rest' as const }]) };
  assert.equal(plannerDay(m).entries(DAY)[0]?.words, true);
  assert.deepEqual(commitmentsDay(m).entries(DAY).map(e => [e.ref, e.state]), [['habits|walk', undefined], ['habits|read', 'open']]);
  assert.deepEqual(commitmentsDay(m).entries(SAT).map(e => e.ref), ['habits|walk']);
});

test('a row tied to a commitment planned off for the day has no state either, unless the row itself was ticked', () => {
  const off = { habitId: 'walk', date: DAY, planned: 'rest' as const };
  const state = (more: Partial<BlockRow>, seen: readonly Observation[]) =>
    plannerDay({ versions: [], rows: [own('w', 600, 660, { habitId: 'walk', ...more })], input: given([walk], seen) }).entries(DAY).map(e => ['state' in e, e.state]);
  assert.deepEqual(state({}, [off]), [[false, undefined]]);
  assert.deepEqual(state({ done: { state: 'did' } }, [off]), [[true, 'done']]);
  assert.deepEqual(state({}, []), [[true, 'open']]);
  assert.deepEqual(state({}, [saw('walk', 'not')]), [[true, 'open']], 'as the commitment itself says it');
  assert.deepEqual(state({}, [{ ...off, value: 'not' }]), [[true, 'open']], 'an answer counts before the plan');
});

test('on any day, the entries are the day’s rows and the commitments with no row, once each', () => {
  const habits = [walk, read, wake, { ...mood, schedule: scheduled(WEEKDAYS) }];
  const tie = fc.option(fc.constantFrom('walk', 'read', 'rise', 'mood', 'gone'), { nil: undefined });
  const template = fc.uniqueArray(fc.record({ tk: fc.constantFrom('a', 'b', 'c'), start: fc.integer({ min: 300, max: 900 }), habitId: tie }), { maxLength: 3, selector: r => r.tk });
  const mine = fc.uniqueArray(fc.record({ key: fc.constantFrom('k1', 'k2', 'k3'), start: fc.integer({ min: 300, max: 900 }), habitId: tie, log: fc.boolean() }), { maxLength: 3, selector: r => r.key });
  const changes = fc.uniqueArray(fc.record({ tk: fc.constantFrom('a', 'b', 'c'), hidden: fc.boolean(), habitId: fc.option(tie, { nil: null }) }), { maxLength: 2, selector: r => r.tk });
  const said = fc.uniqueArray(fc.constantFrom('walk', 'read', 'rise', 'mood'), { maxLength: 4 });
  fc.assert(fc.property(template, mine, changes, said, fc.integer({ min: 0, max: 6 }), (tpl, extra, edits, answered, n) => {
    const date = addDays(START, n);
    const list: TemplateRow[] = tpl.map(r => ({ tk: r.tk, kind: 'stretch', start: r.start, end: r.start + 30, label: r.tk, ...(r.habitId && { habitId: r.habitId }) }));
    const versions: ShapeVersion[] = [{ id: 'v', from: START, weekday: list, weekend: list, stamp: [1, 0, 'a'] }];
    const rows: BlockRow[] = [
      ...extra.map((r): BlockRow => ({ key: r.key, localDate: date, start: r.start, end: r.start, kind: 'moment', origin: r.log ? 'log' : 'plan', ...(r.habitId && { habitId: r.habitId }) })),
      ...edits.map((r): BlockRow => ({ key: instanceKey(date, r.tk), hidden: r.hidden, ...(r.habitId !== undefined && { habitId: r.habitId }) })),
    ];
    const input = given(habits, answered.map(id => saw(id, id === 'walk' ? 'did' : 5, date)));
    const v = dayView(dayPlan(versions, rows, date), rows, input, date, date, 600);
    const shown = [...v.rows, ...v.unplanned];
    const tied = new Set(shown.map(r => r.row.habitId));
    const alone = habits.filter(h => (h.id !== 'mood' || n < 5) && !tied.has(h.id));
    const entries = dayEntries([commitmentsDay({ versions, rows, input }), plannerDay({ versions, rows, input })], date);
    assert.deepEqual(entries.map(e => e.ref).sort(), [...shown.map(r => `blocks|${r.row.ref}`), ...alone.map(h => `habits|${h.id}`)].sort());
  }), RUNS);
});
