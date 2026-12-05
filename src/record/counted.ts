import Dexie from 'dexie';
import type { RowCipher } from '../vault/cipher.ts';
import type { HabitPeriod, LocalDate, Observation, ScheduleEntry } from '../rules/types.ts';
import { replayMarks, type CountEvent, type CountWrite, type MarkState } from '../rules/counted.ts';
import { shownRow, type Fields } from '../sync/merge/fold.ts';
import { openLine, type ChangeLine, type StoredLine } from './changes.ts';
import type { RecordDb } from './db.ts';
import type { DayRecord, Model } from './model.ts';
import { foldInto, inMadeOrder, type Halves } from './registers.ts';

// What is worked out from the change log after merging (design §5.3, D-40 rev3), never written:
// - counted days: which plans keep their habit's run and which rest days count, by replaying every mark and
//   take-back in (clock, device) order (rules/counted.ts). Runs, Look back and the month's two read these, never
//   the stored `keeps_run`, which stays as the record of what the saving device thought;
// - how many times a day was reopened, on any device: one line per reopening.
// A mark is in the replay exactly while the merged record shows it (review R1): each row's lines are folded by the
// merge rules in the order they were made, and a mark starts when its folded row comes to show it and ends when the
// row stops showing it, whichever device's line did that. So a take-back that saw a far-ahead mark ends it (a base
// decides, not the clock), a plan a concurrent log beat never holds a slot, and the replay ends with exactly the
// marks the rows show. On one device the folded row after each line is the row it stored, so nothing moves.
// The log is read once at unlock, under the record key only (these are never words), and each local write adds
// its own lines after it commits. A mark the log knows nothing about (a row from before the log whose baseline
// line is still to be written, or a record built in memory) is taken as stored.

type Change = { readonly old?: unknown; readonly new?: unknown };

/** The tables the count and the reopen count read. */
const COUNT_TABLES: readonly string[] = ['habits', 'observations', 'days'];

/** The row key in a line's ref: everything after `<table>|`. */
const keyOf = (ref: string): string => ref.slice(ref.indexOf('|') + 1);

/** A line's place in the order: its clock, or for a v1 line from before sync, its wall time. */
const atOf = (line: ChangeLine): readonly [number, number] => line.hlc ?? [line.changed_at, 0];

/** What a folded row shows, from its record half; undefined while it holds nothing. */
function shownOf(table: 'habits' | 'observations' | 'days', halves: Halves): { readonly fields: Fields; readonly alive: boolean } | undefined {
  return halves.r === undefined ? undefined : shownRow(table, halves.r);
}

/** The plan a folded habit day shows (alive, planned, no value), or undefined. */
function planShown(halves: Halves): Fields | undefined {
  const s = shownOf('observations', halves);
  return s?.alive === true && s.fields.planned !== undefined && s.fields.value === undefined ? s.fields : undefined;
}

/** Whether a folded day shows a rest day marked in advance. */
function restShown(halves: Halves): boolean {
  const s = shownOf('days', halves);
  return s?.alive === true && s.fields.rest_day === true && s.fields.rest_in_advance === true;
}

/** The events of one line, from what its row showed before it and after it. */
function eventsOf(line: ChangeLine, before: Halves, after: Halves): CountEvent[] {
  const fc: Readonly<Record<string, Change>> = line.field_changes ?? {};
  const has = (f: string) => Object.prototype.hasOwnProperty.call(fc, f);
  const baseline = line.kind === 'baseline';
  const ref = line.ref!;
  if (line.table === 'habits') {
    if (!has('periods') && !has('schedule')) return [];
    const fields = shownOf('habits', after)?.fields ?? {};
    return [{
      kind: 'habit', habitId: keyOf(ref),
      periods: (fields.periods ?? []) as readonly HabitPeriod[], schedule: (fields.schedule ?? []) as readonly ScheduleEntry[],
    }];
  }
  if (line.table === 'observations') {
    const key = keyOf(ref);
    const at = key.lastIndexOf('|');
    const habitId = key.slice(0, at), date = key.slice(at + 1);
    const was = planShown(before), is = planShown(after);
    if (baseline) {
      if (is === undefined || was !== undefined) return [];
      return [{ kind: 'kept-plan', habitId, date, inAdvance: is.in_advance === true, keepsRun: fc.keeps_run?.new === true }];
    }
    if (was === undefined && is !== undefined) return [{ kind: 'plan', habitId, date, inAdvance: is.in_advance === true }];
    if (was !== undefined && is === undefined) return [{ kind: 'unplan', habitId, date }];
    // a plan that stays a plan: carried into its day's count by this write
    if (was !== undefined && has('keeps_run') && fc.keeps_run?.new === true && fc.keeps_run.old !== true) return [{ kind: 'carried', habitId, date }];
    return [];
  }
  if (line.table === 'days') {
    const date = keyOf(ref);
    const was = restShown(before), is = restShown(after);
    if (baseline) return is && !was ? [{ kind: 'kept-rest', date }] : [];
    if (!was && is) return [{ kind: 'rest', date }];
    if (was && !is) return [{ kind: 'unrest', date }];
  }
  return [];
}

