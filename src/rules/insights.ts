// Insights' numbers: recorded facts turned into counts and series for a screen to draw.
//
// What holds everywhere here:
//   - a gap is `undefined`, never 0: nothing is recorded for that day or week, so nothing is said of it.
//     A stored 0 stays 0;
//   - no series, cell, bar or list holds today: they end at the last day that has ended, and everything
//     that needs Google's counts ends at the last sealed day. Only a commitment's lifetime figures take
//     in today, as everywhere else in the app;
//   - counts only, never a share, and two measures are never added into one: your hours and Google's,
//     words added in a sitting and how long a page is;
//   - the answer never depends on the order the rows are given in;
//   - no text comes in but keys that are only counted (books, kinds, tags) and the titles of own events,
//     and only the list of events by title gives a title out.
//
// Pure: no storage, no screen, no clock (the input says what day today is).
import type { ClockMinute, DayMinute, Habit, LocalDate, Observation } from './types.ts';
import { addDays, clockMinuteOf, datesFrom, weekdayOf } from './dates.ts';
import { inPlan, lookup, stateOf, tierOn } from './state.ts';
import { doneAndAsked, habitNumbers } from './stats.ts';
import { goesWellTogether } from './patterns.ts';
import { dayNumber, hasOpened } from './journey.ts';
import { focusDone, heatLevel, type HeatLevel } from './heat.ts';
import { byOrder } from './order.ts';
import { DEFAULT_BOUNDARY } from './clock.ts';
import { dayOf, dayPlan, timeWords, type BlockRow } from './timetable.ts';
import { shownDone } from './dayPage.ts';
import type { Insight } from './modules.ts';
import type { Entry, OldPage } from './diary.ts';
import { kindWord } from './diaryKinds.ts';
import { daysOf, minutesAtPage, wordsWritten, type Session } from './sessions.ts';
import { DATA_POINTS, INSIGHTS, type Chart, type SentenceForm } from './insightsData.ts';
import { countWord } from './words.ts';

export type { SentenceForm } from './insightsData.ts';

// ---------- what goes in ----------

/** What the month counts of a day. A stored day is one. */
export interface DayFact {
  readonly date: LocalDate;
  readonly closedAt?: number;
  readonly lightsOut?: DayMinute;
  /** a rest day that counts, as the calendar's rest days do */
  readonly restDay: boolean;
}

/** A `cal_days` row: how many of Google's events a sealed day held, and their minutes. */
export interface CalCount { readonly date: LocalDate; readonly gN: number; readonly gMin: number }

/** An entry as the counts need it: no title and no text. A diary `Entry` is one. */
export type WritingEntry = Pick<Entry, 'id' | 'date' | 'book' | 'startedAt' | 'kind' | 'closed' | 'event' | 'adopts' | 'trashedAt'>;

/** One sitting of writing, with the entry it was in and the kind of device it was on. */
export interface Sitting extends Session { readonly entry: string; readonly on?: string }

/** The writing, given only on a device that holds the words. */
export interface WritingInput {
  readonly entries: readonly WritingEntry[];
  readonly oldPages: readonly OldPage[];
  readonly sessions: readonly Sitting[];
  readonly continued: readonly { readonly entry: string; readonly date: LocalDate }[];
  readonly tags: readonly { readonly entry: string; readonly tag: string }[];
  /** one for each photo: the entry it is on */
  readonly photos: readonly { readonly entry: string }[];
  /** the caller's word count of a page that has no sitting; a page in neither has an unknown length */
  readonly lengths?: ReadonlyMap<string, number>;
  /** the book an old page is in until it is adopted and moved */
  readonly diaryBook: string;
}

export interface InsightsInput {
  readonly habits: readonly (Habit & { readonly order?: number })[];
  /** by `<habit>|<date>`, the rest days laid in, as the record hands it to the rules */
  readonly index: ReadonlyMap<string, Observation & { readonly loggedAt?: number }>;
  readonly today: LocalDate;
  /** the first day of the record */
  readonly start: LocalDate;
  /** the home zone, and the hour the app's day turns */
  readonly tz: string;
  readonly boundary?: ClockMinute;
  readonly days: readonly DayFact[];
  /** the kept rows of `blocks`; own events are read, a template's rows are not */
  readonly blocks: readonly BlockRow[];
  readonly calDays: readonly CalCount[];
  readonly writing?: WritingInput;
  readonly flags: { readonly writingInInsights: boolean; readonly writingRunNow: boolean; readonly pairingsInInsights: boolean };
}

// ---------- what comes out ----------

/** Both days are in it. A period that reaches today or later is cut where its thing ends. */
export interface Period { readonly from: LocalDate; readonly to: LocalDate }
export type Grain = 'day' | 'week' | 'month';

export type SeriesId =
  /** a clock time, minutes or a count as recorded; for did / partly, 1 on a day it was done */
  | `habit:${string}`
  /** did / partly only: 1 on a day it was done in part */
  | `partly:${string}`
  | 'lightsOut'
  | 'ownMinutes' | 'googleMinutes' | 'plannedMinutes' | 'doneMinutes' | 'unplannedMinutes'
  /** what the sittings hold: words added while a page was open, and minutes at it */
  | 'wordsAdded' | 'minutesAtPage';

export type FactNoun =
  | 'entries' | 'wordsAdded' | 'minutesAtPage' | 'writingDays' | 'photos' | 'wordsLong' | 'eventsWithNote'
  | 'daysClosed' | 'restDays' | 'events' | 'addedAfterwards' | 'ownMinutes' | 'googleMinutes';

/** One line of "this month, in counts". The words for it are the screen's. */
export interface Fact {
  readonly noun: FactNoun;
  readonly count: number;
  /** a second count beside the first, never blended with it. No fact of 0.3.0 has one. */
  readonly of?: number;
  readonly unit?: 'days' | 'minutes';
  /** the first day such a thing was recorded at all, when it falls inside the month and after its 1st */
  readonly since?: LocalDate;
  /** the calendar's facts, while the month still has days to seal: the last day counted */
  readonly upTo?: LocalDate;
  /** what `count` could not take in, so that it is said: days with no count of Google's, or entries of unknown length */
  readonly notCounted?: number;
}

/** done · partly · rest: a rest day, or one planned off · blank: nothing recorded, or not asked. */
export type Mark = 'done' | 'partly' | 'rest' | 'blank';
export interface MarkCell { readonly date: LocalDate; readonly mark: Mark }

// ---------- small things ----------

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const earlier = (a: LocalDate, b: LocalDate): LocalDate => (a < b ? a : b);
const later = (a: LocalDate, b: LocalDate): LocalDate => (a > b ? a : b);
const sum = (xs: readonly number[]): number => xs.reduce((s, x) => s + x, 0);
/** The middle value, as Look back's weekly line takes it: the upper one of an even count. */
const middle = (xs: readonly number[]): number => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;

/** The first day among some rows; undefined with none. */
const firstOf = (rows: readonly { readonly date: LocalDate }[]): LocalDate | undefined =>
  rows.reduce<LocalDate | undefined>((a, r) => (a === undefined ? r.date : earlier(a, r.date)), undefined);

/** Where every series, cell and list ends: today is in none of them. */
export const lastEndedDay = (today: LocalDate): LocalDate => addDays(today, -1);
/** Where everything that uses Google's counts ends: the last day that can no longer change. */
export const lastSealedDay = (today: LocalDate): LocalDate => addDays(today, -2);

