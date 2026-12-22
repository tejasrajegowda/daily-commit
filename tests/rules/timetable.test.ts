// The timetable's rules (src/rules/timetable.ts): which version of the template is in force on a day, and
// what a day's plan is, from that template and the day's own rows. All data here is invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fc from 'fast-check';
import {
  alarmOnly, dayOf, dayPlan, defaultGoogle, firstVersion, instanceKey, rowProblem, timeWords, versionInForce,
  type BlockRow, type RowKind, type ShapeVersion, type TemplateRow,
} from '../../src/rules/timetable.ts';
import type { DayShapes } from '../../src/rules/dayLine.ts';
import { toDayMinute } from '../../src/rules/clock.ts';
import { addDays, weekdayOf } from '../../src/rules/dates.ts';

const RUNS = { numRuns: 300 };
const TUE = '2026-01-06', WED = '2026-01-07', SAT = '2026-01-10';
const stretch = (tk: string, start: number, end: number, more: Partial<TemplateRow> = {}): TemplateRow =>
  ({ tk, kind: 'stretch', start, end, label: `row ${tk}`, ...more });
const moment = (tk: string, at: number, more: Partial<TemplateRow> = {}): TemplateRow =>
  ({ tk, kind: 'moment', start: at, end: at, label: `row ${tk}`, ...more });
const version = (id: string, from: string, weekday: readonly TemplateRow[], more: Partial<ShapeVersion> = {}): ShapeVersion =>
  ({ id, from, weekday, weekend: [], stamp: [1, 0, 'a'], ...more });
const own = (key: string, localDate: string, start: number, end: number, more: Partial<BlockRow> = {}): BlockRow =>
  ({ key, localDate, start, end, kind: end > start ? 'stretch' : 'moment', ...more });
const refs = (versions: readonly ShapeVersion[], rows: readonly BlockRow[], date: string) => dayPlan(versions, rows, date).map(r => r.ref);

// ---------------------------------------------------------------- the version in force

test('the version in force is the one that starts last, on or before the day', () => {
  const versions = [version('v1', '2026-01-01', []), version('v2', TUE, []), version('v3', SAT, [])];
  assert.equal(versionInForce(versions, '2026-01-05')?.id, 'v1');
  assert.equal(versionInForce(versions, TUE)?.id, 'v2', 'from its first day on');
  assert.equal(versionInForce(versions, '2026-01-09')?.id, 'v2');
  assert.equal(versionInForce(versions, '2027-01-01')?.id, 'v3');
});

test('a day before every version has none, so no template rows', () => {
  const versions = [version('v1', TUE, [stretch('a', 600, 660)])];
  assert.equal(versionInForce(versions, '2026-01-05'), undefined);
  assert.deepEqual(dayPlan(versions, [], '2026-01-05'), []);
  assert.equal(versionInForce([], TUE), undefined);
});

test('two versions that start on one day: the newer stamp is in force: time, then count, then device', () => {
  const at = (id: string, stamp: ShapeVersion['stamp']) => version(id, TUE, [], { stamp });
  assert.equal(versionInForce([at('old', [5, 9, 'z']), at('new', [6, 0, 'a'])], TUE)?.id, 'new');
  assert.equal(versionInForce([at('new', [6, 1, 'a']), at('old', [6, 0, 'z'])], TUE)?.id, 'new');
  assert.equal(versionInForce([at('a', [6, 1, 'phone']), at('b', [6, 1, 'pc'])], TUE)?.id, 'a', 'by the device, not by the id');
  assert.equal(versionInForce([at('ten', [10, 0, 'a']), at('nine', [9, 0, 'a'])], TUE)?.id, 'ten', 'as numbers, not as text');
});

