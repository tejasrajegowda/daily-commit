// The time grid's rules (src/rules/grid.ts): which hours are shown, where each row sits, and where a
// moved, resized or drawn block lands. All data here is invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fc from 'fast-check';
import { allDay, drawn, hoursWindow, moved, place, resized, SNAP, type DragContext, type DragEnd, type Placed } from '../../src/rules/grid.ts';
import { dayPlan, rowProblem, type BlockRow, type PlanRow, type RowKind } from '../../src/rules/timetable.ts';
import { lastDayMinute } from '../../src/rules/clock.ts';
import { addDays } from '../../src/rules/dates.ts';

const RUNS = { numRuns: 500 };
const DAY = '2026-01-07', NEXT = '2026-01-08';
const LAST = lastDayMinute();                                            // 03:59, the last minute of the day
const row = (ref: string, start: number, end: number, more: Partial<PlanRow> = {}): PlanRow => {
  const kind: RowKind = more.kind ?? (end > start ? 'stretch' : 'moment');
  const own: BlockRow = { key: ref, localDate: more.date ?? DAY, start, end, kind, title: ref };
  return { ...dayPlan([], [own], own.localDate!)[0]!, ...more };
};
const ctx = (o: Partial<DragContext> = {}): DragContext => ({ today: DAY, boundary: 240, readOnly: new Set(), ringsHere: true, rowsOn: () => [], ...o });
const SETTINGS = { from: 360, to: 1380 };                                // waking 06:00, lights-out 23:00

// ---------------------------------------------------------------- the hours shown

test('the hours shown run from waking to lights-out, with an hour either side, on whole hours', () => {
  assert.deepEqual(hoursWindow([], SETTINGS), { from: 300, to: 1440 });
  assert.deepEqual(hoursWindow([], { from: 390, to: 1390 }), { from: 300, to: 1500 }, '06:30 less an hour is 05:30, so from 05:00');
  assert.deepEqual(hoursWindow([], SETTINGS, 0), SETTINGS);
});

test('they widen for a row outside them on any shown day, past midnight too, and never narrow to the rows', () => {
  assert.deepEqual(hoursWindow([[row('a', 600, 660)], []], SETTINGS, 0), SETTINGS);
  assert.deepEqual(hoursWindow([[row('wake', 300, 300)], [row('out', 1470, 1470)]], SETTINGS, 30), { from: 240, to: 1500 });
  assert.deepEqual(hoursWindow([[row('late', 1600, LAST)]], SETTINGS), { from: 300, to: 1680 }, 'never into the next day');
  assert.deepEqual(hoursWindow([[row('early', 10, 40)]], SETTINGS), { from: 0, to: 1440 });
});

// ---------------------------------------------------------------- where a row sits

const at = (rows: readonly PlanRow[], win = { from: 0, to: 1680 }) => Object.fromEntries(place(rows, win).map(p => [p.ref, [p.lane, p.lanes]]));

test('a block is as tall as it lasts, from the top of the hours shown, and is cut at their edges', () => {
  const win = { from: 300, to: 1440 };
  const box = (r: PlanRow) => place([r], win).map(p => [p.top, p.height, p.mark, p.hatched])[0];
  assert.deepEqual(box(row('a', 360, 450)), [60, 90, false, false]);
  assert.deepEqual(box(row('a', 240, 360)), [0, 60, false, false]);
  assert.deepEqual(box(row('a', 1400, 1500)), [1100, 40, false, false]);
  assert.deepEqual(box(row('by', 960, 1080, { kind: 'by' })), [660, 120, false, true], 'a by-row is hatched from the nudge to the deadline');
  assert.equal(box(row('a', 200, 300)), undefined);
  assert.equal(box(row('a', 1440, 1500)), undefined);
});

test('a moment is a mark on its line, with no height and no lane', () => {
  const placed = place([row('m', 630, 630), row('a', 600, 660), row('edge', 1440, 1440)], { from: 300, to: 1440 });
  assert.deepEqual(placed, [
    { ref: 'a', top: 300, height: 60, lane: 0, lanes: 1, mark: false, hatched: false },
    { ref: 'm', top: 330, height: 0, lane: 0, lanes: 1, mark: true, hatched: false },
    { ref: 'edge', top: 1140, height: 0, lane: 0, lanes: 1, mark: true, hatched: false },
  ]);
  assert.deepEqual(place([row('early', 200, 200), row('late', 1500, 1500)], { from: 300, to: 1440 }), []);
});

