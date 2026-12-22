// The ring schedule: what the coming days hand to the phone. Reminders and heads-ups of the day's rows
// (with the reminders in the owner's own words bundled in), alarms, and the one silent line that says
// what is next.
//
// Calm by rule: everything due in one minute is one notice; nothing arrives between lights-out and
// waking but an alarm; nothing repeats, asks a question or counts; a private row never gives its title;
// a row already done says nothing more.
//
// Pure: no storage, no screen, no clock (the caller says what day and minute it is).
import type { ClockMinute, DayMinute, LocalDate } from './types.ts';
import { isQuiet, type CueSettings, type Notice } from './cues.ts';
import { DEFAULT_BOUNDARY, toDayMinute } from './clock.ts';
import { fromUtcMs, toUtcMs } from './dates.ts';
import { nextWords, type Done } from './dayPage.ts';
import { timeWords, type PlanRow } from './timetable.ts';

/** notice: a notification · alarm: it rings until stopped · next: the silent line is swapped for this one (empty = taken away) */
export type RingKind = 'notice' | 'alarm' | 'next';

export interface Ring {
  readonly kind: RingKind;
  /** the calendar date and clock minute it comes at, in the home time zone */
  readonly date: LocalDate;
  readonly at: ClockMinute;
  readonly text: string;
  /** the row a tap opens */
  readonly row?: string;
}

export interface RingSettings {
  /** this device gives reminders */
  readonly remindersHere: boolean;
  /** this device is the one that rings alarms */
  readonly ringsAlarms: boolean;
  /** the silent "Next" line is on */
  readonly nextLine: boolean;
  readonly paused: boolean;
  /** how many the phone may be handed at most */
  readonly max: number;
  /** the waking rows, by ref: an alarm shared with another row is theirs */
  readonly waking: ReadonlySet<string>;
}

const DAY = 1440, DAY_MS = 86_400_000;
/** This many swaps of the next-up line are always handed over, however many notices there are. */
const NEXT_KEPT = 2;

/** Minutes since 1970 on the wall clock, so that a day's 00:30 and the date after it are one line. */
const wall = (date: LocalDate, minute: DayMinute): number => Math.round(toUtcMs(date) / DAY_MS) * DAY + minute;
const clockOf = (at: number): ClockMinute => at % DAY;
const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** One thing said in a notice. `bare`: it is a sentence on its own and needs no time in front. */
interface Part { readonly text: string; readonly bare: boolean; readonly row?: PlanRow }

const isBare = (row: PlanRow): boolean => row.private || row.title === undefined;

/** What a row says at a minute: its name at its start, and its name and time before that. */
function partOf(row: PlanRow, early: boolean): Part {
  const bare = isBare(row), name = bare ? 'something' : row.title!;
  const text = row.kind === 'by' ? `${name} by ${timeWords(row.end)}` : bare || early ? `${name} at ${timeWords(row.start)}` : name;
  return { text, bare, row };
}

const inPlan = (a: PlanRow, b: PlanRow): number => byText(a.date, b.date) || a.start - b.start || byText(a.ref, b.ref);

/** The words of one notice. The rows come first, in order of time, after the minute it comes at. */
function noticeText(at: number, parts: readonly Part[]): string {
  const texts = [...new Set(parts.map(p => p.text))];
  const rows = parts.some(p => p.row !== undefined);
  if (texts.length === 1 && parts[0]!.bare) return rows ? texts[0]![0]!.toUpperCase() + texts[0]!.slice(1) : texts[0]!;
  return rows ? [timeWords(clockOf(at)), ...texts].join(' · ') : texts.join(' · ');
}

/**
 * Everything to hand to the phone, in order, from the plans of the days given (today's app day and those
 * after it). `cueNotices` are the reminders in the owner's own words, as cues.ts gives them. `done` holds
 * the rows already done, by ref. At most `max`: first the alarms, then the next two swaps of the line,
 * then the nearest notices, then the other swaps.
 */
export function ringSchedule(
  plans: ReadonlyMap<LocalDate, readonly PlanRow[]>, done: ReadonlyMap<string, Done>, cueNotices: readonly Notice[],
  cue: CueSettings, s: RingSettings, today: LocalDate, now: ClockMinute,
): Ring[] {
  const present = wall(today, toDayMinute(now, 'evening', cue.boundary ?? DEFAULT_BOUNDARY));
  const speaks = s.remindersHere && !s.paused;
  const notices = new Map<number, Part[]>(), alarms = new Map<number, PlanRow[]>(), nexts = new Map<number, string>();
  const add = <T>(map: Map<number, T[]>, at: number, one: T) => {
    if (at <= present) return;
    const list = map.get(at);
    if (list) list.push(one);
    else map.set(at, [one]);
  };
  const say = (at: number, part: Part) => { if (speaks && !isQuiet(clockOf(at), cue)) add(notices, at, part); };

  const all = [...plans.values()].flat().filter(r => r.origin === 'plan' && !done.has(r.ref)).sort(inPlan);
  for (const row of all) {
    const start = wall(row.date, row.start);
    const rings = row.alarm && s.ringsAlarms;
    if (rings) add(alarms, start, row);
    // where the alarm rings, it stands for the notice at the same minute
    if (row.kind === 'by') { if (!rings) say(start, partOf(row, false)); continue; }
    for (const before of new Set([row.remind, row.headsUp])) {
      if (before !== undefined && !(rings && before === 0)) say(start - before, partOf(row, before > 0));
    }
  }
  for (const n of cueNotices) {
    if (!speaks) break;
    for (const text of n.texts) if (text.trim() !== '') add(notices, wall(n.date, n.at), { text, bare: true });
  }
  if (speaks && s.nextLine) {
    let up = false;                                      // whether a line is showing when a row begins
    for (const row of all) {
      const at = wall(row.date, row.start), quiet = isQuiet(clockOf(at), cue);
      if (quiet && !up) continue;
      // at night the line is only taken away, which makes no sound: it never names what has gone by
      const after = quiet ? undefined : all.find(r => r.date === row.date && r.start > row.start);
      const text = nextWords(after && { at: after.start, title: isBare(after) ? undefined : after.title });
      up = text !== '';
      if (at > present) nexts.set(at, text);
    }
  }

  const out = (kind: RingKind, at: number, text: string, row?: PlanRow) =>
    ({ at, ring: { kind, date: fromUtcMs(Math.floor(at / DAY) * DAY_MS), at: clockOf(at), text, ...(row && { row: row.ref }) } satisfies Ring });
  const inTime = (a: { at: number }, b: { at: number }) => a.at - b.at;
  const rung = [...alarms].map(([at, rows]) => {
    const [first, ...others] = [...rows].sort((a, b) => Number(s.waking.has(b.ref)) - Number(s.waking.has(a.ref)));   // else they stay in order
    const names = [first!, ...others].filter(r => !isBare(r)).map(r => r.title!);
    return out('alarm', at, [timeWords(clockOf(at)), ...new Set(names)].join(' · '), first);
  }).sort(inTime);
  const said = [...notices].map(([at, parts]) => out('notice', at, noticeText(at, parts), parts.find(p => p.row)?.row)).sort(inTime);
  const swaps = [...nexts].map(([at, text]) => out('next', at, text)).sort(inTime);
  return [...rung, ...swaps.slice(0, NEXT_KEPT), ...said, ...swaps.slice(NEXT_KEPT)]
    .slice(0, Math.max(0, s.max))
    .sort((a, b) => inTime(a, b) || byText(a.ring.kind, b.ring.kind))
    .map(r => r.ring);
}
