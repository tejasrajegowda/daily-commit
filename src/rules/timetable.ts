// The timetable: what a day's plan is.
//
// A plan is worked out, never stored. It is made of
//   - the template's rows for that kind of day (weekday or weekend), from the version in force on it,
//     each overlaid with the day's own changes to it, if there are any; and
//   - the day's own rows.
//
// A template row on one day is named by its day and the template row's key, `t.<date>.<tk>`. The name is
// the same on every device, so two devices that tick one row while apart write to one row, not two.
// Its day is the day in that name, for ever.
//
// Pure: no storage, no screen, no clock.
import type { ClockMinute, DayMinute, LocalDate } from './types.ts';
import { weekdayOf } from './dates.ts';
import { clockOfDay, isDayMinute, toDayMinute } from './clock.ts';
import type { DayShape, DayShapes } from './dayLine.ts';

/** moment: one time (`end` = `start`) · stretch: from one time to another · by: a nudge at `start`, a deadline at `end` */
export type RowKind = 'moment' | 'stretch' | 'by';
/** What Google is given of a row: its title and time, "Busy" and its time, or nothing. */
export type GoogleSwitch = 'show' | 'busy' | 'hidden';

export interface TemplateRow {
  /** the row's own key within its template; it stays when the row is moved or renamed */
  readonly tk: string;
  readonly kind: RowKind;
  readonly start: DayMinute;
  readonly end: DayMinute;
  /** absent on a private row where the words can't be read */
  readonly label?: string;
  /** minutes before the start to remind; absent = none */
  readonly remind?: number;
  /** minutes before the start for a heads-up; absent = none */
  readonly headsUp?: number;
  readonly alarm?: boolean;
  readonly google?: GoogleSwitch;
  readonly counts?: boolean;
  readonly private?: boolean;
  readonly habitId?: string;
}

/** One version of the template, in force from `from` until the next one starts. */
export interface ShapeVersion {
  readonly id: string;
  readonly from: LocalDate;
  readonly weekday: readonly TemplateRow[];
  readonly weekend: readonly TemplateRow[];
  /** when its newest change was made, and by which device: it orders two versions that start on one day */
  readonly stamp: readonly [t: number, c: number, device: string];
}

/** A tick kept in the row itself, for a row that isn't tied to a habit. */
export interface RowDone {
  readonly state: 'did' | 'partly';
  /** when it was really done, if that was said */
  readonly didStart?: DayMinute;
  readonly didEnd?: DayMinute;
  /** the instant it was ticked */
  readonly loggedAt?: number;
}

/**
 * A row as it is kept: an own row of a day (it has a `localDate` and its times), or a day's changes to a
 * template row (named `t.<date>.<tk>`, holding only what was changed). `hasWords` and `deleted` are never
 * stored: the read side works them out.
 */
export interface BlockRow {
  readonly key: string;
  /** own rows only; a template row's day is the one in its key */
  readonly localDate?: LocalDate;
  /** `start`, `end` and `kind` are one unit: a move writes all three */
  readonly start?: DayMinute;
  readonly end?: DayMinute;
  readonly kind?: RowKind;
  /** absent = the template's label, or a private title this device can't read */
  readonly title?: string;
  readonly private?: boolean;
  /** null = untied for this day, where the template ties it */
  readonly habitId?: string | null;
  readonly origin?: 'plan' | 'log';
  /** a template row taken off this one day */
  readonly hidden?: boolean;
  /** null = none for this day, where the template has one */
  readonly remind?: number | null;
  readonly headsUp?: number | null;
  readonly alarm?: boolean;
  readonly google?: GoogleSwitch;
  readonly counts?: boolean;
  readonly done?: RowDone;
  /** the row holds locked words (notes, or a private title), readable here or not */
  readonly hasWords?: boolean;
  /** a template row deleted for this day together with its words; set on those only */
  readonly deleted?: boolean;
}

