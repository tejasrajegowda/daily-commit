// The time grid of a day or a week: which hours are shown, where each row sits, and where a block that
// is moved, resized or drawn lands.
//
// The screen decides nothing here: it gives minutes and gets minutes back, and multiplies by how tall a
// minute is drawn. A drag that may not land says why, and one that may never leaves its day silently.
//
// Pure: no storage, no screen, no clock (the caller says which day is today).
import type { ClockMinute, DayMinute, LocalDate } from './types.ts';
import type { PlanRow } from './timetable.ts';
import { DEFAULT_BOUNDARY, lastDayMinute } from './clock.ts';
import { isSealed } from './dates.ts';

/** Every drag lands on this many minutes. */
export const SNAP = 15;
const HOUR = 60, DAY = 1440;
/** From this long on, a row keeps its width and lets shorter ones lie over its right half. */
const LONG = 120;

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const down = (minute: number, step: number): number => Math.floor(minute / step) * step;
const up = (minute: number, step: number): number => Math.ceil(minute / step) * step;

export interface Hours { readonly from: DayMinute; readonly to: DayMinute }

/**
 * The hours to show for some days, on whole hours: the owner's waking to lights-out (`usual`), widened by
 * any row outside them, with `margin` minutes either side. A week with one short row in it is still a
 * week of ordinary days.
 */
export function hoursWindow(days: readonly (readonly PlanRow[])[], usual: Hours, margin = HOUR): Hours {
  let { from, to } = usual;
  for (const row of days.flat()) {
    from = Math.min(from, row.start);
    to = Math.max(to, row.end);
  }
  return { from: Math.max(0, down(from - margin, HOUR)), to: Math.min(up(to + margin, HOUR), Math.max(up(to, HOUR), DAY + DEFAULT_BOUNDARY)) };
}

// ---------- where a row sits ----------

/**
 * A row's place. `top` and `height` are minutes from the top of the hours shown. Across, it takes the
 * part `lane` of `lanes` equal parts. A row lying over another always has more `lanes` than the one
 * under it, so drawing by `lanes` puts it on top.
 */
export interface Placed {
  readonly ref: string;
  readonly top: number;
  readonly height: number;
  readonly lane: number;
  readonly lanes: number;
  /** a moment: a mark on its line, with no height and no lane of its own */
  readonly mark: boolean;
  /** a by-row: hatched from its nudge to its deadline */
  readonly hatched: boolean;
}

type Span = Pick<PlanRow, 'ref' | 'start' | 'end'>;
const lengthOf = (r: Span): number => r.end - r.start;
const overlap = (a: Span, b: Span): boolean => a.start < b.end && b.start < a.end;
const inTime = (a: Span, b: Span): number => a.start - b.start || b.end - a.end || byText(a.ref, b.ref);

/** Rows in time order, cut where nothing is running: each group is laid out on its own. */
function groups(rows: readonly Span[]): Span[][] {
  const out: Span[][] = [];
  let end = -Infinity;
  for (const r of rows) {
    const last = out.at(-1);
    if (last !== undefined && r.start < end) last.push(r);
    else out.push([r]);
    end = Math.max(end, r.end);
  }
  return out;
}

/**
 * Lays rows out in the part `lane` of `lanes`. A long row that only shorter ones overlap takes the whole
 * part; what overlaps it goes to the part's right half, and what is clear of it to the left half. Where
 * there is no such row, they share the part side by side, each in the first lane that is free.
 */
function layOut(rows: readonly Span[], lane: number, lanes: number, places: Map<string, readonly [number, number]>): void {
  for (const group of groups(rows)) {
    const under = group.filter(r => lengthOf(r) >= LONG && group.length > 1
      && group.every(o => o === r || !overlap(o, r) || lengthOf(o) < lengthOf(r)));
    if (under.length > 0) {
      const rest = group.filter(r => !under.includes(r));
      for (const r of under) places.set(r.ref, [lane, lanes]);
      layOut(rest.filter(r => under.some(u => overlap(u, r))), 2 * lane + 1, 2 * lanes, places);
      layOut(rest.filter(r => !under.some(u => overlap(u, r))), 2 * lane, 2 * lanes, places);
      continue;
    }
    const ends: DayMinute[] = [];
    const taken = group.map(r => {
      const free = ends.findIndex(end => end <= r.start);
      const mine = free === -1 ? ends.length : free;
      ends[mine] = r.end;
      return mine;
    });
    group.forEach((r, i) => places.set(r.ref, [lane * ends.length + taken[i]!, lanes * ends.length]));
  }
}

/** Where each row of a day sits, in order of time. Rows wholly outside the hours shown are left out. */
export function place(rows: readonly PlanRow[], win: Hours): Placed[] {
  const shown = rows
    .filter(r => (r.kind === 'moment' ? r.start >= win.from && r.start <= win.to : r.start < win.to && r.end > win.from))
    .sort(inTime);
  const places = new Map<string, readonly [number, number]>();
  layOut(shown.filter(r => r.kind !== 'moment'), 0, 1, places);
  return shown.map(r => {
    const [lane, lanes] = places.get(r.ref) ?? [0, 1];
    const start = Math.max(r.start, win.from), end = Math.min(r.end, win.to);
    return { ref: r.ref, top: start - win.from, height: r.kind === 'moment' ? 0 : end - start, lane, lanes, mark: r.kind === 'moment', hatched: r.kind === 'by' };
  });
}

/**
 * The all-day band over a week: one bar for each item that touches it, over the days it covers. `to` is
 * the item's last day. The earliest and longest in the week come first, then the one that began first;
 * each takes the first track that is free, so the band is the same whatever order the items come in.
 */