test('short rows that overlap sit side by side; ones that only touch do not', () => {
  assert.deepEqual(at([row('a', 600, 660), row('b', 630, 690)]), { a: [0, 2], b: [1, 2] });
  assert.deepEqual(at([row('a', 600, 660), row('b', 660, 720)]), { a: [0, 1], b: [0, 1] });
  assert.deepEqual(at([row('a', 600, 660), row('b', 610, 670), row('c', 620, 680)]), { a: [0, 3], b: [1, 3], c: [2, 3] });
  assert.deepEqual(at([row('a', 600, 660), row('b', 650, 710), row('c', 700, 760)]), { a: [0, 2], b: [1, 2], c: [0, 2] }, 'a free lane is used again');
  assert.deepEqual(at([row('a', 600, 660), row('b', 610, 670), row('c', 660, 700)]), { a: [0, 2], b: [1, 2], c: [0, 2] }, 'the minute it ends');
  assert.deepEqual(at([row('a', 600, 660), row('b', 630, 690), row('c', 690, 750)]), { a: [0, 2], b: [1, 2], c: [0, 1] }, 'and what comes after them has its full width');
});

test('a row of two hours or more keeps its width, and shorter ones lie over its right half', () => {
  assert.deepEqual(at([row('office', 600, 1080), row('call', 660, 690)]), { office: [0, 1], call: [1, 2] });
  assert.deepEqual(at([row('office', 600, 1080), row('a', 660, 690), row('b', 670, 700), row('c', 800, 830)]), { office: [0, 1], a: [2, 4], b: [3, 4], c: [1, 2] });
  assert.deepEqual(at([row('office', 600, 1080), row('early', 570, 630)]), { office: [0, 1], early: [1, 2] }, 'also one that begins before it');
  assert.deepEqual(at([row('a', 600, 719), row('b', 630, 660)]), { a: [0, 2], b: [1, 2] }, 'a minute under two hours is short');
  assert.deepEqual(at([row('a', 600, 720), row('b', 630, 660)]), { a: [0, 1], b: [1, 2] });
  assert.deepEqual(at([row('a', 600, 780), row('b', 660, 840)]), { a: [0, 2], b: [1, 2] }, 'two of one length share');
  assert.deepEqual(at([row('day', 600, 1080), row('half', 660, 840), row('call', 700, 730)]), { day: [0, 1], half: [1, 2], call: [3, 4] }, 'and one lies over another');
  assert.deepEqual(at([row('office', 600, 1080), row('class', 1050, 1140), row('dinner', 1110, 1170)]), { office: [0, 1], class: [1, 2], dinner: [0, 2] }, 'what is clear of the long row takes the other half');
  assert.deepEqual(at([row('office', 600, 1080), row('class', 1050, 1110), row('night', 1100, 1650)]), { office: [0, 1], class: [1, 2], night: [0, 1] }, 'two long rows with a short one over both');
});

const anyRows = fc.array(fc.record({ start: fc.integer({ min: 0, max: 1500 }), length: fc.constantFrom(0, 5, 15, 30, 45, 60, 90, 119, 120, 121, 179, 240, 480), by: fc.boolean() }), { maxLength: 12 })
  .map(list => list.map((r, i) => row(`r${String(i).padStart(2, '0')}`, r.start, Math.min(r.start + r.length, LAST), r.by && r.length > 0 && r.start < LAST ? { kind: 'by' } : {})));

test('on any day, rows that overlap never cover each other, but for a short one on the right half of a long one', () => {
  const box = (p: Placed) => [p.lane / p.lanes, (p.lane + 1) / p.lanes] as const;
  fc.assert(fc.property(anyRows, rows => {
    const placed = place(rows, { from: 0, to: 1680 });
    assert.equal(placed.length, rows.length, 'every row is placed');
    const blocks = placed.filter(p => !p.mark);
    for (const p of blocks) assert.ok(p.lane >= 0 && p.lane < p.lanes && p.height > 0);
    for (const a of blocks) for (const b of blocks) {
      if (a.ref >= b.ref || a.top >= b.top + b.height || b.top >= a.top + a.height) continue;
      assert.ok(a.lane !== b.lane || a.lanes !== b.lanes, 'no two of one lane overlap');
      const [long, short] = a.height >= b.height ? [a, b] : [b, a];
      const [l0, l1] = box(long), [s0, s1] = box(short);
      const apart = s0 >= l1 - 1e-9 || l0 >= s1 - 1e-9;
      const over = long.height >= 120 && long.height > short.height && s0 >= (l0 + l1) / 2 - 1e-9 && s1 <= l1 + 1e-9 && short.lanes > long.lanes;
      assert.ok(apart || over, `${JSON.stringify(long)} ${JSON.stringify(short)}`);
    }
  }), RUNS);
});

