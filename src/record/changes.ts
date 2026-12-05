import Dexie from 'dexie';
import { CipherError, type Envelope, type RowCipher, type Slot } from '../vault/cipher.ts';
import { CHANGE_TAG, type LockedTable } from '../vault/tags.ts';
import { jsonBytes, parseJsonBytes } from './bytes.ts';
import type { Put, RecordCore, Stamp } from './core.ts';
import { SYNCED, type RecordDb } from './db.ts';
import { MIGRATIONS, type PayloadMigration } from './migrations.ts';
import { KEY_FIELDS, LOCKED, OTHER_PLAIN, PAYLOAD_VERSION, openParts, plainOf, rowId, type Fields, type Plain } from './payload.ts';
import type { ChangeRow, DeviceRow } from './rows.ts';
import type { Result } from './results.ts';
import type { BaseRef } from '../sync/merge/hlc.ts';
import { baseFor, EMPTY } from '../sync/merge/register.ts';
import { registersTouched } from '../sync/merge/fold.ts';
import { compositesOf } from '../sync/merge/rules.ts';
import { hlcField, type LineClock } from './clock.ts';
import type { RegisterWork } from './registers.ts';
import { gunzip, gzip } from './backup/body.ts';
import { markRewrite } from './backup/monthLog.ts';
import { waitingKey } from './waiting.ts';

// The change log (D-25): every change to the record is also written as a sealed line saying what a
// value was, what it became, when the row was first logged, when it changed, and on which device.
// Lines are only ever added, inside the same transaction as the change, and never shown on screen
// (§8 #22). A field that ever sat under the words key is logged under the words key, so the record
// key alone never opens words, past or present. The one exception to "only added" is a delete for
// good (D-33, D-35): when the trash wipes an item's words, or a reminder is deleted, the log's copies
// of its words go in the same write.
//
// From 0.2.0 every line is v2 (design §5.2): it carries this device's order clock `hlc` (one reading per line,
// from the write's `LineClock`), the payload version its values were written in, and, on a line about a row, per
// register it touched, every head of that register this device held (`base`, from the row's merge registers).
// Each slot's line describes that slot's half only (§5.4), so a field moving between the keys (a reminder made
// private or public) is logged under both: removed from one, added to the other. A line touching a composite
// (a habit's day, a day's rest state) carries every member its unit holds, changed or not, so the unit it
// leaves never depends on which versions another device held when it arrives.

export const CHANGE_LINE_VERSION = 2;

export type ChangeKind = 'create' | 'update' | 'delete' | 'recreate' | 'baseline' | 'restore' | 'migration' | 'wiped' | 'event';

/** A change line with the id it is stored under. */
export type StoredLine = ChangeLine & { readonly id: string };

export interface ChangeLine {
  /** 1 before sync; 2 adds `hlc`, `base` and `pv` (design §5.2), read by sync/merge/lineV2.ts */
  readonly v: 1 | 2;
  readonly kind: ChangeKind;
  /** the row it is about, also kept plain on the stored line; none on an event */
  readonly ref?: string;
  readonly table?: LockedTable;
  /** only the fields that changed, for this line's key */
  readonly field_changes?: Readonly<Record<string, { readonly old?: unknown; readonly new?: unknown }>>;
  /** when the row was first stored: its first line's time, or null for a row from before the log */
  readonly first_logged_at?: number | null;
  readonly changed_at: number;
  readonly device: string;
  /** usage events only */
  readonly event?: object;
  /**
   * what a restore, a migration batch or a wipe was about: counts and versions, never values; on a baseline, the
   * stamps its row carried (`stamp_at`, `stamp_by`), which are plain on the row too
   */
  readonly detail?: Readonly<Record<string, string | number>>;
  /** v2: the order clock as [t, c]; order only, `changed_at` stays the real wall time */
  readonly hlc?: readonly [t: number, c: number];
  /** v2: per changed register, every value it replaced by (hlc, device) (the heads this device held); empty when none */
  readonly base?: Readonly<Record<string, readonly BaseRef[]>>;
  /** v2: the payload version the line's values were written in */
  readonly pv?: number;
}

/** The row a line is about: `<table>|<its primary key as text>`. */
export function refOf(table: LockedTable, plain: Plain): string {
  return `${table}|${rowId(table, plain)}`;
}

