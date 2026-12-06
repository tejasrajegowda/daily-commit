// The diary's rules (src/rules/diary.ts): which day an entry belongs to, a day's shelf, the Diary
// list, the rows of "Link an entry", this date in other years, and an entry's stack of parts.
// None of it ever returns a line of the writing. All data here is invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fc from 'fast-check';
import {
  entryDay, shelf, listRows, pickRows, otherYears, showable, stackOf, orderBetween, openable,
  diaryDay, diaryCalendar, SURFACES, PART_KINDS,
  type Entry, type Part, type OldPage, type DiaryModel, type ShelfRow, type ListRow, type Unlocked,
} from '../../src/rules/diary.ts';
import { localDateOf } from '../../src/rules/dates.ts';
import { DIALECT } from '../../src/rules/diaryDoc.ts';
import type { CalendarSource, UnmarkedCalendarSource } from '../../src/rules/modules.ts';

const RUNS = { numRuns: 300 };
const TZ = 'Europe/London';                    // UTC in January, so the instants below read as written
const BOOK = 'book-diary';
const PROOF = {} as Unlocked;                  // the app layer's proof of a fresh unlock; the rules only see that it was passed
const at = (date: string, hh: number, mm: number) => Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10), hh, mm);

const entry = (id: string, date: string, hh: number, mm: number, extra: Partial<Entry> = {}): Entry =>
  ({ id, date, book: BOOK, startedAt: at(date, hh, mm), kind: 'free', closed: false, ...extra });
const model = (m: Partial<DiaryModel>): DiaryModel => ({ entries: [], oldPages: [], diaryBook: BOOK, tz: TZ, ...m });

// ---------- entryDay ----------

test("entryDay: no day open is today's app day, and 00:30 belongs to the evening before", () => {
  assert.equal(entryDay(undefined, '2026-01-05'), '2026-01-05');
  const today = localDateOf(at('2026-01-06', 0, 30), TZ);
  assert.equal(entryDay(undefined, today), '2026-01-05');
});

test('entryDay: a past day opened is that day; today opened is today; a day ahead is never used', () => {
  assert.equal(entryDay('2026-01-02', '2026-01-05'), '2026-01-02');
  assert.equal(entryDay('2026-01-05', '2026-01-05'), '2026-01-05');
  assert.equal(entryDay('2026-01-09', '2026-01-05'), '2026-01-05');
});

test("entryDay: an event today or earlier gives the event's day; an event ahead gives today", () => {
  assert.equal(entryDay(undefined, '2026-01-05', '2026-01-05'), '2026-01-05');
  assert.equal(entryDay(undefined, '2026-01-05', '2026-01-03'), '2026-01-03');
  assert.equal(entryDay('2026-01-04', '2026-01-05', '2026-01-03'), '2026-01-03');
  assert.equal(entryDay(undefined, '2026-01-05', '2026-01-07'), '2026-01-05');
  assert.equal(entryDay('2026-01-02', '2026-01-05', '2026-01-07'), '2026-01-05');
});

// ---------- shelf ----------

test('shelf: time order, with the kind word and the title', () => {
  const m = model({ entries: [
    entry('e3', '2026-01-05', 16, 20, { title: 'Afternoon' }),
    entry('e1', '2026-01-05', 7, 12, { kind: 'morning', title: 'Early' }),
    entry('e2', '2026-01-05', 10, 40, { kind: 'log' }),
    { ...entry('e4', '2026-01-05', 0, 0, { kind: 'gratitude' }), startedAt: at('2026-01-06', 1, 5) },   // 01:05 on the 6th: still the evening of the 5th
    entry('x', '2026-01-04', 9, 0),
  ] });
  const rows = shelf(m, '2026-01-05');
  assert.deepEqual(rows.map(r => [r.ref, r.at, r.kindWord, r.title, r.writtenOn]), [
    ['nb_pages|e1', 432, 'Morning', 'Early', undefined],
    ['nb_pages|e2', 640, 'Log', undefined, undefined],
    ['nb_pages|e3', 980, 'Free page', 'Afternoon', undefined],
    ['nb_pages|e4', 1505, 'Gratitude', undefined, undefined],
  ]);
  assert.ok(rows.every(r => r.continued === false && r.closed === false));
});

