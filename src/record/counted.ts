import Dexie from 'dexie';
import type { RowCipher } from '../vault/cipher.ts';
import type { HabitPeriod, LocalDate, Observation, ScheduleEntry } from '../rules/types.ts';
import { replayMarks, type CountEvent, type CountWrite, type MarkState } from '../rules/counted.ts';
import { openLine, type ChangeLine } from './changes.ts';
import type { RecordDb } from './db.ts';
import type { DayRecord, Model } from './model.ts';

// What is worked out from the change log after merging (design §5.3, D-40 rev3), never written:
// - counted days: which plans keep their habit's run and which rest days count, by replaying every mark and
//   take-back in (clock, device) order (rules/counted.ts). Runs, Look back and the month's two read these, never
//   the stored `keeps_run`, which stays as the record of what the saving device thought;
// - how many times a day was reopened, on any device: one line per reopening.
// The log is read once at unlock, under the record key only (these are never words), and each local write adds
// its own lines' events after it commits. A mark the log knows nothing about (a row from before the log whose
// baseline line is still to be written, or a record built in memory) is taken as stored.

type Change = { readonly old?: unknown; readonly new?: unknown };

/** The tables the count and the reopen count read. */
const COUNT_TABLES = ['habits', 'observations', 'days'] as const;

/** The row key in a line's ref: everything after `<table>|`. */
const keyOf = (ref: string): string => ref.slice(ref.indexOf('|') + 1);

/** The events one line holds for the count. */
function eventsOf(line: ChangeLine): CountEvent[] {
  const fc: Readonly<Record<string, Change>> = line.field_changes ?? {};
  if (line.ref === undefined || !['create', 'update', 'delete', 'recreate', 'baseline'].includes(line.kind)) return [];
  const has = (f: string) => Object.prototype.hasOwnProperty.call(fc, f);
  const baseline = line.kind === 'baseline';
  if (line.table === 'habits') {
    if (!has('periods') && !has('schedule')) return [];
    const habitId = keyOf(line.ref);
    return [{
      kind: 'habit', habitId,
      ...(has('periods') && { periods: (fc.periods?.new ?? []) as readonly HabitPeriod[] }),
      ...(has('schedule') && { schedule: (fc.schedule?.new ?? []) as readonly ScheduleEntry[] }),
    }];
  }
  if (line.table === 'observations') {
    const key = keyOf(line.ref);
    const at = key.lastIndexOf('|');
    const habitId = key.slice(0, at), date = key.slice(at + 1);
    if (baseline) {
      if (fc.planned?.new === undefined || fc.value?.new !== undefined) return [];
      return [{ kind: 'kept-plan', habitId, date, inAdvance: fc.in_advance?.new === true, keepsRun: fc.keeps_run?.new === true }];
    }
    if (has('planned')) {
      const was = fc.planned?.old !== undefined, is = fc.planned?.new !== undefined;
      if (!was && is) return [{ kind: 'plan', habitId, date, inAdvance: fc.in_advance?.new === true }];
      if (was && !is) return [{ kind: 'unplan', habitId, date }];
      if (!was) return [];
    }
    // a plan that stays a plan: carried into its day's count by this write
    if (has('keeps_run') && fc.keeps_run?.new === true && fc.keeps_run.old !== true) return [{ kind: 'carried', habitId, date }];
    return [];
  }
  if (line.table === 'days') {
    const date = keyOf(line.ref);
    if (baseline) return fc.rest_day?.new === true && fc.rest_in_advance?.new === true ? [{ kind: 'kept-rest', date }] : [];
    if (!has('rest_day')) return [];
    const was = fc.rest_day?.old === true, is = fc.rest_day?.new === true;
    if (!was && is && fc.rest_in_advance?.new === true) return [{ kind: 'rest', date }];
    if (was && !is && fc.rest_in_advance?.old === true) return [{ kind: 'unrest', date }];
  }
  return [];
}

/** A line's place in the order: its clock, or for a v1 line from before sync, its wall time. */
const atOf = (line: ChangeLine): readonly [number, number] => line.hlc ?? [line.changed_at, 0];

/**
 * The count's writes from change lines: lines with one stamp (`changed_at`) and device are one write, since every
 * write stamps all its lines alike and a device's write stamps strictly increase. A write sits in the order at its
 * first line's clock reading (each v2 line takes its own reading; a v1 line's is its stamp).
 */
export function countWrites(lines: readonly ChangeLine[]): CountWrite[] {
  const byWrite = new Map<string, { at: readonly [number, number]; device: string; events: CountEvent[] }>();
  for (const line of lines) {
    const events = eventsOf(line);
    if (events.length === 0) continue;
    const at = atOf(line);
    const k = `${line.changed_at}|${line.device}`;
    const w = byWrite.get(k) ?? { at, device: line.device, events: [] };
    if (at[0] < w.at[0] || (at[0] === w.at[0] && at[1] < w.at[1])) w.at = at;
    w.events.push(...events);
    byWrite.set(k, w);
  }
  return [...byWrite.values()];
}

/**
 * How many times each day was reopened, from its lines: one for each line that raised the count, on any device,
 * plus the count a baseline line found stored. Only days some line says anything about the count for.
 */
export function reopenCounts(lines: readonly ChangeLine[]): Map<LocalDate, number> {
  const out = new Map<LocalDate, number>();
  for (const line of lines) {
    if (line.table !== 'days' || line.ref === undefined) continue;
    const change = line.field_changes?.reopened_count;
    if (change === undefined) continue;
    const date = keyOf(line.ref);
    const now = out.get(date) ?? 0;
    if (line.kind === 'baseline') out.set(date, now + (typeof change.new === 'number' ? change.new : 0));
    else out.set(date, now + (typeof change.new === 'number' && change.new > (typeof change.old === 'number' ? change.old : 0) ? 1 : 0));
  }
  return out;
}

/** Every line under the record key about a habit, an observation or a day, opened; a line that won't open is left out. */
export async function readCountLines(db: RecordDb, cipher: RowCipher): Promise<ChangeLine[]> {
  const out: ChangeLine[] = [];
  for (const table of COUNT_TABLES) {
    const rows = await db.changes.where('[ref+at]').between([`${table}|`, Dexie.minKey], [`${table}|￿`, Dexie.maxKey]).toArray();
    for (const row of rows) {
      if (row.r === undefined) continue;
      try {
        out.push(await openLine(cipher, row));
      } catch {
        // a damaged line says nothing here, and must not stop the unlock
      }
    }
  }
  return out;
}

/** Brings what is derived into a freshly opened model: the count's writes, and each day's reopen count. */
export function withDerived(model: Model, lines: readonly ChangeLine[]): Model {
  for (const [date, count] of reopenCounts(lines)) {
    const day = model.days.get(date);
    if (day && day.reopenedCount !== count) model.days.set(date, { ...day, reopenedCount: count });
  }
  return { ...model, countLog: countWrites(lines) };
}

/** After a local write commits: its own lines' events join the count. */
export function noteLines(model: Model, lines: readonly ChangeLine[]): void {
  if (model.countLog && lines.length > 0) model.countLog.push(...countWrites(lines));
}

const replays = new WeakMap<readonly CountWrite[], { readonly n: number; readonly state: MarkState }>();

/** The replay of the model's count log, kept until the log grows; undefined when the model has none. */
function markState(model: Model): MarkState | undefined {
  const log = model.countLog;
  if (!log) return undefined;
  const cached = replays.get(log);
  if (cached?.n === log.length) return cached.state;
  const state = replayMarks(log);
  replays.set(log, { n: log.length, state });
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
