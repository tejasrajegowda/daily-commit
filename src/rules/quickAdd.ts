// Quick add: one row out of one typed line, such as "Office Thursday 11" or "Study 4-6".
//
// It reads English only, with no library: a weekday, "today" or "tomorrow"; a time ("11:30", "4pm",
// "at 11"); a range ("4-6", "from 16:00 to 18:00"); and a deadline ("by 18:00"). Three promises:
//   - Nothing is guessed silently. Whatever could be meant otherwise is said in `unsure`.
//   - No word is lost. What isn't read stays in the title, exactly as typed.
//   - It never makes two rows. A second time or day stays in the title and is named.
// A number is a time only where the line makes that plain: "Buy 3 apples tomorrow" has a day and no time.
//
// Pure: no storage, no screen, no clock (the caller says which day is today).
import type { ClockMinute, DayMinute, LocalDate } from './types.ts';
import { clockOfDay, toDayMinute } from './clock.ts';
import { addDays, weekdayOf } from './dates.ts';
import { rowProblem, timeWords, type RowKind } from './timetable.ts';

export interface Sentence {
  /** what is left when the day and the time are taken out */
  readonly title: string;
  readonly date?: LocalDate;
  readonly kind?: RowKind;
  /** absent for a deadline: when to be nudged is the sheet's to offer */
  readonly start?: DayMinute;
  readonly end?: DayMinute;
  /** the pieces that were read, as typed */
  readonly understood: readonly string[];
  /** plain sentences about what could be meant otherwise, or was left alone */
  readonly unsure: readonly string[];
}

const WEEKDAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
const SHORT: Readonly<Record<string, number>> = { mon: 0, tue: 1, tues: 1, wed: 2, thu: 3, thur: 3, thurs: 3, fri: 4, sat: 5, sun: 6 };
/** Short names that are words of their own far more often than days. */
const WORDS_TOO = new Set(['sat', 'sun']);
const MONTH = /^(jan(uary)?|feb(ruary)?|mar(ch)?|apr(il)?|may|june?|july?|aug(ust)?|sept?(ember)?|oct(ober)?|nov(ember)?|dec(ember)?)$/;
const TO = new Set(['-', '–', '—', 'to', 'until', 'till']);
/** What may follow a bare number for it still to be a time: "Thursday 11 with Sam", not "11 people". */
const GOES_ON = new Set(['with', 'and', 'then', 'in', 'near', '-', '–', '—', '&', '+']);
/** Words that make a time or a day a bound, and not the time or the day meant. */
const BOUNDS = new Set(['until', 'till', 'before', 'after']);
const WEEKS = /^(weeks?|fortnights?|months?)$/, LENGTHS = /^(days?|weeks?|fortnights?|months?)$/;
/** What may stand between a day and the weeks that move it: "in two", "next", or a time. */
const BETWEEN = /^(in|on|at|to|next|last|the|a|an|of|few|couple|one|two|three|four|five|six|am|pm|\d[\d:.apm–—-]*|[–—-])$/;
const DAY = 1440, HALF = 720;

interface Token { readonly raw: string; /** lower case, without the punctuation around it; empty inside quotes */ readonly word: string }
interface Time {
  readonly hour: number; readonly minute: number;
  readonly half?: 'am' | 'pm';
  /** written with minutes or am/pm: a time wherever it stands */
  readonly plain: boolean;
  /** a leading zero says the 24-hour clock */
  readonly zero: boolean;
  readonly colon: boolean;
}
interface Found { from: number; readonly to: number; readonly start: Time; readonly end?: Time; readonly dashed: boolean; readonly said: string; by: boolean; day?: Day; open: boolean }
interface Day { readonly from: number; readonly to: number; readonly date: LocalDate; readonly short: boolean; readonly weekday: boolean; readonly said: string }

