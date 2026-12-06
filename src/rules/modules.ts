// The plug: the short, fixed list of things a tool ("module") hands the shared core.
//
// Three readers belong to the core: the day page, the calendar and Insights. They hold no data of
// their own. They ask every module what it has for a date or a period, through the types below, and
// draw it. None of them names a module: that is the whole plug.
//
//   DayEntry / DaySource       what a module puts on a day (a day holds many, of different kinds)
//   CalendarSource             what it shows in the calendar; a module that may never mark a cell is
//                              typed UnmarkedCalendarSource, so it cannot return a mark at all
//   DataPoint / Insight        which recorded fact each number or chart reads, declared up front, so a
//                              chart that reads something undeclared or hidden is refused by a test
//
// Pure: no storage, no screen, no clock.
import type { DayMinute, LocalDate } from './types.ts';

/** One thing a module puts on a day. */
export interface DayEntry {
  /** the module's id: 'calendar', 'commitments', 'diary' … */
  readonly module: string;
  /** an open word (N26): 'row', 'commitment', 'entry'; later others. A reader with no part for a kind
   *  draws a plain card (the kind and the time) and never drops the entry. */
  readonly kind: string;
  /** `<table>|<key>`, the name change lines already use. Unique on a day. */
  readonly ref: string;
  readonly date: LocalDate;
  /** where it sits in the day; absent = "this day, no hour" */
  readonly at?: DayMinute;
  readonly end?: DayMinute;
  /** undefined = private, words off, a closed entry, or a past page still folded */
  readonly title?: string;
  /** holds the owner's words: folded on past days, absent on a device without the words */
  readonly words: boolean;
  /** plan: the timetable list or grid · through: quiet rows counted through the day ·
   *  shelf: things made that day. Each part is drawn by hour, no hour first, then by ref (byPlace). */
  readonly place: 'plan' | 'through' | 'shelf';
  readonly state?: 'done' | 'partly' | 'open';
}

export interface DaySource {
  readonly module: string;
  entries(date: LocalDate): readonly DayEntry[];
}

/** One mark in a month's cell: a Focus commitment's dot. */
export interface CellMark {
  readonly ref: string;
  readonly state: 'did' | 'partly' | 'not' | 'none';
}

export interface KeyRow { readonly ref: string; readonly title: string | undefined }
export interface StripPart { readonly from: DayMinute; readonly to: DayMinute; readonly done: boolean }

/** What a module shows in the calendar. */
export interface CalendarSource {
  readonly module: string;
  keyRows?(date: LocalDate): readonly KeyRow[];
  strip?(date: LocalDate): readonly StripPart[];
  marks?(date: LocalDate): readonly CellMark[];
}

/** A calendar source that may never mark a cell (the diary, by rule 32). It still is a CalendarSource. */
export type UnmarkedCalendarSource = Omit<CalendarSource, 'marks'> & { readonly marks?: never };

/** One recorded fact: where it is kept, and whether it may ever be shown. */
export interface DataPoint {
  /** 'calendar.done', 'commitments.mood' … */
  readonly id: string;
  /** A point kept only in an event line or the log is recorded and never charted (N22, R-11). */
  readonly from:
    | { readonly table: string; readonly field: string }
    | { readonly event: string }
    | { readonly log: string };
  /** the release that first records it: 'beta-1', '0.3.0' */
  readonly since: string;
  readonly words: boolean;
  readonly shown: 'insights' | 'never';
  /** Insight ids allowed to read it; absent = any insight may (R-22) */
  readonly onlyIn?: readonly string[];
}

/** One number or chart in Insights, and exactly which data points it reads. */
export interface Insight {
  readonly id: string;
  readonly module: string;
  readonly shelf: 'month' | 'one' | 'together';
  readonly form: 'fact' | 'bars' | 'line' | 'days' | 'list' | 'pair';
  /** DataPoint ids */
  readonly reads: readonly string[];
  /** before that many days: "Not enough days yet" */
  readonly opensAfterDays: number;
  /** the key of its sentence: what is written under it and what a screen reader says. Never empty. */
  readonly sentence: string;
}

/** What the record and the app actually keep, for checkDeclared: each table's fields, and the event types. */
export interface Known {
  readonly tables: Readonly<Record<string, readonly string[]>>;
  readonly events: readonly string[];
}

// ---------- a day ----------

/** An entry's hour for ordering: one that is not a finite number counts as "no hour". */
const hourOf = (e: DayEntry): number => (typeof e.at === 'number' && Number.isFinite(e.at) ? e.at : -Infinity);

/** By hour, "no hour" first; then by ref (code units, so the order never depends on a locale). */
function byHourThenRef(a: DayEntry, b: DayEntry): number {
  const ha = hourOf(a), hb = hourOf(b);
  if (ha !== hb) return ha < hb ? -1 : 1;
  return a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0;
}

interface Given { readonly from: string; readonly e: DayEntry }

/** Every field, with undefined and the non-finite numbers kept apart, so two different rows never compare equal. */
const fullKey = (g: Given): string => JSON.stringify([
  g.from, g.e.module, g.e.kind, g.e.date, String(g.e.at), String(g.e.end),
  g.e.title === undefined ? 0 : 1, g.e.title ?? '', g.e.words, g.e.place, String(g.e.state),
]);

/** A full order over what the sources gave, used only to choose which of two with one ref is shown,
 *  whatever the order the sources came in. */
function tieBreak(a: Given, b: Given): number {
  const c = byHourThenRef(a.e, b.e);
  if (c !== 0) return c;
  const ka = fullKey(a), kb = fullKey(b);
  return ka < kb ? -1 : ka > kb ? 1 : 0;
}

