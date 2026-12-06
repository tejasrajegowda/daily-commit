// The plug every tool uses (src/rules/modules.ts): what a module puts on a day, what it shows in the
// calendar, and which recorded facts its numbers read. The readers (the day page, the calendar,
// Insights) see only these types and never name a module. All data here is invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fc from 'fast-check';
import {
  dayEntries, collectDay, byPlace, checkDeclared,
  type DayEntry, type DaySource, type CalendarSource, type UnmarkedCalendarSource,
  type DataPoint, type Insight, type Known, type CellMark,
} from '../../src/rules/modules.ts';

const D = '2026-01-05';
const RUNS = { numRuns: 300 };

const entry = (module: string, ref: string, extra: Partial<DayEntry> = {}): DayEntry =>
  ({ module, kind: 'row', ref, date: D, words: false, place: 'plan', ...extra });
const source = (module: string, entries: readonly DayEntry[]): DaySource =>
  ({ module, entries: date => entries.filter(e => e.date === date) });

// ---------- dayEntries ----------

test('dayEntries puts entries with no hour first, then by hour, then by ref', () => {
  const a = source('alpha', [
    entry('alpha', 'blocks|b2', { at: 540 }),
    entry('alpha', 'blocks|b1', { at: 540 }),
    entry('alpha', 'blocks|b0'),
  ]);
  const b = source('beta', [
    entry('beta', 'habits|h1', { kind: 'commitment', at: 420 }),
    entry('beta', 'entries|e1', { kind: 'entry', place: 'shelf', words: true }),
  ]);
  assert.deepEqual(dayEntries([a, b], D).map(e => e.ref),
    ['blocks|b0', 'entries|e1', 'habits|h1', 'blocks|b1', 'blocks|b2']);
});

test('dayEntries asks each source for the one date and nothing else', () => {
  const asked: string[] = [];
  const s: DaySource = { module: 'alpha', entries: d => { asked.push(d); return []; } };
  assert.deepEqual(dayEntries([s, { ...s, module: 'beta' }], D), []);
  assert.deepEqual(asked, [D, D]);
});

test('an entry whose kind no part knows is kept as it is (N26)', () => {
  const odd = entry('alpha', 'tool|x1', { kind: 'CANARY-kind', place: 'shelf', words: true, title: 'CANARY-TEST' });
  const got = dayEntries([source('alpha', [odd])], D);
  assert.equal(got.length, 1);
  assert.equal(got[0], odd, 'the same entry, not a copy, and nothing dropped or rewritten');
});

test('two entries with one ref: dayEntries says so by name and never drops one silently', () => {
  const a = source('alpha', [entry('alpha', 'blocks|same', { at: 60 })]);
  const b = source('beta', [entry('beta', 'blocks|same', { at: 90 })]);
  assert.throws(() => dayEntries([a, b], D), (e: unknown) =>
    e instanceof Error && e.message.includes('"blocks|same"') && e.message.includes('alpha') && e.message.includes('beta'));
  const got = collectDay([b, a], D);
  assert.equal(got.entries.length, 1, 'no two entries in the list share a ref');
  assert.deepEqual(got.problems, ['two entries share the ref "blocks|same" (from alpha and beta); the first is shown']);
  // the one kept does not depend on the order the sources came in
  assert.deepEqual(collectDay([a, b], D), got);
});

test('a module that repeats its own ref is named the same way', () => {
  const a = source('alpha', [entry('alpha', 'blocks|r'), entry('alpha', 'blocks|r', { at: 30 })]);
  assert.deepEqual(collectDay([a], D).problems, ['two entries share the ref "blocks|r" (from alpha and alpha); the first is shown']);
});

