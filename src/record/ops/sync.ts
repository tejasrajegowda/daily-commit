import { isRemovedEntry, mergeRemoved, type OriginLine, type RemovedEntry } from '../../sync/format/removed.ts';
import { LineError, stampOf } from '../../sync/merge/lineV2.ts';
import { openLine } from '../changes.ts';
import type { RecordCore } from '../core.ts';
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

// ---- counters that never restart (design §4.1, §8, R2-13) ----
// A device numbers its segment and relay files, and sequences its manifests, from counters kept here, never from what
// it finds in Drive. After a Drive loss it uploads its own lines again numbered on from where it was, so a reader's
// cursor ("applied up to n") can never skip lines it hasn't had, and no two different files ever carry one number.
// A number is taken (the counter moved past it) before the file is written: a file that then fails to upload leaves a
// gap, which a reader never notices, where giving the number out again could. Only `clearSync` at a restore resets
// them, and the restored record then writes under a new name id.

/** The files a device numbers: its own segments and its relay segments, each its own run. */
export type FileCounter = 'seg' | 'relay';

/** The device rows (each `sync_` + this) holding the next value each counter gives. */
const COUNTERS: Readonly<Record<FileCounter | 'manifest', string>> = { seg: 'seg_next', relay: 'relay_next', manifest: 'manifest_seq' };

/** The highest number a segment or relay file can carry (six digits in its name). */
export const MAX_FILE_NUMBER = 999_999;

/**
 * The next value a counter gives, read inside the caller's transaction: 1 when there is none, or it was made under
 * another vault (that vault's files are none of this one's). A counter that is there but won't read is never guessed
 * at: taking 1 again could number two different files alike.
 */
async function nextOf(db: RecordDb, name: string): Promise<number> {
  const [vault, row] = await Promise.all([db.vault.get('main'), db.device.get(keyOf(name))]);
  if (!vault) throw new Error('no vault to number sync files under');
  if (row === undefined) return 1;
  let bound: Partial<Bound> | null = null;
  try {
    bound = typeof row.value === 'string' ? (JSON.parse(row.value) as Partial<Bound> | null) : null;
  } catch {
    // falls through to the refusal below
  }
  if (bound === null || typeof bound !== 'object' || typeof bound.vault !== 'string') throw new Error(`the sync counter ${name} won't read`);
  if (bound.vault !== vault.vault_id) return 1;
  if (!Number.isSafeInteger(bound.value) || (bound.value as number) < 1) throw new Error(`the sync counter ${name} won't read`);
  return bound.value as number;
}

/** Takes `count` values of a counter in one transaction: returns the first, and the counter moves past the last. */
function take(db: RecordDb, name: string, count: number, max: number): Promise<number> {
  if (!Number.isSafeInteger(count) || count < 1) return Promise.reject(new RangeError('take one number or more'));
  return db.transaction('rw', db.vault, db.device, async () => {
    const first = await nextOf(db, name);
    if (first + count - 1 > max) throw new RangeError(`the sync counter ${name} has run out`);
    const vault = await db.vault.get('main');
    await db.device.put(syncRow(vault!.vault_id, name, first + count));
    return first;
  });
}

/** The number the next file of this kind would take, without taking it. */
export function nextFileNumber(db: RecordDb, kind: FileCounter): Promise<number> {
  return db.transaction('r', db.vault, db.device, () => nextOf(db, COUNTERS[kind]));
}

/**
 * Takes the numbers for `count` new files of this kind (1 by default): returns the first, the rest follow it. Never
 * gives a number out twice; rejects with a RangeError past MAX_FILE_NUMBER.
 */
export function takeFileNumbers(db: RecordDb, kind: FileCounter, count = 1): Promise<number> {
  return take(db, COUNTERS[kind], count, MAX_FILE_NUMBER);
}

/** Takes the sequence for this device's next manifest: 1 first, then always higher (readers refuse a lower one, F20). */
export function takeManifestSeq(db: RecordDb): Promise<number> {
  return take(db, COUNTERS.manifest, 1, Number.MAX_SAFE_INTEGER);
}

// ---- the removed list, kept on the device (design §3.5, R2-19) ----
// Every device keeps the removed list it knows in the device row `sync_removed`, and only ever adds to it: deleting
// the file in Drive, or a folder holding an older list, changes nothing here. Only entries already checked against
// VK are kept (the caller runs them through unionRemoved first).

const REMOVED = 'removed';

/** The removed list kept on this device: none when there is none (or it was kept under another vault). Throws if it won't read. */
export async function readRemoved(db: RecordDb): Promise<RemovedEntry[]> {
  const value = await readSync(db, REMOVED);
  if (value === undefined) return [];
  let parsed: unknown;
  try {
    parsed = typeof value === 'string' ? JSON.parse(value) : undefined;
  } catch {
    parsed = undefined;
  }
  // a list that won't read is never taken as empty: that would let a removed device's files be read again
  if (!Array.isArray(parsed) || !parsed.every(isRemovedEntry)) throw new Error('the removed list kept on this device does not read');
  return mergeRemoved(parsed);
}

/**
 * Adds entries (already checked against VK) to the removed list kept on this device, in one transaction, and returns
 * the whole list. It only grows: an entry already kept keeps the larger watermarks and the later removal.
 */
export function keepRemoved(db: RecordDb, entries: readonly RemovedEntry[]): Promise<RemovedEntry[]> {
  return db.transaction('rw', db.vault, db.device, async () => {
    const vault = await db.vault.get('main');
    if (!vault) throw new Error('no vault to bind a sync row to');
    const all = mergeRemoved(await readRemoved(db), entries);
    await db.device.put(syncRow(vault.vault_id, REMOVED, JSON.stringify(all)));
    return all;
  });
}

/**
 * The lines this device holds whose origin is one of `devices` (in storing order, as they travel: no storing
 * sequence), each with its origin and clock time, and the refs it holds a wipe for: what a removal relays
 * (sync/keys/removal.ts). Opens every line, so it needs the record open, with the words key (a full device). A line
 * that won't open is left out.
 */
export async function originLines(core: RecordCore, devices: ReadonlySet<string>): Promise<{ readonly lines: OriginLine[]; readonly wiped: Set<string> }> {
  const session = core.session;
  if (!session) throw new Error('the record is locked');
  const lines: OriginLine[] = [];
  const wiped = new Set<string>();
  for (const stored of await core.db.changes.orderBy('seq').toArray()) {
    const { seq: _seq, ...row } = stored;
    let line;
    try {
      line = await openLine(session.cipher, row);
    } catch {
      continue;
    }
    if (line.kind === 'wiped' && line.ref !== undefined) wiped.add(line.ref);
    if (!devices.has(line.device)) continue;
    let t: number;
    try {
      t = stampOf(line).at.t;
    } catch (e) {
      if (e instanceof LineError) continue;
      throw e;
    }
    lines.push({ row, device: line.device, t });
  }
  return { lines, wiped };
}