/** A period cut into days, weeks from Monday or months, ending at `last` at the latest. */
export function buckets(period: Period, grain: Grain, last: LocalDate): Period[] {
  const out: { from: LocalDate; to: LocalDate }[] = [];
  let current = '';
  for (const date of datesFrom(period.from, earlier(period.to, last))) {
    const key = grain === 'day' ? date : grain === 'month' ? date.slice(0, 7) : addDays(date, -weekdayOf(date));
    if (key === current) out.at(-1)!.to = date;
    else { out.push({ from: date, to: date }); current = key; }
  }
  return out;
}

const monthPeriod = (month: string): Period => {
  const from = `${month}-01`;
  return { from, to: addDays(`${addDays(from, 31).slice(0, 7)}-01`, -1) };
};

/** One figure for each stretch of days, from what its days hold; a stretch that holds nothing is a gap. */
const figures = <T>(spans: readonly Period[], of: (date: LocalDate) => readonly T[], figure: (items: T[]) => number): (number | undefined)[] =>
  spans.map(s => {
    const items = datesFrom(s.from, s.to).flatMap(of);
    return items.length === 0 ? undefined : figure(items);
  });

function grouped<T>(items: readonly T[], key: (item: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item), list = out.get(k);
    if (list) list.push(item);
    else out.set(k, [item]);
  }
  return out;
}

// ---------- which charts, and when ----------

/** The writing, when there is any to count: the words are held here, and the flag is on. */
const writingOf = (input: InsightsInput): WritingInput | undefined => (input.flags.writingInInsights ? input.writing : undefined);

const WORD_POINTS: ReadonlySet<string> = new Set(DATA_POINTS.filter(p => p.words).map(p => p.id));

/**
 * The charts a screen offers. Without the words, or with the writing's flag off, none that reads them; the
 * month in counts stays, and leaves its writing facts out. Together only with its own flag.
 */
export function offered(input: InsightsInput): readonly Chart[] {
  const writing = writingOf(input) !== undefined;
  return INSIGHTS.filter(c => (writing || c.shelf === 'month' || !c.reads.some(r => WORD_POINTS.has(r))) && (input.flags.pairingsInInsights || c.shelf !== 'together'));
}

/** Whether a chart has enough to show, and if not, how much is left. It counts in the chart's own unit. */
export function opens(insight: Insight, daysWithData: number): { readonly open: true } | { readonly open: false; readonly daysLeft: number } {
  const daysLeft = insight.opensAfterDays - daysWithData;
  return daysLeft <= 0 ? { open: true } : { open: false, daysLeft };
}

// ---------- commitments ----------

type Kept = InsightsInput['habits'][number];

const inListOrder = (habits: readonly Kept[]): Kept[] => [...habits].sort((a, b) => byOrder({ order: a.order ?? 0, id: a.id }, { order: b.order ?? 0, id: b.id }));
/** A commitment that may have a page here. Mood is read by Together and by nothing else. */
const shownHabit = (input: InsightsInput, id: string): Kept | undefined => input.habits.find(h => h.id === id && h.kind !== 'mood');
/** In Log today, as Look back decides it: its days are shown, and nothing is added up. */
const inLog = (habit: Kept, today: LocalDate): boolean => tierOn(habit, today) === 'log';

/** What a day holds for a commitment's series: one number, or nothing. */
const habitDay = (input: InsightsInput, habit: Kept, part: 'habit' | 'partly') => (date: LocalDate): readonly number[] => {
  if (date < input.start) return [];
  const obs = lookup(input.index, habit.id, date);
  const state = stateOf(habit, obs, date);
  if (state === 'off' || state === 'outside') return [];
  if (part === 'partly') return habit.kind === 'tri' && state === 'partly' ? [1] : [];
  if (habit.kind === 'tri') return state === 'did' ? [1] : [];                // "not today" reads as never answered
  return typeof obs?.value === 'number' ? [obs.value] : [];
};

function lightsOutDay(input: InsightsInput): (date: LocalDate) => readonly number[] {
  const at = new Map(input.days.map(d => [d.date, d.lightsOut]));
  return date => {
    const v = at.get(date);
    return v === undefined ? [] : [v];
  };
}

/** Google's minutes on a day, where they were counted. */
function googleDay(input: InsightsInput): (date: LocalDate) => readonly number[] {
  const rows = new Map(input.calDays.map(c => [c.date, c.gMin]));
  return date => {
    const v = rows.get(date);
    return v === undefined ? [] : [v];
  };
}

/** The minutes of own events a day holds for a series; an event that holds none is not a 0. */
function eventDay(input: InsightsInput, what: 'ownMinutes' | 'plannedMinutes' | 'doneMinutes' | 'unplannedMinutes'): (date: LocalDate) => readonly number[] {
  const byDay = grouped(ownEvents(input), e => e.date);
  const of = (e: OwnEvent): number | undefined => {
    switch (what) {
      case 'ownMinutes': return e.minutes;
      case 'plannedMinutes': return e.planned ? e.minutes : undefined;
      case 'doneMinutes': return e.planned ? e.done : undefined;
      case 'unplannedMinutes': return e.planned ? undefined : e.done;
    }
  };
  return date => (byDay.get(date) ?? []).map(of).filter(m => m !== undefined);
}

/**
 * One thing as a series: a value for each day, week (from Monday) or month of the period, cut where that
 * thing ends. No values at all where there is no such series: the writing, where it isn't counted; a mood
 * commitment; a commitment in Log, and a clock time, by anything longer than a day (a clock time's weeks
 * are `weeklyLine`'s).
 */
export function series(input: InsightsInput, what: SeriesId, period: Period, grain: Grain): readonly (number | undefined)[] {
  const upTo = (last: LocalDate) => buckets(period, grain, last);
  const ended = lastEndedDay(input.today), sealed = lastSealedDay(input.today);
  switch (what) {
    case 'lightsOut': return grain === 'day' ? figures(upTo(ended), lightsOutDay(input), sum) : [];
    case 'ownMinutes': return figures(upTo(sealed), eventDay(input, what), sum);
    case 'googleMinutes': return figures(upTo(sealed), googleDay(input), sum);
    case 'plannedMinutes':
    case 'doneMinutes':
    case 'unplannedMinutes': return figures(upTo(ended), eventDay(input, what), sum);
    case 'wordsAdded':
    case 'minutesAtPage': {
      const writing = writingOf(input);
      if (!writing) return [];
      const byDay = grouped(sittingsOf(input, writing), s => s.date);
      return figures(upTo(ended), date => byDay.get(date) ?? [], what === 'wordsAdded' ? wordsWritten : minutesAtPage);
    }
    default: {
      const cut = what.indexOf(':');
      const habit = shownHabit(input, what.slice(cut + 1));
      if (!habit || (grain !== 'day' && (habit.kind === 'time' || inLog(habit, input.today)))) return [];
      return figures(upTo(ended), habitDay(input, habit, what.startsWith('partly:') ? 'partly' : 'habit'), sum);
    }
  }
}

export interface WeekPoint { readonly date: LocalDate; readonly value: number | undefined }

/**
 * The weekly line through a clock time, by Look back's rule: the middle of each seven days counted from the
 * first day, when they hold three times or more; from day 21. A week has its point only once all its days
 * have ended, so a point never moves while its week goes on.
 */
