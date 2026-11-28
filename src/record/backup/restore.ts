import { BackupError, CipherError, type BackupCipher, type BackupFailure, type Envelope, type EnvelopeContext, type Secret } from '../../vault/cipher.ts';
import { CHANGE_TAG, TABLE_TAGS, type LockedTable } from '../../vault/tags.ts';
import { OWN_LAST_AT, isQuotaFull, type RecordCore } from '../core.ts';
import { jsonBytes } from '../bytes.ts';
import type { RecordDb, Schema } from '../db.ts';
import { upgradeTables } from '../upgrade.ts';
import type { SnapshotFiles } from '../files.ts';
import { plainOf, rowId } from '../payload.ts';
import { LOG_BASELINE, LOG_WIPE_CHECK, PENDING_RESTORE, wipedLeftovers } from '../changes.ts';
import type { ChangeRow, VaultRow } from '../rows.ts';
import { SEQ_NEXT, numberJoined, numberRestored } from '../seq.ts';
import { REGISTERS_STALE } from '../registers.ts';
import { clearSync } from '../ops/sync.ts';
import { REFUSED_AFTER_UPDATE, WAITING_PREFIX, waitingRow } from '../waiting.ts';
import { knowsTable } from '../../sync/merge/rules.ts';
import { BODY_TABLES, gunzip, gzip, parseBody, readRaw, type StoredRows } from './body.ts';
import { SAFETY, keepCopy } from './copies.ts';
import { sealBackup, type SealedBackup } from './export.ts';
import { LOG_FORMAT, readFrame, type BackupHeader, type LogFile } from './format.ts';
import { LOG_ARCHIVE, LOG_DIR, NO_CURSOR, cursorValue, digestOf, moveStrays, parseCursor, parseMonth, removeWordy, type LogCursor, type LogRange } from './monthLog.ts';
import { LATEST, SNAPSHOT_SEQ, writeSnapshot } from './snapshot.ts';

// Restore, in two phases. First everything is checked, outside any transaction: the file opens
// with the secret, its header agrees with its vault, and every locked value inside opens under the
// file's own keys. Then one transaction clears the record and writes the file's rows exactly as
// they are stored.

export interface CheckedBackup {
  readonly header: BackupHeader;
  /** the file's rows, its change log joined by the lines of every month file that checked out */
  readonly tables: StoredRows;
  /** the month files joined, in the order the header names them, each with the ids of the lines it holds */
  readonly joined: readonly JoinedMonth[];
}

/** A month file joined to a restore: which lines it holds, by id, never by their times (log format 1 or 2). */
export interface JoinedMonth {
  readonly name: string;
  readonly sha256: string;
  readonly ids: ReadonlySet<string>;
}

/** A month file the backup's header names, read from this phone with a matching digest. */
export interface MonthFile {
  readonly name: string;
  readonly sha256: string;
  readonly bytes: Uint8Array;
}

const LOCKED_TABLES: readonly LockedTable[] = ['settings', 'habits', 'observations', 'days', 'entries', 'notyet', 'cues', 'reviews'];

const damaged = () => new BackupError('damaged');

const isEnvelope = (v: unknown): v is Envelope =>
  typeof v === 'object' && v !== null && typeof (v as Envelope).v === 'number' && typeof (v as Envelope).k === 'string'
  && typeof (v as Envelope).iv === 'string' && typeof (v as Envelope).ct === 'string';

type Sealed = { readonly ctx: EnvelopeContext; readonly env: Envelope };

/** A change-log line's shape: its id, exactly one sealed slot, plain ref and time of the right kind. */
function lineValue(row: Readonly<Record<string, unknown>>): Sealed {
  const slots = (['r', 'w'] as const).filter(slot => row[slot] !== undefined);
  if (typeof row.id !== 'string' || row.id === '' || slots.length !== 1) throw damaged();
  if ((row.ref !== undefined && typeof row.ref !== 'string') || (row.at !== undefined && typeof row.at !== 'number')) throw damaged();
  const slot = slots[0] ?? 'r';
  const env = row[slot];
  if (!isEnvelope(env)) throw damaged();
  return { ctx: { table: CHANGE_TAG, id: row.id, slot }, env };
}