const isSynced = (table: string): table is LockedTable => (SYNCED as readonly string[]).includes(table);

/** The tables the trash empties: only its 7-day sweep leaves a tombstone there. */
const TRASH_TABLES: readonly string[] = ['entries', 'notyet'];

/** The tables whose tombstone is a delete for good: the trash's, and reminders, which have no trash (D-35). */
export const WIPE_TABLES: readonly string[] = [...TRASH_TABLES, 'cues'];

/** Whether a row was deleted for good: no line about it keeps words (D-33, D-35). */
export const isWiped = (table: string, row: Readonly<Record<string, unknown>>): boolean =>
  WIPE_TABLES.includes(table) && row.deleted_at !== undefined;

/** A stored row's primary key, in the shape the table looks it up by. */
function keyOf(table: LockedTable, row: Readonly<Record<string, unknown>>): unknown {
  const fields = KEY_FIELDS[table];
  return fields.length === 1 ? row[fields[0] ?? ''] : fields.map(f => row[f]);
}

/** Brings fields stored at an older payload version up to today's shape, so a new shape never reads as a change. */
function currentShape(table: LockedTable, slot: Slot, fields: Fields, migrations: readonly PayloadMigration[]): Fields {
  const { pv, ...rest } = fields;
  let out: Fields = rest;
  let version = typeof pv === 'number' ? pv : PAYLOAD_VERSION;
  for (const m of migrations) {
    if (m.table !== table || m.slot !== slot || m.from !== version) continue;
    out = m.up(out);
    version++;
  }
  return out;
}

/**
 * A line's new values brought to today's payload shape (design §5.2, F18): what the merge folds. A line written at
 * an older payload version goes through the migrations from its own `pv` (a v1 line's is 1), so a new shape never
 * reads as a change; one at a newer version stops the merge before its values are read (sync/merge/fold.ts).
 */
export function lineValues(line: ChangeLine, slot: Slot, migrations: readonly PayloadMigration[] = MIGRATIONS): Fields {
  const values: Record<string, unknown> = {};
  for (const [f, change] of Object.entries(line.field_changes ?? {})) if ('new' in change) values[f] = change.new;
  if (line.table === undefined || !isSynced(line.table)) return values;
  return currentShape(line.table, slot, { ...values, pv: line.pv ?? 1 }, migrations);
}

/** A row's values by field, each with the slot it is stored in: `p` plain, or `r` / `w`. */
async function valuesOf(cipher: RowCipher, table: LockedTable, row: Readonly<Record<string, unknown>> | undefined, migrations: readonly PayloadMigration[]) {
  const out = new Map<string, { readonly value: unknown; readonly slot: 'p' | Slot }>();
  if (!row || row.deleted_at !== undefined) return out;
  const plain = plainOf(table, row);
  for (const f of OTHER_PLAIN[table]) if (plain[f] !== undefined) out.set(f, { value: plain[f], slot: 'p' });
  const opened = await openParts(cipher, table, plain, { r: row.r as Envelope | undefined, w: row.w as Envelope | undefined });
  for (const slot of ['r', 'w'] as const) {
    const fields = opened[slot];
    if (!fields) continue;
    for (const [f, value] of Object.entries(currentShape(table, slot, fields, migrations))) {
      if (value !== undefined && (LOCKED[table][slot].includes(f))) out.set(f, { value, slot });
    }
  }
  return out;
}

/** Seals a line: JSON, squeezed, then locked to its own id and slot. */
export async function sealLine(cipher: RowCipher, id: string, slot: Slot, line: ChangeLine): Promise<Envelope> {
  return cipher.seal({ table: CHANGE_TAG, id, slot }, await gzip(jsonBytes(line)));
}