export function weeklyLine(input: InsightsInput, what: `habit:${string}` | 'lightsOut'): readonly WeekPoint[] {
  let values: (date: LocalDate) => readonly number[];
  if (what === 'lightsOut') values = lightsOutDay(input);
  else {
    const habit = shownHabit(input, what.slice('habit:'.length));
    if (!habit || habit.kind !== 'time' || inLog(habit, input.today)) return [];
    values = habitDay(input, habit, 'habit');
  }
  if (!hasOpened('timeTrend', dayNumber(input.start, input.today))) return [];
  const last = lastEndedDay(input.today);
  const out: WeekPoint[] = [];
  for (let from = input.start; addDays(from, 6) <= last; from = addDays(from, 7)) {
    const week = datesFrom(from, addDays(from, 6)).flatMap(values);
    out.push({ date: addDays(from, 3), value: week.length >= 3 ? middle(week) : undefined });
  }
  return out;
}

const LONGER_FROM_WEEKS = 8;

/** "Your longer average": the mean of the last `weeks` weekly points, once eight of those weeks have one. */
export function longerAverage(points: readonly (number | undefined)[], weeks: number): number | undefined {
  const recent = points.slice(Math.max(0, points.length - weeks)).filter(p => p !== undefined);
  return recent.length < LONGER_FROM_WEEKS ? undefined : sum(recent) / recent.length;
}

/** A commitment's lifetime figures. Only `runNow` can go down, and it is here only while a run is going. */
export interface Figures {
  readonly did: number;
  /** a commitment recorded in minutes only */
  readonly minutes?: number;
  readonly longestRun: number;
  readonly runNow?: number;
  readonly focusSince?: LocalDate;
}

/** The day the stay in Focus that is going on today began. */
function focusSince(habit: Kept, today: LocalDate): LocalDate | undefined {
  let since: LocalDate | undefined;
  for (const p of habit.tierHistory) if (p.from <= today) since = p.tier === 'focus' ? (since ?? p.from) : undefined;
  return since;
}

/** The app's own lifetime numbers, up to and including today's tick. None for a commitment in Log. */
export function commitmentFigures(input: InsightsInput, habitId: string): Figures | undefined {
  const habit = shownHabit(input, habitId);
  if (!habit || inLog(habit, input.today)) return undefined;
  const n = habitNumbers(habit, input.index, input.start, input.today);
  const since = focusSince(habit, input.today);
  return {
    did: n.did, ...(habit.kind === 'min' && { minutes: n.minutes }), longestRun: n.longestRun,
    ...(n.currentRun >= 1 && { runNow: n.currentRun }), ...(since !== undefined && { focusSince: since }),
  };
}

function markOf(input: InsightsInput, habit: Kept, date: LocalDate): Mark {
  if (date < input.start) return 'blank';
  const obs = lookup(input.index, habit.id, date);
  const state = stateOf(habit, obs, date);
  if (state === 'did') return 'done';
  if (state === 'partly') return 'partly';
  // a rest day is a rest day on a weekday the commitment isn't asked too
  return state === 'planned' || (state === 'off' && obs?.planned !== undefined) ? 'rest' : 'blank';
}

/** One commitment's days as marks: the year grid, and the days listed under its page. */
export function cells(input: InsightsInput, habitId: string, period: Period): readonly MarkCell[] {
  const habit = shownHabit(input, habitId);
  if (!habit) return [];
  return datesFrom(period.from, earlier(period.to, lastEndedDay(input.today))).map(date => ({ date, mark: markOf(input, habit, date) }));
}

/** The month of commitments: a row for each one that was part of the plan in it, a cell for each day. */
export function commitmentMonth(input: InsightsInput, month: string): readonly { readonly habit: string; readonly cells: readonly MarkCell[] }[] {
  const period = monthPeriod(month);
  return inListOrder(input.habits)
    .map(h => ({ habit: h, cells: cells(input, h.id, period) }))
    .filter(r => r.cells.some(c => c.date >= input.start && inPlan(r.habit, c.date)))
    .map(r => ({ habit: r.habit.id, cells: r.cells }));
}

/** Two counts for a weekday; `done` is absent where it was never asked. */
export interface WeekdayCount { readonly weekday: number; readonly done?: number; readonly asked: number }

/** Monday to Sunday: how often a commitment was done, and how often it was asked. */
export function byWeekday(input: InsightsInput, habitId: string, period: Period): readonly WeekdayCount[] {
  const habit = shownHabit(input, habitId);
  if (!habit || inLog(habit, input.today)) return [];
  const counts = Array.from({ length: 7 }, () => ({ done: 0, asked: 0 }));
  for (const date of datesFrom(later(period.from, input.start), earlier(period.to, lastEndedDay(input.today)))) {
    const day = doneAndAsked(habit, input.index, date, date), c = counts[weekdayOf(date)]!;
    c.done += day.done;
    c.asked += day.asked;
  }
  return counts.map((c, weekday) => (c.asked > 0 ? { weekday, done: c.done, asked: c.asked } : { weekday, asked: 0 }));
}

/** Twenty-four counts by hour of the day in the home zone; an hour that holds none is a gap. */
function byHour(instants: readonly number[], tz: string): readonly (number | undefined)[] {
  const hours: (number | undefined)[] = Array.from({ length: 24 }, () => undefined);
  for (const at of instants) {
    const h = Math.floor(clockMinuteOf(at, tz) / 60);
    hours[h] = (hours[h] ?? 0) + 1;
  }
  return hours;
}

/** An answer that says something was done, however late or little. "Not today" and 0 say the opposite. */
const isTick = (habit: Kept, value: Observation['value']): boolean =>
  value !== undefined && value !== 'not' && (habit.kind === 'time' || value !== 0);

/**
 * When things are ticked: how many at each hour, for the days ticked for. One commitment's own ticks, or
 * with none named, every commitment's and every own event's.
 */
export function whenTicked(input: InsightsInput, period: Period, habitId?: string): readonly (number | undefined)[] {
  const last = earlier(period.to, lastEndedDay(input.today));
  const within = (date: LocalDate): boolean => date >= period.from && date <= last;
  const habits = new Map(input.habits.filter(h => h.kind !== 'mood' && (habitId === undefined || h.id === habitId)).map(h => [h.id, h]));
  const ticks: number[] = [];
  for (const o of input.index.values()) {
    const habit = habits.get(o.habitId);
    if (habit && o.loggedAt !== undefined && within(o.date) && isTick(habit, o.value)) ticks.push(o.loggedAt);
  }
  if (habitId === undefined) {
    for (const e of ownEvents(input)) if (e.tickedAt !== undefined && within(e.date)) ticks.push(e.tickedAt);
  }
  return byHour(ticks, input.tz);
}

/** Two commitments that tend to happen on the same days. */
export interface Pair {
  readonly when: string;
  readonly then: string;
  /** days `when` was done, and days it was asked and not done */
  readonly withDays: number;
  readonly withoutDays: number;
  /** `then` on those days, on average, in its own unit: a clock time, minutes, a count or a mood */
  readonly withValue?: number;
  readonly withoutValue?: number;
  /** where `then` is did / partly an average would be a share, so its done days are counted instead */
  readonly withDone?: number;
  readonly withoutDone?: number;
}