test('the places are the same whatever order the rows are given in', () => {
  fc.assert(fc.property(anyRows.chain(rows => fc.tuple(fc.constant(rows), fc.shuffledSubarray(rows, { minLength: rows.length }))), ([rows, other]) =>
    assert.deepEqual(place(other, { from: 0, to: 1680 }), place(rows, { from: 0, to: 1680 }))), RUNS);
});

// ---------------------------------------------------------------- the all-day band

const WEEK = Array.from({ length: 7 }, (_, i) => addDays('2026-01-05', i));

test('a three-day item is one bar over three days, cut at the edges of the week', () => {
  const bar = (from: string, to: string) => allDay([{ ref: 'a', from, to }], WEEK).map(b => [b.col, b.span, b.track]);
  assert.deepEqual(bar('2026-01-06', '2026-01-08'), [[1, 3, 0]]);
  assert.deepEqual(bar('2026-01-03', '2026-01-06'), [[0, 2, 0]]);
  assert.deepEqual(bar('2026-01-10', '2026-01-20'), [[5, 2, 0]]);
  assert.deepEqual(bar('2025-12-01', '2026-02-01'), [[0, 7, 0]]);
  assert.deepEqual(bar('2026-01-05', '2026-01-05'), [[0, 1, 0]]);
  assert.deepEqual([bar('2026-01-01', '2026-01-04'), bar('2026-01-12', '2026-01-13')], [[], []]);
});

test('bars that share a day are on tracks of their own, the earliest and longest first', () => {
  const items = [{ ref: 'one', from: '2026-01-07', to: '2026-01-07' }, { ref: 'short', from: '2026-01-05', to: '2026-01-06' }, { ref: 'long', from: '2026-01-05', to: '2026-01-08' }, { ref: 'end', from: '2026-01-09', to: '2026-01-11' }];
  assert.deepEqual(allDay(items, WEEK).map(b => [b.item.ref, b.track]), [['long', 0], ['short', 1], ['one', 1], ['end', 0]]);
  const range = fc.tuple(fc.integer({ min: -5, max: 10 }), fc.integer({ min: 0, max: 8 })).map(([a, n]) => ({ from: addDays('2026-01-05', a), to: addDays('2026-01-05', a + n) }));
  fc.assert(fc.property(fc.array(range, { maxLength: 8 }), spans => {
    const list = spans.map((s, i) => ({ ref: String(i), ...s }));
    const bars = allDay(list, WEEK);
    for (const [i, a] of bars.entries()) for (const b of bars.slice(i + 1)) {
      assert.ok(a.track !== b.track || a.col + a.span <= b.col || b.col + b.span <= a.col);
    }
    for (const b of bars) assert.ok(b.col >= 0 && b.span >= 1 && b.col + b.span <= 7);
  }), RUNS);
});

test('the all-day band is the same whatever order the items come in; of two alike, the one that began first is on top', () => {
  const tracks = (list: Parameters<typeof allDay>[0]) => Object.fromEntries(allDay(list, WEEK).map(b => [b.item.ref, b.track]));
  const old = { ref: 'z', from: '2025-12-20', to: '2026-01-20' }, recent = { ref: 'a', from: '2026-01-02', to: '2026-01-20' }, longer = { ref: 'm', from: '2026-01-02', to: '2026-02-01' };
  for (const list of [[old, recent, longer], [longer, recent, old]]) assert.deepEqual(tracks(list), { z: 0, m: 1, a: 2 });
  const range = fc.tuple(fc.integer({ min: -3, max: 8 }), fc.integer({ min: 0, max: 8 })).map(([a, n]) => ({ from: addDays('2026-01-05', a), to: addDays('2026-01-05', a + n) }));
  fc.assert(fc.property(fc.array(range, { maxLength: 7 }).map(l => l.map((s, i) => ({ ref: String(i), ...s }))).chain(l => fc.tuple(fc.constant(l), fc.shuffledSubarray(l, { minLength: l.length }))), ([list, other]) =>
    assert.deepEqual(tracks(other), tracks(list))), RUNS);
});