/** Opens a stored line. A line whose plain ref differs from the one sealed inside it is damaged. */
export async function openLine(cipher: RowCipher, row: ChangeRow): Promise<ChangeLine> {
  const slot: Slot = row.w ? 'w' : 'r';
  const env = row[slot];
  if (!env || (row.r && row.w)) throw new CipherError('damaged');
  const bytes = await cipher.open({ table: CHANGE_TAG, id: row.id, slot }, env);
  let line: ChangeLine;
  try {
    line = parseJsonBytes(await gunzip(bytes)) as ChangeLine;
  } catch {
    throw new CipherError('damaged');
  }
  if (line.v > CHANGE_LINE_VERSION) throw new CipherError('newer-app');
  if ((line.ref ?? undefined) !== (row.ref ?? undefined)) throw new CipherError('damaged');
  // the plain time is checked against the sealed one, so moving a line in time is seen (review 4 #4)
  if (row.at !== undefined && row.at !== line.changed_at) throw new CipherError('damaged');
  return line;
}

export interface LogInput {
  readonly db: RecordDb;
  /** passed in, never taken from the session: first run and restore have none */
  readonly cipher: RowCipher;
  readonly puts: readonly Put[];
  readonly stamp: Stamp;
  readonly newId: () => string;
  readonly migrations?: readonly PayloadMigration[];
  /** where the write's lines are also put, unsealed, so memory can follow them once the write commits */
  readonly seen?: StoredLine[];
  /** the write's order clock: each line takes the next reading */
  readonly clock: LineClock;
  /** the rows' merge registers: each line names their heads as its base, then is folded into them */
  readonly registers: RegisterWork;
  /**
   * where the puts that change no value are also put: they get no line, so they must not be stored either, or the
   * row would take a stamp no line carries and rows would no longer be the replay of the log (design §5.1)
   */
  readonly unchanged?: { readonly put: Put; readonly ref: string }[];
}

/** A v2 line's order fields: the next reading, today's payload version, and for a line about a row, its base. */
function orderFields(clock: LineClock, base?: Readonly<Record<string, readonly BaseRef[]>>): Pick<ChangeLine, 'v' | 'hlc' | 'pv' | 'base'> {
  return { v: CHANGE_LINE_VERSION, hlc: hlcField(clock.next()), pv: PAYLOAD_VERSION, ...(base !== undefined && { base }) };
}

/**
 * The lines for a write's puts: for each put into a synced table, one line per key holding a changed
 * field, sealed. Runs before the transaction opens; the write queue keeps the rows it reads as they
 * are until that transaction commits. A put that changes nothing gets no line. A stored value that
 * won't open throws, so the write stores nothing rather than log a guess.
 */
export async function changeRows(input: LogInput): Promise<ChangeRow[]> {
  const { db, cipher, stamp } = input;
  const migrations = input.migrations ?? MIGRATIONS;
  const out: ChangeRow[] = [];
  // a row put twice in one write is compared with its earlier put, not with storage (review 4 #7)
  const earlier = new Map<string, Readonly<Record<string, unknown>>>();
  for (const put of input.puts) {
    if (!isSynced(put.table)) continue;
    const table = put.table;
    const next = put.row as Readonly<Record<string, unknown>>;
    const ref = refOf(table, plainOf(table, next));
    const stored = earlier.get(ref) ?? (await db.table(table).get(keyOf(table, next) as never)) as Record<string, unknown> | undefined;
    earlier.set(ref, next);
    const kind = stored === undefined ? 'create'
      : next.deleted_at !== undefined ? 'delete'
        : stored.deleted_at !== undefined ? 'recreate' : 'update';
    const [before, after] = await Promise.all([valuesOf(cipher, table, stored, migrations), valuesOf(cipher, table, next, migrations)]);
    // each slot's line says what changed in that slot's half; a value moving between the keys leaves one and joins the other
    const bySlot: Record<Slot, Record<string, { old?: unknown; new?: unknown }>> = { r: {}, w: {} };
    const slotOf = (v: { readonly slot: 'p' | Slot }): Slot => (v.slot === 'w' ? 'w' : 'r');
    for (const f of new Set([...before.keys(), ...after.keys()])) {
      const old = before.get(f), now = after.get(f);
      if (old !== undefined && now !== undefined && slotOf(old) !== slotOf(now)) {
        bySlot[slotOf(old)][f] = { old: old.value };
        bySlot[slotOf(now)][f] = { new: now.value };
        continue;
      }
      if (JSON.stringify(old?.value) === JSON.stringify(now?.value)) continue;
      const slot = slotOf((old ?? now)!);
      bySlot[slot][f] = { ...(old !== undefined && { old: old.value }), ...(now !== undefined && { new: now.value }) };
    }
    if (Object.keys(bySlot.r).length === 0 && Object.keys(bySlot.w).length === 0) {
      input.unchanged?.push({ put, ref });
      continue;
    }
    // a line touching a composite carries its whole unit: the members it didn't change as they stand
    if (kind !== 'delete') {
      for (const { members } of compositesOf(table)) {
        if (!members.some(f => f in bySlot.r)) continue;
        for (const f of members) {
          const now = after.get(f);
          if (!(f in bySlot.r) && now !== undefined) bySlot.r[f] = { old: now.value, new: now.value };
        }
      }
    }
    const first = kind === 'create'
      ? stamp.updated_at
      : ((await db.changes.where('[ref+at]').between([ref, Dexie.minKey], [ref, Dexie.maxKey]).first())?.at ?? null);
    // a wiped row's old words are not written down again: its `wiped` line says how many went
    const wiped = isWiped(table, next);
    const halves = await input.registers.get(ref);
    for (const slot of ['r', 'w'] as const) {
      const fields = bySlot[slot];
      if (Object.keys(fields).length === 0 || (slot === 'w' && wiped)) continue;
      const id = input.newId();
      // what this line replaced: every head of each register it touches, in its own key's half
      const held = halves[slot]?.fields ?? {};
      const base: Record<string, readonly BaseRef[]> = {};
      for (const name of registersTouched(table, kind, Object.keys(fields))) {
        const heads = baseFor(held[name] ?? EMPTY);
        if (heads.length > 0) base[name] = heads;
      }
      const line: ChangeLine = {
        ...orderFields(input.clock, base), kind, ref, table, field_changes: fields, first_logged_at: first, changed_at: stamp.updated_at, device: stamp.updated_by,
      };
      out.push({ id, at: stamp.updated_at, ref, [slot]: await sealLine(cipher, id, slot, line) });
      input.registers.fold(ref, line, id, slot);
      if (slot === 'r') input.seen?.push({ ...line, id });
    }
  }
  return out;
}