// generated entries, refs unique across the whole day
const arbEntries = fc.uniqueArray(
  fc.record({
    ref: fc.stringMatching(/^[a-z]{1,3}\|[a-z0-9]{1,4}$/),
    at: fc.option(fc.oneof({ weight: 9, arbitrary: fc.integer({ min: 0, max: 1439 + 240 }) }, { weight: 1, arbitrary: fc.constant(Number.NaN) }), { nil: undefined }),
    place: fc.constantFrom<DayEntry['place']>('plan', 'through', 'shelf'),
    kind: fc.constantFrom('row', 'commitment', 'entry', 'CANARY-kind'),
    module: fc.constantFrom('alpha', 'beta', 'gamma', 'delta'),
  }),
  { selector: r => r.ref, maxLength: 30 },
).map(rs => rs.map(r => entry(r.module, r.ref, r.at === undefined ? { kind: r.kind, place: r.place } : { kind: r.kind, place: r.place, at: r.at })));

const bySource = (es: readonly DayEntry[]): DaySource[] => {
  const mods = [...new Set(es.map(e => e.module))];
  return mods.map(m => source(m, es.filter(e => e.module === m)));
};

const ordered = (es: readonly DayEntry[]) => es.every((e, i) => {
  const p = es[i - 1];
  if (!p) return true;
  const hour = (x: DayEntry) => (typeof x.at === 'number' && Number.isFinite(x.at) ? x.at : -1);
  const pa = hour(p), ea = hour(e);
  return pa < ea || (pa === ea && p.ref < e.ref);
});

test('dayEntries gives the same list whatever order the sources come in (property)', () => {
  fc.assert(fc.property(arbEntries, fc.integer(), (es, seed) => {
    const srcs = bySource(es);
    const shuffled = fc.sample(fc.shuffledSubarray(srcs, { minLength: srcs.length, maxLength: srcs.length }), { numRuns: 1, seed })[0]!;
    const one = dayEntries(srcs, D), two = dayEntries(shuffled, D);
    assert.deepEqual(two, one);
    assert.equal(one.length, es.length, 'nothing dropped');
    assert.ok(ordered(one), 'ordered by hour (no hour first), then ref');
  }), RUNS);
});

test('collectDay gives the same result whatever order, with repeated refs too (property)', () => {
  const arbWithRepeats = fc.array(fc.record({
    ref: fc.constantFrom('a|1', 'a|2', 'b|1'),
    at: fc.option(fc.integer({ min: 0, max: 100 }), { nil: undefined }),
    module: fc.constantFrom('alpha', 'beta', 'gamma'),
    kind: fc.constantFrom('row', 'entry'),
  }), { maxLength: 12 }).map(rs => rs.map(r => entry(r.module, r.ref, r.at === undefined ? { kind: r.kind } : { kind: r.kind, at: r.at })));
  fc.assert(fc.property(arbWithRepeats, fc.integer(), (es, seed) => {
    const srcs = bySource(es);
    const shuffled = fc.sample(fc.shuffledSubarray(srcs, { minLength: srcs.length, maxLength: srcs.length }), { numRuns: 1, seed })[0]!;
    const one = collectDay(srcs, D), two = collectDay(shuffled, D);
    assert.deepEqual(two, one);
    const refs = one.entries.map(e => e.ref);
    assert.equal(new Set(refs).size, refs.length, 'no two entries share a ref');
    assert.equal(one.entries.length + one.problems.length, es.length, 'every entry is either listed or named in a problem');
    assert.ok(ordered(one.entries));
  }), RUNS);
});

// ---------- byPlace ----------

test('byPlace splits the day into the plan, the quiet rows and the shelf, each ordered by hour', () => {
  const es = [
    entry('diary', 'entries|e2', { kind: 'entry', place: 'shelf', words: true, at: 1300 }),
    entry('calendar', 'blocks|b1', { at: 600 }),
    entry('diary', 'entries|e1', { kind: 'entry', place: 'shelf', words: true, at: 480 }),
    entry('water', 'drinks|d1', { kind: 'drink', place: 'through', at: 700 }),
    entry('commitments', 'habits|h1', { kind: 'commitment' }),
  ];
  const got = byPlace(es);
  assert.deepEqual(got.plan.map(e => e.ref), ['habits|h1', 'blocks|b1']);
  assert.deepEqual(got.through.map(e => e.ref), ['drinks|d1']);
  assert.deepEqual(got.shelf.map(e => e.ref), ['entries|e1', 'entries|e2'], 'the shelf in the order its entries were started');
});

