import { newestHead, type Register, type Version } from './register.ts';

// The two composite registers (design §5.3, F5, F6, R2-12): a habit's day and a day's rest state each merge as
// one unit, never field by field, so a merge can't make a row the write rules forbid (a day both planned "not
// today" and logged). Each version holds the whole unit as its line left it; a clear, an unplan or an unmark
// starts the next life afresh, so "marked in advance", "marked on" and "logged at" are always those of the
// winning version's own life.
//
// Heads are already decided by `base` (register.ts): a change that saw another replaced it, whatever kinds
// they are. Only among concurrent heads does a set rule choose, and it looks at the set, never at pairs, so
// every device holding the same versions shows the same unit.

/** The members of a habit's day, as the observations table names them. */
// `keeps_run` is not a member (review R1 M3): it is bookkeeping, the saving device's judgement, never read by the
// count; as a member, a carry (`keeps_run` → true) would be a whole "planned" version able to bring back a plan
// another device took back (F11). It merges as its own field.
export const HABIT_DAY_FIELDS = ['value', 'planned', 'in_advance', 'marked_on', 'logged_at', 'kind'] as const;
/** The members of a day's rest state, as the days table names them. */
export const REST_STATE_FIELDS = ['rest_day', 'rest_in_advance', 'rest_marked_on'] as const;

/** A habit's day as one unit. A clear (of a log) or an unplan is a version with `alive` false. */
export interface HabitDayState {
  readonly value?: number | string;
  readonly planned?: string;
  readonly in_advance?: boolean;
  readonly marked_on?: string;
  readonly logged_at?: number;
  readonly kind?: string;
  readonly alive: boolean;
  /** on a version that is not alive: whether it took back a recorded value (`log`) or a plan (`plan`) */
  readonly cleared?: 'log' | 'plan';
}

/** A day's rest state as one unit; "marked in advance" and "marked on" only while it is a rest day. */
export interface RestState {
  readonly rest_day: boolean;
  readonly rest_in_advance?: boolean;
  readonly rest_marked_on?: string;
}

/** A version holding a recorded value. */
const holdsValue = (v: HabitDayState): boolean => v.alive && v.value !== undefined;

/** A log head: a recorded value, or a clear that took one back. */
const isLogHead = (v: HabitDayState): boolean => v.alive ? v.value !== undefined : v.cleared === 'log';

/**
 * A habit's day, from its register. Among the heads (all concurrent: none saw another):
 * - if any holds a recorded value, the newest log head wins: a value beats a plan or an unplan made without
 *   seeing it (B-2), and between values, and clears of a value, the newest wins;
 * - otherwise the newest head wins.
 * A winner that is not alive shows as `{ alive: false }` and nothing more; a winner holding both a value and a
 * plan (no local write makes one) shows the value only, since a value and a plan are never both set (B-2).
 * An empty register is nothing there: `{ alive: false }`. `members` are the unit's fields: a habit's day's by default;
 * another composite with the same set rule passes its own (0.3.0 ask A5).
 */
export function resolveHabitDay(reg: Register<HabitDayState>, members: readonly string[] = HABIT_DAY_FIELDS): HabitDayState {
  const heads = reg.heads;                                     // sorted by (at, device): the last is the newest
  const pool: readonly Version<HabitDayState>[] = heads.some(h => holdsValue(h.value)) ? heads.filter(h => isLogHead(h.value)) : heads;
  const win = pool[pool.length - 1]?.value;
  if (win === undefined || !win.alive) return { alive: false };
  const out: Record<string, unknown> = {};
  const unit = win as unknown as Readonly<Record<string, unknown>>;
  for (const f of members) if (unit[f] !== undefined) out[f] = unit[f];
  if (out.value !== undefined) delete out.planned;
  return { ...out, alive: true } as HabitDayState;
}

/**
 * A day's rest state, from its register: the newest head wins. While the day is not a rest day it carries no
 * "marked in advance" or "marked on" (unmarking clears both, so a later mark starts a new life). An empty
 * register is an ordinary day.
 */
export function resolveRestState(reg: Register<RestState>): RestState {
  const win = newestHead(reg)?.value;
  if (win?.rest_day !== true) return { rest_day: false };
  return {
    rest_day: true,
    ...(win.rest_in_advance !== undefined && { rest_in_advance: win.rest_in_advance }),
    ...(win.rest_marked_on !== undefined && { rest_marked_on: win.rest_marked_on }),
  };
}