/**
 * What tends to happen on the same days: the monthly review's own reading and its limits (from day 60,
 * eight days on each side, good patterns only), over the whole record to the last ended day. The reading
 * takes partly for a half; a did / partly pair whose counts of done days don't say the same is left out.
 */
export function together(input: InsightsInput): readonly Pair[] {
  if (!input.flags.pairingsInInsights) return [];
  const to = lastEndedDay(input.today);
  const habits = inListOrder(input.habits);
  const byId = new Map(habits.map(h => [h.id, h]));
  const pairs = habits.filter(h => tierOn(h, to) === 'focus')
    .flatMap(w => habits.filter(t => t.id !== w.id).map(t => ({ when: w.id, then: t.id })));
  const stateOn = (habit: Kept, date: LocalDate) => stateOf(habit, lookup(input.index, habit.id, date), date);
  return goesWellTogether(habits, input.index, pairs, input.start, to, dayNumber(input.start, input.today)).flatMap((found): Pair[] => {
    const { when, then, withDays, withoutDays, withValue, withoutValue } = found;
    const a = byId.get(when)!, b = byId.get(then)!;
    if (b.kind !== 'tri') return [{ when, then, withDays, withoutDays, withValue, withoutValue }];
    const bothAsked = datesFrom(input.start, to).filter(d => stateOn(b, d) === 'did' && !['off', 'outside', 'planned'].includes(stateOn(a, d)));
    const withDone = bothAsked.filter(d => stateOn(a, d) === 'did').length, withoutDone = bothAsked.length - withDone;
    return withDone * withoutDays > withoutDone * withDays ? [{ when, then, withDays, withoutDays, withDone, withoutDone }] : [];
  });
}

export interface ShapeMonth {
  /** 'YYYY-MM' */
  readonly month: string;
  /** empty cells before its first day, so the weeks line up */
  readonly lead: number;
  readonly days: readonly { readonly date: LocalDate; readonly level: HeatLevel; readonly done: number }[];
}

/** The shape of months: Look back's months field, ending on the last ended day. */
export function shapeOfMonths(input: InsightsInput, period?: Period): readonly ShapeMonth[] {
  const last = lastEndedDay(input.today);
  const dates = datesFrom(later(period?.from ?? input.start, input.start), earlier(period?.to ?? last, last));
  return [...grouped(dates, d => d.slice(0, 7))].map(([month, days]) => ({
    month, lead: weekdayOf(days[0]!),
    days: days.map(date => {
      const done = focusDone(input.habits, input.index, date);
      return { date, level: heatLevel(done), done };
    }),
  }));
}

// ---------- own events ----------

interface OwnEvent {
  readonly key: string;
  readonly date: LocalDate;
  /** how long it is on the calendar; a moment and a "by a time" hold no hours, so nothing */
  readonly minutes: number | undefined;
  /** on the calendar ahead of time, not written afterwards */
  readonly planned: boolean;
  /** how long it was done: as was said, else as long as it is; nothing where no one said it was done,
   *  and nothing for one done in part with no times, whose length nobody knows */
  readonly done: number | undefined;
  /** when its own tick was made */
  readonly tickedAt: number | undefined;
  readonly private: boolean;
  readonly title: string | undefined;
}

/** The owner's own events, settled as the day page settles them: a tied one shows its commitment's answer. */
function ownEvents(input: InsightsInput): OwnEvent[] {
  const habits = new Map(input.habits.map(h => [h.id, h]));
  return [...grouped(input.blocks, row => dayOf(row) ?? '')].flatMap(([date, rows]) => {
    if (date === '') return [];
    const kept = new Map(rows.map(r => [r.key, r]));
    return dayPlan([], rows, date).filter(p => !p.fromTemplate).map(p => {
      const row = kept.get(p.ref);
      const habit = p.habitId === undefined ? undefined : habits.get(p.habitId);
      const done = shownDone(row, habit, habit && lookup(input.index, habit.id, date));
      const minutes = p.kind === 'stretch' && p.end > p.start ? p.end - p.start : undefined;
      const said = done?.didStart !== undefined && done.didEnd !== undefined ? Math.max(0, done.didEnd - done.didStart) : undefined;
      return {
        key: p.ref, date, minutes, planned: p.origin === 'plan',
        done: said ?? (done?.state === 'did' ? minutes : undefined),
        tickedAt: done?.from === 'row' ? row?.done?.loggedAt : undefined,
        private: p.private, title: p.title?.trim() || undefined,
      };
    });
  });
}

/** The minutes under one title. What nobody recorded is absent, never 0. */
export interface TitleHours {
  /** absent = never given one */
  readonly title?: string;
  readonly done?: number;
  readonly planned?: number;
  /** done, and written down only afterwards: it was never planned, so it stands apart */
  readonly unplanned?: number;
}

/** Where the hours went, by title, the longest first. A private event is "Private" where the words are not held. */
export function ownByTitle(input: InsightsInput, period: Period): readonly TitleHours[] {
  const last = earlier(period.to, lastEndedDay(input.today));
  const titled = ownEvents(input).filter(e => e.date >= period.from && e.date <= last)
    .map(e => ({ ...e, title: e.private && (input.writing === undefined || e.title === undefined) ? 'Private' : e.title }));
  const total = (minutes: readonly (number | undefined)[]): number | undefined => {
    const known = minutes.filter(m => m !== undefined);
    return known.length === 0 ? undefined : sum(known);
  };
  const longest = (h: TitleHours): number => (h.done ?? 0) + (h.unplanned ?? 0);
  return [...grouped(titled, e => e.title ?? '').values()].flatMap((events): TitleHours[] => {
    const title = events[0]!.title;
    const done = total(events.map(e => (e.planned ? e.done : undefined)));
    const planned = total(events.map(e => (e.planned ? e.minutes : undefined)));
    const unplanned = total(events.map(e => (e.planned ? undefined : e.done)));
    if (done === undefined && planned === undefined && unplanned === undefined) return [];
    return [{ ...(title !== undefined && { title }), ...(done !== undefined && { done }), ...(planned !== undefined && { planned }), ...(unplanned !== undefined && { unplanned }) }];
  }).sort((a, b) => longest(b) - longest(a) || (b.planned ?? 0) - (a.planned ?? 0) || byText(a.title ?? '', b.title ?? ''));
}

// ---------- writing ----------

/** An entry that is not in the trash, once, whichever tables it is in. */
interface Page {
  readonly id: string;
  readonly date: LocalDate;
  readonly book: string;
  readonly kind: string;
  readonly closed: boolean;
  readonly event: string | undefined;
  /** its id, when it is a page from before 0.3.0: the hour it was started is inside it */
  readonly oldId: string | undefined;
}

/**
 * Every entry once, as the Diary's own list pairs them: an old page changed since 0.3.0 has a second row
 * that adopts it, and the pair is one entry. The old page gives its day and says whether it is in the
 * trash; the row (the first by id) gives its book, its kind and the event it is about. A row whose old
 * page is gone is gone with it.
 */
function pagesOf(writing: WritingInput): Page[] {
  const adopting = new Map<string, WritingEntry>(), old = new Set(writing.oldPages.map(p => p.id));
  for (const e of [...writing.entries].sort((a, b) => byText(a.id, b.id))) {
    if (e.adopts !== undefined && !adopting.has(e.adopts)) adopting.set(e.adopts, e);
  }
  return [
    ...writing.oldPages.filter(p => p.trashedAt === undefined).map(p => {
      const a = adopting.get(p.id);
      return { id: p.id, date: p.date, book: a?.book ?? writing.diaryBook, kind: a?.kind ?? 'free', closed: a?.closed ?? false, event: a?.event, oldId: p.id };
    }),
    ...writing.entries.filter(e => e.adopts === undefined && !old.has(e.id) && e.trashedAt === undefined)
      .map(e => ({ id: e.id, date: e.date, book: e.book, kind: e.kind, closed: e.closed, event: e.event, oldId: undefined })),
  ];
}

