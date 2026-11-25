import Dexie from 'dexie';
import type { RowCipher, Slot } from '../vault/cipher.ts';
import { REGISTER_TAG } from '../vault/tags.ts';
import { foldLine, newValues, type FoldLine, type RowState } from '../sync/merge/fold.ts';
import { jsonBytes, parseJsonBytes } from './bytes.ts';
import { gunzip, gzip } from './backup/body.ts';
import type { ChangeLine } from './changes.ts';
import type { Put } from './core.ts';
import type { RecordDb } from './db.ts';
import type { ChangeRow, RegisterRow } from './rows.ts';

// The merge registers' table (schema 3, plan ruling P3): one row per `ref`, holding what the merge holds for that
// row (sync/merge/fold.ts), in two halves folded separately (design §5.4): `r` from the row's lines under the record
// key, sealed with it, and `w` from its lines under the words key, sealed with that. A wipe (a record-key line)
// takes the words half away with the words lines it deletes, so no words stay in either. Derived from the change log: never synced, never in a backup or
// the export, and rebuilt from the log whenever none is stored. Written as ordinary puts inside the write's
// transaction; registers are not a synced table, so a register put never gets a change line of its own.

/** A row's registers: each half folded from its own key's lines; a half with no lines is absent. */
export interface Halves {
  readonly r?: RowState;
  readonly w?: RowState;
}

/** A row's registers, or undefined when none are stored. */
export function readRegister(db: RecordDb, ref: string): Promise<RegisterRow | undefined> {
  return db.registers.get(ref);
}

/** A write's put of a row's registers. */
export function registerPut(row: RegisterRow): Put {
  return { table: 'registers', row };
}

/** Seals a row's registers, each half under its own key and bound to the row's ref. */
export async function sealRegister(cipher: RowCipher, ref: string, halves: Halves): Promise<RegisterRow> {
  const seal = async (slot: Slot, half: RowState | undefined) =>
    half === undefined ? undefined : cipher.seal({ table: REGISTER_TAG, id: ref, slot }, await gzip(jsonBytes(half)));
  const [r, w] = await Promise.all([seal('r', halves.r), seal('w', halves.w)]);
  return { ref, ...(r && { r }), ...(w && { w }) };
}

/** Opens a stored row's registers. A half that won't open throws. */
export async function openRegister(cipher: RowCipher, row: RegisterRow): Promise<Halves> {
  const open = async (slot: Slot): Promise<RowState | undefined> => {
    const env = row[slot];
    return env === undefined ? undefined : parseJsonBytes(await gunzip(await cipher.open({ table: REGISTER_TAG, id: row.ref, slot }, env))) as RowState;
  };
  const [r, w] = await Promise.all([open('r'), open('w')]);
  return { ...(r && { r }), ...(w && { w }) };
}

/**
 * Folds one line into a row's registers: into the half of its own key, a wipe into both. `id` is the stored line's.
 * Throws when the merge can't read the line (it stops, or the line is damaged): a line this app writes always reads.
 */
export function foldInto(halves: Halves, line: ChangeLine, id: string, slot: Slot): Halves {
  const fold = (row: RowState | undefined): RowState | undefined => {
    const l: FoldLine = { ...line, id };
    // every line this app holds is at today's payload version (MIGRATIONS is empty; Task 1.8 brings older shapes up)
    const out = foldLine(row, l, newValues(l));
    if ('kind' in out) throw new Error(`the merge stopped on a line: ${out.kind}`);
    return out.row;
  };
  if (line.kind === 'wiped') {
    // the wipe takes the row's words lines out of the log, so the half folded from them goes too
    const r = fold(halves.r);
    return r ? { r } : {};
  }
  const next = fold(halves[slot]);
  return { ...halves, ...(next && { [slot]: next }) };
}

/** A ref's lines in the order this device stored them. */
async function linesOf(db: RecordDb, ref: string): Promise<ChangeRow[]> {
  const rows = await db.changes.where('[ref+at]').between([ref, Dexie.minKey], [ref, Dexie.maxKey]).toArray();
  return rows.sort((a, b) => (a.seq ?? Infinity) - (b.seq ?? Infinity) || (a.at ?? 0) - (b.at ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * A row's registers worked out from its lines, in storing order (v1 lines must fold in their device's order). A
 * line that won't open, or that the merge can't read, says nothing here, as at unlock (`readCountLines`).
 */
export async function foldFromLog(db: RecordDb, cipher: RowCipher, ref: string, openLine: (cipher: RowCipher, row: ChangeRow) => Promise<ChangeLine>): Promise<Halves> {
  let halves: Halves = {};
  for (const row of await linesOf(db, ref)) {
    try {
      halves = foldInto(halves, await openLine(cipher, row), row.id, row.w ? 'w' : 'r');
    } catch {
      // a damaged line is left out of what the merge holds, never guessed at
    }
  }
  return halves;
}

/**
 * One write's registers: each row's loaded once (as stored, or folded from its lines when none is stored or it
 * won't open), followed through the write's lines in the order they are made, then sealed into puts. Runs before
 * the transaction; the write queue keeps the log and the registers as they are until it commits.
 */
export interface RegisterWork {
  /** a row's registers as they stand now in this write */
  get(ref: string): Promise<Halves>;
  /** folds a line of this write into its row's registers (the row's registers must have been got first) */
  fold(ref: string, line: ChangeLine, id: string, slot: Slot): void;
  /** the puts for every row a line was folded into */
  puts(): Promise<Put[]>;
}

export function registerWork(db: RecordDb, cipher: RowCipher, openLine: (cipher: RowCipher, row: ChangeRow) => Promise<ChangeLine>): RegisterWork {
  const held = new Map<string, Halves>();
  const touched = new Set<string>();
  return {
    async get(ref) {
      const known = held.get(ref);
      if (known) return known;
      const stored = await readRegister(db, ref);
      let halves: Halves | undefined;
      if (stored) {
        try {
          halves = await openRegister(cipher, stored);
        } catch {
          halves = undefined;                                   // derived: a register that won't open is worked out again
        }
      }
      halves ??= await foldFromLog(db, cipher, ref, openLine);
      held.set(ref, halves);
      return halves;
    },
    fold(ref, line, id, slot) {
      const halves = held.get(ref);
      if (halves === undefined) throw new Error('a row\'s registers folded before they were read');
      held.set(ref, foldInto(halves, line, id, slot));
      touched.add(ref);
    },
    async puts() {
      return Promise.all([...touched].map(async ref => registerPut(await sealRegister(cipher, ref, held.get(ref) ?? {}))));
    },
  };
}