test("shelf: an event note sits at its event's start when the event is on that day, else at its own time", () => {
  const m = model({
    entries: [
      entry('n1', '2026-01-05', 10, 5, { kind: 'event', event: 'blocks|ev1', title: 'Studio, 10:00–11:00' }),
      entry('n2', '2026-01-05', 9, 50, { kind: 'event', event: 'blocks|ev2' }),
      entry('n3', '2026-01-05', 8, 0, { kind: 'event', event: 'blocks|ev3' }),
      entry('f', '2026-01-05', 9, 55),
    ],
    events: [
      { id: 'blocks|ev1', date: '2026-01-05', at: 600 },
      { id: 'blocks|ev2', date: '2026-01-04', at: 1200 },              // on another day: not used
      { id: 'blocks|ev3', date: '2026-01-05' },                        // no hour: not used
    ],
  });
  assert.deepEqual(shelf(m, '2026-01-05').map(r => [r.ref, r.at]),
    [['nb_pages|n3', 480], ['nb_pages|n2', 590], ['nb_pages|f', 595], ['nb_pages|n1', 600]]);
});

test('shelf: a continued entry is a row on each later day it was worked on, once per day', () => {
  const m = model({
    entries: [entry('s', '2026-01-03', 21, 0, { title: 'The storm' }), entry('o', '2026-01-05', 8, 0)],
    continued: [
      { entry: 's', date: '2026-01-05', at: at('2026-01-05', 22, 10) },
      { entry: 's', date: '2026-01-05', at: at('2026-01-05', 20, 0) },
      { entry: 's', date: '2026-01-06', at: at('2026-01-06', 19, 0) },
      { entry: 's', date: '2026-01-03', at: at('2026-01-03', 23, 0) },   // its own day: no second row
      { entry: 's', date: '2026-01-02' },                                 // before its day: never a row
      { entry: 'gone', date: '2026-01-05' },                              // no such entry
    ],
  });
  assert.deepEqual(shelf(m, '2026-01-05').map(r => [r.ref, r.at, r.continued, r.title]),
    [['nb_pages|o', 480, false, undefined], ['nb_pages|s', 1200, true, 'The storm']]);
  assert.deepEqual(shelf(m, '2026-01-06').map(r => [r.ref, r.continued]), [['nb_pages|s', true]]);
  assert.deepEqual(shelf(m, '2026-01-03').map(r => [r.ref, r.continued]), [['nb_pages|s', false]]);
  assert.deepEqual(shelf(m, '2026-01-02'), []);
});

test('shelf: an old page and its adopting row are one row, kept by the old page', () => {
  const old: OldPage[] = [{ id: 'p1', date: '2026-01-05' }, { id: 'p2', date: '2026-01-05' }];
  const adopting = entry('p1', '2026-01-05', 12, 0, { adopts: 'p1', title: 'Named later', kind: 'log' });
  const rows = shelf(model({ oldPages: old, entries: [adopting] }), '2026-01-05');
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map(r => [r.ref, r.at, r.kind, r.title]),
    [['entries|p1', undefined, 'log', 'Named later'], ['entries|p2', undefined, 'free', undefined]]);
  // the ref does not change when the page is adopted
  assert.equal(shelf(model({ oldPages: old }), '2026-01-05')[0]!.ref, 'entries|p1');
  // an adopting row whose old page is gone waits for the sweep, and is not shown
  assert.deepEqual(shelf(model({ entries: [adopting] }), '2026-01-05'), []);
  // the old page's trash stamp is the one that counts
  assert.deepEqual(shelf(model({ oldPages: [{ id: 'p1', date: '2026-01-05', trashedAt: 1 }], entries: [adopting] }), '2026-01-05'), []);
  assert.equal(shelf(model({ oldPages: [old[0]!], entries: [{ ...adopting, trashedAt: 1 }] }), '2026-01-05').length, 1);
});

