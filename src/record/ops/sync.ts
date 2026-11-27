import type { RecordDb } from '../db.ts';
import type { DeviceRow } from '../rows.ts';

// The device rows sync keeps (design §5.5 step 4, §5.7): this device's name id in Drive, how far it has applied
// each other device's segments, its own segment counter, its manifest sequence. Plain counters and ids, kept on
// this device only; never exported, never in a backup. Each one names the vault it was made under, and reads as
// absent under any other, so a record replaced by another vault's can never reuse them. Every restore clears them
// all (`clearSync`), so the restored record starts as a new writer with a new name id.

/** Every sync device row's key starts with this. */
export const SYNC_PREFIX = 'sync_';

/** A sync device row as stored: its value with the vault id it is bound to, as JSON. */
interface Bound {
  readonly vault: string;
  readonly value: string | number | boolean;
}

const keyOf = (name: string): string => `${SYNC_PREFIX}${name}`;

/** The device row holding `value` for `name`, bound to the vault `vaultId`. */
export function syncRow(vaultId: string, name: string, value: string | number | boolean): DeviceRow {
  const bound: Bound = { vault: vaultId, value };
  return { key: keyOf(name), value: JSON.stringify(bound) };
}

const isValue = (v: unknown): v is Bound['value'] => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';

/** A sync row's value, or undefined when there is none, no vault, or it was made under another vault (or won't read). */
export async function readSync(db: RecordDb, name: string): Promise<string | number | boolean | undefined> {
  const [vault, row] = await Promise.all([db.vault.get('main'), db.device.get(keyOf(name))]);
  if (!vault || typeof row?.value !== 'string') return undefined;
  try {
    const bound = JSON.parse(row.value) as Partial<Bound> | null;
    return bound !== null && typeof bound === 'object' && bound.vault === vault.vault_id && isValue(bound.value) ? bound.value : undefined;
  } catch {
    return undefined;
  }
}

/** Keeps a sync row's value, bound to the vault stored now. Throws when there is no vault to bind it to. */
export async function writeSync(db: RecordDb, name: string, value: string | number | boolean): Promise<void> {
  await db.transaction('rw', db.vault, db.device, async () => {
    const vault = await db.vault.get('main');
    if (!vault) throw new Error('no vault to bind a sync row to');
    await db.device.put(syncRow(vault.vault_id, name, value));
  });
}

/**
 * Removes every sync device row. Runs inside the caller's transaction (which must include `device`), so a restore
 * that fails part-way keeps them. Returns how many it removed.
 */
export function clearSync(db: RecordDb): Promise<number> {
  return db.device.where('key').startsWith(SYNC_PREFIX).delete();
}