export function allDay<T extends { readonly ref: string; readonly from: LocalDate; readonly to: LocalDate }>(items: readonly T[], week: readonly LocalDate[]): { readonly item: T; readonly col: number; readonly span: number; readonly track: number }[] {
  const tracks: number[] = [];
  return items
    .map(item => {
      const covered = week.map((d, i) => (d >= item.from && d <= item.to ? i : -1)).filter(i => i >= 0);
      return { item, col: covered[0] ?? -1, span: covered.length };
    })
    .filter(b => b.span > 0)
    .sort((a, b) => a.col - b.col || b.span - a.span || byText(a.item.from, b.item.from) || byText(b.item.to, a.item.to) || byText(a.item.ref, b.item.ref))
    .map(b => {
      const free = tracks.findIndex(end => end <= b.col);
      const track = free === -1 ? tracks.length : free;
      tracks[track] = b.col + b.span;
      return { ...b, track };
    });
}

// ---------- where a drag lands ----------

export interface DragContext {
  readonly today: LocalDate;
  readonly boundary: ClockMinute;
  /** the rows, by ref, that can't be changed from here (another calendar's) */
  readonly readOnly: ReadonlySet<string>;
  /** this device is the one that rings alarms */
  readonly ringsHere: boolean;
  /** the plan of a day, to name what a block would lie over */
  rowsOn(date: LocalDate): readonly PlanRow[];
}

/** Why a drag may not land. no-length: a moment has no edge to pull · outside: there is no such place in the day. */
export type DragRefusal = 'alarm-row' | 'read-only' | 'sealed-day' | 'outside' | 'not-on-this-device' | 'no-length';

export type DragEnd =
  | {
    readonly ok: true;
    readonly date: LocalDate;
    readonly start: DayMinute;
    readonly end: DayMinute;
    /** a template row: the screen asks whether this day is meant, or every such day */
    readonly asksScope: boolean;
    /** the stretches it would lie over, by ref; they all stay */
    readonly crosses: readonly string[];
  }
  | { readonly ok: false; readonly why: DragRefusal };

function refusal(row: PlanRow, toDate: LocalDate, ctx: DragContext): DragRefusal | undefined {
  if (ctx.readOnly.has(row.ref)) return 'read-only';
  if (row.alarm) return ctx.ringsHere ? 'alarm-row' : 'not-on-this-device';
  return isSealed(row.date, ctx.today) || isSealed(toDate, ctx.today) ? 'sealed-day' : undefined;
}

function landed(row: PlanRow, date: LocalDate, start: DayMinute, end: DayMinute, ctx: DragContext): DragEnd {
  const here = { ref: row.ref, start, end };
  const crosses = row.kind !== 'stretch' ? [] : ctx.rowsOn(date)
    .filter(r => r.kind === 'stretch' && r.ref !== row.ref && overlap(r, here))
    .map(r => r.ref);
  return { ok: true, date, start, end, asksScope: row.fromTemplate, crosses };
}

/** The nearest place on the quarter hour between two limits, or undefined when none lies between them. */
function nearest(to: number, least: number, most: number): number | undefined {
  const low = up(least, SNAP), high = down(most, SNAP);
  return Number.isFinite(to) && low <= high ? Math.min(Math.max(Math.round(to / SNAP) * SNAP, low), high) : undefined;
}

/** A row dropped with its start at `toStart` of a day. It keeps its length and stays inside that day. */
export function moved(row: PlanRow, toDate: LocalDate, toStart: DayMinute, ctx: DragContext): DragEnd {
  const why = refusal(row, toDate, ctx);
  if (why !== undefined) return { ok: false, why };
  const start = nearest(toStart, 0, lastDayMinute(ctx.boundary) - lengthOf(row));
  return start === undefined ? { ok: false, why: 'outside' } : landed(row, toDate, start, start + lengthOf(row), ctx);
}

/** One edge of a row pulled to `to`. The other stays where it is, a quarter of an hour away or more. */
export function resized(row: PlanRow, edge: 'start' | 'end', to: DayMinute, ctx: DragContext): DragEnd {
  const why = refusal(row, row.date, ctx) ?? (row.kind === 'moment' ? 'no-length' : undefined);
  if (why !== undefined) return { ok: false, why };
  const at = edge === 'start'
    ? nearest(to, Math.max(0, row.end - DAY), row.end - SNAP)
    : nearest(to, row.start + SNAP, Math.min(lastDayMinute(ctx.boundary), row.start + DAY));
  if (at === undefined) return { ok: false, why: 'outside' };
  return edge === 'start' ? landed(row, row.date, at, row.end, ctx) : landed(row, row.date, row.start, at, ctx);
}

/**
 * A block drawn on empty hours, from `a` to `b` either way: every quarter hour it touches. A click (or a
 * drag inside one quarter) is an hour. Undefined on a sealed day, or when either end is off the hours,
 * as in the all-day band.
 */
export function drawn(date: LocalDate, a: DayMinute, b: DayMinute, ctx: DragContext): { readonly start: DayMinute; readonly end: DayMinute } | undefined {
  const last = lastDayMinute(ctx.boundary);
  const inside = (m: number) => m >= 0 && m <= last;
  if (isSealed(date, ctx.today) || !inside(a) || !inside(b)) return undefined;
  const start = down(Math.min(a, b), SNAP), touched = up(Math.max(a, b), SNAP) - start;
  const length = touched <= SNAP ? HOUR : Math.min(touched, DAY);
  const end = Math.min(start + length, down(last, SNAP));
  return { start: Math.min(start, end - Math.min(length, HOUR)), end };
}
