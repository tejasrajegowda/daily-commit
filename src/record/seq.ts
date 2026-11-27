import type { Transaction } from 'dexie';
import type { RecordDb } from './db.ts';
import type { ChangeRow } from './rows.ts';
import { LOG_ARCHIVE, turnCursor } from './backup/cursor.ts';

// The storing sequence (schema 3, sync design §5.5 step 6): every change line gets a plain number
// when this device stores it, 1, 2, 3, … whatever the line's own time, so a line received late with
// an old time still sorts after every line stored before it. The next number is kept in the device
// row `seq_next`, written in the same transaction as the lines, so a number is never given twice,
// not even after the newest line was wiped. This file only knows types of the rest of record/ (and the
// month files' cursor, a leaf), so the schema list in db.ts can name its upgrade without a loop.

/** Device row: the number the next stored line gets. */
export const SEQ_NEXT = 'seq_next';

/** How many lines the upgrade reads and writes at a time, so a long log never sits in memory whole. */
export const SEQ_BATCH = 50;

/** The tables the sequence touches; a transaction that stores lines spans both. */
type SeqDb = Pick<RecordDb, 'changes' | 'device'>;

const byId = (a: ChangeRow, b: ChangeRow): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * The order lines stored together are numbered in: by plain time, ties by id (as the `at` index
 * holds them); a line with no plain time (a usage event) after every timed line, by id.
 */
export function storingOrder(lines: readonly ChangeRow[]): ChangeRow[] {
  const timed = lines.filter(l => l.at !== undefined).sort((a, b) => (a.at ?? 0) - (b.at ?? 0) || byId(a, b));
  return [...timed, ...lines.filter(l => l.at === undefined).sort(byId)];
}

/**
 * The number the next stored line gets: the kept counter, but never one already on a stored line (a
 * counter lost with the device table, as Auto Backup's restore leaves it, carries on past the log).
 */
export async function nextSeq(db: SeqDb): Promise<number> {
  const kept = (await db.device.get(SEQ_NEXT))?.value;
  const last = (await db.changes.orderBy('seq').last())?.seq;
  return Math.max(typeof kept === 'number' && Number.isSafeInteger(kept) && kept >= 1 ? kept : 1, (last ?? 0) + 1);
}

/**
 * Stores new lines, each with the next number, in the order given, and moves the counter past them.
 * Runs inside the caller's transaction, which spans `changes` and `device`. A line is only ever
 * added: an id that already exists aborts the whole write.
 */
export async function storeLines(db: SeqDb, rows: readonly ChangeRow[]): Promise<void> {
  if (rows.length === 0) return;
  let seq = await nextSeq(db);
  for (const row of rows) await db.changes.add({ ...row, seq: seq++ });
  await db.device.put({ key: SEQ_NEXT, value: seq });
}

/**
 * Lines in the order the device that numbered them stored them, when each carries its own number and no
 * two share one; otherwise in storing order (by plain time), as the upgrade numbers a log.
 */
function keptOrder(lines: readonly ChangeRow[]): ChangeRow[] {
  const seqs = new Set<number>();
  for (const { seq } of lines) {
    if (!isSeq(seq) || seqs.has(seq)) return storingOrder(lines);
    seqs.add(seq);
  }
  return [...lines].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
}

/**
 * A restore of the phone's own copy with month files joined: each file's lines first, file by file in
 * the order given, each file's in storing order, a line two files hold going with the first; then every
 * other line in the order the copy's device stored them (a line received late with an old time stays
 * after the lines stored before it), or in storing order when the copy's lines carry no numbers. So each file's lines take one run of numbers, and every line no file
 * holds (one received late with an old time included) comes after all of them. `spans` gives, per file,
 * the run that covers every line it holds (empty when none is kept); `rest` is the first number after
 * the files' lines.
 */
export function numberJoined(lines: readonly ChangeRow[], files: readonly ReadonlySet<string>[]): {
  readonly lines: readonly ChangeRow[];
  readonly next: number;
  readonly spans: readonly { readonly from: number; readonly before: number }[];
  readonly rest: number;
} {
  const placed = new Set<string>();
  const ordered: ChangeRow[] = [];
  for (const ids of files) {
    const mine = lines.filter(l => ids.has(l.id) && !placed.has(l.id));
    for (const l of storingOrder(mine)) {
      placed.add(l.id);
      ordered.push(l);
    }
  }
  const rest = ordered.length + 1;
  ordered.push(...keptOrder(lines.filter(l => !placed.has(l.id))));
  const numbered = ordered.map((row, i) => ({ ...row, seq: i + 1 }));
  const spans = files.map(ids => {
    let from = Infinity, last = -Infinity;
    for (const l of numbered) {
      if (!ids.has(l.id)) continue;
      if (l.seq < from) from = l.seq;
      if (l.seq > last) last = l.seq;
    }
    return from === Infinity ? { from: 0, before: 0 } : { from, before: last + 1 };
  });
  return { lines: numbered, next: numbered.length + 1, spans, rest };
}

const isSeq = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1;

/**
 * A restore's lines and the counter after them (`next`). When every line carries its own number and
 * no two share one (a backup made at schema 3), they keep them, so a restore stores the rows exactly
 * as the backup holds them. Otherwise (a backup from before schema 3, or its month files sealed
 * before it joined to a newer tail) every line is numbered afresh in storing order from 1, as the
 * upgrade numbers a log.
 */
export function numberRestored(lines: readonly ChangeRow[]): { readonly lines: readonly ChangeRow[]; readonly next: number } {
  const seqs = new Set<number>();
  let max = 0;
  for (const { seq } of lines) {
    if (!isSeq(seq) || seqs.has(seq)) {
      const ordered = storingOrder(lines).map((row, i) => ({ ...row, seq: i + 1 }));
      return { lines: ordered, next: ordered.length + 1 };
    }
    seqs.add(seq);
    if (seq > max) max = seq;
  }
  return { lines, next: max + 1 };
}

/**
 * Schema 3's upgrade: numbers every line already stored, in storing order, a batch at a time, and
 * sets the counter past them. Only the plain `seq` is added; every other field stays as stored.
 * Reads only ids to work out the order, so memory holds one batch of lines at a time. The month
 * files' cursor, kept by plain time until now, is turned into one by these numbers in the same
 * transaction, so every file already sealed stays exactly as it is (§5.5 step 6).
 */
export async function numberStoredLines(tx: Transaction): Promise<void> {
  const changes = tx.table<ChangeRow, string>('changes');
  const device = tx.table<{ key: string; value: unknown }, string>('device');
  const turn = turnCursor((await device.get(LOG_ARCHIVE))?.value);
  const timed = await changes.orderBy('at').primaryKeys();            // by time, ties by id
  const seen = new Set(timed);
  const untimed = (await changes.toCollection().primaryKeys()).filter(id => !seen.has(id));
  const order = [...timed, ...untimed];
  let seq = 1;
  for (let i = 0; i < order.length; i += SEQ_BATCH) {
    const rows = await changes.bulkGet(order.slice(i, i + SEQ_BATCH));
    const numbered: ChangeRow[] = [];
    for (const row of rows) {
      if (!row) continue;
      turn?.see(row.at, seq);
      numbered.push({ ...row, seq: seq++ });
    }
    await changes.bulkPut(numbered);
  }
  await device.put({ key: SEQ_NEXT, value: seq });
  if (turn) await device.put({ key: LOG_ARCHIVE, value: turn.value() });
}
