import type { BackupCipher, RowCipher } from '../vault/cipher.ts';
import { SYNCED, type RecordDb, type TableName } from './db.ts';
import type { Model } from './model.ts';
import { openModel, type RawTables } from './read.ts';
import { writeQueue } from './queue.ts';
import { locked, quotaFull, saved, type Refusal, type Result } from './results.ts';
import { nextStamp } from './time.ts';
import { uuidv7 } from './ids.ts';
import { changeRows, wipeLines, wipeRows, withLog, type Wipe } from './changes.ts';
import type { ChangeRow } from './rows.ts';
import { storeLines } from './seq.ts';
import type { ChangeLine } from './changes.ts';
import { noteLines, readCountLines, withDerived } from './counted.ts';

// The record's one way in and out. Writes run one at a time; each one prepares and locks its rows
// first, then makes all its changes in one transaction that holds nothing but storage calls, so a
// save is all or nothing. Every write also adds its change-log lines to that same transaction
// (D-25), so no operation can store a change without its line, or a line without its change.

/** The open record: what was decrypted, the cipher that opened it, and this device. */
export interface Session {
  readonly cipher: RowCipher;
  /** locks whole backup files; only export and the snapshot at lock use it */
  readonly backup?: BackupCipher;
  readonly model: Model;
  readonly deviceId: string;
  /** the newest change stamp made on this device: from its own-clock device row at unlock, then each write */
  lastWriteMs: number | undefined;
  /** whether a write was stored since unlock; the snapshot at lock needs it when the clock was set back */
  changed: boolean;
}

/**
 * The one device value a quiet write may set beside its log lines: how far the reminders shown are already
 * logged (Task 9). It travels in the same transaction as the lines, so a reminder is logged once, never twice.
 */
export const EVENTS_LOGGED_TO = 'events_logged_to';

/** What a quiet write may put: a log line, or the one device value above. */
function quietPut(p: Put): boolean {
  if (p.table === 'changes') return true;
  return p.table === 'device' && (p.row as { key?: unknown }).key === EVENTS_LOGGED_TO;
}

/** The stamps every row a write touches will carry. */
export interface Stamp {
  readonly updated_at: number;
  readonly updated_by: string;
}

export interface Put {
  readonly table: TableName;
  readonly row: object;
}

/** What a prepared write will do. */
export interface Plan<T> {
  readonly puts: readonly Put[];
  /** plain facts checked again inside the transaction, such as the seal; storage reads only, never the cipher */
  readonly check?: () => Refusal | undefined | Promise<Refusal | undefined>;
  /** brings memory up to date, once the transaction has committed */
  readonly apply: (model: Model) => void;
  readonly value: T;
  /** words lines to wipe in the same transaction, beside those of the puts' own wiped rows; only changes.ts makes these */
  readonly wipes?: readonly Wipe[];
}

export interface WriteSpec<T> {
  /** every table the transaction touches */
  readonly tables: readonly TableName[];
  /**
   * A write that only adds usage lines to the log: it isn't a change to the record, so it moves
   * neither `changed` nor the last-write stamp, and opening and locking the app writes no backup.
   */
  readonly quiet?: boolean;
  /** checks, computes and locks everything, outside any transaction; or refuses */
  prepare(session: Session, stamp: Stamp): Promise<Plan<T> | Refusal>;
}

export type CommitOutcome = Refusal | 'committed' | 'quota-full';

export interface RecordCore {
  readonly db: RecordDb;
  readonly now: () => number;
  /** the open record, or undefined while locked */
  readonly session: Session | undefined;
  /** a new row id: a sheet makes it when it opens, so saving twice writes one row */
  newId(): string;
  /** whether first run finished; plain, so it is known before unlock */
  hasVault(): Promise<boolean>;
  /** opens everything into memory, decrypting after the read has finished */
  unlock(cipher: RowCipher, backup?: BackupCipher): Promise<void>;
  /**
   * Drops everything from memory, once any write already started has finished. `beforeDrop` runs
   * first, with the keys still there; the keys drop even if it fails. Resolves to what it returned,
   * or undefined if nothing was open.
   */
  lock<T = void>(beforeDrop?: (session: Session) => Promise<T>): Promise<T | undefined>;
  /** one write, for the operations in record/ */
  write<T>(spec: WriteSpec<T>): Promise<Result<T>>;
  /** runs a job in the write queue; for record/'s own first run and restore */
  serial<T>(job: () => Promise<T>): Promise<T>;
  /**
   * One transaction over the given tables; for record/'s own first run and restore. With `log`, the
   * puts are logged as a write's are, sealed with the cipher passed in (first run has no session).
   */
  commit(tables: readonly TableName[], puts: readonly Put[], check?: Plan<unknown>['check'], log?: CommitLog): Promise<CommitOutcome>;
}

