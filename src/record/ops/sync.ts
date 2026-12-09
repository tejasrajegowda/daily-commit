import type { ManifestEntry } from '../../sync/format/manifest.ts';
import type { HeldWraps } from '../../sync/format/vaultFile.ts';
import { isHlc, type Hlc } from '../../sync/merge/hlc.ts';
import type { Envelope } from '../../vault/cipher.ts';
import type { StoredVault, StoredWrap } from '../../vault/stored.ts';
import { isFileNumber, isNameId, vaultTag } from '../../sync/format/names.ts';
import { isRemovedEntry, mergeRemoved, type OriginLine, type RemovedEntry } from '../../sync/format/removed.ts';
import type { SegmentKind } from '../../sync/format/segment.ts';
import type { SkeyInfo } from '../../sync/format/skey.ts';
import { LineError, stampOf } from '../../sync/merge/lineV2.ts';
import type { ApplyOptions, ApplyOutcome } from '../apply.ts';
import Dexie from 'dexie';
import { baseFor, EMPTY as NO_HEADS } from '../../sync/merge/register.ts';
import { BASELINE_BATCH, liveRows, LOG_BASELINE, openLine, refOf, runBaseline, WIPE_MARK, writeBaselines } from '../changes.ts';
import { plainOf } from '../payload.ts';
import { registerWork } from '../registers.ts';
import type { Put, RecordCore } from '../core.ts';
import type { RecordDb } from '../db.ts';
import { invalid, locked, saved, type Result } from '../results.ts';
import { REFUSED_AFTER_UPDATE, waitingCount } from '../waiting.ts';
import type { ChangeRow, DeviceRow } from '../rows.ts';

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

