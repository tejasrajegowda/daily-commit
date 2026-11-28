import Dexie from 'dexie';
import type { RowCipher, Slot } from '../vault/cipher.ts';
import { REGISTER_TAG } from '../vault/tags.ts';
import { foldLine, type FoldLine, type RowState, type Stop, type Waiting } from '../sync/merge/fold.ts';
import { compareAt } from '../sync/merge/hlc.ts';
import type { Version } from '../sync/merge/register.ts';
import { stampOf } from '../sync/merge/lineV2.ts';
import { RULES, type MergeRules } from '../sync/merge/rules.ts';
import { jsonBytes, parseJsonBytes } from './bytes.ts';
import { gunzip, gzip } from './backup/body.ts';
import { lineValues, openLine, type ChangeLine } from './changes.ts';
import type { Put, RecordCore } from './core.ts';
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

/**
 * The change that shows last in a row: the highest (at, device) among every head of its registers and its wipe. It
 * stamps the row (`updated_at`, `updated_by`) on every device alike, the one whose write made it included
 * (record/core.ts, record/apply.ts), so rows converge stamps and all. With clocks that agree a local write is
 * always the newest; after a far-ahead device's lines (the order clock is capped, design §5.2), a field the write
 * left alone may still show a newer one. A wipe is a change of its own: a row holding only words (a Not yet item)
 * has no other line left once it is wiped.
 */
export function newestVersion(halves: Halves): Pick<Version<unknown>, 'at' | 'device' | 'line'> | undefined {
  let top: Pick<Version<unknown>, 'at' | 'device' | 'line'> | undefined;
  for (const half of [halves.r, halves.w]) {
    const candidates = [...Object.values(half?.fields ?? {}).flatMap(reg => reg.heads), ...(half?.wipe !== undefined ? [half.wipe] : [])];
    for (const h of candidates) if (top === undefined || compareAt(h.at, h.device, top.at, top.device) > 0) top = h;
  }
  return top;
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
 * Whether a fold step didn't apply the line: it stopped (a newer app's line, or a field with no rule), or it waits (a
 * table with no rules, 0.3.0 ask A1).
 */
export const isStop = (out: Halves | Stop | Waiting): out is Stop | Waiting => 'kind' in out;

/**
 * Folds one line into a row's registers: into the half of its own key, a wipe into the record half (taking the
 * words half away). `id` is the stored line's. The line's values are brought to today's payload shape first. Returns
 * why the merge stopped, or that the line waits, instead, changing nothing; throws `LineError` for a line whose order
 * fields make no sense.
 */
export function foldStep(halves: Halves, line: ChangeLine, id: string, slot: Slot, rules: MergeRules = RULES): Halves | Stop | Waiting {
  const fold = (row: RowState | undefined) => foldLine(row, { ...line, id } satisfies FoldLine, lineValues(line, slot), rules);
  if (line.kind === 'wiped') {
    // the wipe takes the row's words lines out of the log, so the half folded from them goes too
    const out = fold(halves.r);
    if ('kind' in out) return out;
    return out.row ? { r: out.row } : {};
  }
  const out = fold(halves[slot]);
  if ('kind' in out) return out;
  return { ...halves, ...(out.row && { [slot]: out.row }) };
}

/** `foldStep` for a line this app wrote itself, which always reads: a stop throws. */
export function foldInto(halves: Halves, line: ChangeLine, id: string, slot: Slot, rules: MergeRules = RULES): Halves {
  const out = foldStep(halves, line, id, slot, rules);
  if (isStop(out)) throw new Error(`the merge stopped on a line: ${out.kind}`);
  return out;
}

/** A ref's lines as this device stored them. */
function linesOf(db: RecordDb, ref: string): Promise<ChangeRow[]> {
  return db.changes.where('[ref+at]').between([ref, Dexie.minKey], [ref, Dexie.maxKey]).toArray();
}

/** A line to fold: opened, with its stored id and the slot it came in. */
export interface FoldItem {
  readonly line: ChangeLine;
  readonly id: string;
  readonly slot: Slot;
}

/**
 * Folds lines into a row's registers in the order they were made: by (clock, device), then line id. v2 lines give
 * the same registers in any order; a v1 line names no base and is read as having seen its own device's earlier
 * values, so v1 lines must fold in their device's order, and storing order is not that once lines arrive from
 * elsewhere, out of order or in pieces (design §5.2). A line whose order fields make no sense, or that the merge
 * can't read, says nothing here, as at unlock.
 */
export function foldInOrder(items: readonly FoldItem[], rules: MergeRules = RULES): Halves {
  let halves: Halves = {};
  for (const item of inMadeOrder(items)) {
    try {
      halves = foldInto(halves, item.line, item.id, item.slot, rules);
    } catch {
      // a line the merge can't apply is left out of what it holds
    }
  }
  return halves;
}

/** Lines in the order they were made: by (clock, device), then line id; a line whose order fields make no sense is left out. */
export function inMadeOrder<T extends FoldItem>(items: readonly T[]): T[] {
  const placed: { readonly item: T; readonly at: { t: number; c: number }; readonly device: string }[] = [];
  for (const item of items) {
    try {
      const stamp = stampOf(item.line);
      placed.push({ item, at: stamp.at, device: stamp.device });
    } catch {
      // damaged: never guessed at
    }
  }
  placed.sort((a, b) => compareAt(a.at, a.device, b.at, b.device) || (a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0));
  return placed.map(p => p.item);
}