/** What a commit outside a write needs to log its puts. */
export interface CommitLog {
  readonly cipher: RowCipher;
  readonly stamp: Stamp;
  readonly wipes?: readonly Wipe[];
  /** a quiet write's commit: it moves no stamp, so it leaves this device's own last write as it was */
  readonly quiet?: boolean;
  /** collects the write's lines under the record key, unsealed */
  readonly seen?: ChangeLine[];
}

export interface RecordDeps {
  readonly db: RecordDb;
  /** the clock: tests set it, the app passes Date.now */
  readonly now: () => number;
}

class Refused extends Error {
  readonly refusal: Refusal;
  constructor(refusal: Refusal) {
    super(refusal.kind);
    this.refusal = refusal;
  }
}

export const isQuotaFull = (e: unknown): boolean =>
  e instanceof Error && (e.name === 'QuotaExceededError' || (e as { inner?: { name?: string } }).inner?.name === 'QuotaExceededError');

/**
 * Device row: the stamp of the last write made on this device (design §5.2). Stored in every local
 * write's own transaction; lines and rows received from another device never move it, so their clock
 * can't move this device's "today" or its stamps. A restore removes it: the record it brings is then
 * this device's history, and the next unlock takes its newest stamp.
 */
export const OWN_LAST_AT = 'own_last_at';

/** The stamp of the last write made on this device, or undefined when none is stored. */
export async function ownLastStamp(db: RecordDb): Promise<number | undefined> {
  const value = (await db.device.get(OWN_LAST_AT))?.value;
  return typeof value === 'number' ? value : undefined;
}

/**
 * The newest change stamp in storage: one lookup on each table's updated_at index and on the log's
 * `at`, nothing decrypted. The log counts too, so a later stamp is always after every line, and the
 * month files' cursor (lines before it are archived) is never passed by a new line. Unlock takes it
 * only once, for a record with no own last write stored yet (one from before it, or just restored).
 */
export async function newestStamp(db: RecordDb): Promise<number | undefined> {
  let latest: number | undefined;
  for (const table of SYNCED) {
    const row = (await db.table(table).orderBy('updated_at').last()) as { updated_at: number } | undefined;
    if (row && (latest === undefined || row.updated_at > latest)) latest = row.updated_at;
  }
  const line = await db.changes.orderBy('at').last();
  if (line?.at !== undefined && (latest === undefined || line.at > latest)) latest = line.at;
  return latest;
}