/**
 * Phase 1: opens and checks a backup, writing nothing. Rejects with a BackupError. Month files
 * (the phone's own copy keeps the log's finished months beside it) are joined when they check out;
 * one that doesn't is left out, and never stops the restore.
 */
export async function checkBackup(file: Uint8Array, secret: Secret, backupCipher: BackupCipher, monthFiles: readonly MonthFile[] = []): Promise<CheckedBackup> {
  const { header, headerBytes, iv, ct } = readFrame(file);
  const opened = await backupCipher.openBody(headerBytes, iv, ct, header.wrappers, secret);
  const tables = parseBody(await gunzip(opened.body), header.schema_version);
  const vault = tables.vault[0] as VaultRow | undefined;
  if (tables.vault.length !== 1 || vault?.key !== 'main' || vault.vault_id !== header.vault_id || vault.kid !== header.kid
    || vault.generation !== header.generation || header.wrappers.passphrase.kid !== vault.kid || header.wrappers.recovery.kid !== vault.kid) throw damaged();
  // every row's shape first, so a refusal here leaves no test-open running
  const values: { readonly ctx: EnvelopeContext; readonly env: Envelope }[] = [];
  for (const table of LOCKED_TABLES) {
    for (const row of tables[table] as readonly Record<string, unknown>[]) {
      const slots = (['r', 'w'] as const).filter(slot => row[slot] !== undefined);
      if (row.deleted_at !== undefined && slots.length > 0) throw damaged();     // a tombstone never carries a locked value
      let id: string;
      try {
        id = rowId(table, plainOf(table, row));
      } catch {
        throw damaged();
      }
      for (const slot of slots) {
        const env = row[slot];
        if (!isEnvelope(env)) throw damaged();
        values.push({ ctx: { table: TABLE_TAGS[table], id, slot }, env });
      }
    }
  }
  for (const row of tables.changes as readonly Record<string, unknown>[]) values.push(lineValue(row));
  try {
    // W and R are opened even when the file holds no locked value, so a file whose keys can't be
    // opened as unlock opens them is refused here, before anything is written
    await opened.openKeys(vault);
    await Promise.all(values.map(({ ctx, env }) => opened.testOpen(vault, ctx, env)));
  } catch (e) {
    throw new BackupError(e instanceof CipherError && e.failure === 'newer-app' ? 'newer-app' : 'damaged');
  }
  // the month files: each must name this vault and open with its key; the file's own lines win
  const own = tables.changes as readonly ChangeRow[];
  const lines = [...own];
  const seen = new Set(lines.map(l => l.id));
  const joined: JoinedMonth[] = [];
  for (const month of monthFiles) {
    try {
      const f = readFrame(month.bytes, LOG_FORMAT);
      if (f.header.vault_id !== header.vault_id || f.header.kid !== header.kid || f.header.generation !== header.generation) throw damaged();
      const body = parseMonth(await gunzip(await opened.openSibling(f.headerBytes, f.iv, f.ct)));
      const checked = body.map(row => ({ row, sealed: lineValue(row as unknown as Record<string, unknown>) }));
      await Promise.all(checked.map(({ sealed }) => opened.testOpen(vault, sealed.ctx, sealed.env)));
      for (const { row } of checked) {
        if (seen.has(row.id)) continue;
        seen.add(row.id);
        lines.push(row);
      }
      joined.push({ name: month.name, sha256: month.sha256, ids: new Set(body.map(row => row.id)) });
    } catch {
      // left out: the restore line counts it with the missing ones
    }
  }
  return { header, tables: monthFiles.length === 0 ? tables : { ...tables, changes: lines }, joined };
}

/**
 * The month files the phone's copy names in its header, read from this phone. One that is gone,
 * can't be read, or whose digest differs is left out here.
 */