function tokensOf(text: string): Token[] {
  const quoted = [...text.matchAll(/"[^"]*"|“[^”]*”/g)].map(m => [m.index, m.index + m[0].length] as const);
  return [...text.matchAll(/\S+/g)].map(m => {
    const from = m.index, to = from + m[0].length;
    const inQuotes = quoted.some(([a, b]) => a < to && from < b);
    return { raw: m[0], word: inQuotes ? '' : m[0].toLowerCase().replace(/^\(+|[,;:.!?)]+$/g, '') };
  });
}

const TIME = /^(\d{1,2})(?::(\d{2}))?(?:([ap])\.?m)?$/;
const HALF_WORD = /^([ap])\.?m$/;

function timeOf(word: string, after?: string): Time | undefined {
  const m = TIME.exec(word);
  if (!m) return undefined;
  const letter = m[3] ?? (after === undefined ? undefined : HALF_WORD.exec(after)?.[1]);
  const half = letter === undefined ? undefined : letter === 'a' ? 'am' as const : 'pm' as const;
  const hour = Number(m[1]), minute = Number(m[2] ?? 0);
  if (minute > 59 || (half ? hour < 1 || hour > 12 : hour > 23)) return undefined;
  return { hour, minute, ...(half && { half }), plain: half !== undefined || m[2] !== undefined, zero: m[1]!.length === 2 && m[1]!.startsWith('0'), colon: m[2] !== undefined };
}

/** Written so that morning or afternoon is open: "4", "11", "4:30". */
const loose = (t: Time): boolean => !t.half && !t.zero && t.hour >= 1 && t.hour <= (t.colon ? 9 : 11);

/** The clock time as written; one that is open is afternoon from 1 to 6 and morning from 7 to 11. */
function clockTime(t: Time): ClockMinute {
  const hour = t.half ? (t.hour % 12) + (t.half === 'pm' ? 12 : 0) : loose(t) && t.hour <= 6 ? t.hour + 12 : t.hour;
  return hour * 60 + t.minute;
}

/** "10:30-11pm": am or pm at the end is meant for the start too, unless a leading zero says the 24-hour clock. */
const carried = (a: Time, b: Time): boolean => b.half !== undefined && !a.half && !a.zero && a.hour >= 1 && a.hour <= 12;

/** A range's two minutes. An open end is the first that comes after the start; an open start before "6pm" is the last before it. */
function rangeOf(a: Time, b: Time, boundary: ClockMinute): readonly [DayMinute, DayMinute] | undefined {
  const twelve = (t: Time) => (t.hour % 12) * 60 + t.minute;
  const evening = (m: ClockMinute): DayMinute => toDayMinute(m, 'evening', boundary);
  const before = carried(a, b) ? [2, 1, 0].map(n => twelve(a) + n * HALF).find(m => m >= boundary && m < evening(clockTime(b))) ?? evening(twelve(a) + HALF) : undefined;
  const start = before ?? evening(clockTime(a));
  const open = !b.half && !b.zero && b.hour >= 1 && b.hour <= 12 && !(a.colon && b.colon && a.hour > 12);
  // "22:00-1:30": beside a 24-hour start, an end as it is written may be after midnight
  const ends = open ? [0, 1, 2, 3].map(n => twelve(b) + n * HALF)
    : [clockTime(b), ...(b.half ? [] : [b.hour * 60 + b.minute + DAY]), clockTime(b) + DAY].sort((x, y) => x - y);
  const end = ends.find(m => m > start);
  return end === undefined || rowProblem({ kind: 'stretch', start, end }, boundary) ? undefined : [start, end];
}

/** Every time and range in the line, in order. `taken`: words that belong to a date. */
function timesIn(tokens: readonly Token[], taken: ReadonlySet<number>): Found[] {
  const at = (i: number): { readonly t: Time; readonly to: number } | undefined => {
    if (taken.has(i)) return undefined;
    const word = tokens[i]?.word ?? '', next = tokens[i + 1]?.word;
    const t = timeOf(word, next);
    return t && { t, to: t.half && !/m$/.test(word) ? i + 1 : i };
  };
  const out: Found[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const sides = taken.has(i) ? [] : tokens[i]!.word.split(/[-–—]/);
    let found: Omit<Found, 'said' | 'by' | 'open'> | undefined;
    if (sides.length === 2) {
      const start = timeOf(sides[0]!), end = timeOf(sides[1]!, tokens[i + 1]?.word);
      if (start && end) found = { from: i, to: end.half && !/m$/.test(sides[1]!) ? i + 1 : i, start, end, dashed: true };
    } else {
      const first = at(i);
      const second = first && TO.has(tokens[first.to + 1]?.word ?? '') ? at(first.to + 2) : undefined;
      if (first) found = second ? { from: i, to: second.to, start: first.t, end: second.t, dashed: false } : { from: i, to: first.to, start: first.t, dashed: false };
    }
    if (!found) continue;
    const said = saidOf(tokens, found.from, found.to);
    const before = tokens[i - 1]?.word;
    const lead = before === 'at' || before === '@' || before === 'from' || (before === 'by' && !found.end);
    out.push({ ...found, from: lead ? i - 1 : i, said, by: lead && before === 'by', open: before === 'at' || before === '@' });
    i = found.to;
  }
  return out;
}

const saidOf = (tokens: readonly Token[], from: number, to: number): string => tokens.slice(from, to + 1).map(t => t.word).join(' ');
/** As it was typed, without the punctuation after it. */
const typed = (tokens: readonly Token[], from: number, to: number): string => tokens.slice(from, to + 1).map(t => t.raw).join(' ').replace(/^\(+|[,;:.!?)]+$/g, '');

/** Reads a day and a time out of one line. `today` is the app day it is typed on. */
export function readSentence(text: string, today: LocalDate, boundary: ClockMinute): Sentence {
  const whole = /^\s*(?:"([^"]*)"|“([^”]*)”)\s*$/.exec(text);
  if (whole) return { title: (whole[1] ?? whole[2] ?? '').trim(), understood: [], unsure: [] };

  const tokens = tokensOf(text);
  const last = tokens.length - 1;
  const word = (i: number): string => tokens[i]?.word ?? '';
  const unsure: string[] = [];

  // Dates ("11 January", "Thursday 11th") are not read, and a weekday beside one is part of it.
  const isWeekday = (i: number) => WEEKDAYS.includes(word(i)) || Object.hasOwn(SHORT, word(i));
  const isNumber = (i: number) => /^\d{1,2}(st|nd|rd|th)?$/.test(word(i));
  const taken = new Set<number>();
  for (let i = 0; i <= last; i += 1) {
    if (taken.has(i)) continue;
    const withMonth = (isNumber(i) && MONTH.test(word(i + 1))) || (MONTH.test(word(i)) && isNumber(i + 1));
    const alone = /^(\d{1,2}(st|nd|rd|th)|\d{1,2}[/.]\d{1,2}([/.]\d{2,4})?)$/.test(word(i)) && (isWeekday(i - 1) || isWeekday(i + 1));
    if (!withMonth && !alone) continue;
    const to = withMonth ? i + 1 : i;
    unsure.push(`“${typed(tokens, i, to)}” is not read as a date; pick the day`);
    taken.add(i).add(to);
  }
  const dated = taken.size > 0;

  /** The words around a day that make it another one ("Thursday next week", "a week from Friday", "until Friday"), as a piece of the line. */
  const movedBy = (i: number): readonly [from: number, to: number] | undefined => {
    const wider = (from: number): number => { let k = from; while (BETWEEN.test(word(k - 1))) k -= 1; return k; };
    const weeks = (step: 1 | -1): number | undefined => {
      let k = i + step;
      while (BETWEEN.test(word(k))) k += step;
      return WEEKS.test(word(k)) && word(k - 1) !== 'this' ? k : undefined;
    };
    if (word(i + 1) === 'after' && word(i + 2) === 'next') return [i, i + 2];
    const lead = word(i - 1) === 'on' ? i - 2 : i - 1;
    if (LENGTHS.test(word(lead - 1)) && (BOUNDS.has(word(lead)) || word(lead) === 'from')) return [wider(lead - 1), i];
    if (BOUNDS.has(word(lead))) return [lead, i];
    const after = weeks(1), before = weeks(-1);
    return after !== undefined ? [i, after] : before !== undefined ? [wider(before), i] : undefined;
  };

  // Days.
  const days: Day[] = [];
  for (let i = 0; i <= last; i += 1) {
    const w = word(i), full = WEEKDAYS.indexOf(w), short = Object.hasOwn(SHORT, w);
    const near = w === 'today' ? 0 : w === 'tomorrow' ? 1 : undefined;
    if (near === undefined && full === -1 && !short) continue;
    if (near === undefined && dated) continue;
    const moved = movedBy(i);
    if (moved) {
      unsure.push(`“${typed(tokens, ...moved)}” is not read; pick the day`);
      continue;
    }
    const before = word(i - 1);
    if (near === undefined && ['next', 'last', 'every', 'each'].includes(before)) {
      const piece = typed(tokens, i - 1, i);
      unsure.push(before === 'every' || before === 'each' ? `“${piece}” is not read: this makes one row, on one day` : `“${piece}” is not read; pick the day`);
      continue;
    }
    const lead = before === 'on' || (before === 'this' && near === undefined);
    const ahead = near ?? ((full === -1 ? SHORT[w]! : full) - weekdayOf(today) + 7) % 7;
    days.push({ from: lead ? i - 1 : i, to: i, date: addDays(today, ahead), short, weekday: near === undefined, said: typed(tokens, i, i) });
  }

  // Times. "by Thursday 18:00" is one piece: the day belongs to the deadline.
  const times = timesIn(tokens, taken);
  const lost = new Set<Day>();
  const needsTime = (d: Day) => { lost.add(d); unsure.push(`“${typed(tokens, d.from - 1, d.to)}” needs a time, as in “by ${d.said} 18:00”`); };
  for (const d of days) {
    if (word(d.from - 1) !== 'by') continue;
    const t = times.find(x => x.from === d.to + 1 && !x.end && !x.by);
    if (t) { t.from = d.from - 1; t.by = true; t.day = d; }
    else if (!d.short) needsTime(d);
  }
  const beside = (t: Found, d: Day) => t.from === d.to + 1 || d.from === t.to + 1;
  /** Whether a bare number (or two) is a time where it stands. */
  const stands = (t: Found): boolean => {
    if (t.start.plain || t.end?.plain || t.open) return true;
    const next = t.to + 1;
    const goesOn = next > last || GOES_ON.has(word(next)) || days.some(d => d.from === next);
    const led = t.by || word(t.from) === 'from';
    if (t.end && (t.to === last || (t.dashed && t.from === 0))) return true;
    if (led) return goesOn;
    return days.some(d => !lost.has(d) && beside(t, d) && (d.short ? d.to + 1 === t.from && t.to === last : goesOn));
  };

  /** Where the words begin that only bound a time ("until 18:00", "before Thursday 18:00"); undefined when it is the time meant. */
  const boundOf = (t: Found): number | undefined => {
    let k = t.from - 1;
    if (isWeekday(k) || word(k) === 'today' || word(k) === 'tomorrow') {
      k -= word(k - 1) === 'on' ? 2 : 1;
      if (LENGTHS.test(word(k - 1))) return undefined;                       // "the day after tomorrow at 4pm": a day, and then its time
    }
    return !t.end && BOUNDS.has(word(k)) ? k : undefined;
  };

  let time: Found | undefined, kind: RowKind | undefined, start: DayMinute | undefined, end: DayMinute | undefined;
  for (const t of times) {
    if (!stands(t)) {
      if (t.to === last && !t.end) unsure.push(`“${t.said}” may be a time; write “at ${t.said}” if it is`);
      continue;
    }
    const bound = boundOf(t);
    if (bound !== undefined) { unsure.push(`“${typed(tokens, bound, t.to)}” is not read as a start; set the time`); continue; }
    if (time) { unsure.push(`“${t.said}” is a second time; it stays in the title`); continue; }
    if (t.end) {
      const range = rangeOf(t.start, t.end, boundary);
      if (!range) { unsure.push(`“${t.said}” does not fit in one day; it stays in the title`); continue; }
      [start, end] = range;
      kind = 'stretch';
      if (loose(t.start) || loose(t.end) || carried(t.start, t.end)) unsure.push(`“${t.said}” is read as ${timeWords(start)}–${timeWords(end)}`);
    } else {
      end = toDayMinute(clockTime(t.start), 'evening', boundary);
      kind = t.by ? 'by' : 'moment';
      start = t.by ? undefined : end;
      if (loose(t.start)) unsure.push(`“${t.said}” is read as ${timeWords(end)}, in the ${clockOfDay(end) < HALF ? 'morning' : 'afternoon'}`);
    }
    if ((start ?? end) >= DAY) unsure.push(`${timeWords(start ?? end)} is after midnight, at the end of that day`);
    time = t;
  }

  // The day: the one in the deadline, or else the first that is plain where it stands.
  let day = time?.day;
  for (const d of days) {
    if (d === day || lost.has(d)) continue;
    if (d.short && !(time && beside(time, d))) {
      if (!WORDS_TOO.has(word(d.to))) unsure.push(`“${d.said}” may be a day; write it out if it is`);
      continue;
    }
    if (times.some(t => t.day === d)) { needsTime(d); continue; }
    if (day) unsure.push(`“${d.said}” is a second day; it stays in the title`);
    else day = d;
  }
  if (day?.weekday && day.date === today) unsure.push(`“${day.said}” is read as today`);

  const read = [time, time?.day ? undefined : day].filter(p => p !== undefined).sort((a, b) => a.from - b.from);
  const left = tokens.filter((_, i) => !read.some(p => i >= p.from && i <= p.to));
  return {
    title: left.map(t => t.raw).join(' ').replace(/[,;]+$/, ''),
    ...(day && { date: day.date }), ...(kind && { kind }), ...(start !== undefined && { start }), ...(end !== undefined && { end }),
    understood: read.map(p => tokens.slice(p.from, p.to + 1).map(t => t.raw).join(' ')), unsure,
  };
}