/** The entries of a period's ended days. */
function pagesIn(input: InsightsInput, period: Period): Page[] {
  const writing = writingOf(input), last = earlier(period.to, lastEndedDay(input.today));
  return writing ? pagesOf(writing).filter(p => p.date >= period.from && p.date <= last) : [];
}

type DatedSitting = Sitting & { readonly date: LocalDate };
/** Every sitting with its app day. A sitting happened, whatever became of its entry since. */
const sittingsOf = (input: InsightsInput, writing: WritingInput): DatedSitting[] =>
  writing.sessions.map(s => ({ ...s, date: daysOf(s, input.boundary ?? DEFAULT_BOUNDARY, input.tz) }));
/** The day of the first sitting of all, once it has ended: what is said beside every figure taken from sittings. */
function firstSitting(input: InsightsInput, sittings: readonly DatedSitting[]): LocalDate | undefined {
  const first = firstOf(sittings);
  return first !== undefined && first <= lastEndedDay(input.today) ? first : undefined;
}

/** The days with writing, in order: an entry's own day, and each later day it was continued. */
function allWritingDays(writing: WritingInput): LocalDate[] {
  const pages = pagesOf(writing);
  const byId = new Map(pages.map(p => [p.id, p]));
  const continued = writing.continued.filter(c => { const p = byId.get(c.entry); return p !== undefined && c.date > p.date; });
  return [...new Set([...pages, ...continued].map(r => r.date))].sort();
}

/** The days with writing in a period. A day without any is simply not in it. */
export function writingDays(input: InsightsInput, period: Period): readonly LocalDate[] {
  const writing = writingOf(input), last = earlier(period.to, lastEndedDay(input.today));
  return writing ? allWritingDays(writing).filter(d => d >= period.from && d <= last) : [];
}

export interface WritingRun {
  readonly total: number;
  readonly longest: number;
  /** only with its own flag, and only from 1 */
  readonly now?: number;
}

/** How many days have writing, and the most of them in a row, to the last ended day. */
export function longestWritingRun(input: InsightsInput): WritingRun | undefined {
  const writing = writingOf(input);
  if (!writing) return undefined;
  const last = lastEndedDay(input.today);
  const days = allWritingDays(writing).filter(d => d <= last);
  let longest = 0, run = 0;
  days.forEach((d, i) => {
    run = i > 0 && addDays(days[i - 1]!, 1) === d ? run + 1 : 1;
    longest = Math.max(longest, run);
  });
  const now = input.flags.writingRunNow && days.at(-1) === last ? run : 0;
  return { total: days.length, longest, ...(now >= 1 && { now }) };
}

/** Every entry's length, looked up by id: the latest sitting's end, else the caller's count. */
function lengthsOf(writing: WritingInput): (entry: string) => number | undefined {
  const latest = new Map<string, Sitting>();
  for (const s of writing.sessions) {
    const was = latest.get(s.entry);
    if (!was || (s.to - was.to || s.from - was.from || s.wordsTo - was.wordsTo) > 0) latest.set(s.entry, s);
  }
  return entry => latest.get(entry)?.wordsTo ?? writing.lengths?.get(entry);
}

/**
 * How long an entry is, in words: where its latest sitting left it, or for a page with no sitting the
 * caller's count. Undefined = nobody knows, which is never 0. This is its length now, so a sitting of
 * today is in it.
 */
export function lengthOf(entry: string, input: InsightsInput): number | undefined {
  const writing = writingOf(input);
  return writing && lengthsOf(writing)(entry);
}

/** A figure taken from sittings, with the day the first of them was on: before it, nobody was counting. */
export interface SinceFigure { readonly count: number; readonly since: LocalDate }
export interface WritingFigures { readonly entries: number; readonly wordsAdded?: SinceFigure; readonly minutesAtPage?: SinceFigure }

/** The three figures of the writing page, of all time to the last ended day. */
export function writingFigures(input: InsightsInput): WritingFigures | undefined {
  const writing = writingOf(input);
  if (!writing) return undefined;
  const last = lastEndedDay(input.today), sittings = sittingsOf(input, writing), since = firstSitting(input, sittings);
  const entries = pagesOf(writing).filter(p => p.date <= last).length;
  if (since === undefined) return { entries };
  const ended = sittings.filter(s => s.date <= last);
  return { entries, wordsAdded: { count: wordsWritten(ended), since }, minutesAtPage: { count: minutesAtPage(ended), since } };
}

/** Words added or minutes at the page, as a series, with the day of the first sitting. */
export function sittingSeries(input: InsightsInput, what: 'wordsAdded' | 'minutesAtPage', period: Period, grain: Grain): { readonly since?: LocalDate; readonly points: readonly (number | undefined)[] } {
  const writing = writingOf(input), since = writing && firstSitting(input, sittingsOf(input, writing));
  return { ...(since !== undefined && { since }), points: series(input, what, period, grain) };
}

/** The instant inside a uuid v7, which is what every old page's id is; undefined for any other id. */
function instantIn(id: string): number | undefined {
  const m = /^([0-9a-f]{8})-([0-9a-f]{4})-7[0-9a-f]{3}-/.exec(id);
  return m ? parseInt(m[1]! + m[2]!, 16) : undefined;
}

/**
 * When I write: how many beginnings at each hour of the day, in the home zone. Each sitting at the hour it
 * began, and each page from before 0.3.0 once, at the hour it was started. `since` is the sittings' own.
 */
export function whenIWrite(input: InsightsInput, period: Period): { readonly since?: LocalDate; readonly hours: readonly (number | undefined)[] } | undefined {
  const writing = writingOf(input);
  if (!writing) return undefined;
  const last = earlier(period.to, lastEndedDay(input.today)), sittings = sittingsOf(input, writing), since = firstSitting(input, sittings);
  const began = [
    ...sittings.filter(s => s.date >= period.from && s.date <= last).map(s => s.from),
    ...pagesIn(input, period).map(p => (p.oldId === undefined ? undefined : instantIn(p.oldId))).filter(t => t !== undefined),
  ];
  return { ...(since !== undefined && { since }), hours: byHour(began, input.tz) };
}

/** The lengths of some entries, added; `notCounted` says how many have a length nobody knows. */
function wordsLong(pages: readonly Page[], length: (entry: string) => number | undefined): { readonly words?: number; readonly notCounted?: number } {
  const known = pages.map(p => length(p.id)).filter(n => n !== undefined);
  const unknown = pages.length - known.length;
  return { ...(known.length > 0 && { words: sum(known) }), ...(unknown > 0 && { notCounted: unknown }) };
}

export interface BookCount {
  readonly book: string;
  readonly entries: number;
  /** how long they are, not what was added */
  readonly words?: number;
  /** entries of unknown length, which `words` lacks */
  readonly notCounted?: number;
}
/** `kind` is the word it is shown under; a kind this build doesn't know is under its own. */
export interface KindCount { readonly kind: string; readonly entries: number }