/** The tables a write's transaction spans once its lines are added. */
export const withLog = <T extends string>(tables: readonly T[]): readonly (T | 'changes')[] =>
  tables.includes('changes' as T) ? tables : [...tables, 'changes'];


// ─── the wipe of a delete for good: the trash's (D-33), a reminder's (D-35) ───

/** A wiped row's lines under the words key, as read before the write's transaction. */
export interface Wipe {
  readonly ref: string;
  readonly ids: readonly string[];
  /** their storing numbers: the month files holding any of them are sealed again */
  readonly seqs: readonly number[];
  /** every words line the row has (the sweep), not only those older than its wipe */
  readonly all: boolean;
}

/** A ref's lines under the words key. */
async function wordLines(db: RecordDb, ref: string): Promise<ChangeRow[]> {
  return (await db.changes.where('[ref+at]').between([ref, Dexie.minKey], [ref, Dexie.maxKey]).toArray()).filter(l => l.w !== undefined);
}

/**
 * For each put that wipes a row: its lines under the words key, to go in the write's transaction, and
 * one `wiped` line under the record key saying how many, with no words. Runs before the transaction;
 * the write queue keeps the log as it is until that transaction commits.
 */
export async function wipeRows(input: LogInput): Promise<{ readonly wipes: readonly Wipe[]; readonly lines: readonly ChangeRow[] }> {
  const { db, cipher, stamp } = input;
  const wipes: Wipe[] = [], lines: ChangeRow[] = [];
  const seen = new Set<string>();
  for (const put of input.puts) {
    const next = put.row as Readonly<Record<string, unknown>>;
    if (!isSynced(put.table) || !isWiped(put.table, next)) continue;
    const table = put.table;
    const ref = refOf(table, plainOf(table, next));
    if (seen.has(ref)) continue;
    seen.add(ref);
    const words = await wordLines(db, ref);
    const stored = (await db.table(table).get(keyOf(table, next) as never)) as Record<string, unknown> | undefined;
    // nothing was there to wipe; a reminder holds words only while private, and then it has words lines
    if (words.length === 0 && (stored === undefined || stored.deleted_at !== undefined || !TRASH_TABLES.includes(table))) continue;
    wipes.push({ ref, ids: words.map(l => l.id), seqs: words.flatMap(l => (typeof l.seq === 'number' ? [l.seq] : [])), all: true });
    const line: ChangeLine = {
      ...orderFields(input.clock, {}), kind: 'wiped', ref, table, changed_at: stamp.updated_at, device: stamp.updated_by, detail: { lines: words.length },
    };
    const id = input.newId();
    await input.registers.get(ref);
    lines.push(await soloLine(cipher, id, line));
    input.registers.fold(ref, line, id, 'r');
  }
  return { wipes, lines };
}

