import type { Put } from './core.ts';
import type { RecordDb } from './db.ts';
import type { RegisterRow } from './rows.ts';

// The merge registers' table (schema 3, plan ruling P3): one row per `ref`, its fields' heads sealed
// under `r` / `w`. Derived from the change log: never synced, never in a backup or the export, and
// rebuilt from the log whenever needed (the rebuild comes with the apply write kind). Registers are
// written as ordinary puts inside a write's transaction; they are not a synced table, so a register
// put never gets a change line of its own.

/** A row's registers, or undefined when none are stored. */
export function readRegister(db: RecordDb, ref: string): Promise<RegisterRow | undefined> {
  return db.registers.get(ref);
}

/** A write's put of a row's registers. */
export function registerPut(row: RegisterRow): Put {
  return { table: 'registers', row };
}