test('the pick and the plan are the same whatever order the versions and rows are given in', () => {
  const anyVersion = fc.record({
    from: fc.integer({ min: 0, max: 4 }).map(n => addDays(TUE, n)),
    stamp: fc.tuple(fc.integer({ min: 0, max: 2 }), fc.integer({ min: 0, max: 2 }), fc.constantFrom('a', 'b', 'c')),
    tks: fc.uniqueArray(fc.constantFrom('p', 'q', 'r', 's'), { maxLength: 4 }),
  });
  const anyRow = fc.record({ tk: fc.constantFrom('p', 'q', 'r', 's'), what: fc.constantFrom('tick', 'title', 'moved', 'hidden', 'nothing') });
  fc.assert(fc.property(
    fc.uniqueArray(anyVersion, { maxLength: 5, selector: v => `${v.from} ${v.stamp.join(' ')}` }),
    fc.uniqueArray(anyRow, { maxLength: 4, selector: r => r.tk }), fc.integer(), fc.integer({ min: 0, max: 5 }),
    (made, instances, seed, day) => {
      const date = addDays(TUE, day);
      const versions = made.map((v, i) => version(`v${i}`, v.from, v.tks.map((tk, n) => stretch(tk, 600 + 30 * i + n, 900 + n)),
        { stamp: v.stamp, weekend: v.tks.map((tk, n) => stretch(tk, 700 + 30 * i + n, 900 + n)) }));
      const rows = instances.map(({ tk, what }): BlockRow => ({
        key: instanceKey(date, tk),
        ...(what === 'tick' ? { done: { state: 'did' as const } } : what === 'title' ? { title: 'renamed' }
          : what === 'moved' ? { start: 800, end: 830, kind: 'stretch' as const } : what === 'hidden' ? { hidden: true } : {}),
      }));
      const shuffled = <T>(list: readonly T[]) => list.map((x, i) => ({ x, k: Math.imul(seed ^ (i + 1), 2654435761) >>> 0 })).sort((a, b) => a.k - b.k).map(e => e.x);
      assert.equal(versionInForce(shuffled(versions), date), versionInForce(versions, date));
      assert.deepEqual(dayPlan(shuffled(versions), shuffled(rows), date), dayPlan(versions, rows, date));
    }), RUNS);
});

// ---------------------------------------------------------------- a day's plan

test('an untouched day is its template: the weekday rows, or the weekend rows on Saturday and Sunday', () => {
  const v = version('v1', '2026-01-01', [stretch('work', 600, 1080), moment('up', 360)], { weekend: [moment('late', 540)] });
  assert.deepEqual(dayPlan([v], [], WED), [
    { ref: `t.${WED}.up`, fromTemplate: true, tk: 'up', date: WED, kind: 'moment', start: 360, end: 360, title: 'row up', private: false,
      alarm: false, remind: undefined, headsUp: undefined, google: 'hidden', counts: false, habitId: undefined, origin: 'plan' },
    { ref: `t.${WED}.work`, fromTemplate: true, tk: 'work', date: WED, kind: 'stretch', start: 600, end: 1080, title: 'row work', private: false,
      alarm: false, remind: undefined, headsUp: undefined, google: 'show', counts: false, habitId: undefined, origin: 'plan' },
  ]);
  assert.equal(weekdayOf(SAT), 5);
  assert.deepEqual(refs([v], [], SAT), [`t.${SAT}.late`]);
  assert.deepEqual(refs([v], [], addDays(SAT, 1)), [`t.${addDays(SAT, 1)}.late`]);
});

test('a changed template row lays over only what it holds', () => {
  const v = version('v1', '2026-01-01', [stretch('work', 600, 1080, { remind: 10, headsUp: 5, alarm: true, google: 'busy', counts: true, habitId: 'h1' })]);
  const plan = (row: Partial<BlockRow>) => dayPlan([v], [{ key: instanceKey(WED, 'work'), ...row }], WED)[0];
  const untouched = dayPlan([v], [], WED)[0]!;
  assert.deepEqual(plan({}), untouched);
  assert.deepEqual(plan({ title: 'Deep work' }), { ...untouched, title: 'Deep work' });
  assert.deepEqual(plan({ start: 660, end: 1140, kind: 'stretch' }), { ...untouched, start: 660, end: 1140 });
  assert.deepEqual(plan({ start: 660, end: 660, kind: 'moment' }), { ...untouched, start: 660, end: 660, kind: 'moment', google: 'hidden' });
  assert.deepEqual(plan({ alarm: false, counts: false, google: 'hidden' }), { ...untouched, alarm: false, counts: false, google: 'hidden' });
  assert.deepEqual(plan({ remind: 30 }), { ...untouched, remind: 30 });
  assert.deepEqual(plan({ done: { state: 'did' } }), untouched, 'a tick changes nothing in the plan');
  assert.deepEqual(refs([v], [{ key: instanceKey(WED, 'work'), title: 'Deep work' }], WED), [`t.${WED}.work`], 'it is there once');
});

