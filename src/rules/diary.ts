// The diary's rules: books, entries of different kinds, the day an entry belongs to, a day's shelf in
// time order, the Diary list and the rows of "Link an entry", this date in other years, and how an
// entry's parts stack into runs of text with the other parts between them.
//
// None of the functions that list entries ever returns a line of the writing: a row holds the time,
// the kind's word and the title, built field by field, never copied from what it was given. A closed
// entry gives no title unless the caller passes a fresh proof of the device unlock (N39).
//
// Pages written before 0.3.0 stay in `entries` (an "old page": its id, its day, its trash stamp). The
// first change made to one in the new page writes an `nb_pages` row with the old page's own id and
// `adopts` naming it (N36). The pair is one entry: the old page gives its day, its ref and its trash
// stamp, and the adopting row gives what was set on it since (kind, book, title, closed).
//
// Pure: no storage, no screen, no clock.
import type { ClockMinute, DayMinute, LocalDate } from './types.ts';
import { DEFAULT_BOUNDARY } from './clock.ts';
import { clockMinuteOf, localDateOf } from './dates.ts';
import type { DayEntry, DaySource, UnmarkedCalendarSource } from './modules.ts';
import { kindWord } from './diaryKinds.ts';

export interface Book { readonly id: string; readonly name: string; readonly order: number; readonly trashedAt?: number }

/** An `nb_pages` row. `surface` is absent or 'page' in 0.3.0 ('canvas' arrives with drawing). */
export interface Entry {
  readonly id: string; readonly date: LocalDate; readonly book: string; readonly startedAt: number;
  readonly kind: string; readonly title?: string; readonly closed: boolean; readonly event?: string; readonly from?: string;
  readonly adopts?: string; readonly trashedAt?: number; readonly surface?: string;
}

/** An `nb_parts` row: one block of an entry. */
export interface Part {
  readonly id: string; readonly entry: string; readonly kind: string; readonly order: number;
  readonly body?: string; readonly fmt?: number; readonly ref?: string; readonly trashedAt?: number;
}

/** A page written before 0.3.0, as the lists need it: no text. */
export interface OldPage { readonly id: string; readonly date: LocalDate; readonly trashedAt?: number }
/** An `nb_days` row: an entry worked on a later day; `at` is the instant (ms). */
export interface Continued { readonly entry: string; readonly date: LocalDate; readonly at?: number }
/** An event an entry can be about, keyed as `Entry.event` names it, placed on its app day. */
export interface EventAt { readonly id: string; readonly date: LocalDate; readonly at?: DayMinute }

/** Everything the diary's lists read. No text: titles and tags are the only words, and only as input. */
export interface DiaryModel {
  readonly entries: readonly Entry[];
  readonly oldPages: readonly OldPage[];
  readonly continued?: readonly Continued[];
  readonly events?: readonly EventAt[];
  readonly tags?: readonly { readonly entry: string; readonly tag: string }[];
  /** the Diary book's id: an old page lives there until it is adopted and moved */
  readonly diaryBook: string;
  /** the home zone, and the hour the app's day turns */
  readonly tz: string;
  readonly boundary?: ClockMinute;
}

declare const unlocked: unique symbol;
/** A fresh proof of the device unlock, made by the app layer for one call. The rules only see that it was passed. */
export interface Unlocked { readonly [unlocked]: true }

export interface ShelfRow {
  readonly ref: string; readonly at: DayMinute | undefined; readonly kind: string; readonly kindWord: string;
  /** its surface is not one this build draws: listed, not opened (A-3) */
  readonly needsUpdate?: true;
  /** undefined = none, or closed */
  readonly title: string | undefined;
  readonly closed: boolean; readonly continued: boolean;
  /** the app day it was started on, when not the row's day */
  readonly writtenOn?: LocalDate;
}

export interface ListRow {
  readonly ref: string; readonly date: LocalDate; readonly at: DayMinute | undefined; readonly kind: string; readonly kindWord: string;
  readonly book: string; readonly title: string | undefined; readonly closed: boolean; readonly needsUpdate?: true;
}

export interface ListFilter {
  readonly book?: string; readonly kind?: string; readonly from?: LocalDate; readonly to?: LocalDate;
  /** matched lowered and trimmed; a closed entry is found by a tag only with a fresh unlock */
  readonly tag?: string;
  /** true: only what waits in the trash */
  readonly trash?: boolean;
}