/** Where the writing goes: entries by book, with how long they are, and by kind, the most first. */
export function booksAndKinds(input: InsightsInput, period: Period): { readonly books: readonly BookCount[]; readonly kinds: readonly KindCount[] } {
  const writing = writingOf(input);
  if (!writing) return { books: [], kinds: [] };
  const pages = pagesIn(input, period), length = lengthsOf(writing);
  return {
    books: [...grouped(pages, p => p.book)].map(([book, list]) => ({ book, entries: list.length, ...wordsLong(list, length) }))
      .sort((a, b) => b.entries - a.entries || byText(a.book, b.book)),
    kinds: [...grouped(pages, p => kindWord(p.kind))].map(([kind, list]) => ({ kind, entries: list.length }))
      .sort((a, b) => b.entries - a.entries || byText(a.kind, b.kind)),
  };
}

export interface TagCount { readonly tag: string; readonly entries: number }

/**
 * How many entries carry each tag, the most first. Tags are one when the Diary's filter takes them for one:
 * capitals and the spaces around don't matter. A closed entry gives its tags to nobody, as in that filter.
 */
export function tagCounts(input: InsightsInput, period: Period): readonly TagCount[] {
  const open = new Set(pagesIn(input, period).filter(p => !p.closed).map(p => p.id));
  const tags = (writingOf(input)?.tags ?? []).map(t => ({ entry: t.entry, tag: t.tag.trim() })).filter(t => t.tag !== '' && open.has(t.entry));
  return [...grouped(tags, t => t.tag.toLowerCase()).values()]
    .map(list => ({ tag: list.map(t => t.tag).sort(byText)[0]!, entries: new Set(list.map(t => t.entry)).size }))
    .sort((a, b) => b.entries - a.entries || byText(a.tag, b.tag));
}

/** `on` is the kind of device; absent where none was kept. */
export interface DeviceCount { readonly on?: string; readonly sittings: number; readonly minutes: number }

/** Where the writing is done: sittings and minutes by kind of device, the most minutes first. */
export function byDevice(input: InsightsInput, period: Period): readonly DeviceCount[] {
  const writing = writingOf(input), last = earlier(period.to, lastEndedDay(input.today));
  const sittings = writing ? sittingsOf(input, writing).filter(s => s.date >= period.from && s.date <= last) : [];
  return [...grouped(sittings, s => s.on ?? '')]
    .map(([on, list]) => ({ ...(on !== '' && { on }), sittings: list.length, minutes: minutesAtPage(list) }))
    .sort((a, b) => b.minutes - a.minutes || b.sittings - a.sittings || byText(a.on ?? '', b.on ?? ''));
}

const LONGEST = 5;

export interface LongEntry { readonly entry: string; readonly date: LocalDate; readonly book: string; readonly words: number }

/** The five longest entries, the newer first of two as long. No title of any entry, open or closed. */
export function longestEntries(input: InsightsInput, period: Period): readonly LongEntry[] {
  const writing = writingOf(input);
  if (!writing) return [];
  const length = lengthsOf(writing);
  return pagesIn(input, period).flatMap(p => {
    const words = length(p.id);
    return words === undefined ? [] : [{ entry: p.id, date: p.date, book: p.book, words }];
  }).sort((a, b) => b.words - a.words || byText(b.date, a.date) || byText(a.entry, b.entry)).slice(0, LONGEST);
}

// ---------- the calendar: yours and Google's ----------

/** One bar: two numbers, never their sum. */
export interface BookedBar extends Period {
  /** minutes of own events; absent = no own event that holds hours */
  readonly own?: number;
  /** Google's minutes on the days they were counted; absent = on none of them */
  readonly google?: number;
  /** how many of its days have no count of Google's: that part of the bar is "not recorded", never "nothing booked" */
  readonly notRecorded: number;
}

/** Hours booked, a bar for each week (or day, or month), to the last sealed day. */
export function hoursBooked(input: InsightsInput, period: Period, grain: Grain = 'week'): readonly BookedBar[] {
  const own = series(input, 'ownMinutes', period, grain), google = series(input, 'googleMinutes', period, grain);
  const counted = new Set(input.calDays.map(c => c.date));
  return buckets(period, grain, lastSealedDay(input.today)).map((span, i) => ({
    ...span, ...(own[i] !== undefined && { own: own[i] }), ...(google[i] !== undefined && { google: google[i] }),
    notRecorded: datesFrom(span.from, span.to).filter(d => !counted.has(d)).length,
  }));
}

/** The middle of a weekday's booked minutes; absent where there is no such day to take it from. */
export interface WeekdayHours { readonly weekday: number; readonly own?: number; readonly google?: number }

/**
 * Which days of the week are full: the middle value of the minutes booked on Mondays to Sundays, over the
 * sealed days since the calendar's first. Own events are all here, so a day without one has 0 booked and
 * counts; a day with no count of Google's is unknown and is left out of Google's middle.
 */
export function bookedByWeekday(input: InsightsInput, period: Period): readonly WeekdayHours[] {
  const began = firstOf([...ownEvents(input), ...input.calDays]);
  const last = earlier(period.to, lastSealedDay(input.today));
  const days = began === undefined ? [] : datesFrom(later(period.from, began), last);
  const ownOn = eventDay(input, 'ownMinutes'), googleOn = googleDay(input);
  return Array.from({ length: 7 }, (_, weekday) => {
    const mine = days.filter(d => weekdayOf(d) === weekday);
    const google = mine.flatMap(googleOn);
    return { weekday, ...(mine.length > 0 && { own: middle(mine.map(d => sum(ownOn(d)))) }), ...(google.length > 0 && { google: middle(google) }) };
  });
}

/** Two counts, side by side. `notCounted`: days whose count of Google's events is unknown, so `events` lacks them. */
export interface NotedEvents { readonly withNote: number; readonly events: number; readonly notCounted?: number }

/** An event's key as an entry names it: the row's own, with or without its table in front. */
const eventKey = (named: string): string => (named.startsWith('blocks|') ? named.slice('blocks|'.length) : named);

/**
 * How many events have a note, and how many there were, over the sealed days: own events and Google's. Two
 * notes about one event are one. An own event counts on its own day; Google's events are not kept, so one
 * of them counts on the day of its first note.
 */
export function eventsWithNote(input: InsightsInput, period: Period): NotedEvents | undefined {
  const writing = writingOf(input);
  if (!writing) return undefined;
  const sealed = lastSealedDay(input.today), last = earlier(period.to, sealed);
  const within = (date: LocalDate): boolean => date >= period.from && date <= last;
  const own = new Map(ownEvents(input).map(e => [e.key, e.date]));
  const noted = new Map<string, LocalDate>();
  for (const p of pagesOf(writing)) {
    if (p.event === undefined || p.date > sealed) continue;
    const key = eventKey(p.event), day = own.get(key) ?? p.date;
    noted.set(key, earlier(noted.get(key) ?? day, day));
  }
  const missing = daysWithoutCount(input, period.from, last);
  return {
    withNote: [...noted.values()].filter(within).length,
    events: [...own.values()].filter(within).length + sum(input.calDays.filter(c => within(c.date)).map(c => c.gN)),
    ...(missing > 0 && { notCounted: missing }),
  };
}