test('a day can switch off what its template has: the tie, the reminder, the heads-up', () => {
  const v = version('v1', '2026-01-01', [stretch('work', 600, 1080, { remind: 10, headsUp: 5, habitId: 'h1' })]);
  const [row] = dayPlan([v], [{ key: instanceKey(WED, 'work'), habitId: null, remind: null, headsUp: null }], WED);
  assert.deepEqual([row?.habitId, row?.remind, row?.headsUp], [undefined, undefined, undefined]);
});

test('half a time is no time: a row with only one end of it keeps the template’s', () => {
  const v = version('v1', '2026-01-01', [stretch('work', 600, 660)]);
  const [row] = dayPlan([v], [{ key: instanceKey(WED, 'work'), start: 900 }], WED);
  assert.deepEqual([row?.start, row?.end], [600, 660]);
});

test('a hidden or deleted template row leaves its own day only, and shows nothing of its own', () => {
  const v = version('v1', '2026-01-01', [stretch('work', 600, 1080), moment('up', 360)]);
  assert.deepEqual(refs([v], [{ key: instanceKey(WED, 'work'), hidden: true }], WED), [`t.${WED}.up`]);
  assert.deepEqual(refs([v], [{ key: instanceKey(WED, 'work'), deleted: true, title: 'gone', done: { state: 'did' } }], WED), [`t.${WED}.up`]);
  assert.deepEqual(refs([v], [{ key: instanceKey(WED, 'work'), hidden: true }], TUE), [`t.${TUE}.up`, `t.${TUE}.work`]);
  const next = version('v2', TUE, [moment('up', 360)]);
  assert.deepEqual(refs([v, next], [{ key: instanceKey(WED, 'work'), title: 'x' }], WED), [`t.${WED}.up`, `t.${WED}.work`]);
  assert.deepEqual(refs([v, next], [{ key: instanceKey(WED, 'work'), title: 'x', hidden: true }], WED), [`t.${WED}.up`], 'nor once its template row has left');
  assert.deepEqual(refs([v, next], [{ key: instanceKey(WED, 'work'), title: 'x', deleted: true }], WED), [`t.${WED}.up`]);
});

test('a row whose template row has left still shows when it holds something, and is ignored when it does not', () => {
  const first = version('v0', '2025-12-01', [stretch('walk', 300, 330)]);
  const before = version('v1', '2026-01-01', [stretch('walk', 420, 450)]);
  const after = version('v2', TUE, [stretch('work', 600, 1080)]);
  const walk = (row: Partial<BlockRow>) => dayPlan([first, before, after], [{ key: instanceKey(WED, 'walk'), ...row }], WED).find(r => r.tk === 'walk');
  assert.deepEqual([walk({ done: { state: 'partly' } })?.start, walk({ done: { state: 'partly' } })?.title], [420, 'row walk'], 'where the last version that had it put it');
  assert.equal(walk({ title: 'Long walk' })?.title, 'Long walk');
  assert.equal(walk({ hasWords: true })?.start, 420, 'words this device may not be able to read');
  assert.deepEqual([walk({ start: 500, end: 530, kind: 'stretch' })?.start, walk({ start: 500, end: 530, kind: 'stretch' })?.end], [500, 530]);
  for (const nothing of [{}, { remind: 5 }, { private: true }, { habitId: 'h1' }, { google: 'busy' as const }, { hidden: false }]) assert.equal(walk(nothing), undefined);
});