// ---------------------------------------------------------------- a move

const lands = (e: DragEnd) => (e.ok ? [e.date, e.start, e.end] : e.why);

test('a moved row lands on the quarter hour and keeps its length', () => {
  assert.equal(SNAP, 15);
  assert.deepEqual(lands(moved(row('a', 600, 650), DAY, 667, ctx())), [DAY, 660, 710]);
  assert.deepEqual(lands(moved(row('a', 600, 650), NEXT, 668, ctx())), [NEXT, 675, 725]);
  assert.deepEqual(lands(moved(row('m', 600, 600), NEXT, 1470, ctx())), [NEXT, 1470, 1470], 'a moment moves too, past midnight in its day');
});

test('a drop past the end of the day stays inside it, never on the next', () => {
  assert.deepEqual(lands(moved(row('a', 600, 660), DAY, 1675, ctx())), [DAY, 1605, 1665]);
  assert.deepEqual(lands(moved(row('m', 600, 600), DAY, 5000, ctx())), [DAY, 1665, 1665]);
  assert.deepEqual(lands(moved(row('a', 600, 660), DAY, -30, ctx())), [DAY, 0, 60]);
  assert.equal(lands(moved(row('a', 600, 660), DAY, Number.NaN, ctx())), 'outside');
});

test('what may not move says why', () => {
  const alarm = row('up', 360, 360, { alarm: true });
  assert.equal(lands(moved(alarm, DAY, 400, ctx())), 'alarm-row');
  assert.equal(lands(moved(alarm, DAY, 400, ctx({ ringsHere: false }))), 'not-on-this-device');
  assert.equal(lands(moved(row('g', 600, 660), DAY, 700, ctx({ readOnly: new Set(['g']) }))), 'read-only');
  const old = addDays(DAY, -2), yesterday = addDays(DAY, -1);
  assert.equal(lands(moved(row('a', 600, 660, { date: old }), DAY, 700, ctx())), 'sealed-day', 'off a sealed day');
  assert.equal(lands(moved(row('a', 600, 660), old, 700, ctx())), 'sealed-day', 'onto one');
  assert.deepEqual(lands(moved(row('a', 600, 660), yesterday, 700, ctx())), [yesterday, 705, 765]);
});

test('only a template row asks which days are meant', () => {
  const asks = (r: PlanRow) => { const e = moved(r, DAY, 700, ctx()); return e.ok && e.asksScope; };
  assert.equal(asks(row('a', 600, 660)), false);
  assert.equal(asks(row('a', 600, 660, { fromTemplate: true })), true);
  const e = resized(row('a', 600, 660, { fromTemplate: true }), 'end', 700, ctx());
  assert.equal(e.ok && e.asksScope, true);
});

test('crosses names every stretch of the new day it lies over, not itself, a moment or a deadline', () => {
  const there = [row('b', 700, 730), row('c', 730, 795), row('m', 710, 710), row('by', 600, 900, { kind: 'by' }), row('d', 760, 790), row('a', 600, 660)];
  const over = (r: PlanRow, to: number, date = DAY) => { const e = moved(r, date, to, ctx({ rowsOn: d => (d === DAY ? there : []) })); return e.ok ? e.crosses : e.why; };
  assert.deepEqual(over(row('a', 600, 660), 700), ['b', 'c', 'd']);
  assert.deepEqual(over(row('a', 600, 660), 795), [], 'touching is not crossing');
  assert.deepEqual(over(row('a', 600, 660), 700, NEXT), []);
  assert.deepEqual(over(row('x', 500, 500), 710), [], 'a moment lies over nothing');
});

// ---------------------------------------------------------------- a resize

test('a resized edge lands on the quarter hour and never passes the other', () => {
  const a = row('a', 600, 660);
  const size = (edge: 'start' | 'end', to: number, r = a) => { const e = resized(r, edge, to, ctx()); return e.ok ? [e.start, e.end] : e.why; };
  assert.deepEqual(size('end', 697), [600, 690]);
  assert.deepEqual(size('start', 553), [555, 660]);
  assert.deepEqual(size('end', 300), [600, 615]);
  assert.deepEqual(size('start', 900), [645, 660]);
  assert.deepEqual(size('end', 9000), [600, 1665]);
  assert.deepEqual(size('start', -50), [0, 660]);
  assert.deepEqual(size('start', 900, row('b', 600, 670)), [645, 670], 'at least a quarter of an hour, with the other edge off the line');
  assert.deepEqual(size('end', 300, row('b', 610, 670)), [610, 630]);
  assert.deepEqual(size('end', 9000, row('b', 100, 670)), [100, 1530], 'never longer than a day');
  assert.deepEqual(size('start', 0, row('b', 600, 1500)), [60, 1500]);
  assert.equal(size('end', 1679, row('b', 1660, 1670)), 'outside', 'no quarter hour is left in the day');
  assert.equal(size('end', Number.NaN), 'outside');
});