test('shelf: a trashed entry is absent, and so are its continued rows', () => {
  const m = model({
    entries: [entry('t', '2026-01-04', 9, 0, { trashedAt: 5 }), entry('k', '2026-01-05', 9, 0)],
    continued: [{ entry: 't', date: '2026-01-05' }],
  });
  assert.deepEqual(shelf(m, '2026-01-04'), []);
  assert.deepEqual(shelf(m, '2026-01-05').map(r => r.ref), ['nb_pages|k']);
});

test('shelf: a closed entry has no title and says closed, unless a fresh unlock is passed (N39)', () => {
  const m = model({
    entries: [entry('c', '2026-01-04', 9, 0, { closed: true, title: 'Kept to myself' })],
    continued: [{ entry: 'c', date: '2026-01-05' }],
  });
  for (const d of ['2026-01-04', '2026-01-05']) {
    const [r] = shelf(m, d);
    assert.equal(r!.title, undefined);
    assert.equal(r!.closed, true);
    assert.equal(shelf(m, d, PROOF)[0]!.title, 'Kept to myself');
    assert.equal(shelf(m, d, PROOF)[0]!.closed, true);
  }
});

test("shelf: a kind this build doesn't know shows its own word (N26); a blank title is no title", () => {
  const rows = shelf(model({ entries: [entry('d', '2026-01-05', 6, 0, { kind: 'Dream', title: '   ' })] }), '2026-01-05');
  assert.deepEqual([rows[0]!.kind, rows[0]!.kindWord, rows[0]!.title], ['Dream', 'Dream', undefined]);
});

test("shelf: written on another day, the row says when (the day is the entry's, the time the real one)", () => {
  const m = model({ entries: [entry('w', '2026-01-02', 9, 10)] });
  const [r] = shelf(m, '2026-01-02');
  assert.equal(r!.writtenOn, undefined);
  const late = model({ entries: [{ ...entry('w', '2026-01-02', 0, 0), startedAt: at('2026-01-06', 9, 10) }] });
  const [l] = shelf(late, '2026-01-02');
  assert.equal(l!.writtenOn, '2026-01-06');
  assert.equal(l!.at, 550);
});

test("shelf: an entry whose surface this build can't draw is listed, marked needs-update (A-3)", () => {
  const rows = shelf(model({ entries: [entry('cv', '2026-01-05', 9, 0, { surface: 'canvas' }), entry('pg', '2026-01-05', 10, 0, { surface: 'page' })] }), '2026-01-05');
  assert.deepEqual(rows.map(r => [r.ref, r.needsUpdate]), [['nb_pages|cv', true], ['nb_pages|pg', undefined]]);
  assert.ok(!('needsUpdate' in rows[1]!));
});

test('shelf: the time is read in the home zone, whatever zone the machine is in', () => {
  const m = model({ tz: 'Asia/Tokyo', entries: [{ ...entry('j', '2026-01-05', 0, 0), startedAt: Date.UTC(2026, 0, 4, 22, 30) }] });
  assert.deepEqual(shelf(m, '2026-01-05').map(r => [r.at, r.writtenOn]), [[450, undefined]]);
});

test("shelf: a start time that isn't a number gives no hour, never a throw", () => {
  const m = model({ entries: [{ ...entry('n', '2026-01-05', 0, 0), startedAt: Number.NaN }] });
  assert.deepEqual(shelf(m, '2026-01-05').map(r => [r.ref, r.at, r.writtenOn]), [['nb_pages|n', undefined, undefined]]);
});