/** How many days from the first count of Google's on have none, between two days: they are said, not guessed. */
function daysWithoutCount(input: InsightsInput, from: LocalDate, to: LocalDate): number {
  const first = firstOf(input.calDays);
  if (first === undefined) return 0;
  const counted = new Set(input.calDays.map(c => c.date));
  return datesFrom(later(from, first), to).filter(d => !counted.has(d)).length;
}

// ---------- the month in counts ----------

interface Dated { readonly date: LocalDate }
interface Line<T extends Dated> {
  readonly noun: FactNoun;
  /** every such thing ever recorded, and the first day one could be */
  readonly all: readonly T[];
  readonly began: LocalDate | undefined;
  /** the month's figure; one each when absent */
  readonly count?: (mine: readonly T[]) => number;
  readonly unit?: Fact['unit'];
  /** it ends at the last sealed day, not at the last ended one */
  readonly calendar?: true;
  readonly notCounted?: number;
}

/**
 * This month ('YYYY-MM'), in counts, in the order they are read. A thing with nothing recorded in the month
 * has no line; a stored 0 has one. The calendar's lines run to the last sealed day, the rest to the last
 * ended day. How long the month's pages are is there only when asked for.
 */
export function monthFacts(given: InsightsInput, month: string, today: LocalDate = given.today, asked: { readonly wordsLong?: boolean } = {}): readonly Fact[] {
  const input: InsightsInput = { ...given, today };
  const { from: first, to: end } = monthPeriod(month);
  const ended = earlier(end, lastEndedDay(today)), sealed = earlier(end, lastSealedDay(today));
  const out: Fact[] = [];
  const add = <T extends Dated>(line: Line<T>): void => {
    const last = line.calendar ? sealed : ended;
    const mine = line.all.filter(r => r.date >= first && r.date <= last);
    if (mine.length === 0) return;
    out.push({
      noun: line.noun, count: line.count ? line.count(mine) : mine.length, ...(line.unit && { unit: line.unit }),
      ...(line.began !== undefined && line.began > first && { since: line.began }), ...(line.calendar && last < end && { upTo: last }),
      ...(line.notCounted && { notCounted: line.notCounted }),
    });
  };

  const writing = writingOf(input);
  if (writing) {
    const pages = pagesOf(writing), sittings = sittingsOf(input, writing), days = allWritingDays(writing).map(date => ({ date }));
    const dayOfPage = new Map(pages.map(p => [p.id, p.date]));
    const photos = writing.photos.flatMap(p => { const date = dayOfPage.get(p.entry); return date === undefined ? [] : [{ date }]; });
    add({ noun: 'entries', all: pages, began: firstOf(pages) });
    add({ noun: 'wordsAdded', all: sittings, began: firstOf(sittings), count: wordsWritten });
    add({ noun: 'minutesAtPage', all: sittings, began: firstOf(sittings), count: minutesAtPage, unit: 'minutes' });
    add({ noun: 'writingDays', all: days, began: firstOf(days), unit: 'days' });
    add({ noun: 'photos', all: photos, began: firstOf(photos) });
    if (asked.wordsLong) {
      const { words, notCounted } = wordsLong(pagesIn(input, { from: first, to: end }), lengthsOf(writing));
      if (words !== undefined) out.push({ noun: 'wordsLong', count: words, ...(notCounted !== undefined && { notCounted }) });
    }
  }

  add({ noun: 'daysClosed', all: input.days.filter(d => d.closedAt !== undefined), began: input.start, unit: 'days' });
  add({ noun: 'restDays', all: input.days.filter(d => d.restDay), began: input.start, unit: 'days' });

  const events = ownEvents(input), counts = input.calDays, notCounted = daysWithoutCount(input, first, sealed), calendar = true;
  const both = [...events.map(({ date }) => ({ date, n: 1 })), ...counts.map(c => ({ date: c.date, n: c.gN }))], began = firstOf(both);
  add({ noun: 'events', all: both, began, count: mine => sum(mine.map(r => r.n)), calendar, notCounted });
  add({ noun: 'addedAfterwards', all: events.filter(e => !e.planned), began: firstOf(events), calendar });
  add({ noun: 'ownMinutes', all: events.filter(e => e.minutes !== undefined), began: firstOf(events), count: mine => sum(mine.map(e => e.minutes ?? 0)), unit: 'minutes', calendar });
  add({ noun: 'googleMinutes', all: counts, began: firstOf(counts), count: mine => sum(mine.map(c => c.gMin)), unit: 'minutes', calendar, notCounted });

  const withNote = eventsWithNote(input, { from: first, to: end })?.withNote ?? 0;
  if (withNote > 0) out.push({ noun: 'eventsWithNote', count: withNote, ...(began !== undefined && began > first && { since: began }), ...(sealed < end && { upTo: sealed }) });
  return out;
}

// ---------- the line under a chart ----------

const MONTH_WORDS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const WEEKDAY_WORDS = ['Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays', 'Saturdays', 'Sundays'];
const WAITING = 'Your counts will show here after a few days.';

type Numbers = Readonly<Record<string, number>>;
type Said = string | 0 | undefined;

/** A number that can be said, as a whole one: undefined when it is absent, below 0 or beyond counting. */
const whole = (n: number | undefined): number | undefined => (n !== undefined && n >= 0 && n <= Number.MAX_SAFE_INTEGER ? Math.round(n) : undefined);
/** A count that can be said: from 1. Nothing is said of a 0. */
const some = (n: number | undefined): number | undefined => whole(n) || undefined;
const joined = (parts: readonly Said[], between: string): string => parts.filter(p => typeof p === 'string').join(between);

const digits = (n: number): string => String(n).replace(/\B(?=(\d{3})+$)/g, ',');
const many = (n: number, one: string, more = `${one}s`): string => `${digits(n)} ${n === 1 ? one : more}`;
/** 690 minutes are "11 h 30", 840 are "14 h" and 45 are "45 min". */
function hoursWords(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  const rest = minutes % 60;
  return `${digits(Math.floor(minutes / 60))} h${rest === 0 ? '' : ` ${String(rest).padStart(2, '0')}`}`;
}
const weeksWords = (weeks: number): string => `over the last ${weeks === 1 ? 'week' : `${weeks <= 12 ? countWord(weeks) : digits(weeks)} weeks`}`;
/** "between 23:00 and 00:00"; undefined for what is no hour of a day. */
const hourWords = (hour: number | undefined): Said =>
  Number.isInteger(hour) && hour! >= 0 && hour! < 24 ? `between ${timeWords(hour! * 60)} and ${timeWords(((hour! + 1) % 24) * 60)}` : undefined;

/** As much as "about" can say: the first two figures of a count, and minutes to the ten or the five. */
const aboutCount = (n: number): number => { const step = 10 ** Math.max(0, Math.floor(Math.log10(n)) - 1); return Math.round(n / step) * step; };
const aboutMinutes = (n: number): number => { const step = n >= 60 ? 10 : n >= 10 ? 5 : 1; return Math.round(n / step) * step; };
/** What some totals come to in a week. None over a single week, or when one is under 1 a week: the totals are said then. */
const perWeek = (totals: readonly number[], weeks: number): boolean => weeks > 1 && totals.every(t => t / weeks >= 1);

/** Your hours and Google's, each said by itself. */
const bothHours = (own: number | undefined, google: number | undefined, each = ''): string =>
  joined([own && `${hoursWords(own)}${each} of your own`, google && `${hoursWords(google)}${each} from Google`], ' and ');