/**
 * Inside the write's transaction, the log's only delete: each wiped row's words lines go, once they
 * are checked to be exactly the ones read (anything else aborts the write), and the month files that
 * hold any of them are marked to be sealed again without them. A wiped line waiting for a newer app (a
 * row of a table this app has no rules for, 0.3.0 ask A2) takes its mark with it.
 */
export async function wipeLines(db: RecordDb, wipes: readonly Wipe[]): Promise<void> {
  for (const wipe of wipes) {
    const now = new Set((await wordLines(db, wipe.ref)).map(l => l.id));
    if (wipe.ids.some(id => !now.has(id)) || (wipe.all && now.size !== wipe.ids.length)) throw new Error('the log changed while a wipe was prepared');
    await takeOut(db, wipe.ids);
  }
  await markRewrite(db, wipes.flatMap(w => w.seqs));
  // sync rewrites this device's own files in Drive without those words at its next run (design §5.6)
  if (wipes.length > 0) {
    const mark = Number((await db.device.get(WIPE_MARK))?.value ?? 0);
    await db.device.put({ key: WIPE_MARK, value: (Number.isSafeInteger(mark) && mark > 0 ? mark : 0) + 1 });
  }
}

/** The device row a wipe moves on, in its own write: sync compares it with where it last rewrote its files. */
export const WIPE_MARK = 'wipe_mark';

/**
 * Inside a transaction over the log and the device rows, the log's other delete (0.3.0 ask A3): waiting lines that an
 * update's rules refuse when they fold them, from a words-off origin that may not send them. An app that knew their
 * table at arrival would never have stored them, so they go, with their marks, and the month files holding any are
 * marked to be sealed again without them. Each must still be stored and waiting (anything else aborts the write).
 */
export async function dropRefusedWaiting(db: RecordDb, rows: readonly ChangeRow[]): Promise<void> {
  const ids = rows.map(r => r.id);
  const stored = await db.changes.bulkGet(ids);
  const marked = await db.device.bulkGet(ids.map(waitingKey));
  if (stored.some(r => r === undefined) || marked.some(m => m === undefined)) throw new Error('the log changed while refused lines were prepared');
  await takeOut(db, ids);
  await markRewrite(db, rows.flatMap(r => (typeof r.seq === 'number' ? [r.seq] : [])));
}

/** The one place lines leave the log: with any mark of theirs as waiting for a newer app. */
async function takeOut(db: RecordDb, ids: readonly string[]): Promise<void> {
  await db.changes.bulkDelete([...ids]);
  await db.device.bulkDelete(ids.map(waitingKey));
}

/**
 * The lines a backup still holds under the words key about rows it says were deleted for good: a copy made
 * before a month file was sealed again carries them. A restore leaves them out, so a wipe stays a wipe.
 */
export function wipedLeftovers(tables: Readonly<Record<string, readonly unknown[]>>, lines: readonly ChangeRow[]): ChangeRow[] {
  const wiped = new Set<string>();
  for (const table of WIPE_TABLES) {
    for (const row of (tables[table] ?? []) as readonly Record<string, unknown>[]) {
      if (isWiped(table, row)) wiped.add(refOf(table as LockedTable, plainOf(table as LockedTable, row)));
    }
  }
  return wiped.size === 0 ? [] : lines.filter(l => l.w !== undefined && l.ref !== undefined && wiped.has(l.ref));
}

/** Device row: whether the record has been checked for words a delete for good wiped; a restore clears it. */
export const LOG_WIPE_CHECK = 'log_wipe_check';

/** Its value once checked. It names the tables checked, so a table joining the rule is checked once more. */
export const LOG_WIPE_CHECKED = `done:${WIPE_TABLES.join(',')}`;