test('a moment has no edge to pull; the refusals are the same as for a move', () => {
  assert.equal(lands(resized(row('m', 600, 600), 'end', 700, ctx())), 'no-length');
  assert.equal(lands(resized(row('a', 600, 660, { alarm: true }), 'end', 700, ctx())), 'alarm-row');
  assert.equal(lands(resized(row('g', 600, 660), 'end', 700, ctx({ readOnly: new Set(['g']) }))), 'read-only');
  assert.equal(lands(resized(row('a', 600, 660, { date: addDays(DAY, -2) }), 'end', 700, ctx())), 'sealed-day');
  const e = resized(row('a', 600, 660), 'end', 720, ctx({ rowsOn: () => [row('b', 700, 730), row('a', 600, 660)] }));
  assert.deepEqual(e.ok && e.crosses, ['b']);
});

test('any drag that lands gives a row the rules accept, on the quarter hour', () => {
  const some = fc.record({ start: fc.integer({ min: 0, max: LAST }), length: fc.integer({ min: 1, max: 1440 }), to: fc.integer({ min: -500, max: 2500 }), edge: fc.constantFrom('move', 'start', 'end'), boundary: fc.constantFrom(0, 180, 240, 300) });
  fc.assert(fc.property(some, ({ start, length, to, edge, boundary }) => {
    const last = lastDayMinute(boundary), end = Math.min(start + length, last);
    fc.pre(end > start);
    const r = row('a', start, end), c = ctx({ boundary });
    const e = edge === 'move' ? moved(r, DAY, to, c) : resized(r, edge as 'start' | 'end', to, c);
    if (!e.ok) { assert.equal(e.why, 'outside'); return; }
    assert.equal(rowProblem({ kind: 'stretch', start: e.start, end: e.end }, boundary), undefined, `${e.start}-${e.end}`);
    assert.equal((edge === 'end' ? e.end : e.start) % SNAP, 0);
    if (edge === 'move') assert.equal(e.end - e.start, end - start);
    else assert.ok(e.end - e.start >= SNAP && (edge === 'end' ? e.start === start : e.end === end));
  }), RUNS);
});

// ---------------------------------------------------------------- a drawn block

test('a click is an hour from its quarter; a drag covers every quarter it touches, either way', () => {
  assert.deepEqual(drawn(DAY, 610, 610, ctx()), { start: 600, end: 660 });
  assert.deepEqual(drawn(DAY, 602, 613, ctx()), { start: 600, end: 660 }, 'a hand that shakes is still a click');
  assert.deepEqual(drawn(DAY, 610, 640, ctx()), { start: 600, end: 645 });
  assert.deepEqual(drawn(DAY, 640, 610, ctx()), { start: 600, end: 645 });
  assert.deepEqual(drawn(DAY, 600, 630, ctx()), { start: 600, end: 630 });
  assert.deepEqual(drawn(DAY, 1670, 1670, ctx()), { start: 1605, end: 1665 }, 'at the end of the day it is moved up to fit');
});

test('nothing is drawn on a sealed day, or off the hours', () => {
  assert.equal(drawn(addDays(DAY, -2), 600, 660, ctx()), undefined);
  assert.notEqual(drawn(addDays(DAY, -1), 600, 660, ctx()), undefined);
  for (const [a, b] of [[Number.NaN, 600], [600, Number.NaN], [-20, -20], [-20, 600], [1680, 1700]] as const) assert.equal(drawn(DAY, a, b, ctx()), undefined, `${a} ${b}`);
  fc.assert(fc.property(fc.integer({ min: 0, max: LAST }), fc.integer({ min: 0, max: LAST }), (a, b) => {
    const d = drawn(DAY, a, b, ctx())!;
    assert.equal(rowProblem({ kind: 'stretch', ...d }, 240), undefined);
    assert.deepEqual([d.start % SNAP, d.end % SNAP], [0, 0]);
  }), RUNS);
});