async function namedMonths(file: Uint8Array, files: SnapshotFiles): Promise<{ readonly found: MonthFile[]; readonly named: number }> {
  let named: readonly LogFile[] = [];
  try {
    named = readFrame(file).header.log_files ?? [];
  } catch {
    return { found: [], named: 0 };                         // checkBackup refuses the file itself
  }
  const found: MonthFile[] = [];
  for (const f of named) {
    const bytes = await files.read(`${LOG_DIR}/${f.name}`).catch(() => undefined);
    if (bytes && (await digestOf(bytes)) === f.sha256) found.push({ name: f.name, sha256: f.sha256, bytes });
  }
  return { found, named: named.length };
}

export interface RestoreInput {
  readonly file: Uint8Array;
  readonly secret: Secret;
  /** opens the file; it needs no backup key, so it works on a phone never set up */
  readonly backupCipher: BackupCipher;
  /** given when "replace everything" was chosen: the safety copy is kept through these files first */
  readonly replace?: {
    readonly files: SnapshotFiles;
    readonly appVersion: string;
    /**
     * the record here refused to open, so it can't be sealed: while it is locked it is replaced
     * without being opened, and its rows as stored, with the phone's last snapshot of it, are the
     * safety copy
     */
    readonly unopened?: boolean;
  };
  /** the schema versions to bring an older file's rows up to; the app leaves it out */
  readonly schemas?: readonly Schema[];
  /**
   * The app's private files, for the change log's month files: with `months`, the file is the
   * phone's own copy, and the month files its header names are read, joined and kept. After any
   * restore, every other month file is moved aside: it belongs to the record that was replaced.
   */
  readonly log?: { readonly files: SnapshotFiles; readonly months: boolean };
}

export type RestoreResult =
  | { readonly kind: 'Restored' }
  /** wrong passphrase · needs a newer app · file damaged */
  | { readonly kind: 'Refused'; readonly reason: BackupFailure }
  /** the record has data and "replace everything" wasn't chosen; the question says if the file is another vault's */
  | { readonly kind: 'HasData'; readonly otherVault: boolean }
  | { readonly kind: 'QuotaFull' }
  /** the safety copy before a replace couldn't be written, for a reason other than a full phone; nothing was replaced */
  | { readonly kind: 'CopyFailed' }
  | { readonly kind: 'Locked' };

/**
 * Restores a backup. Into an empty record any valid file goes; into one with data only when
 * "replace everything" was chosen, after a safety copy. The record ends locked either way. A
 * record that refused to open is replaced only when the caller says so, and only while it is locked.
 */