test('two devices change the template from one day: the tick made under the other one still shows', () => {
  const phone = version('p', TUE, [stretch('walk', 420, 450)], { stamp: [1, 0, 'phone'] });
  const tablet = version('t', TUE, [stretch('read', 1200, 1260)], { stamp: [2, 0, 'tablet'] });
  const ticked: BlockRow = { key: instanceKey(WED, 'walk'), done: { state: 'did' } };
  assert.deepEqual(refs([phone, tablet], [ticked], WED), [`t.${WED}.walk`, `t.${WED}.read`]);
  assert.deepEqual(refs([tablet, phone], [ticked], WED), [`t.${WED}.walk`, `t.${WED}.read`]);
});

test('a row whose template row only a later version has takes its place from there; one no version has shows only with its own time', () => {
  const versions = [version('v1', '2026-01-01', []), version('v2', SAT, [stretch('walk', 420, 450)])];
  assert.deepEqual(dayPlan(versions, [{ key: instanceKey(WED, 'walk'), done: { state: 'did' } }], WED).map(r => r.start), [420]);
  assert.deepEqual(dayPlan(versions, [{ key: instanceKey(WED, 'lost'), done: { state: 'did' } }], WED), []);
  assert.deepEqual(dayPlan(versions, [{ key: instanceKey(WED, 'lost'), start: 500, end: 500, kind: 'moment' }], WED).map(r => [r.start, r.title]), [[500, undefined]]);
});

test('a template row belongs to the day in its key, for ever; a stray date on it is not read', () => {
  const v = version('v1', '2026-01-01', [stretch('wd.0', 600, 660)]);
  const row: BlockRow = { key: instanceKey(WED, 'wd.0'), localDate: TUE, start: 700, end: 730, kind: 'stretch', title: 'moved?' };
  assert.equal(instanceKey(WED, 'wd.0'), `t.${WED}.wd.0`);
  assert.equal(dayPlan([v], [row], WED)[0]?.title, 'moved?');
  assert.equal(dayPlan([v], [row], WED)[0]?.tk, 'wd.0', 'a key with a dot in it is read whole');
  assert.equal(dayPlan([v], [row], TUE)[0]?.title, 'row wd.0');
  assert.equal(dayPlan([v], [row], TUE).length, 1);
});

test('the day of a kept row is the one in its key, or its own', () => {
  assert.equal(dayOf({ key: instanceKey(WED, 'wd.0'), localDate: TUE }), WED);
  assert.equal(dayOf({ key: '0190-own', localDate: TUE }), TUE);
  assert.equal(dayOf({ key: '0190-own' }), undefined);
});

test('a minute is written as the clock shows it, past midnight too', () => {
  assert.deepEqual([0, 65, 960, 1439, 1470].map(timeWords), ['00:00', '01:05', '16:00', '23:59', '00:30']);
});

test('own rows of the day are in the plan, of another day are not, and need no template', () => {
  const rows = [own('id-2', WED, 900, 960, { title: 'Dentist', remind: 20 }), own('id-1', TUE, 900, 960), own('id-3', WED, 700, 700, { origin: 'log' })];
  assert.deepEqual(dayPlan([], rows, WED), [
    { ref: 'id-3', fromTemplate: false, date: WED, kind: 'moment', start: 700, end: 700, title: undefined, private: false,
      alarm: false, remind: undefined, headsUp: undefined, google: 'hidden', counts: false, habitId: undefined, origin: 'log' },
    { ref: 'id-2', fromTemplate: false, date: WED, kind: 'stretch', start: 900, end: 960, title: 'Dentist', private: false,
      alarm: false, remind: 20, headsUp: undefined, google: 'show', counts: false, habitId: undefined, origin: 'plan' },
  ]);
});

test('rows are in order of start, then of their ref; rows at one time are all kept', () => {
  const v = version('v1', '2026-01-01', [stretch('b', 600, 660), stretch('a', 600, 900)]);
  const rows = [own('zz', WED, 600, 630), own('aa', WED, 600, 630), own('mm', WED, 540, 545)];
  assert.deepEqual(refs([v], rows, WED), ['mm', 'aa', `t.${WED}.a`, `t.${WED}.b`, 'zz']);
});