/** What each form says, by the numbers it is given; undefined when they are not there to say it. */
const SAY: Readonly<Record<SentenceForm, (n: Numbers) => Said>> = {
  month: n => `Counts for ${MONTH_WORDS[(n['month'] ?? 0) - 1] ?? 'this month'}. Not a grade.`,
  commitment: n => {
    const did = some(n['did']), longest = some(n['longestRun']), now = some(n['runNow']);
    return did && joined([`Done on ${many(did, 'day')}.`, longest && `The longest run is ${many(longest, 'day')}.`, now && `The run now is ${many(now, 'day')}.`], ' ');
  },
  yearGrid: n => {
    const done = some(n['done']), partly = some(n['partly']), rest = some(n['rest']);
    const line = joined([done && `done on ${many(done, 'day')}`, partly && `partly on ${many(partly, 'day')}`, rest && `${many(rest, 'day')} planned off`], ', ');
    return line && `${line[0]!.toUpperCase()}${line.slice(1)}.`;
  },
  commitmentMonth: n => {
    const commitments = some(n['commitments']), days = some(n['days']);
    return commitments && days && `${many(commitments, 'commitment')} over ${many(days, 'day')}.`;
  },
  byWeekday: n => {
    const weekday = WEEKDAY_WORDS[n['weekday'] ?? -1], done = some(n['done']), asked = some(n['asked']);
    return weekday && done && `Done most often on ${weekday}: ${many(done, 'time')}${asked && asked >= done ? `, asked ${many(asked, 'time')}` : ''}.`;
  },
  whenTicked: n => { const hour = hourWords(n['hour']); return hour && `Ticked most often ${hour}.`; },
  wakeLights: n => {
    const last = whole(n['middle']), longer = whole(n['longer']);
    return joined([last !== undefined && `The middle of the last full week is ${timeWords(last)}.`, longer !== undefined && `Your longer average is ${timeWords(longer)}.`].map(w => w || undefined), ' ');
  },
  doneAgainstPlan: n => {
    const done = some(n['done']), planned = some(n['planned']), weeks = some(n['weeks']);
    const hours = joined([done && `${hoursWords(done)} done`, planned && `${hoursWords(planned)} planned`], ' and ');
    return weeks && hours && `${hours} ${weeksWords(weeks)}.`;
  },
  byTitle: n => { const done = some(n['done']), titles = some(n['titles']); return done && `${hoursWords(done)} done${titles ? `, under ${many(titles, 'title')}` : ''}.`; },
  together: n => {
    const withDays = some(n['withDays']), withoutDays = some(n['withoutDays']);
    return withDays && withoutDays && `These two tend to go together: ${many(withDays, 'day')} with, ${many(withoutDays, 'day')} without. A pattern, not proof.`;
  },
  months: n => { const days = some(n['days']); return days && `Something in Focus was done on ${many(days, 'day')}.`; },

  writingWeeks: n => {
    const added = some(n['words']), weeks = some(n['weeks']);
    if (!added || !weeks) return undefined;
    return perWeek([added], weeks) ? `About ${many(aboutCount(added / weeks), 'word')} a week ${weeksWords(weeks)}.` : `${many(added, 'word')} added ${weeksWords(weeks)}.`;
  },
  timeAtPage: n => {
    const minutes = some(n['minutes']), weeks = some(n['weeks']);
    if (!minutes || !weeks) return undefined;
    return perWeek([minutes], weeks) ? `About ${hoursWords(aboutMinutes(minutes / weeks))} a week at the page ${weeksWords(weeks)}.` : `${hoursWords(minutes)} at the page ${weeksWords(weeks)}.`;
  },
  wordsByDay: n => { const added = some(n['words']), days = some(n['days']); return added && days && `${many(added, 'word')} added on ${many(days, 'day')}.`; },
  writingYear: n => { const days = some(n['days']); return days && `Writing on ${many(days, 'day')}.`; },
  whenIWrite: n => { const hour = hourWords(n['hour']); return hour && `You begin most often ${hour}.`; },
  booksKinds: n => {
    const entries = some(n['entries']), books = some(n['books']), long = some(n['words']);
    return entries && `${many(entries, 'entry', 'entries')}${books ? ` in ${many(books, 'book')}` : ''}${long ? `, ${many(long, 'word')} long${entries > 1 ? ' together' : ''}` : ''}.`;
  },
  tags: n => {
    const tags = some(n['tags']), entries = some(n['entries']);
    if (!tags || !entries) return undefined;
    return tags === 1 ? `1 tag, on ${many(entries, 'entry', 'entries')}.` : `${many(tags, 'tag')}. The most used is on ${many(entries, 'entry', 'entries')}.`;
  },
  devices: n => {
    const sittings = some(n['sittings']), devices = some(n['devices']);
    return sittings && `${many(sittings, 'sitting')}${devices ? ` on ${many(devices, 'kind')} of device` : ''}.`;
  },
  // the days that have writing and nothing about the others; `now` is there only while its flag is on
  writingDays: n => {
    const total = some(n['total']), longest = some(n['longest']), now = some(n['now']);
    return total && joined([`Writing on ${many(total, 'day')}.`, longest && `The longest run is ${many(longest, 'day')}.`, now && `The run now is ${many(now, 'day')}.`], ' ');
  },
  longestEntries: n => { const long = some(n['words']); return long && `The longest is ${many(long, 'word')} long.`; },

  // a weekly figure of Google's only when every day has its count: a day that wasn't counted is no 0
  hoursBooked: n => {
    const own = some(n['own']), google = some(n['google']), weeks = some(n['weeks']), missing = some(n['notRecorded']);
    if ((!own && !google) || !weeks) return undefined;
    const totals = [own, google].filter(t => t !== undefined);
    const each = perWeek(totals, weeks) && !(google && missing);
    const about = (t: number | undefined) => t && aboutMinutes(t / weeks);
    const hours = each ? `About ${bothHours(about(own), about(google), ' a week')}` : bothHours(own, google);
    return `${hours} ${weeksWords(weeks)}, up to the day before yesterday.${google && missing ? ` Google’s part is not recorded on ${many(missing, 'day')}.` : ''}`;
  },
  weekdayHours: n => {
    const weekday = WEEKDAY_WORDS[n['weekday'] ?? -1], hours = bothHours(some(n['own']), some(n['google']));
    return weekday && hours && `On ${weekday} the middle value is ${hours}.`;
  },
  // "of" only when both counts are whole: a day whose events nobody counted leaves the second one short
  eventsWithNote: n => {
    const noted = some(n['withNote']), events = some(n['events']), missing = some(n['notCounted']);
    if (!noted) return events && `${missing ? 'At least ' : ''}${many(events, 'event')} on the calendar.`;
    const have = (count: number) => (count === 1 ? 'has a note' : 'have a note');
    return events && events >= noted && !missing ? `${digits(noted)} of ${many(events, 'event')} ${have(events)}.` : `${many(noted, 'event')} ${have(noted)}.`;
  },
};

/**
 * The line under a chart, in counts and nothing else: no share, no comparison with a day, no blame. It is
 * given the numbers its chart shows, by name; `weeks` is how many weeks they were counted over. With
 * nothing to say it says that counts will come, and never that there was none.
 */
export function sentence(form: SentenceForm, numbers: Numbers): string {
  return SAY[form](numbers) || WAITING;
}
