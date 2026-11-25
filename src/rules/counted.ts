import type { HabitPeriod, LocalDate, ScheduleEntry } from './types.ts';
import { isAsked } from './state.ts';
import { REST_DAYS_A_MONTH } from './rest.ts';

// Counted days (D-30, D-40 rev3): at most two days a month use the month's two, whether a day holds a rest day
// marked in advance or a one-habit plan made in advance. Which days count is worked out, never written: the marks
// and take-backs are replayed in the order they were made, by (clock, device), and each is judged by the same rule
// a mark is judged by when it is saved on one device:
// - a mark counts if its day already counts, or its month still has one of the two;
// - a day counts while it holds a mark that counted;
// - when a day comes to count, every plan made for it in advance counts too (review 1);
// - a take-back removes its mark, and frees the day once nothing counted is left on it;
// - a freed slot never promotes a day already saved without one: only a new mark on that day can.
// On one device that is exactly what was stored when each mark was saved, so nothing on screen moves. Across
// devices it gives "the two marked first", whatever order the lines arrive in.
// A plan's day counts only while its habit is asked that day (review 2), so a habit's plan days are replayed too.

/** One thing a write did that the count depends on. */
export type CountEvent =
  /** a habit's plan days as they became: the periods and the schedule, whichever the write changed */
  | { readonly kind: 'habit'; readonly habitId: string; readonly periods?: readonly HabitPeriod[]; readonly schedule?: readonly ScheduleEntry[] }
  /** a one-habit plan saved for a day: made before the day began (`inAdvance`) or not */
  | { readonly kind: 'plan'; readonly habitId: string; readonly date: LocalDate; readonly inAdvance: boolean }
  /** a plan gone: taken back, cleared, or replaced by a value */
  | { readonly kind: 'unplan'; readonly habitId: string; readonly date: LocalDate }
  /** the write carried a plan already saved into its day's count: the day rule ran in that write */
  | { readonly kind: 'carried'; readonly habitId: string; readonly date: LocalDate }
  /** a whole rest day marked in advance */
  | { readonly kind: 'rest'; readonly date: LocalDate }
  /** a rest day taken back */
  | { readonly kind: 'unrest'; readonly date: LocalDate }
  /** a plan stored before the change log began: taken as it was stored, since no one saw it being decided */
  | { readonly kind: 'kept-plan'; readonly habitId: string; readonly date: LocalDate; readonly inAdvance: boolean; readonly keepsRun: boolean }
  /** a rest day marked in advance and stored before the change log began: it counted when it was saved */
  | { readonly kind: 'kept-rest'; readonly date: LocalDate };

/** One write's events, with its place in the order: its clock reading [t, c] and the device that made it. */
export interface CountWrite {
  readonly at: readonly [number, number];
  readonly device: string;
  readonly events: readonly CountEvent[];
}

/** What the replay ends with. */
export interface MarkState {
  /** every plan it holds (`<habit id>|<date>`), and whether it keeps its habit's run */
  readonly plans: ReadonlyMap<string, boolean>;
  /** every rest day marked in advance it holds, and whether it counts */
  readonly rests: ReadonlyMap<LocalDate, boolean>;
  /** whether a habit is asked on a day, as the replay last knew its plan days */
  readonly asked: (habitId: string, date: LocalDate) => boolean;
}

interface Plan {
  readonly habitId: string;
  readonly date: LocalDate;
  readonly inAdvance: boolean;
  keeps: boolean;
}

/** The order writes are replayed in: by clock, then device, so every device replays the same order. */
export function compareWrites(a: CountWrite, b: CountWrite): number {
  return a.at[0] - b.at[0] || a.at[1] - b.at[1] || (a.device < b.device ? -1 : a.device > b.device ? 1 : 0);
}

const STARTS: ReadonlySet<CountEvent['kind']> = new Set(['plan', 'rest']);