test('lights-out at 00:30 is the evening before’s row, last in its day', () => {
  const lightsOut = toDayMinute(30, 'evening');
  assert.equal(lightsOut, 1470);
  const v = version('v1', '2026-01-01', [moment('out', lightsOut), stretch('late', 1320, 1560)]);
  assert.deepEqual(dayPlan([v], [], WED).map(r => [r.tk, r.start, r.date]), [['late', 1320, WED], ['out', 1470, WED]]);
});

// ---------------------------------------------------------------- private rows and Google

test('a row made private for one day never falls back to the template’s open label', () => {
  const v = version('v1', '2026-01-01', [stretch('walk', 420, 450)]);
  const [here] = dayPlan([v], [{ key: instanceKey(WED, 'walk'), private: true }], WED);
  assert.deepEqual([here?.title, here?.private], [undefined, true], 'a device without the words has no title to show');
  const [full] = dayPlan([v], [{ key: instanceKey(WED, 'walk'), private: true, title: 'row walk' }], WED);
  assert.equal(full?.title, 'row walk', 'one with the words reads the title the row keeps');
});

test('a private template row shows its label where the words are, and none where they are not', () => {
  const { label: _label, ...noLabel } = stretch('walk', 420, 450, { private: true });
  assert.equal(dayPlan([version('v1', '2026-01-01', [stretch('walk', 420, 450, { private: true })])], [], WED)[0]?.title, 'row walk');
  assert.equal(dayPlan([version('v1', '2026-01-01', [noLabel])], [], WED)[0]?.title, undefined);
});

test('what goes to Google when nobody has said: a stretch, by its title; a private one as busy; nothing else', () => {
  const table: readonly (readonly [RowKind, boolean, boolean, string])[] = [
    ['stretch', false, false, 'show'], ['stretch', false, true, 'busy'],
    ['moment', false, false, 'hidden'], ['moment', false, true, 'hidden'], ['moment', true, false, 'hidden'], ['moment', true, true, 'hidden'],
    ['by', false, false, 'hidden'], ['by', false, true, 'hidden'],
  ];
  for (const [kind, alarm, isPrivate, want] of table) assert.equal(defaultGoogle(kind, alarm, isPrivate), want, `${kind} ${alarm} ${isPrivate}`);
});

test('alarm-only is a moment with the alarm on, and nothing else', () => {
  assert.equal(alarmOnly({ kind: 'moment', alarm: true }), true);
  assert.equal(alarmOnly({ kind: 'moment', alarm: false }), false);
  assert.equal(alarmOnly({ kind: 'moment' }), false);
  assert.equal(alarmOnly({ kind: 'stretch', alarm: true }), false);
  assert.equal(alarmOnly({ kind: 'by', alarm: true }), false);
});

test('a private row is never shown by title in Google, and an alarm-only row never goes, whatever they say', () => {
  const google = (more: Partial<BlockRow>, end = 660) => dayPlan([], [own('id', WED, 600, end, more)], WED)[0]?.google;
  assert.equal(google({ private: true, google: 'show' }), 'busy');
  assert.equal(google({ private: true, google: 'hidden' }), 'hidden');
  assert.equal(google({ private: true }), 'busy');
  assert.equal(google({ google: 'show' }, 600), 'show', 'a moment set to show is shown');
  assert.equal(google({ google: 'show', alarm: true }, 600), 'hidden');
  assert.equal(google({ google: 'busy', alarm: true }, 600), 'hidden');
  assert.equal(google({ google: 'show', alarm: true }), 'show', 'a stretch that also rings can be shown');
  const v = version('v1', '2026-01-01', [stretch('walk', 420, 450, { google: 'show' })]);
  assert.equal(dayPlan([v], [{ key: instanceKey(WED, 'walk'), private: true }], WED)[0]?.google, 'busy', 'made private for the day');
});

// ---------------------------------------------------------------- the first version, from the old shape

const OLD: DayShapes = {
  weekday: { window: { from: 300, to: 1410 }, blocks: [{ start: 360, end: 720, label: 'Morning' }, { start: 720, end: 1080, label: 'Day' }],
    steps: [{ at: 360, label: 'Up' }, { at: 1320, label: 'Wind down' }], lightsOut: 1380 },
  weekend: { window: { from: 300, to: 1410 }, blocks: [{ start: 390, end: 720, label: 'Slow' }], steps: [{ at: 600, label: 'Out' }], lightsOut: 1380 },
};

