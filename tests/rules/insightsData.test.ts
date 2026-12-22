// Insights' declared lists (src/rules/insightsData.ts): every recorded fact, and which of them each chart reads.
// The plan's two tables are copied here as data, so the lists and the plan can't drift apart silently.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DATA_POINTS, INSIGHTS, SENTENCE_FORMS } from '../../src/rules/insightsData.ts';
import { checkDeclared, type DataPoint, type Known } from '../../src/rules/modules.ts';
import { KEY_FIELDS, LOCKED, OTHER_PLAIN } from '../../src/record/payload.ts';

// ---------------------------------------------------------------- what the record keeps

type Table = keyof typeof LOCKED;
const SHIPPED = Object.keys(LOCKED) as Table[];

/** The shipped tables as the record really has them, and 0.3.0's new ones by the fields the plan names. */
const KNOWN: Known = {
  tables: {
    ...Object.fromEntries(SHIPPED.map(t => [t, [...KEY_FIELDS[t], ...OTHER_PLAIN[t], ...LOCKED[t].r, ...LOCKED[t].w]])),
    nb_pages: ['id', 'local_date', 'notebook', 'started_at', 'kind', 'from', 'title', 'closed', 'event'],
    nb_parts: ['id', 'kind', 'body'],
    nb_days: ['local_date'],
    nb_labels: ['tag'],
    nb_sessions: ['from', 'to', 'words_from', 'words_to', 'on'],
    blocks: ['local_date', 'start', 'end', 'kind', 'title', 'state', 'did_start', 'did_end', 'logged_at', 'origin', 'private', 'remind', 'heads_up', 'alarm', 'counts', 'google', 'habit_id', 'hidden'],
    cal_days: ['g_n', 'g_min'],
  },
  events: ['reminder-shown', 'reminder-tapped', 'opened'],
};

const byId = new Map(DATA_POINTS.map(p => [p.id, p]));
const place = (p: DataPoint): string => ('table' in p.from ? `${p.from.table}.${p.from.field}` : 'event' in p.from ? `event:${p.from.event}` : `log:${p.from.log}`);
const placesOf = (reads: readonly string[]): string[] => [...new Set(reads.map(r => place(byId.get(r)!)))].sort();
const chart = (id: string) => INSIGHTS.find(c => c.id === id)!;

test('the lists are sound: every chart reads only what is declared, stored, shown and open to it', () => {
  assert.deepEqual(checkDeclared(DATA_POINTS, INSIGHTS, KNOWN), []);
});

test('the charts of 0.3.0 and no others: no water, no alarm, no start against the plan, no success days', () => {
  assert.deepEqual(INSIGHTS.map(c => c.id), [
    'C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'C7', 'C9', 'C10', 'C13', 'C15',
    'W1', 'W2', 'W3', 'W4', 'W5', 'W6', 'W7', 'W8', 'W9', 'W10', 'K1', 'K2', 'K3',
  ]);
});

// ---------------------------------------------------------------- the plan's table of charts

interface PlanRow {
  /** the "Reads" cell, as written */
  readonly reads: string;
  /** the fields that cell means */
  readonly fields: readonly string[];
  /** the "Opens after" cell, as written, and its days (a week is seven) */
  readonly opens: readonly [cell: string, days: number];
  /** the "Form" column, as the plug names forms */
  readonly form: (typeof INSIGHTS)[number]['form'];
}

const HABITS = ['habits.periods', 'habits.schedule', 'habits.target', 'habits.tiers'];
const REST = ['days.rest_day', 'observations.planned'];
const EVENT = ['blocks.local_date', 'blocks.kind', 'blocks.start', 'blocks.end'];
const DONE = ['blocks.state', 'blocks.did_start', 'blocks.did_end'];
const SITTING = ['nb_sessions.from', 'nb_sessions.to', 'nb_sessions.words_from', 'nb_sessions.words_to'];
const LENGTH = ['nb_sessions.words_to', 'nb_parts.body', 'entries.body'];
const WRITING_DAYS = ['nb_pages.local_date', 'nb_days.local_date', 'entries.local_date'];
const GOOGLE = ['cal_days.g_n', 'cal_days.g_min'];