/** One row of a day's plan, with everything settled. */
export interface PlanRow {
  /** the kept row's key, or the one it would have */
  readonly ref: string;
  readonly fromTemplate: boolean;
  readonly tk?: string;
  readonly date: LocalDate;
  readonly kind: RowKind;
  readonly start: DayMinute;
  readonly end: DayMinute;
  /** undefined = no title to show here: private, on a device without the words; or never given one */
  readonly title: string | undefined;
  readonly private: boolean;
  readonly alarm: boolean;
  readonly remind: number | undefined;
  readonly headsUp: number | undefined;
  readonly google: GoogleSwitch;
  readonly counts: boolean;
  readonly habitId: string | undefined;
  readonly origin: 'plan' | 'log';
}

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** A minute of the day as the clock shows it: 960 is "16:00", and 1470 is "00:30". */
export function timeWords(minute: DayMinute): string {
  const m = clockOfDay(minute);
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

const prefixOf = (date: LocalDate): string => `t.${date}.`;

/** The name of a template row on one day. */
export const instanceKey = (date: LocalDate, tk: string): string => `${prefixOf(date)}${tk}`;

/** The day a kept row is on: the one in its key for a template row, else its own. */
export function dayOf(row: Pick<BlockRow, 'key' | 'localDate'>): LocalDate | undefined {
  return row.key.startsWith('t.') ? row.key.slice(2, 12) : row.localDate;
}

/** The older of two versions first; two that start on one day go by stamp. The id settles what can't tie. */
function compareVersions(a: ShapeVersion, b: ShapeVersion): number {
  return byText(a.from, b.from) || a.stamp[0] - b.stamp[0] || a.stamp[1] - b.stamp[1] || byText(a.stamp[2], b.stamp[2]) || byText(a.id, b.id);
}

/** The template in force on a day: of the versions that have started by then, the last to start. */
export function versionInForce(versions: readonly ShapeVersion[], date: LocalDate): ShapeVersion | undefined {
  let found: ShapeVersion | undefined;
  for (const v of versions) {
    if (v.from <= date && (found === undefined || compareVersions(found, v) < 0)) found = v;
  }
  return found;
}

/** A version's rows for this kind of day. */
const rowsOn = (v: ShapeVersion, date: LocalDate): readonly TemplateRow[] => (weekdayOf(date) >= 5 ? v.weekend : v.weekday);

/**
 * A template row that is not in the version in force, from the version nearest to it that has one: the
 * last before it, or else the first after it. Versions are never removed, so one is there once it has arrived.
 */
function leftRow(versions: readonly ShapeVersion[], date: LocalDate, tk: string): TemplateRow | undefined {
  const ordered = [...versions].sort(compareVersions);
  const started = ordered.filter(v => v.from <= date).reverse();
  for (const v of [...started, ...ordered.filter(v => v.from > date)]) {
    const row = rowsOn(v, date).find(r => r.tk === tk);
    if (row) return row;
  }
  return undefined;
}

type When = { readonly start: DayMinute; readonly end: DayMinute; readonly kind: RowKind };

/** The row's own time, if it holds one. Half a time is none. */
function whenOf(row: BlockRow | undefined, kind: RowKind | undefined): When | undefined {
  if (row?.start === undefined || row.end === undefined) return undefined;
  return { start: row.start, end: row.end, kind: row.kind ?? kind ?? (row.end > row.start ? 'stretch' : 'moment') };
}

/** Whether a day's changes to a template row hold anything of the owner's own: a tick, words, or a moved time. */
const holdsSomething = (row: BlockRow): boolean =>
  row.done !== undefined || row.title !== undefined || row.hasWords === true || whenOf(row, undefined) !== undefined;

/** A template row and the day's own row, settled into one. Undefined when neither has a time. */
function settle(ref: string, date: LocalDate, base: TemplateRow | undefined, row: BlockRow | undefined): PlanRow | undefined {
  const when = whenOf(row, base?.kind) ?? base;
  if (when === undefined) return undefined;
  const { kind, start, end } = when;
  const isPrivate = row?.private ?? base?.private ?? false;
  const alarm = row?.alarm ?? base?.alarm ?? false;
  // A row made private for the day keeps its title under the words key. Where that can't be read, the
  // template's open label would give away what was just made private, so there is no title.
  const madePrivate = isPrivate && base?.private !== true;
  return {
    ref, fromTemplate: ref.startsWith(prefixOf(date)), date, kind, start, end,
    title: row?.title ?? (madePrivate ? undefined : base?.label),
    private: isPrivate, alarm,
    remind: (row?.remind === undefined ? base?.remind : row.remind) ?? undefined,
    headsUp: (row?.headsUp === undefined ? base?.headsUp : row.headsUp) ?? undefined,
    google: googleOf(row?.google ?? base?.google, kind, alarm, isPrivate),
    counts: row?.counts ?? base?.counts ?? false,
    habitId: (row?.habitId === undefined ? base?.habitId : row.habitId) ?? undefined,
    origin: row?.origin ?? 'plan',
  };
}

/**
 * A day's plan, in order of start (then of ref). The answer is the same whatever order the versions and
 * the rows are given in. `rows` may hold other days' rows; they are passed over. An own row that was
 * deleted is not given here at all.
 */
export function dayPlan(versions: readonly ShapeVersion[], rows: readonly BlockRow[], date: LocalDate): PlanRow[] {
  const prefix = prefixOf(date);
  const changed = new Map<string, BlockRow>();
  const out: (PlanRow | undefined)[] = [];
  for (const row of rows) {
    if (row.key.startsWith(prefix)) changed.set(row.key.slice(prefix.length), row);
    else if (row.localDate === date && !row.key.startsWith('t.')) out.push(settle(row.key, date, undefined, row));
  }
  const fromTemplate = (tk: string, base: TemplateRow | undefined, row: BlockRow | undefined) => {
    const settled = settle(instanceKey(date, tk), date, base, row);
    if (settled) out.push({ ...settled, tk });
  };
  const gone = (row: BlockRow | undefined) => row?.hidden === true || row?.deleted === true;
  const inForce = versionInForce(versions, date);
  for (const base of inForce ? rowsOn(inForce, date) : []) {
    const row = changed.get(base.tk);
    changed.delete(base.tk);
    if (!gone(row)) fromTemplate(base.tk, base, row);
  }
  // What is left was made under another version of the template: it stays if it holds something.
  for (const [tk, row] of changed) {
    if (!gone(row) && holdsSomething(row)) fromTemplate(tk, leftRow(versions, date, tk), row);
  }
  return out.filter(r => r !== undefined).sort((a, b) => a.start - b.start || byText(a.ref, b.ref));
}

/** A moment that rings: it has no length to show, and an event for it would let its time be dragged. Never sent to Google. */
export function alarmOnly(row: { readonly kind: RowKind; readonly alarm?: boolean }): boolean {
  return row.kind === 'moment' && row.alarm === true;
}

/** What Google is given of a row nobody has set the switch on. */
export function defaultGoogle(kind: RowKind, alarmOnly: boolean, isPrivate: boolean): GoogleSwitch {
  if (alarmOnly || kind !== 'stretch') return 'hidden';
  return isPrivate ? 'busy' : 'show';
}

/** The switch as it counts: an alarm-only row never goes, and a private one never goes by its title. */
function googleOf(set: GoogleSwitch | undefined, kind: RowKind, alarm: boolean, isPrivate: boolean): GoogleSwitch {
  const rings = alarmOnly({ kind, alarm });
  if (rings) return 'hidden';
  const wanted = set ?? defaultGoogle(kind, rings, isPrivate);
  return isPrivate && wanted === 'show' ? 'busy' : wanted;
}

/**
 * The first version, made from the old shape of a day: its blocks as stretches, then its steps as
 * moments, keyed by their place. Every device makes the same one, so two that make it while apart agree.
 * A step after midnight is at the end of its evening. Its stamp is older than any real one. Lights-out
 * and the window stay where they are, in the settings.
 */
export function firstVersion(old: DayShapes, journeyStart: LocalDate, boundary: ClockMinute): ShapeVersion {
  const evening = (at: ClockMinute): DayMinute => toDayMinute(at, 'evening', boundary);
  const rows = (prefix: string, shape: DayShape): TemplateRow[] => [
    ...shape.blocks.map(b => ({ kind: 'stretch' as const, start: b.start, end: b.end, label: b.label })),
    ...shape.steps.map(s => ({ kind: 'moment' as const, start: evening(s.at), end: evening(s.at), label: s.label })),
  ].map((row, i) => ({ tk: `${prefix}.${i}`, ...row }));
  return { id: 'v0', from: journeyStart, weekday: rows('wd', old.weekday), weekend: rows('we', old.weekend), stamp: [0, 0, ''] };
}

const DAY = 1440;

/** What is wrong with a row's times, or undefined if nothing is. */
export function rowProblem(row: Pick<PlanRow, 'kind' | 'start' | 'end'>, boundary: ClockMinute): string | undefined {
  const { kind, start, end } = row;
  if (!isDayMinute(start, boundary) || !isDayMinute(end, boundary)) return 'a time is outside its day';
  switch (kind) {
    case 'moment': return end === start ? undefined : 'a moment has one time';
    case 'by': return end > start ? undefined : 'the nudge is not before the deadline';
    case 'stretch':
      if (end <= start) return 'it does not end after it starts';
      return end - start <= DAY ? undefined : 'it is longer than a day';
  }
}