// generated days: the order of the input never matters, and nothing is lost
const genModel = fc.record({
  entries: fc.uniqueArray(fc.record({
    id: fc.stringMatching(/^[a-f]{1,3}$/), day: fc.integer({ min: 4, max: 6 }), hh: fc.integer({ min: 0, max: 23 }),
    mm: fc.integer({ min: 0, max: 59 }), closed: fc.boolean(), trashed: fc.boolean(), kind: fc.constantFrom('free', 'log', 'Dream'),
  }), { selector: e => e.id, maxLength: 12 }),
  old: fc.uniqueArray(fc.record({ id: fc.stringMatching(/^[p-s]{1,2}$/), day: fc.integer({ min: 4, max: 6 }), trashed: fc.boolean() }), { selector: o => o.id, maxLength: 5 }),
  cont: fc.array(fc.record({ i: fc.nat(), day: fc.integer({ min: 4, max: 6 }), hh: fc.integer({ min: 0, max: 23 }) }), { maxLength: 8 }),
}).map(g => {
  const entries = g.entries.map(e => entry(e.id, `2026-01-0${e.day}`, e.hh, e.mm, { closed: e.closed, kind: e.kind, ...(e.trashed ? { trashedAt: 1 } : {}) }));
  const oldPages = g.old.map(o => ({ id: o.id, date: `2026-01-0${o.day}`, ...(o.trashed ? { trashedAt: 1 } : {}) }));
  const ids = [...entries.map(e => e.id), ...oldPages.map(o => o.id)];
  const continued = ids.length === 0 ? [] : g.cont.map(c => ({ entry: ids[c.i % ids.length]!, date: `2026-01-0${c.day}`, at: at(`2026-01-0${c.day}`, c.hh, 0) }));
  return model({ entries, oldPages, continued });
});
const shuffled = <T>(xs: readonly T[], seed: number): T[] => {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) { const j = (seed * (i + 7)) % (i + 1); [a[i], a[j]] = [a[j]!, a[i]!]; }
  return a;
};
const ordered = (rows: readonly ShelfRow[]) => rows.every((r, i) => i === 0 || (rows[i - 1]!.at ?? -1) <= (r.at ?? -1));

test('shelf over generated days: the same whatever order the lists come in, ordered, nothing lost, refs unique', () => {
  fc.assert(fc.property(genModel, fc.nat(), (m, seed) => {
    for (const d of ['2026-01-04', '2026-01-05', '2026-01-06']) {
      const rows = shelf(m, d);
      const again = shelf({ ...m, entries: shuffled(m.entries, seed), oldPages: shuffled(m.oldPages, seed + 1), continued: shuffled(m.continued ?? [], seed + 2) }, d);
      assert.deepEqual(again, rows);
      assert.ok(ordered(rows));
      assert.equal(new Set(rows.map(r => r.ref)).size, rows.length);
      const own = [...m.entries.filter(e => e.date === d && e.trashedAt === undefined).map(e => `nb_pages|${e.id}`),
        ...m.oldPages.filter(o => o.date === d && o.trashedAt === undefined).map(o => `entries|${o.id}`)].sort();
      assert.deepEqual(rows.filter(r => !r.continued).map(r => r.ref).sort(), own);
    }
  }), RUNS);
});

// ---------- nothing here returns any of the writing ----------

const SHELF_KEYS = new Set(['ref', 'at', 'kind', 'kindWord', 'needsUpdate', 'title', 'closed', 'continued', 'writtenOn']);
const LIST_KEYS = new Set(['ref', 'date', 'at', 'kind', 'kindWord', 'book', 'title', 'closed', 'needsUpdate']);
type HasNo<T, K extends string> = K extends keyof T ? false : true;
const typeHasNoText: [HasNo<ShelfRow, 'body'>, HasNo<ShelfRow, 'firstLine'>, HasNo<ListRow, 'body'>, HasNo<ListRow, 'firstLine'>, HasNo<ListRow, 'text'>] = [true, true, true, true, true];