/**
 * Once after an upgrade and at the first unlock after any restore, with the keys open: wipes the words
 * lines a delete for good says are gone but the record still holds. Those of a tombstoned page, item
 * or reminder (deleted by a build from before the log followed it, or brought by a copy made before
 * its month file was cleaned), and any older than a `wiped` line about the same row (an id saved
 * again after its wipe, which no row state shows). One write, through the sweep's own wipe, so the
 * month files holding them are marked too. Returns how many rows it cleaned.
 */
export async function cleanWiped(core: RecordCore): Promise<number> {
  const { db } = core;
  if ((await db.device.get(LOG_WIPE_CHECK))?.value === LOG_WIPE_CHECKED) return 0;
  const result = await core.write({
    tables: ['changes'],
    async prepare(s, stamp, clock) {
      const tombstoned = new Set<string>();
      const lines: ChangeRow[] = [];
      for (const table of WIPE_TABLES) {
        for (const row of (await db.table(table).toArray()) as Record<string, unknown>[]) {
          if (isWiped(table, row)) tombstoned.add(refOf(table as LockedTable, plainOf(table as LockedTable, row)));
        }
        lines.push(...await db.changes.where('[ref+at]').between([`${table}|`, Dexie.minKey], [`${table}|￿`, Dexie.maxKey]).toArray());
      }
      // when each row was last wiped: only its `wiped` line says so, and only from inside its seal
      const wipedAt = new Map<string, number>();
      for (const row of lines) {
        if (row.r === undefined || row.ref === undefined) continue;
        try {
          const line = await openLine(s.cipher, row);
          if (line.kind === 'wiped') wipedAt.set(row.ref, Math.max(wipedAt.get(row.ref) ?? -Infinity, line.changed_at));
        } catch {
          // a line that won't open says nothing here, and must not stop the unlock
        }
      }
      const byRef = new Map<string, ChangeRow[]>();
      for (const row of lines) {
        if (row.w === undefined || row.ref === undefined) continue;
        const at = wipedAt.get(row.ref);
        if (tombstoned.has(row.ref) || (at !== undefined && (row.at ?? -Infinity) < at)) byRef.set(row.ref, [...(byRef.get(row.ref) ?? []), row]);
      }
      const wipes: Wipe[] = [], puts: Put[] = [];
      for (const [ref, rows] of byRef) {
        wipes.push({ ref, ids: rows.map(l => l.id), seqs: rows.flatMap(l => (typeof l.seq === 'number' ? [l.seq] : [])), all: tombstoned.has(ref) });
        puts.push({ table: 'changes', row: await soloLine(s.cipher, core.newId(), {
          ...orderFields(clock, {}), kind: 'wiped', ref, table: ref.slice(0, ref.indexOf('|')) as LockedTable,
          changed_at: stamp.updated_at, device: stamp.updated_by, detail: { lines: rows.length },
        }) });
      }
      return { puts, wipes, apply: () => {}, value: wipes.length };
    },
  });
  if (result.kind !== 'Saved') return 0;                   // locked or full: the next unlock tries again
  await db.device.put({ key: LOG_WIPE_CHECK, value: LOG_WIPE_CHECKED });
  return result.value;
}


// ─── lines that are not about one change: a restore, the baseline, a migration batch ───

/** Device rows: a restore waiting for its line (plain facts only), and whether the baseline is done. */
export const PENDING_RESTORE = 'pending_restore';
export const LOG_BASELINE = 'log_baseline';
export const BASELINE_BATCH = 50;
/** A baseline line's `detail` keys: the stamps the row carried when its baseline was written. */
export const BASELINE_STAMP_AT = 'stamp_at';
export const BASELINE_STAMP_BY = 'stamp_by';

/**
 * The stamps a row takes from the line that shows: when and on which device its values were written. That is the
 * line's own, except for a baseline, which is written at an unlock about values written earlier: it carries the
 * row's stamps from then (`runBaseline`). A baseline without them (written before they were kept)
 * gives its own.
 */
export function stampOfLine(line: ChangeLine): { readonly at: number; readonly by: string } {
  const at = line.detail?.[BASELINE_STAMP_AT], by = line.detail?.[BASELINE_STAMP_BY];
  if (line.kind === 'baseline' && typeof at === 'number' && typeof by === 'string') return { at, by };
  return { at: line.changed_at, by: line.device };
}