/** Replays the writes in order (any order given) and returns every plan and rest day it holds, judged. */
export function replayMarks(writes: readonly CountWrite[], perMonth: number = REST_DAYS_A_MONTH): MarkState {
  const habits = new Map<string, { periods: readonly HabitPeriod[]; schedule: readonly ScheduleEntry[] }>();
  const plans = new Map<string, Plan>();
  const rests = new Map<LocalDate, boolean>();
  const asked = (habitId: string, date: LocalDate): boolean => {
    const h = habits.get(habitId);
    return h !== undefined && isAsked(h, date);
  };
  /** the days a counted mark holds, leaving out the plans in `without` */
  const used = (without: ReadonlySet<string>): Set<LocalDate> => {
    const out = new Set<LocalDate>();
    for (const [date, counts] of rests) if (counts) out.add(date);
    for (const [key, p] of plans) if (p.keeps && !without.has(key) && asked(p.habitId, p.date)) out.add(p.date);
    return out;
  };

  for (const w of [...writes].sort(compareWrites)) {
    const byDate = new Map<LocalDate, CountEvent[]>();
    for (const e of w.events) {
      if (e.kind === 'habit') {
        const before = habits.get(e.habitId);
        habits.set(e.habitId, { periods: e.periods ?? before?.periods ?? [], schedule: e.schedule ?? before?.schedule ?? [] });
      } else if (e.kind === 'kept-plan') {
        plans.set(`${e.habitId}|${e.date}`, { habitId: e.habitId, date: e.date, inAdvance: e.inAdvance, keeps: e.keepsRun });
      } else if (e.kind === 'kept-rest') {
        rests.set(e.date, true);
      } else {
        byDate.set(e.date, [...(byDate.get(e.date) ?? []), e]);
      }
    }
    for (const [date, events] of [...byDate].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      const gone = new Set(events.flatMap(e => (e.kind === 'unplan' ? [`${e.habitId}|${date}`] : [])));
      const starts = events.some(e => STARTS.has(e.kind));
      // made before the day began: a rest day always is; plans in one write share it
      const ahead = events.some(e => e.kind === 'rest' || (e.kind === 'plan' && e.inAdvance));
      let counts = false;
      if (starts && ahead) {
        const taken = used(gone);
        const month = date.slice(0, 7);
        counts = taken.has(date) || [...taken].filter(d => d.slice(0, 7) === month).length < perMonth;
      }
      for (const e of events) {
        if (e.kind === 'unplan') plans.delete(`${e.habitId}|${date}`);
        else if (e.kind === 'unrest') rests.delete(date);
      }
      for (const e of events) {
        if (e.kind === 'plan' && !plans.has(`${e.habitId}|${date}`)) {
          plans.set(`${e.habitId}|${date}`, { habitId: e.habitId, date, inAdvance: e.inAdvance, keeps: e.inAdvance && counts });
        } else if (e.kind === 'rest' && !rests.has(date)) {
          rests.set(date, counts);
        }
      }
      // the day rule runs in a write that saved a mark ahead of its day, or that is seen to have carried a plan
      const dayRule = (starts && ahead) || events.some(e => e.kind === 'carried');
      if (!dayRule) continue;
      const onDay = [...plans.values()].filter(p => p.date === date);
      const dayCounts = rests.get(date) === true || onDay.some(p => p.keeps && asked(p.habitId, date));
      if (!dayCounts) continue;
      for (const p of onDay) if (p.inAdvance) p.keeps = true;
      if (rests.get(date) === false) rests.set(date, true);
    }
  }
  return {
    plans: new Map([...plans].map(([key, p]) => [key, p.keeps])),
    rests: new Map(rests),
    asked,
  };
}

/** The counted days after replaying the writes: each day holding a counted rest day or a plan that keeps its run, while its habit is asked. */
export function countedDays(writes: readonly CountWrite[], perMonth: number = REST_DAYS_A_MONTH): ReadonlySet<LocalDate> {
  const state = replayMarks(writes, perMonth);
  const out = new Set<LocalDate>();
  for (const [date, counts] of state.rests) if (counts) out.add(date);
  for (const [key, keeps] of state.plans) {
    const at = key.lastIndexOf('|');
    const date = key.slice(at + 1);
    if (keeps && state.asked(key.slice(0, at), date)) out.add(date);
  }
  return out;
}