/** One line's events and its place in the order. */
interface LineEvents {
  readonly line: StoredLine;
  readonly at: readonly [number, number];
  readonly events: readonly CountEvent[];
}

/** One row's lines folded in the order they were made, and the events each made. */
function rowEvents(lines: readonly StoredLine[]): LineEvents[] {
  const out: LineEvents[] = [];
  let halves: Halves = {};
  for (const { line } of inMadeOrder(lines.map(l => ({ line: l, id: l.id, slot: 'r' as const })))) {
    let next: Halves;
    try {
      next = foldInto(halves, line, (line as StoredLine).id, 'r');
    } catch {
      continue;                                             // a line the merge can't read says nothing here
    }
    const events = eventsOf(line, halves, next);
    if (events.length > 0) out.push({ line: line as StoredLine, at: atOf(line), events });
    halves = next;
  }
  return out;
}

/** The lines the count reads, by row. */
function byRow(lines: readonly StoredLine[]): Map<string, StoredLine[]> {
  const out = new Map<string, StoredLine[]>();
  for (const line of lines) {
    if (line.ref === undefined || line.table === undefined || !COUNT_TABLES.includes(line.table)) continue;
    const group = out.get(line.ref);
    if (group) group.push(line); else out.set(line.ref, [line]);
  }
  return out;
}

/**
 * The count's writes from lines' events: lines with one stamp (`changed_at`) and device are one write, since every
 * write stamps all its lines alike and a device's write stamps strictly increase. A write sits in the order at its
 * first line's clock reading (each v2 line takes its own reading; a v1 line's is its stamp).
 */
function writesOf(all: readonly LineEvents[]): CountWrite[] {
  const sorted = [...all].sort((a, b) => a.at[0] - b.at[0] || a.at[1] - b.at[1] || (a.line.id < b.line.id ? -1 : a.line.id > b.line.id ? 1 : 0));
  const byWrite = new Map<string, { at: readonly [number, number]; device: string; events: CountEvent[] }>();
  for (const { line, at, events } of sorted) {
    const k = `${line.changed_at}|${line.device}`;
    const w = byWrite.get(k) ?? { at, device: line.device, events: [] };
    if (at[0] < w.at[0] || (at[0] === w.at[0] && at[1] < w.at[1])) w.at = at;
    w.events.push(...events);
    byWrite.set(k, w);
  }
  return [...byWrite.values()];
}

/** The count's writes from stored lines (each row folded by the merge rules, see above). */
export function countWrites(lines: readonly StoredLine[]): CountWrite[] {
  return writesOf([...byRow(lines).values()].flatMap(rowEvents));
}

/**
 * How many times each day was reopened, from its lines, read in their order (clock, then device): one for each line
 * that raised the count, on any device. A baseline line holds the count stored when it was written, every reopening
 * ordered before it included, so the count is at least that from there on: a row's first baseline (written before
 * the log knew the row) and the baseline a device writes for an old writer's rows at the first turn-on (whose lines
 * stay on that device, design §5.7) both count each reopening once. Only days some line says anything about the count for.
 */