/** One sealed line under `r`, not about a single row's fields. */
async function soloLine(cipher: RowCipher, id: string, line: ChangeLine): Promise<ChangeRow> {
  return { id, at: line.changed_at, ...(line.ref !== undefined && { ref: line.ref }), r: await sealLine(cipher, id, 'r', line) };
}

/** A migration batch's one line: which migration and how many rows, never the values (design §2.3). */
export function migrationLine(cipher: RowCipher, input: { readonly id: string; readonly migration: string; readonly rows: number; readonly at: number; readonly device: string; readonly clock: LineClock }): Promise<ChangeRow> {
  return soloLine(cipher, input.id, {
    ...orderFields(input.clock), kind: 'migration', changed_at: input.at, device: input.device, detail: { migration: input.migration, rows: input.rows },
  });
}

/**
 * After a restore, the first unlock seals the restore's plain marker into a `restore` line and clears
 * the marker, in one write. Restore itself runs locked, with no key to seal with (review #3).
 */
export function finishRestore(core: RecordCore): Promise<unknown> {
  return core.write({
    tables: ['device'],
    async prepare(s, stamp, clock) {
      const marker = await core.db.device.get(PENDING_RESTORE);
      if (typeof marker?.value !== 'string' || marker.value === '') return { puts: [], apply: () => {}, value: undefined };
      let detail: Record<string, number> = {};
      try { detail = JSON.parse(marker.value) as Record<string, number>; } catch { /* a marker that won't read still gets its line, without facts */ }
      const line = await soloLine(s.cipher, core.newId(), {
        ...orderFields(clock), kind: 'restore', changed_at: stamp.updated_at, device: stamp.updated_by, detail,
      });
      const cleared: DeviceRow = { key: PENDING_RESTORE, value: '' };
      return { puts: [{ table: 'changes', row: line }, { table: 'device', row: cleared }], apply: () => {}, value: undefined };
    },
  });
}

/**
 * The baseline (reviews #2, #10): every live row with no line at all gets one `baseline` line holding
 * its values as they are, in batches, each its own write. It runs after an upgrade from before the log
 * and after restoring a backup made before it; a ref that already has a line is skipped, so it never
 * writes a line twice, and a stop part-way carries on at the next unlock. Returns the lines written.
 */
export async function runBaseline(core: RecordCore, batch: number = BASELINE_BATCH): Promise<number> {
  const { db } = core;
  if ((await db.device.get(LOG_BASELINE))?.value === 'done') return 0;
  const logged = new Set((await db.changes.orderBy('[ref+at]').keys()).map(k => String((k as unknown as [string, number])[0])));
  const missing = (await liveRows(db)).filter(({ table, row }) => !logged.has(refOf(table, plainOf(table, row))));
  const { written, end } = await writeBaselines(core, missing, batch, {
    skip: async ref => (await db.changes.where('[ref+at]').between([ref, Dexie.minKey], [ref, Dexie.maxKey]).first()) !== undefined,
  });
  if (end !== 'Saved') return written;                   // locked part-way: the next unlock carries on
  await db.device.put({ key: LOG_BASELINE, value: 'done' });
  return written;
}

/** A live row of a synced table, as stored. */
export interface StoredRow {
  readonly table: LockedTable;
  readonly row: Readonly<Record<string, unknown>>;
}

/** Every live row of every synced table, as stored. */
export async function liveRows(db: RecordDb): Promise<StoredRow[]> {
  const out: StoredRow[] = [];
  for (const table of SYNCED) {
    for (const row of (await db.table(table).toArray()) as Record<string, unknown>[]) if (row.deleted_at === undefined) out.push({ table, row });
  }
  return out;
}

/** How a run of baseline lines decides, inside each write: whether a row is skipped after all, and what each line replaced. */
export interface BaselineHow {
  /** checked in the write, against storage as it then is: true skips the row */
  readonly skip: (ref: string) => Promise<boolean>;
  /**
   * per register the line touches, the heads it replaced (`base`), for the line's slot; none = it replaced nothing (a
   * row with no line yet). Given the write's session cipher.
   */
  readonly base?: (cipher: RowCipher, ref: string, slot: Slot, registers: readonly string[]) => Promise<Readonly<Record<string, readonly BaseRef[]>>>;
}

