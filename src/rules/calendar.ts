// The calendar: each day of a month or a week as data. Worked out from the record when it is drawn,
// never stored, so nothing here can go stale after a sync.
//
// What a cell holds comes from the tools through the plug (modules.ts): this file merges what they
// give and names none of them. The two sources at the end are the planner's and the commitments' own.
//
// A cell never says that a day has a diary page, and no day is ever called missed: a past day with
// nothing on it is only "empty".
//
// Pure: no storage, no screen, no clock (the caller says which day is today).
import type { DayMinute, LocalDate, Observation } from './types.ts';
import type { CalendarSource, CellMark, KeyRow, StripPart } from './modules.ts';
import { addDays, datesFrom, weekdayOf } from './dates.ts';
import { dayView, type DayModel } from './dayPage.ts';
import { inPlan, lookup, stateOf, tierOn } from './state.ts';
import { dayOf, dayPlan, type BlockRow } from './timetable.ts';

/** empty: a past day with nothing recorded · recorded: something was · rest: a rest day that counts */
export type DayStatus = 'before-start' | 'future' | 'today' | 'rest' | 'recorded' | 'empty';

export interface CalDay {
  readonly date: LocalDate;
  /** false on the days of the months either side that fill the first and last weeks */
  readonly inMonth: boolean;
  readonly status: DayStatus;
  readonly keyRows: readonly KeyRow[];
  /** how many key rows there was no room for */
  readonly more: number;
  /** when the day's stretches sit, in order of time */
  readonly strip: readonly StripPart[];
  readonly focus: readonly CellMark['state'][];
}

/** What decides the kind of a day. */
export interface DayFacts {
  /** the first day of the journey */
  readonly start: LocalDate;
  readonly today: LocalDate;
  /** the rest days that count */
  readonly restDays: ReadonlySet<LocalDate>;
  /** the days that hold something: see recordedDays */
  readonly recorded: ReadonlySet<LocalDate>;
}

const KEY_ROWS = 3, FOCUS_DOTS = 3;

/**
 * The days that hold something: an answer or a plan of a commitment, a tick on one of the day's rows, or
 * the day's closing. Diary pages are left out on purpose; the calendar never points at one.
 */
export function recordedDays(index: ReadonlyMap<string, Observation>, rows: readonly BlockRow[], closed: Iterable<LocalDate>): Set<LocalDate> {
  const days = new Set(closed);
  for (const o of index.values()) if (o.value !== undefined || o.planned !== undefined) days.add(o.date);
  for (const row of rows) {
    const day = dayOf(row);
    if (day !== undefined && row.done !== undefined && row.hidden !== true && row.deleted !== true) days.add(day);
  }
  return days;
}

function statusOf(date: LocalDate, f: DayFacts): DayStatus {
  if (date < f.start) return 'before-start';
  if (date === f.today) return 'today';
  if (date > f.today) return 'future';
  if (f.restDays.has(date)) return 'rest';
  return f.recorded.has(date) ? 'recorded' : 'empty';
}

/** A past day, since the start, that is no rest day and holds nothing. */
export function isEmpty(date: LocalDate, facts: DayFacts): boolean {
  return statusOf(date, facts) === 'empty';
}

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** One hand-over of every source, joined in the order of the tools' names, whatever order they came in. */
function joined<T>(sources: readonly CalendarSource[], give: (s: CalendarSource) => readonly T[] | undefined): T[] {
  return sources
    .map(s => ({ module: s.module, list: give(s) ?? [] }))
    .filter(g => g.list.length > 0)
    .sort((a, b) => byText(a.module, b.module) || byText(JSON.stringify(a.list), JSON.stringify(b.list)))
    .flatMap(g => g.list);
}

function cellOf(date: LocalDate, inMonth: boolean, sources: readonly CalendarSource[], facts: DayFacts): CalDay {
  const keyRows = joined(sources, s => s.keyRows?.(date));
  return {
    date, inMonth, status: statusOf(date, facts),
    keyRows: keyRows.slice(0, KEY_ROWS), more: Math.max(0, keyRows.length - KEY_ROWS),
    strip: joined(sources, s => s.strip?.(date)).sort((a, b) => a.from - b.from || a.to - b.to),
    focus: joined(sources, s => s.marks?.(date)).slice(0, FOCUS_DOTS).map(m => m.state),
  };
}