export function openRecord(deps: RecordDeps): RecordCore {
  const { db, now } = deps;
  const serial = writeQueue();
  let session: Session | undefined;

  async function commit(tables: readonly TableName[], puts: readonly Put[], check?: Plan<unknown>['check'], log?: CommitLog): Promise<CommitOutcome> {
    let wipes: readonly Wipe[] = [];
    if (log) {
      // the check first (storage only, so safe outside the transaction): a refusal is told as itself, and
      // costs no opening or sealing; it runs again inside the transaction
      const early = await check?.();
      if (early) return early;
      const input = { db, cipher: log.cipher, puts, stamp: log.stamp, newId: () => uuidv7(now()), seen: log.seen };
      const lines = await changeRows(input);
      const wiping = await wipeRows(input);
      wipes = [...wiping.wipes, ...(log.wipes ?? [])];
      puts = [...puts, ...[...lines, ...wiping.lines].map((row): Put => ({ table: 'changes', row }))];
      tables = withLog(tables);
      // this device's own clock moves with every local change, in the same transaction (design §5.2)
      if (!log.quiet) {
        puts = [...puts, { table: 'device', row: { key: OWN_LAST_AT, value: log.stamp.updated_at } }];
        if (!tables.includes('device')) tables = [...tables, 'device'];
      }
      // a wipe marks the month files holding the wiped lines, in the cursor on this device
      if (wipes.length > 0 && !tables.includes('device')) tables = [...tables, 'device'];
    }
    const lines = puts.filter(p => p.table === 'changes').map(p => p.row as ChangeRow);
    // every stored line takes the next storing number, kept on this device, in the same transaction
    if (lines.length > 0 && !tables.includes('device')) tables = [...tables, 'device'];
    try {
      return await db.transaction('rw', tables.map(t => db.table(t)), async () => {
        const refusal = await check?.();
        if (refusal) throw new Refused(refusal);
        for (const p of puts) if (p.table !== 'changes') await db.table(p.table).put(p.row);
        // a change line is only ever added: an id that already exists aborts the whole write
        await storeLines(db, lines);
        if (wipes.length > 0) await wipeLines(db, wipes);
        return 'committed' as const;
      });
    } catch (e) {
      if (e instanceof Refused) return e.refusal;
      if (isQuotaFull(e)) return 'quota-full';
      throw e;
    }
  }

  return {
    db,
    now,
    get session() { return session; },
    newId: () => uuidv7(now()),
    hasVault: async () => (await db.vault.count()) > 0,
    unlock: (cipher, backup) => serial(async () => {
      if ((await db.vault.count()) === 0) throw new Error('nothing to unlock: first run has not finished');
      const raw = await db.transaction('r', SYNCED.map(t => db.table(t)), async () =>
        Object.fromEntries(await Promise.all(SYNCED.map(async t => [t, await db.table(t).toArray()] as const))) as unknown as RawTables);
      const device = await db.device.get('device_id');
      let lastWriteMs = await ownLastStamp(db);
      if (lastWriteMs === undefined) {
        // a record with no own clock yet: everything in it was made or restored here, so its newest stamp, once
        lastWriteMs = await newestStamp(db);
        if (lastWriteMs !== undefined) await db.device.put({ key: OWN_LAST_AT, value: lastWriteMs });
      }
      // what is worked out from the log after merging (counted days, reopen counts) comes in with the rest
      const model = withDerived(await openModel(cipher, raw), await readCountLines(db, cipher));
      session = { cipher, backup, model, deviceId: String(device?.value ?? ''), lastWriteMs, changed: false };
    }),
    lock: <T>(beforeDrop?: (session: Session) => Promise<T>) => serial(async (): Promise<T | undefined> => {
      const open = session;
      try {
        return open && beforeDrop ? await beforeDrop(open) : undefined;
      } finally {
        session = undefined;
      }
    }),
    write: <T>(spec: WriteSpec<T>) => serial(async (): Promise<Result<T>> => {
      const s = session;
      if (!s) return locked();
      const stamp: Stamp = { updated_at: nextStamp(now(), s.lastWriteMs), updated_by: s.deviceId };
      const plan = await spec.prepare(s, stamp);
      if ('kind' in plan) return plan;
      // a quiet write moves no stamp, so a change to the record in one would never reach a backup
      if (spec.quiet && plan.puts.some(p => !quietPut(p))) throw new Error('a quiet write only adds lines to the log');
      if (plan.puts.length === 0) return saved(plan.value);   // nothing to store: nothing changes, not even the last-write stamp
      const seen: ChangeLine[] = [];
      const outcome = await commit(spec.tables, plan.puts, plan.check, { cipher: s.cipher, stamp, wipes: plan.wipes, quiet: spec.quiet === true, seen });
      if (outcome === 'quota-full') return quotaFull();
      if (outcome !== 'committed') return outcome;
      if (!spec.quiet) {
        s.lastWriteMs = stamp.updated_at;
        s.changed = true;
      }
      plan.apply(s.model);
      noteLines(s.model, seen);
      return saved(plan.value);
    }),
    serial,
    commit,
  };
}