/**
 * Writes one `baseline` line per row (two when it holds words: one per key), holding its values as they are, in
 * batches, each its own write. Each line is this write's, made on this device; its `detail` says when and on which
 * device the values it holds were written. Returns the lines written and how the last write ended.
 */
export async function writeBaselines(core: RecordCore, rows: readonly StoredRow[], batch: number, how: BaselineHow): Promise<{ readonly written: number; readonly end: 'Saved' | Exclude<Result<number>['kind'], 'Saved'> }> {
  let written = 0;
  for (let i = 0; i < rows.length; i += batch) {
    const part = rows.slice(i, i + batch);
    const result = await core.write({
      tables: ['changes'],
      async prepare(s, stamp, clock) {
        const puts: Put[] = [];
        for (const { table, row } of part) {
          const ref = refOf(table, plainOf(table, row));
          if (await how.skip(ref)) continue;
          const values = await valuesOf(s.cipher, table, row, MIGRATIONS);
          const loggedAt = values.get('logged_at')?.value;
          // a baseline starts the row's history anew. The line is this write's, made on this device; `detail` says
          // when and on which device the values it holds were written (the row's own stamps, plain on the row), so a
          // device rebuilding the row from it stamps it as stored (record/apply.ts)
          const rowStamp = typeof row.updated_at === 'number' && typeof row.updated_by === 'string'
            ? { detail: { [BASELINE_STAMP_AT]: row.updated_at, [BASELINE_STAMP_BY]: row.updated_by } }
            : {};
          const lineOf = async (slot: Slot, fields: Record<string, { new: unknown }>): Promise<ChangeLine> => {
            const base = how.base === undefined ? {} : await how.base(s.cipher, ref, slot, registersTouched(table, 'baseline', Object.keys(fields)));
            return {
              ...orderFields(clock, base), kind: 'baseline', ref, table, field_changes: fields,
              first_logged_at: typeof loggedAt === 'number' ? loggedAt : null, changed_at: stamp.updated_at, device: stamp.updated_by,
              ...rowStamp,
            };
          };
          // words stay under the words key here too
          if ([...values.values()].some(v => v.slot === 'w')) {
            const r = Object.fromEntries([...values].filter(([, v]) => v.slot !== 'w').map(([f, v]) => [f, { new: v.value }]));
            const w = Object.fromEntries([...values].filter(([, v]) => v.slot === 'w').map(([f, v]) => [f, { new: v.value }]));
            if (Object.keys(r).length > 0) {
              const rid = core.newId();
              puts.push({ table: 'changes', row: { id: rid, at: stamp.updated_at, ref, r: await sealLine(s.cipher, rid, 'r', await lineOf('r', r)) } });
            }
            // its words line is a line of its own: the next reading
            const id = core.newId();
            puts.push({ table: 'changes', row: { id, at: stamp.updated_at, ref, w: await sealLine(s.cipher, id, 'w', await lineOf('w', w)) } });
          } else {
            const fields = Object.fromEntries([...values].map(([f, v]) => [f, { new: v.value }]));
            const id = core.newId();
            puts.push({ table: 'changes', row: { id, at: stamp.updated_at, ref, r: await sealLine(s.cipher, id, 'r', await lineOf('r', fields)) } });
          }
        }
        return { puts, apply: () => {}, value: puts.length };
      },
    });
    if (result.kind !== 'Saved') return { written, end: result.kind };
    written += result.value;
  }
  return { written, end: 'Saved' };
}

/**
 * Usage events as log lines (D-26, U6b Task 9): each sealed under `r` with a random id (a time-ordered id would
 * carry the moment in plain sight) and no plain time or ref. Only ops/usage.ts writes them, in a quiet write.
 */
export async function eventRows(cipher: RowCipher, events: readonly object[], stamp: Stamp, clock: LineClock): Promise<Put[]> {
  const puts: Put[] = [];
  for (const event of events) {
    const id = crypto.randomUUID();
    const r = await sealLine(cipher, id, 'r', { ...orderFields(clock), kind: 'event', changed_at: stamp.updated_at, device: stamp.updated_by, event });
    puts.push({ table: 'changes', row: { id, r } });
  }
  return puts;
}

