// A stored row as it reads, for comparing records row by row: its plain fields, its stamps, and its locked values
// opened with the record's own keys. Used by the replay proof (replayRun.ts) and the device simulation (../sim.ts).
import type { Envelope, RowCipher } from '../../../src/vault/cipher.ts';
import { SYNCED } from '../../../src/record/db.ts';
import type { RecordCore } from '../../../src/record/core.ts';
import { refOf } from '../../../src/record/changes.ts';
import { openParts, plainOf } from '../../../src/record/payload.ts';

/** A stored row as it reads: its plain fields, its stamps, and its locked values opened. */
export interface ReadRow {
  readonly plain: Readonly<Record<string, unknown>>;
  readonly updated_at: unknown;
  readonly updated_by: unknown;
  readonly deleted_at: unknown;
  readonly r?: Readonly<Record<string, unknown>>;
  readonly w?: Readonly<Record<string, unknown>>;
}

/** Every row of every synced table, by ref, read with the record's own keys. */
export async function readRows(core: RecordCore): Promise<Map<string, ReadRow>> {
  const cipher: RowCipher = core.session!.cipher;
  const out = new Map<string, ReadRow>();
  for (const table of SYNCED) {
    for (const row of (await core.db.table(table).toArray()) as Record<string, unknown>[]) {
      const plain = plainOf(table, row);
      const opened = row.deleted_at === undefined
        ? await openParts(cipher, table, plain, { r: row.r as Envelope | undefined, w: row.w as Envelope | undefined })
        : {};
      out.set(refOf(table, plain), {
        plain, updated_at: row.updated_at, updated_by: row.updated_by, deleted_at: row.deleted_at,
        ...(opened.r && { r: opened.r }), ...(opened.w && { w: opened.w }),
      });
    }
  }
  return out;
}