export function reopenCounts(lines: readonly ChangeLine[]): Map<LocalDate, number> {
  const out = new Map<LocalDate, number>();
  const about = lines.filter(l => l.table === 'days' && l.ref !== undefined && l.field_changes?.reopened_count !== undefined);
  const order = (a: ChangeLine, b: ChangeLine): number => {
    const x = atOf(a), y = atOf(b);
    return x[0] - y[0] || x[1] - y[1] || (a.device < b.device ? -1 : a.device > b.device ? 1 : 0);
  };
  for (const line of [...about].sort(order)) {
    const change = line.field_changes!.reopened_count!;
    const date = keyOf(line.ref!);
    const now = out.get(date) ?? 0;
    if (line.kind === 'baseline') out.set(date, Math.max(now, typeof change.new === 'number' ? change.new : 0));
    else out.set(date, now + (typeof change.new === 'number' && change.new > (typeof change.old === 'number' ? change.old : 0) ? 1 : 0));
  }
  return out;
}

/** Every line under the record key about a habit, an observation or a day, opened, with its id; a line that won't open is left out. */
export async function readCountLines(db: RecordDb, cipher: RowCipher): Promise<StoredLine[]> {
  const out: StoredLine[] = [];
  for (const table of COUNT_TABLES) {
    const rows = await db.changes.where('[ref+at]').between([`${table}|`, Dexie.minKey], [`${table}|￿`, Dexie.maxKey]).toArray();
    for (const row of rows) {
      if (row.r === undefined) continue;
      try {
        out.push({ ...(await openLine(cipher, row)), id: row.id });
      } catch {
        // a damaged line says nothing here, and must not stop the unlock
      }
    }
  }
  return out;
}

/** Brings what is derived into a freshly opened model: the count's lines, and each day's reopen count. */
export function withDerived(model: Model, lines: readonly StoredLine[]): Model {
  for (const [date, count] of reopenCounts(lines)) {
    const day = model.days.get(date);
    if (day && day.reopenedCount !== count) model.days.set(date, { ...day, reopenedCount: count });
  }
  return { ...model, countLog: lines.filter(l => l.ref !== undefined && l.table !== undefined && COUNT_TABLES.includes(l.table)) };
}

/** After a local write commits, or received lines are stored: their record-key lines join the count. */
export function noteLines(model: Model, lines: readonly StoredLine[]): void {
  if (!model.countLog) return;
  for (const line of lines) if (line.ref !== undefined && line.table !== undefined && COUNT_TABLES.includes(line.table)) model.countLog.push(line);
}

/** The replay of a count log, kept until the log grows; each row's events kept until that row gains a line. */
interface Replay {
  readonly n: number;
  readonly rows: ReadonlyMap<string, { readonly n: number; readonly events: readonly LineEvents[] }>;
  readonly state: MarkState;
}
const replays = new WeakMap<readonly StoredLine[], Replay>();

/** The replay of the model's count log; undefined when the model has none. */
function markState(model: Model): MarkState | undefined {
  const log = model.countLog;
  if (!log) return undefined;
  const cached = replays.get(log);
  if (cached?.n === log.length) return cached.state;
  const rows = new Map<string, { n: number; events: readonly LineEvents[] }>();
  for (const [ref, lines] of byRow(log)) {
    const known = cached?.rows.get(ref);
    rows.set(ref, known?.n === lines.length ? known : { n: lines.length, events: rowEvents(lines) });
  }
  const state = replayMarks(writesOf([...rows.values()].flatMap(r => r.events)));
  replays.set(log, { n: log.length, rows, state });
  return state;
}

/** Whether a plan keeps its habit's run: worked out from the log; as stored when the log doesn't know the plan. */
export function planKeepsRun(model: Model, o: Observation): boolean {
  if (o.planned === undefined || o.value !== undefined) return false;
  return markState(model)?.plans.get(`${o.habitId}|${o.date}`) ?? o.keepsRun === true;
}

/** Whether a rest day counts: one marked in advance, worked out from the log (as stored when the log doesn't know it). */
export function restDayCounts(model: Model, d: DayRecord): boolean {
  if (!d.restDay || d.restInAdvance !== true) return false;
  return markState(model)?.rests.get(d.date) ?? true;
}