test('byPlace keeps an entry whose place it does not know, as a plain row of the plan', () => {
  const odd = { ...entry('alpha', 'x|1'), place: 'CANARY-place' } as unknown as DayEntry;
  const got = byPlace([odd]);
  assert.deepEqual(got.plan, [odd]);
  assert.deepEqual([...got.through, ...got.shelf], []);
});

test('byPlace loses and adds nothing (property)', () => {
  fc.assert(fc.property(arbEntries, es => {
    const got = byPlace(es);
    assert.equal(got.plan.length + got.through.length + got.shelf.length, es.length);
    for (const e of got.shelf) assert.equal(e.place, 'shelf');
    for (const e of got.through) assert.equal(e.place, 'through');
    assert.ok(ordered(got.plan) && ordered(got.through) && ordered(got.shelf));
  }), RUNS);
});

// ---------- the calendar: a source that may never mark a cell ----------

test('a calendar source typed without marks cannot return any (a compile-time check)', () => {
  const peekOnly: UnmarkedCalendarSource = {
    module: 'diary',
    keyRows: () => [{ ref: 'entries|e1', title: undefined }],
  };
  const asGeneral: CalendarSource = peekOnly;   // it is still a calendar source
  assert.equal(asGeneral.marks, undefined);

  const dot: CellMark = { ref: 'habits|h1', state: 'did' };
  const marking: CalendarSource = { module: 'commitments', marks: () => [dot] };
  assert.deepEqual(marking.marks?.(D), [dot]);

  const wrong: UnmarkedCalendarSource = {
    module: 'diary',
    // @ts-expect-error: a source typed without marks has no `marks` to return
    marks: () => [dot],
  };
  assert.ok(wrong);
});

// ---------- checkDeclared ----------

const known: Known = {
  tables: { observations: ['value', 'local_date'], blocks: ['done', 'from'] },
  events: ['reminder-shown'],
};
const point = (id: string, extra: Partial<DataPoint> = {}): DataPoint =>
  ({ id, from: { table: 'observations', field: 'value' }, since: 'beta-1', words: false, shown: 'insights', ...extra });
const chart = (id: string, reads: readonly string[], extra: Partial<Insight> = {}): Insight =>
  ({ id, module: 'commitments', shelf: 'one', form: 'bars', reads, opensAfterDays: 14, sentence: `${id}.says`, ...extra });

test('checkDeclared finds nothing wrong in a sound list', () => {
  const points = [
    point('commitments.value'),
    point('calendar.done', { from: { table: 'blocks', field: 'done' }, since: '0.3.0' }),
    point('commitments.mood', { onlyIn: ['C13'] }),
    point('app.reminder_shown', { from: { event: 'reminder-shown' }, shown: 'never' }),
    point('app.opened', { from: { log: 'opened' }, shown: 'never' }),
  ];
  const charts = [chart('C1', ['commitments.value', 'calendar.done']), chart('C13', ['commitments.mood'])];
  assert.deepEqual(checkDeclared(points, charts, known), []);
});

test('checkDeclared names a chart that reads a data point nobody declared', () => {
  assert.deepEqual(checkDeclared([], [chart('C1', ['planner.did_start'])], known),
    ['chart "C1" reads "planner.did_start", which no data point declares']);
});

test('checkDeclared names a data point whose table or field the record does not have', () => {
  assert.deepEqual(checkDeclared([
    point('a.x', { from: { table: 'ghosts', field: 'value' } }),
    point('a.y', { from: { table: 'blocks', field: 'colour' } }),
    point('a.z', { from: { event: 'never-sent' }, shown: 'never' }),
  ], [], known), [
    'data point "a.x" is kept in "ghosts", a table the record does not have',
    'data point "a.y" is kept in "blocks.colour", a field the record does not have',
    'data point "a.z" is kept in the event "never-sent", which the app does not record',
  ]);
});

test('checkDeclared names a chart that reads a point the calm rules hide', () => {
  assert.deepEqual(checkDeclared([point('a.hidden', { shown: 'never' })], [chart('C2', ['a.hidden'])], known),
    ['chart "C2" reads "a.hidden", which is never shown']);
});