test('no row type has a body or a first line, and every row holds only its listed fields', () => {
  assert.deepEqual(typeHasNoText, [true, true, true, true, true]);
  const canary = 'CANARY-TEST the writing itself';
  const withText = <T extends object>(o: T) => ({ ...o, body: canary, text: canary, firstLine: canary });
  const m = model({
    entries: [withText(entry('a', '2026-01-05', 8, 0, { title: 'Walk' })), withText(entry('b', '2025-01-05', 9, 0, { closed: true, title: 'Read' })),
      withText(entry('p1', '2026-01-05', 9, 0, { adopts: 'p1' }))],
    oldPages: [withText({ id: 'p1', date: '2026-01-05' }), withText({ id: 'p2', date: '2024-01-05' })],
    continued: [withText({ entry: 'b', date: '2026-01-05' })],
    tags: [{ entry: 'a', tag: canary }],
  });
  const outputs: unknown[] = [
    shelf(m, '2026-01-05'), shelf(m, '2026-01-05', PROOF), listRows(m), listRows(m, {}, PROOF), listRows(m, { tag: canary }),
    pickRows(m, ''), pickRows(m, 'walk', PROOF), otherYears(m, '2026-01-05', true), diaryDay(m, PROOF).entries('2026-01-05'),
  ];
  for (const o of outputs) assert.ok(!JSON.stringify(o).includes('CANARY'), JSON.stringify(o));
  for (const r of [...shelf(m, '2026-01-05'), ...shelf(m, '2026-01-05', PROOF)]) for (const k of Object.keys(r)) assert.ok(SHELF_KEYS.has(k), k);
  const lists = [...listRows(m), ...listRows(m, { trash: true }), ...pickRows(m, ''), ...otherYears(m, '2026-01-05', true).flatMap(y => y.rows)];
  assert.ok(lists.length > 0);
  for (const r of lists) for (const k of Object.keys(r)) assert.ok(LIST_KEYS.has(k), k);
});

// ---------- listRows ----------

test('listRows: newest first; date, time, kind word, book and title; trashed entries only in the trash', () => {
  const m = model({
    entries: [entry('a', '2026-01-05', 8, 0, { title: 'Walk' }), entry('b', '2026-01-05', 21, 0, { book: 'book-stories', kind: 'log' }),
      entry('c', '2026-01-03', 9, 0), entry('t', '2026-01-04', 9, 0, { trashedAt: 9 })],
    oldPages: [{ id: 'p', date: '2026-01-04' }, { id: 'q', date: '2026-01-04', trashedAt: 3 }],
  });
  assert.deepEqual(listRows(m).map(r => [r.ref, r.date, r.at, r.kindWord, r.book, r.title]), [
    ['nb_pages|b', '2026-01-05', 1260, 'Log', 'book-stories', undefined],
    ['nb_pages|a', '2026-01-05', 480, 'Free page', BOOK, 'Walk'],
    ['entries|p', '2026-01-04', undefined, 'Free page', BOOK, undefined],
    ['nb_pages|c', '2026-01-03', 540, 'Free page', BOOK, undefined],
  ]);
  assert.deepEqual(listRows(m, { trash: true }).map(r => r.ref), ['nb_pages|t', 'entries|q']);
});

test('listRows: filters by book, kind, dates and tag', () => {
  const m = model({
    entries: [entry('a', '2026-01-05', 8, 0, { kind: 'log' }), entry('b', '2026-01-04', 8, 0, { book: 'book-stories' }),
      entry('c', '2026-01-02', 8, 0, { kind: 'log' }), entry('d', '2026-01-03', 8, 0, { closed: true })],
    oldPages: [{ id: 'p', date: '2026-01-01' }],
    tags: [{ entry: 'a', tag: 'Walk ' }, { entry: 'c', tag: 'read' }, { entry: 'd', tag: 'walk' }],
  });
  const refs = (f: Parameters<typeof listRows>[1], proof?: Unlocked) => listRows(m, f, proof).map(r => r.ref);
  assert.deepEqual(refs({ book: 'book-stories' }), ['nb_pages|b']);
  assert.deepEqual(refs({ book: BOOK }), ['nb_pages|a', 'nb_pages|d', 'nb_pages|c', 'entries|p']);
  assert.deepEqual(refs({ kind: 'log' }), ['nb_pages|a', 'nb_pages|c']);
  assert.deepEqual(refs({ kind: 'free' }), ['nb_pages|b', 'nb_pages|d', 'entries|p']);
  assert.deepEqual(refs({ from: '2026-01-02', to: '2026-01-04' }), ['nb_pages|b', 'nb_pages|d', 'nb_pages|c']);
  // a tag is matched lowered and trimmed; a closed entry is found by its tag only with a fresh unlock
  assert.deepEqual(refs({ tag: ' WALK' }), ['nb_pages|a']);
  assert.deepEqual(refs({ tag: 'walk' }, PROOF), ['nb_pages|a', 'nb_pages|d']);
});