const PLAN: Readonly<Record<string, PlanRow>> = {
  C1: {
    reads: '`nb_pages`, `nb_sessions`, `nb_days`, `nb_parts`, `entries`, `days`, `cal_days`, `blocks`',
    fields: ['nb_pages.local_date', 'nb_pages.event', ...SITTING, 'nb_days.local_date', 'nb_parts.kind', 'nb_parts.body', 'entries.local_date', 'entries.body',
      'days.closed_at', 'days.rest_day', ...GOOGLE, ...EVENT, 'blocks.origin'],
    opens: ['1 day', 1], form: 'fact',
  },
  C2: { reads: '`observations.value` (never a mood commitment\'s), `habits.*`', fields: ['observations.value', ...HABITS], opens: ['figures at once; the weekly line on day 21 (as today)', 0], form: 'line' },
  C3: { reads: '`observations.value`, rest', fields: ['observations.value', ...REST], opens: ['14 days', 14], form: 'days' },
  C4: { reads: '`observations.value`, the rest and planned fields', fields: ['observations.value', ...REST], opens: ['7 days', 7], form: 'days' },
  C5: { reads: '`observations.value`, `habits.schedule`', fields: ['observations.value', 'habits.schedule'], opens: ['4 weeks', 28], form: 'bars' },
  C6: { reads: '`observations.logged_at`, `blocks.logged_at`, `observations.value` (“not today” is no tick), the home zone', fields: ['observations.logged_at', 'observations.value', 'blocks.logged_at', 'settings.value'], opens: ['4 weeks', 28], form: 'bars' },
  C7: { reads: 'the wake commitment\'s value, `days.lights_out`', fields: ['observations.value', 'days.lights_out'], opens: ['dots at once; the line on day 21; the longer average after 8 weeks', 0], form: 'line' },
  C9: { reads: '`blocks` plan and done; for a tied event the commitment\'s `observations.value`', fields: [...EVENT, 'blocks.origin', ...DONE, 'observations.value'], opens: ['2 weeks', 14], form: 'bars' },
  C10: { reads: '`blocks`; for a tied event the commitment\'s `observations.value`', fields: [...EVENT, 'blocks.origin', ...DONE, 'blocks.private', 'blocks.title', 'observations.value'], opens: ['1 week', 7], form: 'list' },
  C13: { reads: 'two commitments\' values, through today\'s `goesWellTogether`, unchanged', fields: ['observations.value'], opens: ['day 60, 8 days on each side', 60], form: 'pair' },
  C15: { reads: '`observations.value`, `habits.tiers`', fields: ['observations.value', 'habits.tiers'], opens: ['day 35, as today', 35], form: 'days' },
  W1: { reads: '`nb_sessions`; `nb_pages` and `entries` for the entry count only', fields: [...SITTING, 'nb_pages.local_date', 'entries.local_date'], opens: ['1 week', 7], form: 'bars' },
  W2: { reads: '`nb_sessions.from`, `to`', fields: ['nb_sessions.from', 'nb_sessions.to'], opens: ['1 week of sessions', 7], form: 'bars' },
  W3: { reads: '`nb_sessions`', fields: ['nb_sessions.from', 'nb_sessions.words_from', 'nb_sessions.words_to'], opens: ['1 week of sessions', 7], form: 'bars' },
  W4: { reads: '`nb_pages.local_date`, `nb_days`, `entries.local_date`', fields: WRITING_DAYS, opens: ['14 days', 14], form: 'days' },
  W5: { reads: '`nb_sessions.from`; for old pages the id\'s time', fields: ['nb_sessions.from', 'entries.id'], opens: ['2 weeks', 14], form: 'bars' },
  W6: { reads: '`nb_pages.notebook`, `kind`; each entry\'s length (the data point above)', fields: ['nb_pages.notebook', 'nb_pages.kind', ...LENGTH], opens: ['1 entry', 1], form: 'list' },
  W7: { reads: '`nb_labels`', fields: ['nb_labels.tag'], opens: ['1 tag', 1], form: 'list' },
  W8: { reads: '`nb_sessions.on`', fields: ['nb_sessions.on'], opens: ['2 weeks', 14], form: 'list' },
  W9: { reads: '`nb_pages.local_date`, `nb_days`, `entries.local_date`', fields: WRITING_DAYS, opens: ['7 days', 7], form: 'fact' },
  W10: { reads: 'each entry\'s length: the latest `nb_sessions.words_to`, or for a page never edited since install its text\'s count', fields: LENGTH, opens: ['10 entries', 10], form: 'list' },
  K1: { reads: '`blocks`, `cal_days`', fields: [...EVENT, ...GOOGLE], opens: ['2 weeks', 14], form: 'bars' },
  K2: { reads: '`blocks`, `cal_days`', fields: [...EVENT, ...GOOGLE], opens: ['4 weeks', 28], form: 'bars' },
  K3: { reads: '`nb_pages.event` (as a count of distinct events), `blocks`, `cal_days.g_n`', fields: ['nb_pages.event', ...EVENT, 'cal_days.g_n'], opens: ['1 week', 7], form: 'fact' },
};