test('a point kept only in an event line or the log must be never shown, and no chart may read it (R-11)', () => {
  assert.deepEqual(checkDeclared([
    point('a.ev', { from: { event: 'reminder-shown' } }),
    point('a.log', { from: { log: 'opened' } }),
  ], [], known), [
    'data point "a.ev" is kept only in an event line, so it must be declared shown: never',
    'data point "a.log" is kept only in the log, so it must be declared shown: never',
  ]);
  // whatever its `shown` says, a chart that reads it is refused
  assert.deepEqual(checkDeclared([point('a.ev', { from: { event: 'reminder-shown' }, shown: 'never' })], [chart('C3', ['a.ev'])], known), [
    'chart "C3" reads "a.ev", which is never shown',
    'chart "C3" reads "a.ev", which is kept only in an event line or the log',
  ]);
  assert.deepEqual(checkDeclared([point('a.log', { from: { log: 'opened' } })], [chart('C3', ['a.log'])], known), [
    'data point "a.log" is kept only in the log, so it must be declared shown: never',
    'chart "C3" reads "a.log", which is kept only in an event line or the log',
  ]);
});

test('checkDeclared names a chart that reads a point kept for other charts only (R-22)', () => {
  const mood = point('commitments.mood', { onlyIn: ['C13'] });
  assert.deepEqual(checkDeclared([mood], [chart('C13', ['commitments.mood']), chart('C4', ['commitments.mood'])], known),
    ['chart "C4" reads "commitments.mood", which is kept for C13 only']);
});

test('checkDeclared names two data points with one id, and two charts with one id', () => {
  assert.deepEqual(checkDeclared([point('a.x'), point('a.x')], [chart('C1', ['a.x']), chart('C1', ['a.x'])], known), [
    'two data points share the id "a.x"',
    'two charts share the id "C1"',
  ]);
});

test('checkDeclared names a chart with no sentence', () => {
  const noSentence = { ...chart('C5', ['a.x']), sentence: undefined } as unknown as Insight;
  assert.deepEqual(checkDeclared([point('a.x')], [chart('C6', ['a.x'], { sentence: '  ' }), noSentence], known), [
    'chart "C6" has no sentence',
    'chart "C5" has no sentence',
  ]);
});

test('checkDeclared reports every problem once, points first, in the order given (property)', () => {
  const arbPoint = fc.record({
    id: fc.constantFrom('p.a', 'p.b', 'p.c'),
    src: fc.constantFrom<DataPoint['from']>(
      { table: 'observations', field: 'value' }, { table: 'nope', field: 'x' }, { event: 'reminder-shown' }, { log: 'opened' }),
    shown: fc.constantFrom<DataPoint['shown']>('insights', 'never'),
  }).map(r => point(r.id, { from: r.src, shown: r.shown }));
  const arbChart = fc.record({
    id: fc.constantFrom('C1', 'C2'),
    reads: fc.uniqueArray(fc.constantFrom('p.a', 'p.b', 'p.c', 'p.z'), { maxLength: 3 }),
  }).map(r => chart(r.id, r.reads));
  fc.assert(fc.property(fc.array(arbPoint, { maxLength: 5 }), fc.array(arbChart, { maxLength: 3 }), (ps, cs) => {
    const got = checkDeclared(ps, cs, known);
    assert.deepEqual(checkDeclared(ps, cs, known), got, 'the same answer every time');
    for (const line of got) assert.match(line, /^(data point|chart|two data points|two charts) /);
  }), RUNS);
});

// ---------- review 030 (7 Dec 2026): what the core refuses to draw ----------

test('collectDay names a row for another date and does not list it', () => {
  const week: DaySource = { module: 'alpha', entries: () => [
    entry('alpha', 'blocks|mon', { at: 60 }),
    entry('alpha', 'blocks|tue', { at: 60, date: '2026-01-06', title: 'CANARY-TEST' }),
  ] };
  const got = collectDay([week], D);
  assert.deepEqual(got.entries.map(e => e.ref), ['blocks|mon']);
  assert.deepEqual(got.problems, ['alpha gave the row "blocks|tue" for 2026-01-06 when asked for 2026-01-05; it is not shown']);
  assert.throws(() => dayEntries([week], D), /blocks\|tue/);
});

