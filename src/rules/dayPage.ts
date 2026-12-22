// The day page: what was planned and what came of it, on one row.
//
// "Done" has one home at a time. A row tied to a commitment shows the commitment's own answer for the
// day when there is one, and otherwise the tick kept in the row. So a later change of the commitment's
// days, or of the tie, never makes a tick disappear.
//
// Nothing here adds a day up. There is no count of rows done, no fraction and no percentage, and a row
// nobody answered is only "still open": never missed.
//
// Pure: no storage, no screen, no clock (the caller says what day and minute it is).
import type { DayMinute, Habit, LocalDate, Observation, Weekday } from './types.ts';
import type { DayEntry, DaySource } from './modules.ts';
import { isSealed } from './dates.ts';
import { askedOn, isAsked, lookup, stateOf } from './state.ts';
import { dayPlan, timeWords, type BlockRow, type PlanRow, type RowDone, type ShapeVersion } from './timetable.ts';

/** What came of a row, and whose word it is: the commitment's answer, or the row's own tick. */
export interface Done {
  readonly state: 'did' | 'partly';
  readonly didStart?: DayMinute;
  readonly didEnd?: DayMinute;
  readonly from: 'habit' | 'row';
}

/** One row of the day page: a row of the plan and what came of it, together. */
export interface DayRow {
  readonly row: PlanRow;
  readonly done?: Done;
  /** it is a stretch, and it is running now */
  readonly now: boolean;
}

export interface DayView {
  /** what was planned, in order of time */
  readonly rows: readonly DayRow[];
  /** what was added afterwards as something done; it was never planned, so it stands apart */
  readonly unplanned: readonly DayRow[];
  /** from the waking row (or the first) to the end of the last, past midnight if need be; absent when nothing is planned */
  readonly span?: { readonly from: DayMinute; readonly to: DayMinute };
  /** today only: the first row still to begin that nobody has answered. No title = private, or none given */
  readonly next?: { readonly at: DayMinute; readonly title: string | undefined };
  /** today only: rows whose time has passed with nothing said. Never a commitment: those are asked in their own place */
  readonly stillOpen: readonly PlanRow[];
  readonly canEdit: boolean;
}

/** What the day page reads of the commitments: their rules and their answers, by `<habit>|<date>`. */
export interface DayInput {
  readonly habits: readonly Habit[];
  readonly index: ReadonlyMap<string, Observation>;
}

const EVERY_DAY: readonly Weekday[] = [0, 1, 2, 3, 4, 5, 6];

/** A commitment's answer as a row shows it, judged as everywhere else, whatever days it is asked on now. */
function answered(habit: Habit, obs: Observation): Done | undefined {
  const { date, value } = obs;
  const always: Habit = { ...habit, periods: [{ from: date }], schedule: [{ from: date, days: EVERY_DAY, asked: 'evening' }] };
  const state = stateOf(always, obs, date);
  if (state !== 'did' && state !== 'partly') return undefined;
  return { state, ...(habit.kind === 'time' && typeof value === 'number' && { didStart: value }), from: 'habit' };
}

/**
 * What a row shows as done. `habit` is the commitment it is tied to, if it is known here. An answer of
 * "not today" is an answer too: the row then shows nothing done, whatever older tick it keeps.
 */
export function shownDone(own: BlockRow | undefined, habit: Habit | undefined, obs: Observation | undefined): Done | undefined {
  if (habit !== undefined && obs?.value !== undefined) return answered(habit, obs);
  if (own?.done === undefined) return undefined;
  const { state, didStart, didEnd } = own.done;
  return { state, ...(didStart !== undefined && { didStart }), ...(didEnd !== undefined && { didEnd }), from: 'row' };
}

/**
 * What untying a row writes into it, so that it goes on showing what it showed: the commitment's answer
 * as the row's own tick, or no tick (`done: undefined`) when the answer was "not today". Undefined =
 * nothing to write. Tying a row writes nothing: the row then shows the commitment's answer by itself.
 */
export function untieWrite(habit: Habit | undefined, obs: Observation | undefined): { readonly done: RowDone | undefined } | undefined {
  if (habit === undefined || obs?.value === undefined) return undefined;
  const done = answered(habit, obs);
  return { done: done && { state: done.state, ...(done.didStart !== undefined && { didStart: done.didStart }) } };
}

/**
 * One day, for the page. `plan` is `dayPlan`'s answer for the day and `rows` the kept rows it was made
 * from. `now` is the minute of `today`; without it nothing is running, next or open.
 */