/**
 * A row's registers worked out from its lines (and `extra` lines not stored yet), in the order they were made
 * (`foldInOrder`). A line that won't open says nothing here, as at unlock (`readCountLines`).
 */
export async function foldFromLog(
  db: RecordDb, cipher: RowCipher, ref: string, openLine: (cipher: RowCipher, row: ChangeRow) => Promise<ChangeLine>, extra: readonly FoldItem[] = [],
  rules: MergeRules = RULES,
): Promise<Halves> {
  const items: FoldItem[] = [];
  for (const row of await linesOf(db, ref)) {
    try {
      items.push({ line: await openLine(cipher, row), id: row.id, slot: row.w ? 'w' : 'r' });
    } catch {
      // a damaged line is left out of what the merge holds, never guessed at
    }
  }
  const stored = new Set(items.map(i => i.id));
  return foldInOrder([...items, ...extra.filter(i => !stored.has(i.id))], rules);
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
  /** the same for a received line: folds it, or returns why the merge stopped or that the line waits, changing nothing */
  step(ref: string, line: ChangeLine, id: string, slot: Slot): Stop | Waiting | undefined;
  /** a row's registers folded again from its stored lines and `extra` ones, in the order they were made */
  refold(ref: string, extra: readonly FoldItem[]): Promise<void>;
  /** the puts for every row a line was folded into */
  puts(): Promise<Put[]>;
}

export function registerWork(db: RecordDb, cipher: RowCipher, openLine: (cipher: RowCipher, row: ChangeRow) => Promise<ChangeLine>, rules: MergeRules = RULES): RegisterWork {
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
      halves ??= await foldFromLog(db, cipher, ref, openLine, [], rules);
      held.set(ref, halves);
      return halves;
    },
    fold(ref, line, id, slot) {
      const halves = held.get(ref);
      if (halves === undefined) throw new Error('a row\'s registers folded before they were read');
      held.set(ref, foldInto(halves, line, id, slot, rules));
      touched.add(ref);
    },
    step(ref, line, id, slot) {
      const halves = held.get(ref);
      if (halves === undefined) throw new Error('a row\'s registers folded before they were read');
      const out = foldStep(halves, line, id, slot, rules);
      if (isStop(out)) return out;
      held.set(ref, out);
      touched.add(ref);
      return undefined;
    },
    async refold(ref, extra) {
      held.set(ref, await foldFromLog(db, cipher, ref, openLine, extra, rules));
      touched.add(ref);
    },
    async puts() {
      return Promise.all([...touched].map(async ref => registerPut(await sealRegister(cipher, ref, held.get(ref) ?? {}))));
    },
  };
}

/**
 * Device row: the stored registers don't belong to the stored log (a restore replaced it, and runs locked, with no
 * key to fold with). The next unlock rebuilds them all (`rebuildStaleRegisters`) and only then removes the mark.
 */
export const REGISTERS_STALE = 'registers_stale';

/**
 * Rebuilds every register if a restore marked them stale, then removes the mark; a rebuild stopped part-way leaves
 * the mark, and the next unlock starts it again. Returns how many rows' registers it stored (0 when none was due).
 */
export async function rebuildStaleRegisters(core: RecordCore, rules: MergeRules = core.rules): Promise<number> {
  if ((await core.db.device.get(REGISTERS_STALE))?.value !== true) return 0;
  const written = await rebuildRegisters(core, rules);
  await core.serial(() => core.db.device.delete(REGISTERS_STALE));
  return written;
}

/** How many rows' registers `rebuildRegisters` seals and stores at a time. */
export const REBUILD_BATCH = 50;

/**
 * Throws every stored register away and works each one out again from the change log (plan ruling P3: they are
 * derived, so a wrong or damaged register can always be rebuilt). Runs in the write queue, with the record open;
 * a batch at a time, each in its own transaction, so a stop part-way leaves rows whose registers are simply missing,
 * and those are folded from their lines at their next touch. Returns how many rows' registers it stored.
 */
export function rebuildRegisters(core: RecordCore, rules: MergeRules = core.rules): Promise<number> {
  return core.serial(async () => {
    const s = core.session;
    if (!s) throw new Error('the record is locked');
    const { db } = core;
    const refs = [...new Set((await db.changes.orderBy('[ref+at]').keys()).map(k => String((k as unknown as [string, number])[0])))];
    await db.transaction('rw', db.registers, () => db.registers.clear());
    let written = 0;
    for (let i = 0; i < refs.length; i += REBUILD_BATCH) {
      const rows: RegisterRow[] = [];
      for (const ref of refs.slice(i, i + REBUILD_BATCH)) {
        const halves = await foldFromLog(db, s.cipher, ref, openLine, [], rules);
        if (halves.r === undefined && halves.w === undefined) continue;
        rows.push(await sealRegister(s.cipher, ref, halves));
      }
      await db.transaction('rw', db.registers, () => db.registers.bulkPut(rows));
      written += rows.length;
    }
    return written;
  });
}