export async function restore(core: RecordCore, input: RestoreInput): Promise<RestoreResult> {
  let checked: CheckedBackup;
  let named = 0;
  try {
    const months = input.log?.months ? await namedMonths(input.file, input.log.files) : { found: [], named: 0 };
    named = months.named;
    checked = await checkBackup(input.file, input.secret, input.backupCipher, months.found);
  } catch (e) {
    if (e instanceof BackupError) return { kind: 'Refused', reason: e.reason };
    throw e;
  }
  const replace = input.replace;
  const existing = await core.db.vault.get('main');
  if (existing && !replace) return { kind: 'HasData', otherVault: existing.vault_id !== checked.header.vault_id };
  if (existing && replace?.unopened && !core.session) {
    // nothing is open and nothing is dropped: a failed copy or replace leaves the record exactly as it was.
    // A record that won't open may still hold good rows, so they are always kept as stored, and the
    // phone's last snapshot of it beside them when there is one.
    try {
      const at = core.now();
      await keepCopy(replace.files, SAFETY, at, RAW_EXT, await rawRecordCopy(core.db));
      const last = await replace.files.read(LATEST);
      if (last) await keepCopy(replace.files, SAFETY, at, 'dcbak', last);
    } catch (e) {
      return isQuotaFull(e) ? { kind: 'QuotaFull' } : { kind: 'CopyFailed' };
    }
  } else if (existing && replace) {
    // sealed while the record is still open; then the keys drop, before the copy is written, and
    // stay gone whatever follows. A failed seal or copy replaces nothing. `Locked` means the keys
    // were already gone when this attempt began, so there was nothing to seal.
    let safety: SealedBackup | undefined;
    try {
      safety = await core.lock(session => sealBackup(core.db, session, core.now(), { appVersion: replace.appVersion }));
    } catch (e) {
      return isQuotaFull(e) ? { kind: 'QuotaFull' } : { kind: 'CopyFailed' };
    }
    if (!safety) return { kind: 'Locked' };
    try {
      await keepCopy(replace.files, SAFETY, core.now(), 'dcbak', safety.bytes);
    } catch (e) {
      return isQuotaFull(e) ? { kind: 'QuotaFull' } : { kind: 'CopyFailed' };
    }
  }
  const fromPhone = input.log?.months === true;
  // words a delete for good wiped stay wiped: a copy made before a month file was sealed again still has them
  const leftovers = wipedLeftovers(checked.tables, checked.tables.changes as readonly ChangeRow[]);
  const gone = new Set(leftovers.map(l => l.id));
  const tables: StoredRows = gone.size === 0 ? checked.tables : { ...checked.tables, changes: checked.tables.changes.filter(l => !gone.has((l as ChangeRow).id)) };
  const detail: Readonly<Record<string, number>> = {
    ...(fromPhone && { months: checked.joined.length, months_missing: named - checked.joined.length }),
    ...(gone.size > 0 && { wiped_left_out: gone.size }),
  };
  // the cursor starts over with a new gen, so a lock sealed before this can't write its files after it.
  // The phone's own copy keeps the month files it joined: their lines are numbered first, file by file,
  // so each file's lines take one run of storing numbers, and the copy's own lines come after them all,
  // whatever their times (a line received late included); a joined file that held wiped words is
  // sealed again at the first lock. Any other restore numbers its lines as the backup gives them.
  const upgraded = upgradeTables(tables, checked.header.schema_version, input.schemas);
  const lines = upgraded.changes as readonly ChangeRow[];
  let numbered: { readonly lines: readonly ChangeRow[]; readonly next: number };
  let cursor: LogCursor = { ...NO_CURSOR, gen: core.newId() };
  if (fromPhone && checked.joined.length > 0) {
    const joined = numberJoined(lines, checked.joined.map(j => j.ids));
    const ranges: LogRange[] = checked.joined.map((j, i) => ({ name: j.name, ...(joined.spans[i] ?? { from: 0, before: 0 }), sha256: j.sha256 }));
    const rewrite = checked.joined.filter(j => leftovers.some(l => j.ids.has(l.id))).map(j => j.name);
    cursor = { ...cursor, before: joined.rest, ranges, rewrite };
    numbered = joined;
  } else numbered = numberRestored(lines);
  return core.serial(async () => {
    const old = parseCursor((await core.db.device.get(LOG_ARCHIVE))?.value);
    const result = await replaceAll(core, checked.header, { ...upgraded, changes: numbered.lines }, numbered.next, replace !== undefined, detail, cursor);
    if (result.kind !== 'Restored') return result;
    // every other month file belongs to the record that was replaced: those that may hold wiped words are
    // removed, the rest moved aside for 7 days
    const keep = new Set(cursor.ranges.map(r => r.name));
    if (input.log) {
      await removeWordy(input.log.files, old, keep);
      await moveStrays(input.log.files, keep, core.now()).catch(() => {});
    }
    // a file that held wiped words is not the record now stored: the next lock writes a clean latest
    if (replace) await (gone.size > 0 ? replace.files.remove(LATEST).catch(() => {}) : becomeLatest(replace.files, input.file));
    return result;
  });
}

/** The extension of a raw copy, so it is never taken for a backup. */
export const RAW_EXT = 'dcraw';
/** Names what a raw copy is, in its own first field. */
export const RAW_FORMAT = 'daily-commit raw record copy';

/**
 * A record exactly as stored, read without any key: every body table and the wrappers, as gzip of
 * UTF-8 JSON under a small header. Locked values stay locked, so nothing in it becomes readable.
 */
export async function rawRecordCopy(db: RecordDb): Promise<Uint8Array> {
  const raw = await readRaw(db);
  return gzip(jsonBytes({ format: RAW_FORMAT, version: 1, schema_version: db.verno, tables: raw.tables, wrappers: raw.wrappers }));
}

/**
 * After "replace everything", the file just restored becomes the latest snapshot: it is a sealed
 * backup of exactly the rows now stored, and the old latest holds the data that was replaced. If it
 * can't be written, the old latest is removed, so the next lock writes a fresh one.
 */