test('listRows: a closed entry is listed without its title unless a fresh unlock is passed', () => {
  const m = model({ entries: [entry('c', '2026-01-05', 8, 0, { closed: true, title: 'Private' })] });
  assert.deepEqual(listRows(m).map(r => [r.title, r.closed]), [[undefined, true]]);
  assert.deepEqual(listRows(m, {}, PROOF).map(r => [r.title, r.closed]), [['Private', true]]);
});

// ---------- pickRows ("Link an entry") ----------

test('pickRows: the Diary list newest first, narrowed by title with case and accents folded', () => {
  const m = model({ entries: [
    entry('a', '2026-01-05', 8, 0, { title: 'Café notes' }), entry('b', '2026-01-04', 8, 0, { title: 'Walk' }),
    entry('c', '2026-01-03', 8, 0, { kind: 'gratitude' }), entry('t', '2026-01-02', 8, 0, { title: 'Cafe', trashedAt: 1 }),
  ] });
  assert.deepEqual(pickRows(m, '').map(r => r.ref), ['nb_pages|a', 'nb_pages|b', 'nb_pages|c']);
  assert.deepEqual(pickRows(m, '  CAFE ').map(r => r.ref), ['nb_pages|a']);
  assert.deepEqual(pickRows(model({ entries: [entry('r', '2026-01-05', 8, 0, { title: 'Resume' })] }), 'Résumé').map(r => r.ref), ['nb_pages|r']);
  // an entry with no title is found by the word it shows, its kind's
  assert.deepEqual(pickRows(m, 'grat').map(r => r.ref), ['nb_pages|c']);
  assert.deepEqual(pickRows(m, 'nothing like it'), []);
});

test('pickRows: a closed entry shows as closed with no title, and a title search never finds it without a fresh unlock', () => {
  const m = model({ entries: [entry('c', '2026-01-05', 8, 0, { closed: true, title: 'Walk alone' })] });
  assert.deepEqual(pickRows(m, '').map(r => [r.ref, r.title, r.closed]), [['nb_pages|c', undefined, true]]);
  assert.deepEqual(pickRows(m, 'walk'), []);
  assert.deepEqual(pickRows(m, 'closed'), []);
  assert.deepEqual(pickRows(m, 'free'), []);                      // not even by the word it would show untitled
  assert.deepEqual(pickRows(m, 'walk', PROOF).map(r => r.title), ['Walk alone']);
});

// ---------- otherYears (Q-2) ----------

test('otherYears: the same month and day in other years, newest year first, closed entries without a title', () => {
  const m = model({
    entries: [entry('a', '2025-01-05', 21, 40, { kind: 'evening' }), entry('b', '2025-01-05', 7, 2, { kind: 'morning', title: 'A cold start' }),
      entry('c', '2025-01-05', 23, 5, { closed: true, title: 'Not for the list' }), entry('now', '2026-01-05', 8, 0),
      entry('x', '2025-01-06', 8, 0), entry('t', '2023-01-05', 8, 0, { trashedAt: 1 })],
    oldPages: [{ id: 'p', date: '2024-01-05' }],
  });
  const ys = otherYears(m, '2026-01-05', true);
  assert.deepEqual(ys.map(y => y.year), [2025, 2024]);
  assert.deepEqual(ys[0]!.rows.map(r => [r.ref, r.title, r.closed]),
    [['nb_pages|b', 'A cold start', false], ['nb_pages|a', undefined, false], ['nb_pages|c', undefined, true]]);
  assert.deepEqual(ys[1]!.rows.map(r => r.ref), ['entries|p']);
});

