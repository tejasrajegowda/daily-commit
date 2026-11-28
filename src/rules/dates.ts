import type { ClockMinute, LocalDate, Weekday } from './types.ts';
import { DEFAULT_BOUNDARY } from './clock.ts';

// Calendar arithmetic on 'YYYY-MM-DD' strings, done in UTC so no local timezone can shift a day.

const DAY_MS = 86_400_000;

export function toUtcMs(date: LocalDate): number {
  const [y, m, d] = date.split('-').map(Number);
  if (!y || !m || !d) throw new Error(`not a date: ${date}`);
  return Date.UTC(y, m - 1, d);
}

export function fromUtcMs(ms: number): LocalDate {
  return new Date(ms).toISOString().slice(0, 10);
}

export function addDays(date: LocalDate, n: number): LocalDate {
  return fromUtcMs(toUtcMs(date) + n * DAY_MS);
}

/** Whole days from `from` to `to` (negative if `to` is earlier). */
export function daysBetween(from: LocalDate, to: LocalDate): number {
  return Math.round((toUtcMs(to) - toUtcMs(from)) / DAY_MS);
}

/** Monday = 0 … Sunday = 6. */
export function weekdayOf(date: LocalDate): Weekday {
  return ((new Date(toUtcMs(date)).getUTCDay() + 6) % 7) as Weekday;
}

/**
 * The seal's date rule: today and yesterday stay open, and anything older is sealed for good. The
 * record refuses writes to a sealed day, and a run reads a quiet day as final only once it is sealed.
 */
export function isSealed(date: LocalDate, today: LocalDate): boolean {
  return date < addDays(today, -1);
}

/** Every date from `from` to `to`, inclusive. */
export function datesFrom(from: LocalDate, to: LocalDate): LocalDate[] {
  const out: LocalDate[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

/** The options of one kind of formatter, and the formatters made with them, by time zone. */
type Formatters = Map<string, Intl.DateTimeFormat>;
const dateAndMinute: { readonly options: Intl.DateTimeFormatOptions; readonly kept: Formatters } = {
  options: { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' },
  kept: new Map(),
};
const minuteOnly: typeof dateAndMinute = { options: { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }, kept: new Map() };

/**
 * A formatter for one time zone, made once and kept: making one is far slower than using it, and every save judges
 * its day through one. Same answers as a new one each time; a time zone that doesn't exist still throws, and is
 * never kept.
 */
function formatter(kind: typeof dateAndMinute, timeZone: string): Intl.DateTimeFormat {
  let f = kind.kept.get(timeZone);
  if (f === undefined) {
    f = new Intl.DateTimeFormat('en-CA', { ...kind.options, timeZone });
    kind.kept.set(timeZone, f);
  }
  return f;
}

/**
 * Which day an instant belongs to, in the owner's home timezone, with the day ending at
 * `boundary` (04:00 by default): something logged at 00:30 belongs to the day you were awake for.
 */
export function localDateOf(instantMs: number, timeZone: string, boundary: ClockMinute = DEFAULT_BOUNDARY): LocalDate {
  const parts = formatter(dateAndMinute, timeZone).formatToParts(new Date(instantMs));
  const get = (t: string) => parts.find(p => p.type === t)?.value ?? '';
  const date = `${get('year')}-${get('month')}-${get('day')}`;
  const minute = Number(get('hour')) * 60 + Number(get('minute'));
  return minute < boundary ? addDays(date, -1) : date;
}

/** The clock minute of an instant in the owner's home timezone. */
export function clockMinuteOf(instantMs: number, timeZone: string): ClockMinute {
  const parts = formatter(minuteOnly, timeZone).formatToParts(new Date(instantMs));
  const get = (t: string) => Number(parts.find(p => p.type === t)?.value ?? 0);
  return get('hour') * 60 + get('minute');
}