/** The surfaces this build draws, and the part kinds it shows. */
export const SURFACES: readonly string[] = ['page'];
export const PART_KINDS: readonly string[] = ['text', 'photo'];

// ---------- which day ----------

/**
 * The day a new entry belongs to (R-10): an event's day when it is about an event that is today or
 * earlier; else the day opened, when that is a past day; else today's app day. A day ahead is never
 * used: nothing pretends to be written before it was. `today` is the app's day by the clock, so
 * 00:30 is already the evening before.
 */
export function entryDay(opened: LocalDate | undefined, today: LocalDate, eventDay?: LocalDate): LocalDate {
  if (eventDay !== undefined) return eventDay <= today ? eventDay : today;
  if (opened !== undefined && opened < today) return opened;
  return today;
}

// ---------- one list of entries, old pages folded in ----------

interface Item {
  readonly id: string; readonly ref: string; readonly date: LocalDate; readonly at: DayMinute | undefined;
  readonly kind: string; readonly book: string; readonly title: string | undefined; readonly closed: boolean;
  readonly trashed: boolean; readonly surface: string | undefined; readonly event: string | undefined;
  readonly writtenOn: LocalDate | undefined;
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const boundaryOf = (m: DiaryModel) => m.boundary ?? DEFAULT_BOUNDARY;

/** An instant as a DayMinute of its own app day: 00:30 after an evening is 1470. */
function minuteOf(ms: number | undefined, m: DiaryModel): DayMinute | undefined {
  if (ms === undefined || !Number.isFinite(ms)) return undefined;
  const c = clockMinuteOf(ms, m.tz);
  return c < boundaryOf(m) ? c + 1440 : c;
}

function itemsOf(m: DiaryModel): Item[] {
  const adopting = new Map<string, Entry>();
  for (const e of [...m.entries].sort((a, b) => cmp(a.id, b.id))) {
    if (e.adopts !== undefined && !adopting.has(e.adopts)) adopting.set(e.adopts, e);
  }
  const out: Item[] = [];
  const seen = new Set<string>();
  for (const p of m.oldPages) {
    if (seen.has(p.id)) continue;
    seen.add(p.id);
    const a = adopting.get(p.id);
    out.push({
      id: p.id, ref: `entries|${p.id}`, date: p.date, at: undefined,               // an old page's time was never kept
      kind: a?.kind ?? 'free', book: a?.book ?? m.diaryBook, title: a?.title, closed: a?.closed ?? false,
      trashed: p.trashedAt !== undefined, surface: a?.surface, event: undefined, writtenOn: undefined,
    });
  }
  for (const e of m.entries) {
    // an adopting row is shown with its old page; one whose old page is gone waits for the sweep
    if (e.adopts !== undefined || seen.has(e.id)) continue;
    seen.add(e.id);
    const day = Number.isFinite(e.startedAt) ? localDateOf(e.startedAt, m.tz, boundaryOf(m)) : undefined;
    out.push({
      id: e.id, ref: `nb_pages|${e.id}`, date: e.date, at: minuteOf(e.startedAt, m),
      kind: e.kind, book: e.book, title: e.title, closed: e.closed, trashed: e.trashedAt !== undefined,
      surface: e.surface, event: e.event, writtenOn: day !== undefined && day !== e.date ? day : undefined,
    });
  }
  return out;
}

const shownTitle = (i: Item, proof: Unlocked | undefined): string | undefined =>
  (i.closed && !proof) || i.title === undefined || i.title.trim() === '' ? undefined : i.title;
const drawable = (i: Item) => SURFACES.includes(i.surface ?? 'page');

/** By hour, no hour first; then by ref. */
const byTime = (a: { at: DayMinute | undefined; ref: string }, b: { at: DayMinute | undefined; ref: string }) => {
  const ha = a.at ?? -Infinity, hb = b.at ?? -Infinity;
  return ha !== hb ? (ha < hb ? -1 : 1) : cmp(a.ref, b.ref);
};
/** Newest first: by day, then by hour with no hour last, then by ref. */
const newestFirst = (a: ListRow, b: ListRow) => {
  if (a.date !== b.date) return a.date < b.date ? 1 : -1;
  const ha = a.at ?? -Infinity, hb = b.at ?? -Infinity;
  return ha !== hb ? (ha < hb ? 1 : -1) : cmp(a.ref, b.ref);
};

// ---------- a day's shelf ----------

function shelfRow(i: Item, at: DayMinute | undefined, continued: boolean, proof: Unlocked | undefined): ShelfRow {
  return {
    ref: i.ref, at, kind: i.kind, kindWord: kindWord(i.kind),
    ...(drawable(i) ? {} : { needsUpdate: true as const }),
    title: shownTitle(i, proof), closed: i.closed, continued,
    ...(!continued && i.writtenOn !== undefined ? { writtenOn: i.writtenOn } : {}),
  };
}

/**
 * A day's shelf, in time order. An entry sits at the time it was started, an event note at its
 * event's start when the event is on that day; an old page has no hour. An entry worked on a later
 * day is a "continued" row on that day, once, at the first time it was worked on. Nothing trashed.
 */
export function shelf(m: DiaryModel, date: LocalDate, proof?: Unlocked): ShelfRow[] {
  const items = itemsOf(m);
  const byId = new Map(items.map(i => [i.id, i]));
  const events = (m.events ?? []).filter(e => e.date === date && e.at !== undefined);
  const rows: ShelfRow[] = [];
  for (const i of items) {
    if (i.date !== date || i.trashed) continue;
    const ev = i.event === undefined ? undefined : events.find(e => e.id === i.event);
    rows.push(shelfRow(i, ev?.at ?? i.at, false, proof));
  }
  const firstWorked = new Map<string, DayMinute | undefined>();
  for (const c of m.continued ?? []) {
    if (c.date !== date) continue;
    const i = byId.get(c.entry);
    if (!i || i.trashed || !(date > i.date)) continue;
    const t = minuteOf(c.at, m);
    if (!firstWorked.has(i.id)) { firstWorked.set(i.id, t); continue; }
    const was = firstWorked.get(i.id);
    if (t !== undefined && (was === undefined || t < was)) firstWorked.set(i.id, t);
  }
  for (const [id, t] of firstWorked) rows.push(shelfRow(byId.get(id)!, t, true, proof));
  return rows.sort(byTime);
}

// ---------- the lists ----------

function listRow(i: Item, proof: Unlocked | undefined): ListRow {
  return {
    ref: i.ref, date: i.date, at: i.at, kind: i.kind, kindWord: kindWord(i.kind), book: i.book,
    title: shownTitle(i, proof), closed: i.closed, ...(drawable(i) ? {} : { needsUpdate: true as const }),
  };
}

const foldTag = (t: string) => t.trim().toLowerCase();

/** The Diary list, newest first: date, time, kind word, book and title. Never a line of the writing. */
export function listRows(m: DiaryModel, filter: ListFilter = {}, proof?: Unlocked): ListRow[] {
  const tagged = filter.tag === undefined ? undefined
    : new Set((m.tags ?? []).filter(t => foldTag(t.tag) === foldTag(filter.tag!)).map(t => t.entry));
  return itemsOf(m)
    .filter(i => i.trashed === (filter.trash === true)
      && (filter.book === undefined || i.book === filter.book)
      && (filter.kind === undefined || i.kind === filter.kind)
      && (filter.from === undefined || i.date >= filter.from)
      && (filter.to === undefined || i.date <= filter.to)
      && (tagged === undefined || (tagged.has(i.id) && (!i.closed || proof !== undefined))))
    .map(i => listRow(i, proof))
    .sort(newestFirst);
}

/** Folded for matching: no accents, lower case, trimmed. */
const fold = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim();

/**
 * The rows of "Link an entry" (B-8): the Diary list, newest first, narrowed by what each row shows (its
 * title, else its kind's word). A closed entry shows no title without a fresh unlock, and then only
 * an empty query lists it, so a search can never tell what its title holds.
 */
export function pickRows(m: DiaryModel, titleQuery: string, proof?: Unlocked): ListRow[] {
  const q = fold(titleQuery);
  const rows = listRows(m, {}, proof);
  if (q === '') return rows;
  return rows.filter(r => !(r.closed && proof === undefined) && fold(r.title ?? r.kindWord).includes(q));
}

/**
 * This date in other years (Q-2): the same month and day, newest year first, each year's entries in
 * time order, a closed entry always without its title. Nothing at all when the switch is off.
 */
export function otherYears(m: DiaryModel, date: LocalDate, on: boolean): { readonly year: number; readonly rows: ListRow[] }[] {
  if (!on) return [];
  const monthDay = date.slice(4), year = date.slice(0, 4);
  const byYear = new Map<number, ListRow[]>();
  for (const i of itemsOf(m)) {
    if (i.trashed || i.date.slice(4) !== monthDay || i.date.slice(0, 4) === year) continue;
    const y = Number(i.date.slice(0, 4));
    byYear.set(y, [...(byYear.get(y) ?? []), listRow(i, undefined)]);
  }
  return [...byYear].sort((a, b) => b[0] - a[0]).map(([y, rows]) => ({ year: y, rows: rows.sort(byTime) }));
}

// ---------- an entry's parts ----------

/** How a part may be shown: kinds this build doesn't know ask for an update; a newer dialect is read-only. */
export function showable(part: Part, reads: { readonly fmt: number; readonly kinds: readonly string[] }): 'edit' | 'read-only' | 'update-needed' {
  if (!reads.kinds.includes(part.kind)) return 'update-needed';
  if ((part.fmt ?? 1) > reads.fmt) return 'read-only';
  return 'edit';
}

/** The stack (A-1): parts in (order, id) order, cut into runs of text with the other parts between them. */
export type Stack = readonly ({ readonly t: 'run'; readonly parts: readonly Part[] } | { readonly t: 'part'; readonly part: Part })[];

/**
 * An entry's parts as the page shows them. Consecutive text parts are one run; any other part ends a
 * run. An adopted page's old body is a text part at order 0. A trashed part is absent; a trashed part
 * that is not text still keeps the runs on its two sides apart, until a save.
 */
export function stackOf(parts: readonly Part[], oldBody?: { readonly id: string; readonly body: string; readonly fmt?: number }): Stack {
  const all: Part[] = [...parts];
  if (oldBody) all.push({ id: oldBody.id, entry: oldBody.id, kind: 'text', order: 0, body: oldBody.body, ...(oldBody.fmt === undefined ? {} : { fmt: oldBody.fmt }) });
  all.sort((a, b) => (a.order !== b.order ? (a.order < b.order ? -1 : 1) : cmp(a.id, b.id)));
  const out: ({ t: 'run'; parts: Part[] } | { t: 'part'; part: Part })[] = [];
  let run: Part[] | undefined;
  for (const p of all) {
    if (p.trashedAt !== undefined) { if (p.kind !== 'text') run = undefined; continue; }
    if (p.kind === 'text') {
      if (!run) { run = []; out.push({ t: 'run', parts: run }); }
      run.push(p);
    } else {
      run = undefined;
      out.push({ t: 'part', part: p });
    }
  }
  return out;
}

const STEP = 1024;

/** An order strictly between two neighbours, STEP from an end when one is missing; 'renumber' when there's no room. */
export function orderBetween(above: number | undefined, below: number | undefined): number | 'renumber' {
  if (above === undefined && below === undefined) return 0;
  if (above === undefined) return Number.isFinite(below) ? below! - STEP : 'renumber';
  if (below === undefined) return Number.isFinite(above) ? above + STEP : 'renumber';
  const mid = above + (below - above) / 2;
  return above < mid && mid < below ? mid : 'renumber';
}

/** Whether this build can open an entry: its surface is one it draws (absent is a page). */
export function openable(entry: Entry & { readonly surface?: string }, surfaces: readonly string[]): boolean {
  return surfaces.includes(entry.surface ?? 'page');
}

// ---------- on the plug ----------

/** The diary on the day page: its shelf, as shelf entries that hold the owner's words. */
export function diaryDay(m: DiaryModel, proof?: Unlocked): DaySource {
  return {
    module: 'diary',
    entries: (date: LocalDate): DayEntry[] => shelf(m, date, proof).map(r => ({
      module: 'diary', kind: r.continued ? 'continued' : 'entry', ref: r.ref, date,
      ...(r.at === undefined ? {} : { at: r.at }),
      ...(r.title === undefined ? {} : { title: r.title }),
      words: true, place: 'shelf',
    })),
  };
}

/**
 * The diary in the calendar: nothing in the month cell (a cell has no slot for the diary, and rule 32
 * forbids a mark), so no key rows, no strip and no marks. The day's peek lists the shelf through
 * `diaryDay`.
 */
export const diaryCalendar: UnmarkedCalendarSource = { module: 'diary' };