test('the first version is the old shape: blocks as stretches, each step a moment, keyed by place', () => {
  assert.deepEqual(firstVersion(OLD, '2026-01-01', 240), {
    id: 'v0', from: '2026-01-01', stamp: [0, 0, ''],
    weekday: [
      { tk: 'wd.0', kind: 'stretch', start: 360, end: 720, label: 'Morning' }, { tk: 'wd.1', kind: 'stretch', start: 720, end: 1080, label: 'Day' },
      { tk: 'wd.2', kind: 'moment', start: 360, end: 360, label: 'Up' }, { tk: 'wd.3', kind: 'moment', start: 1320, end: 1320, label: 'Wind down' },
    ],
    weekend: [{ tk: 'we.0', kind: 'stretch', start: 390, end: 720, label: 'Slow' }, { tk: 'we.1', kind: 'moment', start: 600, end: 600, label: 'Out' }],
  });
});

test('two devices make the same first version, byte for byte, and any later one is newer', () => {
  const copy = JSON.parse(JSON.stringify(OLD)) as DayShapes;
  assert.equal(JSON.stringify(firstVersion(copy, TUE, 240)), JSON.stringify(firstVersion(OLD, TUE, 240)));
  assert.equal(versionInForce([version('mine', TUE, []), firstVersion(OLD, TUE, 240)], TUE)?.id, 'mine');
});

test('every row of the first version is one the rules accept', () => {
  const v = firstVersion(OLD, TUE, 240);
  for (const row of [...v.weekday, ...v.weekend]) assert.equal(rowProblem(row, 240), undefined, row.tk);
});

test('an old step after midnight is at the end of its evening, not before its morning', () => {
  const late: DayShapes = { ...OLD, weekday: { ...OLD.weekday, steps: [{ at: 1320, label: 'Wind down' }, { at: 30, label: 'Lights out' }] } };
  assert.deepEqual(firstVersion(late, TUE, 240).weekday.slice(2).map(r => [r.start, r.end, r.label]), [[1320, 1320, 'Wind down'], [1470, 1470, 'Lights out']]);
  assert.equal(firstVersion({ ...OLD, weekday: { ...OLD.weekday, steps: [{ at: 270, label: 'Early' }] } }, TUE, 300).weekday.at(-1)!.start, 1710, 'the boundary is the owner’s');
});

// ---------------------------------------------------------------- a row's times

test('a moment has one time, a stretch and a by-row end after they start', () => {
  const problem = (kind: RowKind, start: number, end: number) => rowProblem({ kind, start, end }, 240);
  assert.equal(problem('moment', 600, 600), undefined);
  assert.notEqual(problem('moment', 600, 601), undefined);
  assert.equal(problem('stretch', 600, 601), undefined);
  assert.notEqual(problem('stretch', 600, 600), undefined);
  assert.notEqual(problem('stretch', 600, 599), undefined);
  assert.equal(problem('by', 960, 1080), undefined);
  assert.notEqual(problem('by', 1080, 1080), undefined, 'the nudge comes before the deadline');
  assert.notEqual(problem('by', 1080, 960), undefined);
});

test('a stretch is a day long at most, and no row leaves its app day', () => {
  const problem = (start: number, end: number, boundary = 240) => rowProblem({ kind: 'stretch', start, end }, boundary);
  assert.equal(problem(0, 1440), undefined);
  assert.notEqual(problem(0, 1441), undefined);
  assert.equal(problem(1320, 1679), undefined, 'up to 03:59');
  assert.notEqual(problem(1320, 1680), undefined);
  assert.equal(problem(1320, 1739, 300), undefined, 'the boundary is the owner’s');
  assert.notEqual(problem(-1, 60), undefined);
  assert.notEqual(problem(600.5, 660), undefined);
  assert.notEqual(problem(Number.NaN, 660), undefined);
  assert.notEqual(rowProblem({ kind: 'moment', start: 1680, end: 1680 }, 240), undefined);
});