/** Removes one sync row (whatever vault it was bound to). */
export async function clearSyncRow(db: RecordDb, name: string): Promise<void> {
  await db.device.delete(keyOf(name));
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

// ---- what push and pull keep (design §4.2, §5.5 step 4; plan Task 5.1) ----
// The engine (sync/engine/) keeps where it stands in one device row, `sync_state`, saved whole after every step it
// finishes, so a push or pull cut off anywhere (offline, a lost reply, a lock, the app closed) resumes from the last
// step kept and never does one twice. The file counters and the manifest sequence are not in it: they are taken
// through their own counters above, which never go back. The state is read back checked: one that won't read is never
// taken as empty, since that would upload every own line again under new numbers.

/** A segment planned and numbered but not yet created and checked in Drive. */
export interface PendingFile {
  readonly kind: SegmentKind;
  /** its number, taken from the counter when it was planned */
  readonly n: number;
  /** its Drive id, from generateIds when it was planned: a retried create under it answers `exists` */
  readonly fileId: string;
  /** it holds this device's own lines stored after `from` and up to `to` (storing numbers) */
  readonly from: number;
  readonly to: number;
  /** every sealing sent under `fileId` (a new IV each time), kept before its create: an `exists` must be one of them */
  readonly tries: readonly { readonly digest: string; readonly lines: number }[];
}

/**
 * How far this device has read another device's files (design §4.1 R2-13, §5.5 step 4): its manifest's Drive id, the
 * highest manifest sequence accepted from it (a lower one is a rollback, F20; it is also what this device's manifest
 * says it has seen), the certificate serial that manifest was signed under (a refusal once the serial has risen is a
 * re-join in progress, not a fault), and, by kind, the highest file number applied or passed, in order: numbers never
 * restart, so "applied up to n" never skips a file not yet had.
 */
export interface PeerState {
  readonly manifestId: string;
  readonly seq: number;
  readonly serial: number;
  readonly applied: { readonly seg: number; readonly relay: number };
  /**
   * the highest manifest sequence every file of which this device has applied (or passed as refused whole): what a
   * removal of that device records as its watermark, "its last accepted signed sequence" (design §3.5, R6-2). `seq`
   * can run ahead of it (a manifest read whose files are not all applied yet); absent until one manifest is read whole.
   */
  readonly through?: number;
}

/** Where sync stands on this device, for this vault and this device's name id. */
export interface SyncState {
  readonly vaultId: string;
  /** the vault's tag in file names, from vaultId */
  readonly tag: string;
  /** this device's name id in Drive */
  readonly nameId: string;
  /** this device's manifest's Drive id, from generateIds before its first create */
  readonly manifestId?: string;
  /** the sequence of the last manifest of this device's known to be in Drive; 0 = none yet */
  readonly seq: number;
  /** whether the manifest in Drive names exactly `entries` */
  readonly listed: boolean;
  /** the storing number up to which every own line is in a segment created and checked (`entries`) */
  readonly uploadedTo: number;
  /** every segment of this device's created and checked in Drive, in order: what its manifest names */
  readonly entries: readonly ManifestEntry[];
  /** segments planned after `uploadedTo`, in order, each to be created and checked before the next */
  readonly pending: readonly PendingFile[];
  /** by name id */
  readonly peers: Readonly<Record<string, PeerState>>;
  /**
   * by name id, a device whose manifest the last pull could not open at all (C-5, R6 ruling 7 Dec 2026): `'version'`, a
   * newer app's; `'key'`, sealed under an S not held here yet. Its newest changes never reached here even when `through`
   * equals `seq` (an unread manifest moves neither), so a removal of it must say so. Cleared once a manifest of it is
   * read; absent when no device is so.
   */
  readonly unread?: Readonly<Record<string, UnreadManifest>>;
}

/** Why a device's manifest could not be opened here (C-5): a newer format, or an S not held yet. */
export type UnreadManifest = 'version' | 'key';

/** Storage as the sync engine sees it: the engine is handed this and reaches the record through nothing else (P1). */
export interface SyncStoreImpl {
  /** where sync stands; undefined while this vault has no name id here (sync off) */
  state(): Promise<SyncState | undefined>;
  /** keeps it whole, in one transaction; refused for another vault or name id than the stored ones */
  save(next: SyncState): Promise<void>;
  /**
   * This device's own lines stored after `afterSeq`, in storing order (each with its storing number), and the highest
   * storing number looked at (`afterSeq` when the log holds nothing later). Needs the record open: each line is opened
   * to read its device (R2-5).
   */
  ownUnsent(afterSeq: number): Promise<{ readonly rows: readonly ChangeRow[]; readonly through: number }>;
  apply(rows: readonly ChangeRow[], opts: ApplyOptions): Promise<Result<ApplyOutcome>>;
  /** takes numbers for `count` new files of a kind: the first, the rest following (takeFileNumbers) */
  takeNumbers(kind: FileCounter, count: number): Promise<number>;
  /** takes the sequence for this device's next manifest (takeManifestSeq) */
  takeManifestSeq(): Promise<number>;
  /** the removed list kept on this device (readRemoved) */
  removed(): Promise<RemovedEntry[]>;
  /** adds entries already checked against VK to it, and returns the whole list (keepRemoved) */
  keepRemoved(entries: readonly RemovedEntry[]): Promise<RemovedEntry[]>;
  /** how many lines wait for a newer app (record/waiting.ts) */
  waiting(): Promise<number>;
  /** whether an update refused waiting lines not yet told; the mark goes as it is read (told once, ask A3) */
  takeRefusedAfterUpdate(): Promise<boolean>;
  /** the vault row and the copies of M this device holds, with when they last changed (undefined: never known) */
  copies(): Promise<{ readonly row: StoredVault; readonly held: HeldWraps }>;
  /**
   * Keeps copies of M adopted from another device's vault file (adoptWraps), in one write: both copies, the vault row
   * moved to the generation given (never below a copy's own), and when they changed. Refused when the vault row is no
   * longer at generation `from` (it changed meanwhile), and for copies that aren't the passphrase then the recovery
   * copy of this vault's master key.
   */
  keepCopies(next: { readonly wraps: readonly StoredWrap[]; readonly at: Hlc | undefined; readonly generation: number }, from: number): Promise<Result<void>>;
  /** what turning sync on made here (name id, sealed device keys, certificate); undefined while sync is off here */
  setup(): Promise<SyncSetup | undefined>;
  /** how far publishing this device's certificate or vault file went */
  published(kind: PublishedKind): Promise<Published | undefined>;
  keepPublished(kind: PublishedKind, p: Published): Promise<void>;
  /** what each skey file read here said (who was given each S version, and after which removals): currentS needs it */
  skeys(): Promise<SkeyInfo[]>;
  /** adds skey files' information, already checked (openSkey); only grows */
  keepSkeys(infos: readonly SkeyInfo[]): Promise<void>;
  /** the VK-signed removed lists held, as signed: every vault file this device writes carries them (K10) */
  removedBlobs(): Promise<KeptBlob[]>;
  /** adds signed removed lists (each already checked against VK); only grows */
  keepRemovedBlobs(blobs: readonly KeptBlob[]): Promise<void>;
  /** the VK-signed certificates of removed devices, as signed: their lines travel in relays, judged by them */
  removedCerts(): Promise<KeptBlob[]>;
  keepRemovedCerts(blobs: readonly KeptBlob[]): Promise<void>;
  /** the seen vector a join by approval was answered with (R2-19): no manifest below it is taken, in step only once reached */
  joinSeen(): Promise<Readonly<Record<string, number>>>;
  /** the wipe mark (record/changes.ts WIPE_MARK): it moves on in the write of every wipe */
  wipeMark(): Promise<number>;
  /** the mark this device's own files were last rewritten at (design §5.6) */
  wipeDone(): Promise<number>;
  keepWipeDone(mark: number): Promise<void>;
  /** of these line ids, the ones the log no longer holds */
  missing(ids: readonly string[]): Promise<Set<string>>;
  /** what a removal or a recovery still owes Drive (R5-3, R5-4); nothing owed when none is kept */
  owed(): Promise<OwedWork>;
  keepOwed(next: OwedWork): Promise<void>;
}

// ---- work owed to Drive (R5-3, R5-4) ----
// What a removal or a recovery after a Drive loss still has to put in Drive, kept on the device before anything goes
// up, so a run cut off part-way (offline, a full Drive, a lock, a crash) finishes at a later run and nothing is done
// twice: `rekey`, a new S still to make after a Drive loss on a vault with removals; `relay`, the devices whose lines
// still go up again as relays; `files`, files whose Drive ids were made before they were kept (a removed list, an skey
// file), created in order once the manifest naming the relays is up. A removal keeps its debt in its own write, a new S
// in the write that keeps it. While anything is owed, no removed device's file is deleted (recover.ts tidy).

const OWED = 'owed';

/** A file owed to Drive: created under `id` (made before it was kept), `bytes` as base64url. */
export interface OwedFile {
  readonly id: string;
  readonly name: string;
  readonly bytes: string;
}

export interface OwedWork {
  readonly rekey: boolean;
  /** device ids */
  readonly relay: readonly string[];
  readonly files: readonly OwedFile[];
}

export const NOTHING_OWED: OwedWork = { rekey: false, relay: [], files: [] };

const BASE64URL = /^[A-Za-z0-9_-]+$/;

export function isOwed(v: unknown): v is OwedWork {
  return isObj(v) && Object.keys(v).length === 3 && typeof v.rekey === 'boolean'
    && Array.isArray(v.relay) && v.relay.every(d => typeof d === 'string' && d !== '')
    && Array.isArray(v.files) && v.files.every(f => isObj(f) && Object.keys(f).length === 3 && isFileId(f.id)
      && typeof f.name === 'string' && f.name !== '' && typeof f.bytes === 'string' && BASE64URL.test(f.bytes));
}

/** The kept debt, or nothing owed; throws when it won't read (a debt is never taken as paid). */
export async function readOwed(db: RecordDb): Promise<OwedWork> {
  const text = await readSync(db, OWED);
  if (text === undefined) return NOTHING_OWED;
  let v: unknown;
  try {
    v = typeof text === 'string' ? JSON.parse(text) : undefined;
  } catch {
    v = undefined;
  }
  if (!isOwed(v)) throw new Error('the work owed to Drive kept on this device won\'t read');
  return v;
}

/** The device row holding `owed`, bound to the vault, for a write that keeps it with other rows. */
export function owedRow(vaultId: string, owed: OwedWork): DeviceRow {
  if (!isOwed(owed)) throw new TypeError('not work owed to Drive');
  return syncRow(vaultId, OWED, JSON.stringify({ rekey: owed.rekey, relay: [...owed.relay], files: owed.files.map(f => ({ id: f.id, name: f.name, bytes: f.bytes })) }));
}

const NAME_ID = 'name_id';
const STATE = 'state';
/** when the copies of M this device holds last changed (design §4.2; ledger 3.4 note (b)), as JSON `[t, c]` */
const HELD_AT = 'held_at';
const DIGEST = /^[0-9a-f]{64}$/;
const FILE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const STATE_KEYS = new Set(['manifestId', 'seq', 'listed', 'uploadedTo', 'entries', 'pending', 'peers', 'unread']);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isCountValue = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const isKind = (v: unknown): v is SegmentKind => v === 'seg' || v === 'relay';
const isFileId = (v: unknown): v is string => typeof v === 'string' && FILE_ID.test(v);
const isDigest = (v: unknown): v is string => typeof v === 'string' && DIGEST.test(v);

function isEntry(v: unknown): v is ManifestEntry {
  return isObj(v) && Object.keys(v).length === 5 && isKind(v.kind) && isFileNumber(v.n) && isFileId(v.fileId)
    && isDigest(v.digest) && isCountValue(v.lines) && v.lines >= 1;
}

function isPending(v: unknown): v is PendingFile {
  return isObj(v) && Object.keys(v).length === 6 && isKind(v.kind) && isFileNumber(v.n) && isFileId(v.fileId)
    && isCountValue(v.from) && isCountValue(v.to) && v.to >= v.from && Array.isArray(v.tries)
    && v.tries.every(t => isObj(t) && Object.keys(t).length === 2 && isDigest(t.digest) && isCountValue(t.lines) && t.lines >= 1);
}

function isPeer(v: unknown): v is PeerState {
  const n = Object.keys(isObj(v) ? v : {}).length;
  return isObj(v) && (n === 4 || (n === 5 && isCountValue(v.through) && (v.through as number) <= (v.seq as number)))
    && isFileId(v.manifestId) && isCountValue(v.seq)
    && Number.isSafeInteger(v.serial) && (v.serial as number) >= 1
    && isObj(v.applied) && Object.keys(v.applied).length === 2 && isCountValue(v.applied.seg) && isCountValue(v.applied.relay);
}

/** When the held copies of M last changed, or undefined when never known; throws when the row won't read. */
async function heldAt(db: RecordDb): Promise<Hlc | undefined> {
  const text = await readSync(db, HELD_AT);
  if (text === undefined) return undefined;
  let v: unknown;
  try {
    v = typeof text === 'string' ? JSON.parse(text) : undefined;
  } catch {
    v = undefined;
  }
  const at = Array.isArray(v) && v.length === 2 ? { t: v[0] as unknown, c: v[1] as unknown } : undefined;
  if (!isHlc(at)) throw new Error('when the copies of M last changed won\'t read');
  return at;
}

type Kept = Omit<SyncState, 'vaultId' | 'tag' | 'nameId'>;

/** The kept part of a state, checked field by field; throws when it won't read. */
function keptOf(text: unknown): Kept {
  let v: unknown;
  try {
    v = typeof text === 'string' ? JSON.parse(text) : undefined;
  } catch {
    v = undefined;
  }
  const fine = isObj(v) && Object.keys(v).every(k => STATE_KEYS.has(k))
    && (v.manifestId === undefined || isFileId(v.manifestId)) && isCountValue(v.seq) && typeof v.listed === 'boolean'
    && isCountValue(v.uploadedTo) && Array.isArray(v.entries) && v.entries.every(isEntry)
    && Array.isArray(v.pending) && v.pending.every(isPending)
    && isObj(v.peers) && Object.entries(v.peers).every(([name, p]) => isNameId(name) && isPeer(p))
    && (v.unread === undefined || (isObj(v.unread) && Object.keys(v.unread).length > 0
      && Object.entries(v.unread).every(([name, why]) => isNameId(name) && (why === 'version' || why === 'key'))));
  if (!fine) throw new Error('the sync state kept on this device won\'t read');
  return v as unknown as Kept;
}

const EMPTY: Kept = { seq: 0, listed: false, uploadedTo: 0, entries: [], pending: [], peers: {} };

/** The kept part only, every field copied out (nothing else of the caller's object is kept). */
function keptText(s: SyncState): string {
  const kept: Kept = {
    ...(s.manifestId !== undefined ? { manifestId: s.manifestId } : {}),
    seq: s.seq, listed: s.listed, uploadedTo: s.uploadedTo, entries: s.entries, pending: s.pending, peers: s.peers,
    ...(s.unread !== undefined && Object.keys(s.unread).length > 0 ? { unread: s.unread } : {}),
  };
  return JSON.stringify(kept);
}

/** The SyncStore over an open record (sync/engine/state.ts's SyncStore is this shape). */
export function syncStore(core: RecordCore): SyncStoreImpl {
  const db = core.db;
  return {
    async state() {
      const [vault, nameId] = await Promise.all([db.vault.get('main'), readSync(db, NAME_ID)]);
      if (!vault || nameId === undefined) return undefined;
      if (!isNameId(nameId)) throw new Error('the sync name id kept on this device won\'t read');
      const text = await readSync(db, STATE);
      const kept = text === undefined ? EMPTY : keptOf(text);
      return { vaultId: vault.vault_id, tag: await vaultTag(vault.vault_id), nameId, ...kept };
    },
    async save(next) {
      const text = keptText(next);
      keptOf(text);   // never keeps what it couldn't read back
      await db.transaction('rw', db.vault, db.device, async () => {
        const vault = await db.vault.get('main');
        if (!vault || vault.vault_id !== next.vaultId) throw new Error('the sync state is for another vault');
        if ((await readSync(db, NAME_ID)) !== next.nameId) throw new Error('the sync state is for another name id');
        await db.device.put(syncRow(vault.vault_id, STATE, text));
      });
    },
    async ownUnsent(afterSeq) {
      const session = core.session;
      if (!session) throw new Error('the record is locked');
      const rows: ChangeRow[] = [];
      let through = afterSeq;
      for (const stored of await db.changes.where('seq').above(afterSeq).sortBy('seq')) {
        through = Math.max(through, stored.seq ?? through);
        const { seq: _seq, ...row } = stored;
        let device: string;
        try {
          device = (await openLine(session.cipher, row)).device;
        } catch {
          continue;   // a line that won't open is no line this device can vouch for as its own
        }
        if (device === session.deviceId) rows.push(stored);
      }
      return { rows, through };
    },
    apply: (rows, opts) => core.apply(rows, opts),
    takeNumbers: (kind, count) => takeFileNumbers(db, kind, count),
    takeManifestSeq: () => takeManifestSeq(db),
    removed: () => readRemoved(db),
    keepRemoved: entries => keepRemoved(db, entries),
    waiting: () => waitingCount(db),
    takeRefusedAfterUpdate: () => db.transaction('rw', db.device, async () => {
      const row = await db.device.get(REFUSED_AFTER_UPDATE);
      if (row === undefined) return false;
      await db.device.delete(REFUSED_AFTER_UPDATE);
      return Number(row.value) > 0;
    }),
    async copies() {
      const [vault, passphrase, recovery, at] = await db.transaction('r', db.vault, db.wrappers, db.device, () =>
        Promise.all([db.vault.get('main'), db.wrappers.get('passphrase'), db.wrappers.get('recovery'), heldAt(db)]));
      if (!vault) throw new Error('no vault');
      // a full device joined by approval holds no copy of M until it adopts them from a vault file (ledger 286 (d))
      if ((passphrase === undefined) !== (recovery === undefined)) throw new Error('the vault is incomplete');
      const wraps = passphrase && recovery ? [passphrase, recovery] : [];
      return { row: vault, held: { wraps, ...(at !== undefined ? { at } : {}) } };
    },
    keepCopies: (next, from) => core.write({
      tables: ['wrappers', 'vault', 'device'],
      async prepare(_session, stamp) {
        const vault = await db.vault.get('main');
        if (!vault) return invalid('no vault');
        if (vault.generation !== from) return invalid('the vault changed meanwhile');
        const [p, r] = next.wraps;
        if (next.wraps.length !== 2 || p?.method !== 'passphrase' || r?.method !== 'recovery' || p.kid !== vault.kid || r.kid !== vault.kid) {
          return invalid('not the passphrase copy then the recovery copy of this vault\'s master key');
        }
        if (next.at !== undefined && !isHlc(next.at)) return invalid('not a clock reading');
        // a copy made on a device whose row had moved further keeps its own generation; the row is never behind it,
        // so this device's vault file (copies made at or before its generation) can always be written
        const generation = Math.max(next.generation, vault.generation, p.generation, r.generation);
        const puts: Put[] = [
          { table: 'wrappers', row: p }, { table: 'wrappers', row: r },
          { table: 'vault', row: { ...vault, generation, updated_at: stamp.updated_at } },
        ];
        if (next.at !== undefined) puts.push({ table: 'device', row: syncRow(vault.vault_id, HELD_AT, JSON.stringify([next.at.t, next.at.c])) });
        return {
          puts,
          check: async () => ((await db.vault.get('main'))?.generation === from ? undefined : invalid('the vault changed meanwhile')),
          apply: () => {},
          value: undefined,
        };
      },
    }),
    setup: () => readSetup(db),
    published: kind => readPublished(db, kind),
    keepPublished: (kind, p) => keepPublished(db, kind, p),
    skeys: () => readSkeys(db),
    keepSkeys: infos => keepList(db, SKEYS, isSkeyInfo, infos, skeyKey),
    removedBlobs: () => readList(db, REMOVED_BLOBS, isBlob),
    keepRemovedBlobs: blobs => keepList(db, REMOVED_BLOBS, isBlob, blobs, blobKey),
    removedCerts: () => readList(db, REMOVED_CERTS, isBlob),
    keepRemovedCerts: blobs => keepList(db, REMOVED_CERTS, isBlob, blobs, blobKey),
    joinSeen: () => readJoinSeen(db),
    wipeMark: () => wipeMarkOf(db),
    async wipeDone() {
      const v = await readSync(db, WIPE_DONE);
      return typeof v === 'number' ? v : 0;
    },
    keepWipeDone: mark => writeSync(db, WIPE_DONE, mark),
    async missing(ids) {
      const held = await db.changes.bulkGet([...ids]);
      return new Set(ids.filter((_, i) => held[i] === undefined));
    },
    owed: () => readOwed(db),
    keepOwed: next => db.transaction('rw', db.vault, db.device, async () => {
      const vault = await db.vault.get('main');
      if (!vault) throw new Error('no vault to bind a sync row to');
      await db.device.put(owedRow(vault.vault_id, next));
    }),
  };
}

// ---- kept lists: skey information, signed removed lists, removed devices' certificates (plan Task 5.4) ----
// Each is a JSON array in one bound sync row that only grows (an item already kept is kept once). One that won't read
// throws: it is never taken as empty.

const SKEYS = 'skeys';
const REMOVED_BLOBS = 'removed_blobs';
const REMOVED_CERTS = 'removed_certs';
const JOIN_SEEN = 'join_seen';
const WIPE_DONE = 'wipe_done';
const WORDS_OFF_ROW = 'words_off';

const isHolder = (v: unknown): boolean => isObj(v) && Object.keys(v).length === 2 && typeof v.device === 'string' && v.device !== '' && isNameId(v.nameId);

/** Whether a value is an skey file's information as openSkey gives it. */
export function isSkeyInfo(v: unknown): v is SkeyInfo {
  return isObj(v) && Object.keys(v).length === 5 && typeof v.sId === 'string' && v.sId !== '' && Number.isSafeInteger(v.madeAt)
    && isHolder(v.writer) && Array.isArray(v.recipients) && v.recipients.every(isHolder)
    && Array.isArray(v.after) && v.after.every(d => typeof d === 'string' && d !== '');
}

const skeyKey = (i: SkeyInfo): string => `${i.sId}|${i.writer.nameId}`;
const blobKey = (b: KeptBlob): string => `${b.body}.${b.sig}`;

async function readList<T>(db: RecordDb, name: string, check: (v: unknown) => v is T): Promise<T[]> {
  const list = await readJson(db, name, (v: unknown): v is T[] => Array.isArray(v) && v.every(check));
  return list ?? [];
}

function keepList<T>(db: RecordDb, name: string, check: (v: unknown) => v is T, items: readonly T[], key: (t: T) => string): Promise<void> {
  if (!items.every(check)) return Promise.reject(new TypeError(`not what ${name} keeps`));
  return db.transaction('rw', db.vault, db.device, async () => {
    const vault = await db.vault.get('main');
    if (!vault) throw new Error('no vault to bind a sync row to');
    const held = await readList(db, name, check);
    const seen = new Set(held.map(key));
    const added: T[] = [];
    for (const i of items) {
      if (seen.has(key(i))) continue;
      seen.add(key(i));
      added.push(i);
    }
    if (added.length === 0) return;
    await db.device.put(syncRow(vault.vault_id, name, JSON.stringify([...held, ...added])));
  });
}

/** The skey files' information kept on this device. */
export function readSkeys(db: RecordDb): Promise<SkeyInfo[]> {
  return readList(db, SKEYS, isSkeyInfo);
}

const isSeen = (v: unknown): v is Record<string, number> => isObj(v) && Object.entries(v).every(([k, n]) => isNameId(k) && isCountValue(n));

async function readJoinSeen(db: RecordDb): Promise<Readonly<Record<string, number>>> {
  return (await readJson(db, JOIN_SEEN, isSeen)) ?? {};
}

/** The wipe mark: moved on (record/changes.ts WIPE_MARK) in the write of every wipe. */
async function wipeMarkOf(db: RecordDb): Promise<number> {
  const v = Number((await db.device.get(WIPE_MARK))?.value ?? 0);
  return Number.isSafeInteger(v) && v > 0 ? v : 0;
}

/** Whether this device joined without the words (design §3.3): it never offers the passphrase, and holds no copy of M. */
async function isWordsOff(db: RecordDb): Promise<boolean> {
  return (await readSync(db, WORDS_OFF_ROW)) === true;
}

/** Whether this device's record says it holds no words (a words-off join kept it; it outlasts the device copies). */
export const readWordsOff = (db: RecordDb): Promise<boolean> => isWordsOff(db);

/** This device's id (the device row the core reads at unlock), or undefined before one was made. */
export async function readDeviceId(db: RecordDb): Promise<string | undefined> {
  const v = (await db.device.get('device_id'))?.value;
  return typeof v === 'string' && v !== '' ? v : undefined;
}

/** The vault row as stored, or undefined before first run (or a join) made one. Reads nothing else. */
export function readVaultRow(db: RecordDb): Promise<StoredVault | undefined> {
  return db.vault.get('main');
}

// ---- storing a join (design §3.4, §6.3; plan Task 5.4; ledger notes 164, 197, K8) ----
// What a finished join leaves, kept in one transaction while the record is locked (the joining device has no open
// record yet: a new device has none at all, a re-joining one lost its own unlock):
// - a new device: the vault row and its device id, then the sync rows below;
// - a record of another vault: the caller saved its locked export first (replaceAfterExport); every table is cleared,
//   then as a new device;
// - a record of this vault that isn't a re-join (a restore took a new device id, design §5.7): the record is kept;
//   the vault row is taken when it is newer;
// - a re-join (same vault, device id and name id, R2-9): the record, the name id, the cursors, the counters and the
//   upload state are kept; the device keys and the certificate are replaced; the vault row is taken when newer.
// Always: the name id, the certificate as VK signed it, the removed list (checked entries and the signed lists), the
// removed devices' certificates, the seen vector of an approval. A full device keeps its device keys sealed under M; one
// joined by passphrase keeps the copies of M with when they changed (held_at). A words-off device keeps a row saying
// so and NO copy of M: any `wrappers` row is removed, so the passphrase door can't be reached on it (K8).

/** What a finished join keeps. */
export interface JoinRows {
  readonly vault: StoredVault;
  readonly deviceId: string;
  readonly nameId: string;
  readonly cert: KeptBlob;
  readonly wordsOff: boolean;
  /** a full device's device keys sealed under M */
  readonly devkeys?: Envelope;
  /** a passphrase join: the passphrase copy then the recovery copy of M, and when they changed */
  readonly wraps?: readonly StoredWrap[];
  readonly heldAt?: Hlc;
  readonly removed: readonly RemovedEntry[];
  readonly removedBlobs: readonly KeptBlob[];
  readonly removedCerts: readonly KeptBlob[];
  readonly seen: Readonly<Record<string, number>>;
}

export type JoinMode = 'new' | 'replace' | 'same-vault' | 'rejoin';

export const NOT_LOCKED = 'the record must be locked to take in a join';
/** A words-off join refused on a record that holds the words: clear this app's data to join without them. */
export const WORDS_HELD = 'this record holds the words: a device without them joins with an empty record';

/** Keeps a finished join (see above). Refused while the record is open, and for a mode the record doesn't fit. */
export function keepJoin(core: RecordCore, rows: JoinRows, mode: JoinMode): Promise<Result<void>> {
  const db = core.db;
  return core.serial(async (): Promise<Result<void>> => {
    if (core.session) return invalid(NOT_LOCKED);
    if (!isNameId(rows.nameId) || !isBlob(rows.cert) || (rows.devkeys !== undefined && !isEnvelopeValue(rows.devkeys))) return invalid('not what a join makes');
    if (rows.wordsOff === (rows.devkeys !== undefined)) return invalid('a full device keeps its device keys, a words-off one does not');
    if (rows.wordsOff && rows.wraps !== undefined) return invalid('a words-off device holds no copy of M');
    // a record of this vault from before (a restore) holds the words in its rows and lines: it can't stay on a device
    // that is to hold none (design §3.3); such a device joins with an empty record (a re-join keeps its kind anyway)
    if (rows.wordsOff && mode === 'same-vault') return invalid(WORDS_HELD);
    if (!rows.removed.every(isRemovedEntry) || !isSeen(rows.seen)) return invalid('not what a join makes');
    const tables = db.tables.map(t => t.name);
    return db.transaction('rw', tables, async (): Promise<Result<void>> => {
      const held = await db.vault.get('main');
      const deviceId = await readDeviceId(db);
      if (mode === 'new' && held !== undefined) return invalid('this record is not empty');
      if (mode === 'replace' && (held === undefined || held.vault_id === rows.vault.vault_id)) return invalid('not a record of another vault');
      if ((mode === 'same-vault' || mode === 'rejoin') && (held === undefined || held.vault_id !== rows.vault.vault_id || held.kid !== rows.vault.kid)) return invalid('not a record of this vault');
      if ((mode === 'same-vault' || mode === 'rejoin') && deviceId !== rows.deviceId) return invalid('the join is for another device id');
      if (mode === 'rejoin' && (await readSync(db, NAME_ID)) !== rows.nameId) return invalid('a re-join keeps its name id');
      if (mode === 'same-vault' && (await readSync(db, NAME_ID)) !== undefined) return invalid('this device syncs already');
      if (mode === 'replace') for (const t of tables) await db.table(t).clear();
      const id = rows.vault.vault_id;
      if (held === undefined || mode === 'replace' || rows.vault.generation > held.generation) await db.vault.put(rows.vault);
      if (mode === 'new' || mode === 'replace') await db.device.put({ key: 'device_id', value: rows.deviceId });
      if (rows.wordsOff) {
        await db.wrappers.clear();
        await db.device.put(syncRow(id, WORDS_OFF_ROW, true));
        await db.device.delete(keyOf(DEVKEYS));
      } else {
        await db.device.put(syncRow(id, DEVKEYS, JSON.stringify(rows.devkeys)));
        await db.device.delete(keyOf(WORDS_OFF_ROW));
      }
      if (rows.wraps !== undefined) {
        const [p, r] = rows.wraps;
        if (rows.wraps.length !== 2 || p?.method !== 'passphrase' || r?.method !== 'recovery' || p.kid !== rows.vault.kid || r.kid !== rows.vault.kid) throw new TypeError('not the passphrase copy then the recovery copy of this vault\'s master key');
        await db.wrappers.bulkPut([p, r]);
        if (rows.heldAt !== undefined) await db.device.put(heldAtRow(id, rows.heldAt));
      }
      await db.device.put(syncRow(id, NAME_ID, rows.nameId));
      await db.device.put(syncRow(id, CERT, JSON.stringify(rows.cert)));
      if (Object.keys(rows.seen).length > 0) await db.device.put(syncRow(id, JOIN_SEEN, JSON.stringify(rows.seen)));
      return saved(undefined);
    }).then(async r => {
      if (r.kind !== 'Saved') return r;
      // the lists only grow: added after the rows they are bound to are in place
      await keepRemoved(db, rows.removed);
      await keepList(db, REMOVED_BLOBS, isBlob, rows.removedBlobs, blobKey);
      await keepList(db, REMOVED_CERTS, isBlob, rows.removedCerts, blobKey);
      return r;
    });
  });
}

/**
 * Keeps a new S made on this full device without a removal (planRekey: after a Drive loss took the skey files, so a
 * device joining afterwards learns which version is safe), in one write: the vault row holding it. Then its skey
 * information is added to what is kept.
 */
export async function keepRekey(core: RecordCore, rows: { readonly vault: StoredVault; readonly from: number; readonly skey: SkeyInfo; readonly owed: OwedWork }): Promise<Result<void>> {
  const db = core.db;
  const kept = await core.write({
    tables: ['vault', 'device'],
    async prepare() {
      const vault = await db.vault.get('main');
      if (!vault) return invalid('no vault');
      if (vault.generation !== rows.from) return invalid('the vault changed meanwhile');
      if (rows.vault.vault_id !== vault.vault_id || rows.vault.kid !== vault.kid || rows.vault.generation <= rows.from) return invalid('not this vault\'s next row');
      if (!isSkeyInfo(rows.skey) || !isOwed(rows.owed)) return invalid('not what a new sync key makes');
      return {
        // the skey file still to create is kept in the same write as the S it hands out (R5-4)
        puts: [{ table: 'vault', row: rows.vault }, { table: 'device', row: owedRow(vault.vault_id, rows.owed) }],
        check: async () => ((await db.vault.get('main'))?.generation === rows.from ? undefined : invalid('the vault changed meanwhile')),
        apply: () => {},
        value: undefined,
      };
    },
  });
  if (kept.kind !== 'Saved') return kept;
  await keepList(db, SKEYS, isSkeyInfo, [rows.skey], skeyKey);
  return kept;
}

// ---- keeping a removal (design §3.5; plan Task 5.4, removeDevice) ----

/** What a removal keeps on the remover before anything goes to Drive (removal.ts step 1). */
export interface RemovalRows {
  /** the vault row holding S′ (generation moved on) */
  readonly vault: StoredVault;
  /** the generation the row had when the removal was planned: refused if it moved meanwhile */
  readonly from: number;
  readonly entries: readonly RemovedEntry[];
  readonly removedBlob: KeptBlob;
  readonly removedCerts: readonly KeptBlob[];
  readonly skey: SkeyInfo;
  /** what the removal owes Drive from now on (its relays, the removed list's file, S′'s skey file): kept in the same write (R5-3) */
  readonly owed: OwedWork;
}

/**
 * Keeps a removal planned on this full device, in one write: the vault row with S′, the removed list (which only
 * grows) and the work it owes Drive. Then the signed list, the removed devices' certificates and S′'s skey information are added to what is kept.
 */
export async function keepRemoval(core: RecordCore, rows: RemovalRows): Promise<Result<void>> {
  const db = core.db;
  const kept = await core.write({
    tables: ['vault', 'device'],
    async prepare() {
      const vault = await db.vault.get('main');
      if (!vault) return invalid('no vault');
      if (vault.generation !== rows.from) return invalid('the vault changed meanwhile');
      if (rows.vault.vault_id !== vault.vault_id || rows.vault.kid !== vault.kid || rows.vault.generation <= rows.from) return invalid('not this vault\'s next row');
      if (!rows.entries.every(isRemovedEntry) || !isSkeyInfo(rows.skey) || !isBlob(rows.removedBlob) || !isOwed(rows.owed)) return invalid('not what a removal makes');
      const all = mergeRemoved(await readRemoved(db), rows.entries);
      return {
        puts: [
          { table: 'vault', row: rows.vault },
          { table: 'device', row: syncRow(vault.vault_id, REMOVED, JSON.stringify(all)) },
          { table: 'device', row: owedRow(vault.vault_id, rows.owed) },
        ],
        check: async () => ((await db.vault.get('main'))?.generation === rows.from ? undefined : invalid('the vault changed meanwhile')),
        apply: () => {},
        value: undefined,
      };
    },
  });
  if (kept.kind !== 'Saved') return kept;
  await keepList(db, REMOVED_BLOBS, isBlob, [rows.removedBlob], blobKey);
  await keepList(db, REMOVED_CERTS, isBlob, rows.removedCerts, blobKey);
  await keepList(db, SKEYS, isSkeyInfo, [rows.skey], skeyKey);
  return kept;
}

// ---- turning sync on, and what this device publishes (design §3.6, §4.2, §6.3; plan Task 5.3) ----
// Turning sync on keeps, in one write: the vault row holding S and VK (its generation moved on by one, refused if the
// row changed meanwhile), this device's name id, its device keys sealed under M (`sync_devkeys`), its VK-signed
// certificate (`sync_cert`), and when its copies of M last changed (`sync_held_at`, a fresh tick of the order clock,
// ledger 3.4 note (b): an unset reading would adopt any vault file of this vault). Then, as each goes up, what it has
// published: its certificate file and its vault file, each under the Drive id kept before its create, so a turn-on or
// a republish cut off anywhere resumes under the same id and never leaves a second copy. None of it is exported or in
// a backup; a restore clears it all with every other sync row.

/** A signed body kept as text (base64url): the certificate VK signed for this device, exactly as signed. */
export interface KeptBlob {
  readonly body: string;
  readonly sig: string;
}

/** What turning sync on (or a join) made on this device: its name id, its device keys sealed under M, its certificate. */
export interface SyncSetup {
  readonly nameId: string;
  /** a full device's device keys sealed under M; a words-off device keeps them inside its device copy instead */
  readonly devkeys?: Envelope;
  readonly cert: KeptBlob;
  /** a device joined without the words (design §3.3) */
  readonly wordsOff: boolean;
}

/** A file this device publishes, by Drive id: `done` once created (or updated) and its answer heard. */
export interface Published {
  readonly id: string;
  readonly done: boolean;
  /** the certificate file: the serial it carries */
  readonly serial?: number;
  /** the vault file: the row's generation, and when the copies of M it carries last changed */
  readonly generation?: number;
  readonly at?: readonly [number, number];
  /** the vault file it replaces: the new one is created first, then the old one deleted (R2-17) */
  readonly old?: string;
}

/** The files a device publishes beside its segments and manifest. */
export type PublishedKind = 'cert' | 'vault';

const DEVKEYS = 'devkeys';
const CERT = 'cert';
const PUBLISHED: Readonly<Record<PublishedKind, string>> = { cert: 'cert_file', vault: 'vault_file' };
const B64 = /^[A-Za-z0-9_-]+$/;

const isEnvelopeValue = (v: unknown): v is Envelope => isObj(v) && Object.keys(v).length === 4 && typeof v.v === 'number'
  && typeof v.k === 'string' && typeof v.iv === 'string' && typeof v.ct === 'string';
const isBlob = (v: unknown): v is KeptBlob => isObj(v) && Object.keys(v).length === 2 && typeof v.body === 'string'
  && B64.test(v.body) && typeof v.sig === 'string' && B64.test(v.sig);

function isPublished(v: unknown): v is Published {
  if (!isObj(v) || !isFileId(v.id) || typeof v.done !== 'boolean') return false;
  if (!Object.keys(v).every(k => ['id', 'done', 'serial', 'generation', 'at', 'old'].includes(k))) return false;
  if (v.serial !== undefined && !(Number.isSafeInteger(v.serial) && (v.serial as number) >= 1)) return false;
  if (v.generation !== undefined && !(Number.isSafeInteger(v.generation) && (v.generation as number) >= 1)) return false;
  if (v.at !== undefined && !(Array.isArray(v.at) && v.at.length === 2 && isHlc({ t: v.at[0], c: v.at[1] }))) return false;
  return v.old === undefined || isFileId(v.old);
}

/** A sync row holding JSON, read and checked; undefined when there is none; throws when it won't read. */
async function readJson<T>(db: RecordDb, name: string, check: (v: unknown) => v is T): Promise<T | undefined> {
  const text = await readSync(db, name);
  if (text === undefined) return undefined;
  let v: unknown;
  try {
    v = typeof text === 'string' ? JSON.parse(text) : undefined;
  } catch {
    v = undefined;
  }
  if (!check(v)) throw new Error(`the sync row ${name} kept on this device won't read`);
  return v;
}

/** What turning sync on made here, or undefined while it hasn't (sync off on this device). Throws when a row won't read. */
export async function readSetup(db: RecordDb): Promise<SyncSetup | undefined> {
  const nameId = await readSync(db, NAME_ID);
  if (nameId === undefined) return undefined;
  if (!isNameId(nameId)) throw new Error('the sync name id kept on this device won\'t read');
  const [devkeys, cert, wordsOff] = await Promise.all([readJson(db, DEVKEYS, isEnvelopeValue), readJson(db, CERT, isBlob), isWordsOff(db)]);
  if (cert === undefined || (devkeys === undefined && !wordsOff)) return undefined;
  return { nameId, cert, wordsOff, ...(devkeys !== undefined ? { devkeys } : {}) };
}

/** The file of this kind this device publishes, as far as it went; undefined when it never started. */
export function readPublished(db: RecordDb, kind: PublishedKind): Promise<Published | undefined> {
  return readJson(db, PUBLISHED[kind], isPublished);
}

/** Keeps how far publishing a file went (bound to the vault stored now). */
export async function keepPublished(db: RecordDb, kind: PublishedKind, p: Published): Promise<void> {
  if (!isPublished(p)) throw new TypeError('not a published file');
  await writeSync(db, PUBLISHED[kind], JSON.stringify(p));
}

/**
 * The device the vault's version-1 lines carry (the vault's origin, `sync_origin`: the only device whose version-1
 * lines other devices accept), or this device's own id when the log holds none (a vault made by 0.2.0). After a
 * restore the device id is new while the old lines keep the old one, so the lines decide, never `device_id` (ledger
 * notes 113, 147). Opens lines in storing order up to the first version-1 line; needs the record open.
 */
export async function vaultOrigin(core: RecordCore): Promise<string> {
  const session = core.session;
  if (!session) throw new Error('the record is locked');
  for (const stored of await core.db.changes.orderBy('seq').toArray()) {
    const { seq: _seq, ...row } = stored;
    let line;
    try {
      line = await openLine(session.cipher, row);
    } catch {
      continue;
    }
    if (line.v === 1) return line.device;
  }
  return session.deviceId;
}

/** What turning sync on keeps, in one write. */
export interface TurnOnRows {
  /** the vault row holding S and VK: one generation on from `from` when they were made now, else the row as it is */
  readonly vault: StoredVault;
  /** the generation the row had when the keys were opened: refused if it moved meanwhile */
  readonly from: number;
  readonly nameId: string;
  readonly devkeys: Envelope;
  readonly cert: KeptBlob;
}

/**
 * Keeps sync turned on, in one write: the vault row, the name id, the sealed device keys, the certificate, and when the
 * copies of M last changed (a fresh tick of the order clock, returned). Refused when the vault row is no longer at
 * generation `from`, for a row that isn't this vault's next one or holds no sync keys, and when sync is already on here.
 */
export function keepTurnOn(core: RecordCore, next: TurnOnRows): Promise<Result<Hlc>> {
  const db = core.db;
  return core.write({
    tables: ['vault', 'device'],
    async prepare(_session, stamp, clock) {
      const vault = await db.vault.get('main');
      if (!vault) return invalid('no vault');
      if (vault.generation !== next.from) return invalid('the vault changed meanwhile');
      const made = vault.keys.s === undefined;
      if (next.vault.vault_id !== vault.vault_id || next.vault.kid !== vault.kid || next.vault.generation !== next.from + (made ? 1 : 0)) {
        return invalid('not this vault\'s next row');
      }
      if (next.vault.keys.s === undefined || next.vault.keys.v === undefined) return invalid('a row without sync keys');
      if ((await readSync(db, NAME_ID)) !== undefined) return invalid('sync is already on here');
      if (!isNameId(next.nameId) || !isEnvelopeValue(next.devkeys) || !isBlob(next.cert)) return invalid('not what turning sync on makes');
      const at = clock.next();
      const id = vault.vault_id;
      const puts: Put[] = [
        { table: 'device', row: syncRow(id, NAME_ID, next.nameId) },
        { table: 'device', row: syncRow(id, DEVKEYS, JSON.stringify(next.devkeys)) },
        { table: 'device', row: syncRow(id, CERT, JSON.stringify(next.cert)) },
        { table: 'device', row: heldAtRow(id, at) },
      ];
      if (made) puts.unshift({ table: 'vault', row: { ...next.vault, updated_at: stamp.updated_at } });
      return {
        puts,
        check: async () => ((await db.vault.get('main'))?.generation === next.from ? undefined : invalid('the vault changed meanwhile')),
        apply: () => {},
        value: at,
      };
    },
  });
}

/**
 * Keeps a new vault row made under M while unlocked (a version of S another device boxed to this one,
 * addReceivedSyncKey). Refused when the row is no longer at generation `from`, or for a row that isn't this vault's next one.
 */
export function keepVaultRow(core: RecordCore, next: StoredVault, from: number): Promise<Result<void>> {
  const db = core.db;
  return core.write({
    tables: ['vault'],
    async prepare(_session, stamp) {
      const vault = await db.vault.get('main');
      if (!vault) return invalid('no vault');
      if (vault.generation !== from) return invalid('the vault changed meanwhile');
      if (next.vault_id !== vault.vault_id || next.kid !== vault.kid || next.generation <= from) return invalid('not this vault\'s next row');
      return {
        puts: [{ table: 'vault', row: { ...next, updated_at: stamp.updated_at } }],
        check: async () => ((await db.vault.get('main'))?.generation === from ? undefined : invalid('the vault changed meanwhile')),
        apply: () => {},
        value: undefined,
      };
    },
  });
}

/**
 * Whether every row has its line in the log (the baseline finished, `log_baseline`), finishing it first if it isn't
 * (a record just made by first run has not run it yet; it does nothing once done). Until it has, the log doesn't hold
 * the whole record, so sync neither uploads nor applies anything (ledger N2/N3: rows rebuilt from registers must find
 * every row's lines). A baseline a lock cuts off part-way reads as not ready and carries on at the next unlock.
 */
export async function logReady(core: RecordCore): Promise<boolean> {
  if (core.session) await runBaseline(core);
  return (await core.db.device.get(LOG_BASELINE))?.value === 'done';
}

/** Kinds of line that start a row's life (create, baseline, recreate): what a device vouches for a row with. */
const STARTS: ReadonlySet<string> = new Set(['create', 'baseline', 'recreate']);

/** Whether a line under `ref` starts the row's life and was written by `device` (a line that won't open says no). */
async function startedBy(core: RecordCore, ref: string, device: string): Promise<boolean> {
  const session = core.session;
  if (!session) return false;
  for (const row of await core.db.changes.where('[ref+at]').between([ref, Dexie.minKey], [ref, Dexie.maxKey]).toArray()) {
    const { seq: _seq, ...line } = row;
    try {
      const opened = await openLine(session.cipher, line);
      if (opened.device === device && STARTS.has(opened.kind)) return true;
    } catch {
      // a line that won't open vouches for nothing
    }
  }
  return false;
}

/**
 * The first turn-on's baseline for an old writer's rows (design §5.7; the 6.1 large-upload ruling, 5 Dec). A device
 * uploads only its own lines, and only a certified device vouches for lines (§3.6, R2-5), so lines a record holds from
 * a writer with no certificate in the vault (the device a backup came from, when it never synced; this device itself
 * before a restore made it a new writer) would never reach Drive: a record restored from a backup made before sync
 * was on would go up empty. At the first turn-on of a vault (no file of it in the folder, so no device holds a
 * certificate in it but this one, which is about to), every live row no line of this device starts (create, baseline,
 * recreate) gets one `baseline` line written by this device: its current state, every field in its own key (habit
 * days, diary rows, planner rows alike), naming as its base every head this device holds, so it replaces them here and
 * shows nothing twice. A row the old writer started and this device then changed counts too: its later lines alone
 * would not rebuild the row elsewhere. The old writer's lines, its usage and restore lines included, stay on this
 * device and are never sent. Written in batches, each its own write; a row that has its baseline is skipped, so a run
 * cut off part-way carries on and a second run writes nothing. Returns the lines written, or how a write ended.
 */
export async function vouchBaseline(core: RecordCore, batch: number = BASELINE_BATCH): Promise<Result<number>> {
  const session = core.session;
  if (!session) return locked();
  const me = session.deviceId;
  const started = new Set<string>();
  for (const stored of await core.db.changes.toArray()) {
    if (stored.ref === undefined) continue;
    const { seq: _seq, ...row } = stored;
    try {
      const line = await openLine(session.cipher, row);
      if (line.device === me && STARTS.has(line.kind)) started.add(stored.ref);
    } catch {
      // a line that won't open vouches for nothing
    }
  }
  const rows = (await liveRows(core.db)).filter(({ table, row }) => !started.has(refOf(table, plainOf(table, row))));
  const { written, end } = await writeBaselines(core, rows, batch, {
    skip: ref => startedBy(core, ref, me),
    async base(cipher, ref, slot, registers) {
      const held = (await registerWork(core.db, cipher, openLine, core.rules).get(ref))[slot]?.fields ?? {};
      const base: Record<string, ReturnType<typeof baseFor>> = {};
      for (const name of registers) {
        const heads = baseFor(held[name] ?? NO_HEADS);
        if (heads.length > 0) base[name] = heads;
      }
      return base;
    },
  });
  switch (end) {
    case 'Saved': return saved(written);
    case 'Locked': return locked();
    case 'QuotaFull': return { kind: 'QuotaFull' };
    case 'Sealed': return { kind: 'Sealed' };
    case 'Invalid': return invalid('the baseline was refused');
  }
}

/** The device row saying when this device's copies of M last changed: put in the write that changes them (a passphrase change here). */
export function heldAtRow(vaultId: string, at: Hlc): DeviceRow {
  return syncRow(vaultId, HELD_AT, JSON.stringify([at.t, at.c]));
}