/**
 * Every module's entries for one date, in one order, with the problems named. Never shown, and named
 * in `problems` by the source that gave it: a source that throws (only the error's type is named, never
 * its message), a row for another date, a row that claims another module, and the second of two rows
 * with one ref (the first in the full order is listed). One source's bug never blanks the others. The
 * result is the same whatever order the sources come in.
 */
export function collectDay(sources: readonly DaySource[], date: LocalDate): { readonly entries: DayEntry[]; readonly problems: string[] } {
  const thrown: string[] = [];
  const all: Given[] = [];
  for (const s of sources) {
    let got: readonly DayEntry[];
    try { got = s.entries(date); } catch (err) {
      thrown.push(`${s.module} could not give its rows (${err instanceof Error ? err.name : typeof err}); they are not shown`);
      continue;
    }
    for (const e of got) all.push({ from: s.module, e });
  }
  all.sort(tieBreak);
  const first = new Map<string, Given>();
  const entries: DayEntry[] = [];
  const problems: string[] = thrown.sort();
  for (const g of all) {
    const e = g.e;
    if (e.date !== date) { problems.push(`${g.from} gave the row "${e.ref}" for ${e.date} when asked for ${date}; it is not shown`); continue; }
    if (e.module !== g.from) { problems.push(`${g.from} gave the row "${e.ref}" as ${e.module}'s; it is not shown`); continue; }
    const seen = first.get(e.ref);
    if (seen) {
      problems.push(`two entries share the ref "${e.ref}" (from ${seen.from} and ${g.from}); the first is shown`);
      continue;
    }
    first.set(e.ref, g);
    entries.push(e);
  }
  return { entries, problems };
}

/** Every module's entries for one date, in one order. Throws, naming the ref, when two share one. */
export function dayEntries(sources: readonly DaySource[], date: LocalDate): DayEntry[] {
  const { entries, problems } = collectDay(sources, date);
  if (problems.length > 0) throw new Error(problems.join('; '));
  return entries;
}

/** The day split by where the day page draws it, each part ordered by hour. An entry whose place this
 *  app does not know is kept as a plain row of the plan, never dropped. */
export function byPlace(entries: readonly DayEntry[]): { readonly plan: DayEntry[]; readonly through: DayEntry[]; readonly shelf: DayEntry[] } {
  const plan: DayEntry[] = [], through: DayEntry[] = [], shelf: DayEntry[] = [];
  for (const e of [...entries].sort(byHourThenRef)) {
    if (e.place === 'shelf') shelf.push(e);
    else if (e.place === 'through') through.push(e);
    else plan.push(e);
  }
  return { plan, through, shelf };
}

// ---------- Insights: what each number reads ----------

const keptIn = (from: DataPoint['from']): 'table' | 'event' | 'log' =>
  'table' in from ? 'table' : 'event' in from ? 'event' : 'log';

/**
 * The problems with a list of data points and charts, in plain words; empty when sound. Points first,
 * then charts, each in the order given.
 */
export function checkDeclared(points: readonly DataPoint[], insights: readonly Insight[], known: Known): string[] {
  const problems: string[] = [];
  const byId = new Map<string, DataPoint>();
  const chartIds = new Set(insights.map(c => c.id));

  for (const p of points) {
    // a repeated id is named, and the later declaration is still checked in full; the first is the one charts read
    if (byId.has(p.id)) problems.push(`two data points share the id "${p.id}"`);
    else byId.set(p.id, p);
    const from = p.from;
    if ('table' in from) {
      const fields = Object.hasOwn(known.tables, from.table) ? known.tables[from.table] : undefined;
      if (!fields) problems.push(`data point "${p.id}" is kept in "${from.table}", a table the record does not have`);
      else if (!fields.includes(from.field)) problems.push(`data point "${p.id}" is kept in "${from.table}.${from.field}", a field the record does not have`);
    } else if ('event' in from) {
      if (!known.events.includes(from.event)) problems.push(`data point "${p.id}" is kept in the event "${from.event}", which the app does not record`);
      if (p.shown !== 'never') problems.push(`data point "${p.id}" is kept only in an event line, so it must be declared shown: never`);
    } else if (p.shown !== 'never') {
      problems.push(`data point "${p.id}" is kept only in the log, so it must be declared shown: never`);
    }
    for (const id of p.onlyIn ?? []) {
      if (!chartIds.has(id)) problems.push(`data point "${p.id}" is kept for ${id} only, and no chart has that id`);
    }
  }

  const seenCharts = new Set<string>();
  for (const c of insights) {
    if (seenCharts.has(c.id)) problems.push(`two charts share the id "${c.id}"`);
    seenCharts.add(c.id);
    if (typeof c.sentence !== 'string' || c.sentence.trim() === '') problems.push(`chart "${c.id}" has no sentence`);
    if (!Number.isInteger(c.opensAfterDays) || c.opensAfterDays < 0) {
      problems.push(`chart "${c.id}" opens after ${String(c.opensAfterDays)} days, which is not a whole number of days from 0`);
    }
    const readIds = new Set<string>();
    for (const id of c.reads) {
      if (readIds.has(id)) { problems.push(`chart "${c.id}" reads "${id}" twice`); continue; }
      readIds.add(id);
    }
    for (const id of readIds) {
      const p = byId.get(id);
      if (!p) { problems.push(`chart "${c.id}" reads "${id}", which no data point declares`); continue; }
      if (p.shown === 'never') problems.push(`chart "${c.id}" reads "${id}", which is never shown`);
      if (keptIn(p.from) !== 'table') problems.push(`chart "${c.id}" reads "${id}", which is kept only in an event line or the log`);
      if (p.onlyIn && !p.onlyIn.includes(c.id)) problems.push(`chart "${c.id}" reads "${id}", which is kept for ${p.onlyIn.join(', ')} only`);
    }
  }
  return problems;
}