/** The Monday of a date's week. */
const mondayOf = (date: LocalDate): LocalDate => addDays(date, -weekdayOf(date));

/** A month ('YYYY-MM') as whole weeks from Monday, the days either side marked as not its own. */
export function monthDays(month: string, sources: readonly CalendarSource[], facts: DayFacts): CalDay[] {
  const first = `${month}-01`;
  const last = addDays(`${addDays(first, 31).slice(0, 7)}-01`, -1);
  return datesFrom(mondayOf(first), addDays(mondayOf(last), 6)).map(d => cellOf(d, d >= first && d <= last, sources, facts));
}

/** The week that holds a date, from Monday. */
export function weekDays(date: LocalDate, sources: readonly CalendarSource[], facts: DayFacts): CalDay[] {
  const monday = mondayOf(date);
  return datesFrom(monday, addDays(monday, 6)).map(d => cellOf(d, true, sources, facts));
}

// ---------- what the planner and the commitments give ----------

/**
 * The planner in the calendar. Key rows: the day's own rows first, then the template's stretches that
 * count, each in order of time. The strip: the stretches planned from the waking row on, and whatever was
 * added afterwards, whole. A stretch is said to be done only once its day is over: today is drawn like a
 * day ahead, so nothing in it adds up.
 */
export function plannerCalendar(m: DayModel & { readonly today: LocalDate }): CalendarSource {
  const byDay = new Map<LocalDate, BlockRow[]>();
  for (const row of m.rows) {
    const day = dayOf(row);
    if (day === undefined) continue;
    const list = byDay.get(day);
    if (list) list.push(row);
    else byDay.set(day, [row]);
  }
  const rowsOf = (date: LocalDate): readonly BlockRow[] => byDay.get(date) ?? [];
  return {
    module: 'calendar',
    keyRows: (date): KeyRow[] => {
      const plan = dayPlan(m.versions, rowsOf(date), date);
      return [...plan.filter(r => !r.fromTemplate), ...plan.filter(r => r.fromTemplate && r.counts && r.kind === 'stretch')]
        .map(r => ({ ref: `blocks|${r.ref}`, title: r.title }));
    },
    strip: (date): StripPart[] => {
      const { rows, unplanned, span } = dayView(dayPlan(m.versions, rowsOf(date), date), rowsOf(date), m.input, date, m.today, undefined);
      const wake: DayMinute = span?.from ?? 0;
      return [...rows.map(r => ({ ...r, from: Math.max(r.row.start, wake) })), ...unplanned.map(r => ({ ...r, from: r.row.start }))]
        .filter(({ row, from }) => row.kind === 'stretch' && row.end > from)
        .map(({ row, done, from }) => ({ from, to: row.end, done: done !== undefined && date < m.today }))
        .sort((a, b) => a.from - b.from || a.to - b.to);
    },
  };
}

/**
 * The commitments in the calendar: a dot for each one in Focus that day, in the order they are given.
 * 'not' = it was asked, the day is over and nothing came of it, answered or not (the two are deliberately
 * the same). 'none' = there is nothing to say: not asked, planned off, or the day isn't over. Mood is
 * recorded and never marked.
 */
export function commitmentsCalendar(m: Pick<DayModel, 'input'> & { readonly today: LocalDate }): CalendarSource {
  return {
    module: 'commitments',
    marks: (date): CellMark[] => m.input.habits
      .filter(h => h.kind !== 'mood' && inPlan(h, date) && tierOn(h, date) === 'focus')
      .map(h => {
        const state = stateOf(h, lookup(m.input.index, h.id, date), date);
        const mark = state === 'did' || state === 'partly' ? state : state === 'nothing' && date < m.today ? 'not' : 'none';
        return { ref: `habits|${h.id}`, state: mark };
      }),
  };
}