test('otherYears: 29 February shows only in a leap year’s list; nothing at all when the switch is off', () => {
  const m = model({ entries: [entry('l', '2024-02-29', 8, 0), entry('f', '2025-02-28', 8, 0), entry('g', '2020-02-29', 8, 0)] });
  assert.deepEqual(otherYears(m, '2028-02-29', true).map(y => y.year), [2024, 2020]);
  assert.deepEqual(otherYears(m, '2026-02-28', true).map(y => y.year), [2025]);
  assert.deepEqual(otherYears(m, '2028-02-29', false), []);
  assert.deepEqual(otherYears(m, '2026-02-28', false), []);
});

// ---------- showable ----------

test('showable: a newer dialect is read-only; a kind not known needs an update; ours and a photo are editable', () => {
  const reads = { fmt: DIALECT, kinds: PART_KINDS };
  const part = (extra: Partial<Part>): Part => ({ id: 'x', entry: 'e', kind: 'text', order: 0, ...extra });
  assert.equal(showable(part({ fmt: DIALECT + 1, body: 'CANARY-TEST' }), reads), 'read-only');
  assert.equal(showable(part({ kind: 'sheet' }), reads), 'update-needed');
  assert.equal(showable(part({ kind: 'sheet', fmt: DIALECT + 1 }), reads), 'update-needed');
  assert.equal(showable(part({ fmt: DIALECT }), reads), 'edit');
  assert.equal(showable(part({}), reads), 'edit');
  assert.equal(showable(part({ kind: 'photo', ref: 'att1', body: 'a caption' }), reads), 'edit');
  assert.deepEqual([...PART_KINDS], ['text', 'photo']);
});

// ---------- stackOf and orderBetween ----------

const P = (id: string, order: number, kind = 'text', extra: Partial<Part> = {}): Part => ({ id, entry: 'e', kind, order, ...extra });
const shape = (s: ReturnType<typeof stackOf>) => s.map(i => i.t === 'run' ? i.parts.map(p => p.id).join('+') : `[${i.part.id}]`);

test('stackOf: parts by (order, id) whatever order they come in; text, photo, text is three items', () => {
  const parts = [P('t2', 2048), P('ph', 1024, 'photo', { ref: 'att' }), P('t1', 0), P('t1b', 0), P('t0', -5)];
  assert.deepEqual(shape(stackOf(parts)), ['t0+t1+t1b', '[ph]', 't2']);
  fc.assert(fc.property(fc.nat(), seed => assert.deepEqual(stackOf(shuffled(parts, seed)), stackOf(parts))), RUNS);
});

test("stackOf: a part of a kind this build doesn't know ends a run like a photo", () => {
  assert.deepEqual(shape(stackOf([P('a', 0), P('s', 1, 'sheet'), P('b', 2)])), ['a', '[s]', 'b']);
});

test("stackOf: an adopted page's old body is the text at order 0; a part below 0 sits above it", () => {
  const s = stackOf([P('ph', -1024, 'photo'), P('more', 1024), P('below', 3072)], { id: 'old', body: 'CANARY-TEST' });
  assert.deepEqual(shape(s), ['[ph]', 'old+more+below']);
  const first = s[1]!;
  assert.ok(first.t === 'run');
  assert.deepEqual([first.parts[0]!.id, first.parts[0]!.order, first.parts[0]!.kind, first.parts[0]!.body], ['old', 0, 'text', 'CANARY-TEST']);
});

test('stackOf: a trashed part is absent; a trashed photo does not join the two runs beside it', () => {
  assert.deepEqual(shape(stackOf([P('a', 0), P('ph', 1, 'photo', { trashedAt: 3 }), P('b', 2)])), ['a', 'b']);
  assert.deepEqual(shape(stackOf([P('a', 0), P('x', 1, 'text', { trashedAt: 3 }), P('b', 2)])), ['a+b']);
  assert.deepEqual(stackOf([P('a', 0, 'text', { trashedAt: 1 })]), []);
});