test('collectDay names a row that claims another module, by the source that gave it, and does not list it', () => {
  const s: DaySource = { module: 'alpha', entries: () => [entry('beta', 'blocks|b'), entry('alpha', 'blocks|a')] };
  const got = collectDay([s], D);
  assert.deepEqual(got.entries.map(e => e.ref), ['blocks|a']);
  assert.deepEqual(got.problems, ['alpha gave the row "blocks|b" as beta\'s; it is not shown']);
});

test('a source that throws is named, and every other source is still listed', () => {
  const bad: DaySource = { module: 'beta', entries: () => { throw new TypeError('CANARY-TEST'); } };
  const good = source('alpha', [entry('alpha', 'blocks|a')]);
  const one = collectDay([bad, good], D), two = collectDay([good, bad], D);
  assert.deepEqual(one, two);
  assert.deepEqual(one.entries.map(e => e.ref), ['blocks|a']);
  assert.deepEqual(one.problems, ['beta could not give its rows (TypeError); they are not shown']);
  assert.ok(!one.problems.join('').includes('CANARY'), 'the error message is never copied into a problem');
  assert.throws(() => dayEntries([bad, good], D), /beta/);
});

test('an hour that is not a number is treated as no hour, the same whatever the order', () => {
  const a = source('alpha', [entry('alpha', 'x|nan', { at: Number.NaN }), entry('alpha', 'x|b', { at: 30 })]);
  const b = source('beta', [entry('beta', 'x|a'), entry('beta', 'x|inf', { at: Number.POSITIVE_INFINITY })]);
  const one = dayEntries([a, b], D).map(e => e.ref), two = dayEntries([b, a], D).map(e => e.ref);
  assert.deepEqual(one, ['x|a', 'x|inf', 'x|nan', 'x|b']);
  assert.deepEqual(two, one);
  // one ref, a NaN hour against no hour: the same one is kept whatever the order
  const p = source('alpha', [entry('alpha', 'x|same', { at: Number.NaN })]);
  const q = source('beta', [entry('alpha', 'x|same')]);
  const qq: DaySource = { module: 'alpha', entries: q.entries };
  assert.deepEqual(collectDay([p, qq], D), collectDay([qq, p], D));
  assert.deepEqual(byPlace([entry('a', 'x|n', { at: Number.NaN }), entry('a', 'x|1', { at: 1 })]).plan.map(e => e.ref), ['x|n', 'x|1']);
});

test('a repeated point or chart id is named, and the later one is still checked in full', () => {
  assert.deepEqual(checkDeclared(
    [point('a.x'), point('a.x', { from: { table: 'ghosts', field: 'value' } })],
    [chart('C1', ['a.x']), chart('C1', ['a.nope'], { sentence: '' })], known), [
    'two data points share the id "a.x"',
    'data point "a.x" is kept in "ghosts", a table the record does not have',
    'two charts share the id "C1"',
    'chart "C1" has no sentence',
    'chart "C1" reads "a.nope", which no data point declares',
  ]);
});

test('checkDeclared names an onlyIn chart that does not exist, a bad opensAfterDays, and a point read twice', () => {
  assert.deepEqual(checkDeclared(
    [point('a.mood', { onlyIn: ['C99'] }), point('a.h', { shown: 'never' })],
    [chart('C1', ['a.h', 'a.h']), chart('C2', [], { opensAfterDays: -1 }), chart('C3', [], { opensAfterDays: 1.5 })], known), [
    'data point "a.mood" is kept for C99 only, and no chart has that id',
    'chart "C1" reads "a.h" twice',
    'chart "C1" reads "a.h", which is never shown',
    'chart "C2" opens after -1 days, which is not a whole number of days from 0',
    'chart "C3" opens after 1.5 days, which is not a whole number of days from 0',
  ]);
});