async function becomeLatest(files: SnapshotFiles, file: Uint8Array): Promise<void> {
  try {
    await writeSnapshot(files, { bytes: file });
  } catch {
    await files.remove(LATEST).catch(() => {});
  }
}

/**
 * Phase 2: one transaction that clears and adds. A failed add is never caught, so it undoes everything.
 * The lines come numbered; `seqNext` is the counter past them.
 */
async function replaceAll(core: RecordCore, header: BackupHeader, stored: StoredRows, seqNext: number, replacing: boolean, detail: Readonly<Record<string, number>>, cursor: LogCursor): Promise<RestoreResult> {
  const { db } = core;
  const deviceId = core.newId();
  // the registers are derived from the log they replace: they go with it, and are rebuilt from the new one
  const cleared = [...BODY_TABLES, 'wrappers', 'migrations', 'registers'] as const;
  try {
    return await db.transaction('rw', [...cleared, 'device'].map(t => db.table(t)), async (): Promise<RestoreResult> => {
      const now = await db.vault.get('main');
      if (now && !replacing) return { kind: 'HasData', otherVault: now.vault_id !== header.vault_id };
      for (const t of cleared) await db.table(t).clear();
      for (const t of BODY_TABLES) await db.table(t).bulkAdd([...stored[t]]);
      await db.device.put({ key: SEQ_NEXT, value: seqNext });
      // the lines are numbered afresh: the next lock seals a snapshot whatever was sealed before
      await db.device.delete(SNAPSHOT_SEQ);
      await db.wrappers.bulkAdd([header.wrappers.passphrase, header.wrappers.recovery]);
      // every restore starts this device as a new writer (design §5.7, F9): its lines from here on can never be
      // taken for the lines of the record it replaced, which may still be in Drive under its old id and name id.
      // Those old lines then come back through the merge as another device's. The sync rows (name id, cursors,
      // counters, manifest sequence) belonged to that old writer, so they go; sync-on makes new ones
      await db.device.put({ key: 'device_id', value: deviceId });
      await clearSync(db);
      // lines waiting for a newer app (0.3.0 ask A1) are marked again from the restored log: the marks were this
      // device's own and belonged to the log replaced. A backup carries no origin's words-on state, so each is taken
      // as from a words-on device: the record the backup came from accepted it once, and a words line from a
      // words-off origin was never stored at all
      await db.device.where('key').startsWith(WAITING_PREFIX).delete();
      await db.device.delete(REFUSED_AFTER_UPDATE);
      const waiting = (stored.changes as readonly ChangeRow[]).filter(l => l.ref !== undefined && !knowsTable(l.ref.slice(0, l.ref.indexOf('|')), core.rules));
      if (waiting.length > 0) await db.device.bulkPut(waiting.map(l => waitingRow(l.id, true)));
      // the registers go with the log they were folded from; the first unlock folds them again from this one
      await db.device.put({ key: REGISTERS_STALE, value: true });
      // restore runs locked, with no key to seal a line with: a plain marker waits for the next unlock,
      // and the baseline runs again for any row the file brought without a line (design §2.3)
      const rows = BODY_TABLES.reduce((n, t) => n + stored[t].length, 0);
      await db.device.put({ key: PENDING_RESTORE, value: JSON.stringify({ schema_version: header.schema_version, rows, ...detail }) });
      await db.device.put({ key: LOG_BASELINE, value: '' });
      await db.device.put({ key: LOG_WIPE_CHECK, value: '' });
      await db.device.put({ key: LOG_ARCHIVE, value: cursorValue(cursor) });
      // the restored record is this device's history now, and its own clock is the one the backup was made with:
      // `exported_at` is its writer's own clock (never behind its last own write) and holds no stamp received from
      // another device, unlike the newest stamp in the rows and lines (design §5.2, F7)
      await db.device.put({ key: OWN_LAST_AT, value: header.exported_at });
      return { kind: 'Restored' };
    });
  } catch (e) {
    if (isQuotaFull(e)) return { kind: 'QuotaFull' };
    throw e;
  }
}