test('every chart reads exactly what the plan\'s "Reads" cell says', () => {
  assert.deepEqual(Object.keys(PLAN), INSIGHTS.map(c => c.id));
  for (const [id, row] of Object.entries(PLAN)) {
    assert.deepEqual(placesOf(chart(id).reads), [...new Set(row.fields)].sort(), id);
    // the names the cell writes in code marks: a table, `table.field`, `table.*`, or a field of the table named before it
    const tables = new Set<string>(), fields = new Set<string>();
    let last = '';
    for (const [, name] of row.reads.matchAll(/`([^`]+)`/g)) {
      if (name === 'goesWellTogether') continue;
      const [head, field] = name!.split('.');
      const isTable = Object.hasOwn(KNOWN.tables, head!);
      if (isTable) last = head!;
      tables.add(last);
      if (!isTable) fields.add(`${last}.${name}`);
      else if (field !== undefined && field !== '*') fields.add(name!);
    }
    for (const f of fields) assert.ok(row.fields.includes(f), `${id}: the cell names ${f}`);
    const named = [...tables].sort(), read = [...new Set(row.fields.map(f => f.split('.')[0]!))].sort();
    for (const t of named) assert.ok(read.includes(t), `${id}: the cell names ${t}`);
    // a cell that is nothing but names has no other table behind it
    if (!/rest|zone|wake|length|commitments|old pages/.test(row.reads)) assert.deepEqual(read, named, id);
  }
});

test('each chart opens after what the plan\'s "Opens after" cell says', () => {
  for (const [id, { opens: [cell, days] }] of Object.entries(PLAN)) assert.equal(chart(id).opensAfterDays, days, `${id}: ${cell}`);
});

test('each chart has the plan\'s form, sits on its shelf and belongs to its module', () => {
  for (const [id, { form }] of Object.entries(PLAN)) assert.equal(chart(id).form, form, id);
  for (const c of INSIGHTS) assert.equal(c.shelf, c.id === 'C1' ? 'month' : c.id === 'C13' ? 'together' : 'one', c.id);
  assert.deepEqual(INSIGHTS.filter(c => c.module === 'diary').map(c => c.id), INSIGHTS.filter(c => c.id.startsWith('W')).map(c => c.id));
  assert.deepEqual(INSIGHTS.filter(c => c.module === 'calendar').map(c => c.id), ['C9', 'C10', 'K1', 'K2', 'K3']);
});

test('every chart has a sentence of its own', () => {
  assert.deepEqual([...INSIGHTS.map(c => c.sentence)].sort(), [...SENTENCE_FORMS].sort());
});

// ---------------------------------------------------------------- the plan's tables of data points

/**
 * One row of the plan: where the fact is kept, the charts its "Feeds" cell names (parked ones left out), and whether
 * it may be shown. `also` and `not` are the places where the "Feeds" cell and the charts' own "Reads" cells disagree;
 * the "Reads" cell is the one the lists follow.
 */
interface FactRow { readonly kept: readonly string[]; readonly feeds: readonly string[]; readonly shown: boolean; readonly also?: readonly string[]; readonly not?: readonly string[] }
const row = (kept: string, feeds: string, more: Partial<FactRow> = {}): FactRow =>
  ({ kept: kept.split(' '), feeds: feeds === '' ? [] : feeds.split(' '), shown: true, ...more });
const hidden = (kept: string): FactRow => row(kept, '', { shown: false });

const FACTS: readonly FactRow[] = [
  // writing
  row('nb_pages.local_date nb_pages.notebook', 'W1 W4 W6 W9', { also: ['C1'] }),
  row('nb_pages.started_at entries.id', 'W5'),
  row('nb_pages.kind nb_pages.from', 'W6'),
  hidden('nb_pages.title nb_pages.closed'),
  row('nb_pages.event', 'K3 C1'),
  row('nb_sessions.from nb_sessions.to nb_sessions.words_from nb_sessions.on', 'W1 W2 W3 W5 W8', { also: ['C1'] }),
  row('nb_days.local_date', 'W4 W9', { also: ['C1'] }),
  row('nb_labels.tag', 'W7'),
  row('entries.local_date', 'W1 W4 W9', { also: ['C1'] }),
  row('nb_parts.kind', 'C1'),
  hidden('notyet.text'),
  // the calendar
  row('blocks.kind blocks.start blocks.end blocks.local_date', 'K1 K2 C9 C10 K3 C1'),
  row('blocks.state blocks.did_start blocks.did_end blocks.logged_at', 'C9 C10 C6'),
  row('blocks.origin', 'C1', { also: ['C9', 'C10'] }),                                       // so an event written afterwards is never called planned
  row('blocks.private', 'C10'),
  hidden('blocks.remind blocks.heads_up'),
  row('cal_days.g_n cal_days.g_min', 'K1 K2 K3 C1'),
  hidden('log:moved'),
  hidden('blocks.alarm blocks.counts blocks.google blocks.habit_id blocks.hidden'),
  // commitments
  row('observations.value', 'C1 C2 C3 C4 C5 C13', { also: ['C6', 'C7', 'C9', 'C10', 'C15'], not: ['C1'] }),
  row('observations.logged_at', 'C6'),
  hidden('log:device'),
  row('observations.planned observations.in_advance observations.marked_on', 'C1', { also: ['C3', 'C4'], not: ['C1'] }),
  hidden('observations.is_backfill'), hidden('observations.edited_after_close'), hidden('days.reopened_count'),
  hidden('event:reminder-shown event:reminder-tapped'),
  // the day
  row('days.closed_at', 'C1'),
  row('days.lights_out', 'C7'),
  row('days.rest_day days.rest_in_advance days.rest_marked_on', 'C1', { also: ['C3', 'C4'] }),
  hidden('days.intent days.remark days.bad_night_note'),
  hidden('reviews.answers reviews.closed_at'),
  hidden('event:opened'),
];

test('every recorded fact of the plan\'s tables is declared, shown or hidden as the plan says, and feeds the charts it names', () => {
  for (const { kept, feeds, shown, also = [], not = [] } of FACTS) {
    for (const k of kept) {
      const points = DATA_POINTS.filter(p => place(p) === k);
      assert.ok(points.length > 0, `${k} is not declared`);
      // a tag has two points: the text, never shown, and its count
      assert.equal(points.some(p => p.shown === 'insights'), shown, k);
    }
    const readers = INSIGHTS.filter(c => placesOf(c.reads).some(r => kept.includes(r))).map(c => c.id).sort();
    assert.deepEqual(readers, [...new Set([...feeds, ...also])].filter(c => !not.includes(c)).sort(), kept.join(', '));
  }
});

test('what the plan says holds for every chart is declared too', () => {
  for (const k of [...HABITS, 'settings.value', 'observations.kind', 'blocks.title']) assert.ok(DATA_POINTS.some(p => place(p) === k), k);
});

test('each fact names the release that first records it: a shipped table\'s is the first release, a new table\'s is 0.3.0', () => {
  const since = (p: DataPoint) => ('table' in p.from ? ((SHIPPED as string[]).includes(p.from.table) ? 'beta-1' : '0.3.0') : undefined);
  for (const p of DATA_POINTS) if ('table' in p.from) assert.equal(p.since, since(p), p.id);
  assert.equal(byId.get('calendar.moved')!.since, '0.3.0');
  assert.equal(byId.get('calendar.reminder_shown')!.since, '0.3.0');
  assert.equal(byId.get('commitments.reminder_shown')!.since, 'beta-1');
});

// ---------------------------------------------------------------- what may never be read

test('a point kept only in an event line or the log is never shown', () => {
  const loose = DATA_POINTS.filter(p => !('table' in p.from));
  assert.deepEqual(placesOf(loose.map(p => p.id)), ['event:opened', 'event:reminder-shown', 'event:reminder-tapped', 'log:device', 'log:moved']);
  for (const p of loose) assert.equal(p.shown, 'never', p.id);
});

test('mood is a point of its own, read by Together and by nothing else', () => {
  assert.deepEqual(byId.get('commitments.mood')!.onlyIn, ['C13']);
  assert.deepEqual(INSIGHTS.filter(c => c.reads.includes('commitments.mood')).map(c => c.id), ['C13']);
});

test('a text, a title or a tag is read only through a point declared as a count', () => {
  const texts = ['nb_parts.body', 'nb_pages.title', 'nb_labels.tag', 'entries.body'];
  for (const p of DATA_POINTS.filter(p => texts.includes(place(p)))) assert.equal(p.shown, p.id.endsWith('_count') ? 'insights' : 'never', p.id);
  for (const t of texts) assert.ok(DATA_POINTS.some(p => place(p) === t && p.shown === 'never'), `${t} itself is declared, and never shown`);
  for (const c of INSIGHTS) for (const r of c.reads) if (texts.includes(place(byId.get(r)!))) assert.match(r, /_count$/, `${c.id} reads ${r}`);
});

test('everything locked under the words key, and everything of the diary, is declared as words', () => {
  for (const p of DATA_POINTS) {
    if (p.id.startsWith('diary.')) assert.equal(p.words, true, p.id);
    if (!('table' in p.from)) continue;
    const { table, field } = p.from;
    if (table.startsWith('nb_') || table === 'entries') assert.equal(p.words, true, p.id);
    if (!(SHIPPED as string[]).includes(table)) continue;
    const locked = LOCKED[table as Table];
    if (locked.w.includes(field) && !locked.r.includes(field)) assert.equal(p.words, true, p.id);
    if (table !== 'entries' && locked.r.includes(field)) assert.equal(p.words, false, p.id);
  }
});

test('every writing chart reads points that are words and nothing else', () => {
  for (const c of INSIGHTS.filter(c => c.id.startsWith('W'))) {
    for (const r of c.reads) assert.equal(byId.get(r)!.words, true, `${c.id} reads ${r}`);
  }
  assert.deepEqual(INSIGHTS.filter(c => c.reads.some(r => byId.get(r)!.words)).map(c => c.id),
    ['C1', ...INSIGHTS.filter(c => c.id.startsWith('W')).map(c => c.id), 'K3'], 'the charts that need the words');
});