export function dayView(plan: readonly PlanRow[], rows: readonly BlockRow[], input: DayInput, date: LocalDate, today: LocalDate, now: DayMinute | undefined): DayView {
  const kept = new Map(rows.map(r => [r.key, r]));
  const habits = new Map(input.habits.map(h => [h.id, h]));
  const minute = date === today ? now : undefined;
  const all = plan.map(row => {
    const habit = row.habitId === undefined ? undefined : habits.get(row.habitId);
    const obs = habit && lookup(input.index, habit.id, date);
    const done = shownDone(kept.get(row.ref), habit, obs);
    return {
      // on a day the commitment isn't asked, the row is on its own
      commitment: habit !== undefined && isAsked(habit, date),
      settled: done !== undefined || obs?.value !== undefined || obs?.planned !== undefined,
      waking: habit?.kind === 'time' && askedOn(habit, date) === 'morning',
      shown: { row, ...(done && { done }), now: minute !== undefined && row.kind === 'stretch' && row.start <= minute && minute < row.end } satisfies DayRow,
    };
  });
  const planned = all.filter(r => r.shown.row.origin === 'plan');
  const first = planned.find(r => r.waking) ?? planned[0];
  const next = minute === undefined ? undefined : planned.find(r => r.shown.row.start > minute && !r.settled)?.shown.row;
  return {
    rows: planned.map(r => r.shown),
    unplanned: all.filter(r => r.shown.row.origin === 'log').map(r => r.shown),
    ...(first && { span: { from: first.shown.row.start, to: Math.max(...planned.map(r => r.shown.row.end)) } }),
    ...(next && { next: { at: next.start, title: next.private ? undefined : next.title } }),
    stillOpen: minute === undefined ? [] : planned.filter(r => r.shown.row.end <= minute && !r.settled && !r.commitment).map(r => r.shown.row),
    canEdit: !isSealed(date, today),
  };
}

/** "Next: 16:00 study"; a row with no title to show is only "Next: something at 16:00". */
export function nextWords(next: DayView['next']): string {
  if (next === undefined) return '';
  const at = timeWords(next.at);
  return next.title === undefined ? `Next: something at ${at}` : `Next: ${at} ${next.title}`;
}

// ---------- on the plug ----------

/** What the two sources below are made from. */
export interface DayModel {
  readonly versions: readonly ShapeVersion[];
  readonly rows: readonly BlockRow[];
  readonly input: DayInput;
}

const ENTRY_STATE = { did: 'done', partly: 'partly' } as const;

/**
 * The day's rows on the day page. A row tied to a commitment stands for both, so one whose commitment is
 * planned off for the day has no state, as the commitment alone has none.
 */
export function plannerDay(m: DayModel): DaySource {
  const plannedOff = (habitId: string | undefined, date: LocalDate): boolean => {
    const obs = habitId === undefined ? undefined : lookup(m.input.index, habitId, date);
    return obs?.planned !== undefined && obs.value === undefined;
  };
  return {
    module: 'calendar',
    entries: (date: LocalDate): DayEntry[] => {
      const { rows, unplanned } = dayView(dayPlan(m.versions, m.rows, date), m.rows, m.input, date, date, undefined);
      return [...rows, ...unplanned].map(({ row, done }) => ({
        module: 'calendar', kind: 'row', ref: `blocks|${row.ref}`, date, at: row.start, end: row.end,
        ...(row.title !== undefined && { title: row.title }),
        words: row.private, place: 'plan',
        ...((done || !plannedOff(row.habitId, date)) && { state: done ? ENTRY_STATE[done.state] : 'open' }),
      }));
    },
  };
}

/**
 * The commitments asked on the day that no row stands for. `nameOf` gives a commitment's name: the rules
 * work on ids. One planned off for the day (a rest day) has no state: it is neither done nor open.
 */
export function commitmentsDay(m: DayModel, nameOf: (habitId: string) => string | undefined = () => undefined): DaySource {
  return {
    module: 'commitments',
    entries: (date: LocalDate): DayEntry[] => {
      const tied = new Set(dayPlan(m.versions, m.rows, date).map(r => r.habitId));
      return m.input.habits.filter(h => isAsked(h, date) && !tied.has(h.id)).map(h => {
        const state = stateOf(h, lookup(m.input.index, h.id, date), date);
        const title = nameOf(h.id);
        return {
          module: 'commitments', kind: 'commitment', ref: `habits|${h.id}`, date,
          ...(title !== undefined && { title }),
          words: false, place: 'plan',
          ...(state !== 'planned' && { state: state === 'did' || state === 'partly' ? ENTRY_STATE[state] : 'open' }),
        };
      });
    },
  };
}