test('orderBetween: strictly between its neighbours; 1024 from an end; renumber when there is no room', () => {
  assert.equal(orderBetween(undefined, undefined), 0);
  assert.equal(orderBetween(undefined, 0), -1024);
  assert.equal(orderBetween(2048, undefined), 3072);
  assert.equal(orderBetween(0, 1024), 512);
  assert.equal(orderBetween(5, 5), 'renumber');
  assert.equal(orderBetween(6, 5), 'renumber');
  assert.equal(orderBetween(1, 1 + Number.EPSILON), 'renumber');
  assert.equal(orderBetween(Number.NaN, 4), 'renumber');
  fc.assert(fc.property(fc.double({ noNaN: true, min: -1e9, max: 1e9 }), fc.double({ noNaN: true, min: -1e9, max: 1e9 }), (x, y) => {
    const [a, b] = x < y ? [x, y] : [y, x];
    const o = orderBetween(a, b);
    if (o !== 'renumber') assert.ok(a < o && o < b);
    else assert.ok(b - a < 1e-6);                         // at this size any wider gap has room for a number between
  }), RUNS);
  // splitting the same gap again and again lasts a long while before a renumber
  let lo = 0, hi = 1024, n = 0;
  for (;;) { const o = orderBetween(lo, hi); if (o === 'renumber') break; hi = o; n++; }
  assert.ok(n >= 40, String(n));
});

// ---------- openable ----------

test('openable: a page, or no surface, opens; a canvas or any other word does not', () => {
  const e = entry('e', '2026-01-05', 8, 0);
  assert.equal(openable(e, SURFACES), true);
  assert.equal(openable({ ...e, surface: 'page' }, SURFACES), true);
  assert.equal(openable({ ...e, surface: 'canvas' }, SURFACES), false);
  assert.equal(openable({ ...e, surface: 'sheet' }, SURFACES), false);
  assert.equal(openable({ ...e, surface: 'canvas' }, ['page', 'canvas']), true);
  assert.deepEqual([...SURFACES], ['page']);
});

// ---------- on the plug ----------

test('diaryDay hands the core the shelf, as shelf entries that hold the words', () => {
  const m = model({
    entries: [entry('a', '2026-01-05', 8, 0, { title: 'Walk' }), entry('s', '2026-01-03', 9, 0, { closed: true, title: 'Read' })],
    oldPages: [{ id: 'p', date: '2026-01-05' }],
    continued: [{ entry: 's', date: '2026-01-05', at: at('2026-01-05', 20, 0) }],
  });
  const src = diaryDay(m);
  assert.equal(src.module, 'diary');
  assert.deepEqual(src.entries('2026-01-05'), [
    { module: 'diary', kind: 'entry', ref: 'entries|p', date: '2026-01-05', words: true, place: 'shelf' },
    { module: 'diary', kind: 'entry', ref: 'nb_pages|a', date: '2026-01-05', at: 480, title: 'Walk', words: true, place: 'shelf' },
    { module: 'diary', kind: 'continued', ref: 'nb_pages|s', date: '2026-01-05', at: 1200, words: true, place: 'shelf' },
  ]);
  assert.equal(diaryDay(m, PROOF).entries('2026-01-05')[2]!.title, 'Read');
});

test('diaryCalendar never marks a cell, and puts nothing in the month cell at all', () => {
  const asCalendar: CalendarSource = diaryCalendar;           // still a CalendarSource
  const typed: UnmarkedCalendarSource = diaryCalendar;
  // @ts-expect-error a source typed unmarked can't be given marks
  const marked: UnmarkedCalendarSource = { module: 'diary', marks: () => [] };
  void marked;
  assert.equal(asCalendar.module, 'diary');
  assert.equal(typed.marks, undefined);
  assert.equal(diaryCalendar.keyRows, undefined);
  assert.equal(diaryCalendar.strip, undefined);
  assert.deepEqual(Object.keys(diaryCalendar), ['module']);
});
