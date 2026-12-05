import { CipherError, type BackupCipher, type RowCipher } from '../vault/cipher.ts';
import { SYNCED, type RecordDb, type SyncedTable, type TableName } from './db.ts';
import type { Model } from './model.ts';
import { openModel, type RawTables } from './read.ts';
import { writeQueue } from './queue.ts';
import { invalid, locked, quotaFull, saved, WORDS_OFF, type Refusal, type Result } from './results.ts';
import { nextStamp } from './time.ts';
import { uuidv7 } from './ids.ts';
import { changeRows, openLine, refOf, stampOfLine, wipeLines, wipeRows, withLog, type Wipe } from './changes.ts';
import { plainOf } from './payload.ts';
import type { ChangeRow } from './rows.ts';
import { storeLines } from './seq.ts';
import type { StoredLine } from './changes.ts';
import { noteLines, readCountLines, withDerived } from './counted.ts';
import { hlcRow, lineClock, storedHlc, type LineClock } from './clock.ts';
import { newestVersion, registerWork, type RegisterWork } from './registers.ts';
import type { Hlc } from '../sync/merge/hlc.ts';
import { prepareApply, type ApplyOptions, type ApplyOutcome } from './apply.ts';
import { RULES, type MergeRules } from '../sync/merge/rules.ts';

// The record's one way in and out. Writes run one at a time; each one prepares and locks its rows
// first, then makes all its changes in one transaction that holds nothing but storage calls, so a
// save is all or nothing. Every write also adds its change-log lines to that same transaction
// (D-25), so no operation can store a change without its line, or a line without its change. The same
// transaction keeps this device's order clock past the write's lines, and the merge registers of every row a
// line is about up to date with them (design §5.2, plan ruling P3). Lines received from another device come in by
// a third kind, `apply` (record/apply.ts): stored once, merged into the rows, never logged again as this device's.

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
  /** this device's order clock: the last reading a stored line carries (design §5.2); each write's lines tick it */
  hlc: Hlc | undefined;
  /**
   * a device that keeps only the record key (design §3.3): it stores no words, received or its own, and a write
   * that needs the words key is refused (`Invalid`, reason WORDS_OFF). Always set when the cipher is words-off.
   */
  readonly wordsOff?: boolean;
}

/** Whether a write failed only because this device holds no words key. */
const needsWords = (e: unknown): boolean => e instanceof CipherError && e.failure === 'no-words-key';

/** How a record is opened. */
export interface UnlockOptions {
  /** opened with the record key only (design §3.3, §5.4) */
  readonly wordsOff?: boolean;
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
  /**
   * Checks, computes and locks everything, outside any transaction; or refuses. A line it makes itself takes the
   * next reading of the write's order clock `clock`, as every line the write logs does.
   */
  prepare(session: Session, stamp: Stamp, clock: LineClock): Promise<Plan<T> | Refusal>;
}

/** `unchanged`: every row the write put kept its values, so nothing was stored (only a logged commit says it). */
export type CommitOutcome = Refusal | 'committed' | 'unchanged' | 'quota-full';

export interface RecordCore {
  readonly db: RecordDb;
  readonly now: () => number;
  /** the merge rules this app runs (today's; a test runs an older app's or a test-only one's) */
  readonly rules: MergeRules;
  /** the open record, or undefined while locked */
  readonly session: Session | undefined;
  /** a new row id: a sheet makes it when it opens, so saving twice writes one row */
  newId(): string;
  /** whether first run finished; plain, so it is known before unlock */
  hasVault(): Promise<boolean>;
  /** opens everything into memory, decrypting after the read has finished */
  unlock(cipher: RowCipher, backup?: BackupCipher, opts?: UnlockOptions): Promise<void>;
  /**
   * Drops everything from memory, once any write already started has finished. `beforeDrop` runs
   * first, with the keys still there; the keys drop even if it fails. Resolves to what it returned,
   * or undefined if nothing was open.
   */
  lock<T = void>(beforeDrop?: (session: Session) => Promise<T>): Promise<T | undefined>;
  /**
   * Tells `listener` whenever a lock of the open record is asked for, at once (before any write still under way has
   * finished), whoever asks: the lock machine, a restore, a failed unlock. Sync listens, so no way of locking can leave
   * its keys held or its runs going (R5-1). Returns the way to stop listening.
   */
  onLock(listener: () => void): () => void;
  /** one write, for the operations in record/ */
  write<T>(spec: WriteSpec<T>): Promise<Result<T>>;
  /**
   * Lines received from another device (design §5.5, F17): each stored once, as it came, skipping ids already
   * stored; merged into the rows; never logged again here. Rows, registers and lines in one transaction. Moves
   * neither this device's own clock nor `changed`; stops at a line this app can't read, keeping what came before.
   */
  apply(rows: readonly ChangeRow[], opts: ApplyOptions): Promise<Result<ApplyOutcome>>;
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
  readonly seen?: StoredLine[];
  /** the write's order clock; without one (first run), it carries on from the reading kept on this device */
  readonly clock?: LineClock;
}

export interface RecordDeps {
  readonly db: RecordDb;
  /** the clock: tests set it, the app passes Date.now */
  readonly now: () => number;
  /** the merge rules; today's when not given */
  readonly rules?: MergeRules;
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
 * can't move this device's "today" or its stamps. A restore sets it to the backup's own clock (the
 * writer's, never a received stamp). `OWN_NONE` while this device has received but written nothing.
 */
export const OWN_LAST_AT = 'own_last_at';

/**
 * The own clock's value on a record that has received lines but made no change of its own yet (a device that
 * joined and has only taken in what others wrote): it has an own clock, which holds nothing yet. Without it, such
 * a record would read as one from before the own clock, and its next unlock would take a received stamp as its own.
 */
export const OWN_NONE = 'none';

/** The stamp of the last write made on this device, or undefined when none is stored. */
export async function ownLastStamp(db: RecordDb): Promise<number | undefined> {
  const value = (await db.device.get(OWN_LAST_AT))?.value;
  return typeof value === 'number' ? value : undefined;
}

/**
 * Whether the record keeps an own clock at all. Only a record from before it (0.1.x, made wholly on this device)
 * keeps none, and only it may take its newest stamp as its own clock, once: every write keeps one, a restore sets
 * one, and the first received batch on a record with none keeps `OWN_NONE`.
 */
export async function keepsOwnClock(db: RecordDb): Promise<boolean> {
  return (await db.device.get(OWN_LAST_AT)) !== undefined;
}

/**
 * The newest change stamp in storage: one lookup on each table's updated_at index and on the log's
 * `at`, nothing decrypted. Received rows and lines count too, stamped by other devices' clocks, so it
 * is never this device's own clock once anything was received: only a record from before the own clock
 * (0.1.x, made wholly here) takes it, once, at unlock or in a payload migration run before that unlock.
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

/**
 * A write's rows, each stamped by the change that shows last in it (`newestVersion`), as a received batch stamps
 * them (record/apply.ts), so every device holds the same stamps for the same lines. That is this write's own stamp
 * whenever one of its lines shows last, which it always does unless a field it left alone shows a far-ahead
 * device's change (the order clock is capped, design §5.2): then the row keeps that change's stamps.
 */
async function stampedByNewest(db: RecordDb, cipher: RowCipher, puts: readonly Put[], registers: RegisterWork, made: readonly ChangeRow[]): Promise<Put[]> {
  const mine = new Set([...made, ...puts.filter(p => p.table === 'changes').map(p => p.row as ChangeRow)].map(l => l.id));
  const refs = new Set(made.flatMap(l => (l.ref !== undefined ? [l.ref] : [])));
  const out: Put[] = [];
  for (const put of puts) {
    if (put.table === 'changes' || !(SYNCED as readonly string[]).includes(put.table)) { out.push(put); continue; }
    const table = put.table as SyncedTable;
    const row = put.row as Readonly<Record<string, unknown>>;
    const ref = refOf(table, plainOf(table, row));
    const top = refs.has(ref) ? newestVersion(await registers.get(ref)) : undefined;
    const stored = top === undefined || mine.has(top.line) ? undefined : await db.changes.get(top.line);
    const line = stored === undefined ? undefined : await openLine(cipher, stored).catch(() => undefined);
    // a line that won't open says nothing here, as in a received batch: the write's own stamp stays
    if (line === undefined) { out.push(put); continue; }
    const stamp = stampOfLine(line);
    out.push({ table: put.table, row: { ...row, updated_at: stamp.at, updated_by: stamp.by, ...(row.deleted_at !== undefined && { deleted_at: stamp.at }) } });
  }
  return out;
}

export function openRecord(deps: RecordDeps): RecordCore {
  const { db, now } = deps;
  const rules = deps.rules ?? RULES;
  const serial = writeQueue();
  let session: Session | undefined;
  const lockListeners = new Set<() => void>();

  async function commit(tables: readonly TableName[], puts: readonly Put[], check?: Plan<unknown>['check'], log?: CommitLog): Promise<CommitOutcome> {
    let wipes: readonly Wipe[] = [];
    if (log) {
      // the check first (storage only, so safe outside the transaction): a refusal is told as itself, and
      // costs no opening or sealing; it runs again inside the transaction
      const early = await check?.();
      if (early) return early;
      const clock = log.clock ?? lineClock(await storedHlc(db), log.stamp.updated_at);
      const registers = registerWork(db, log.cipher, openLine, rules);
      // lines the plan made itself (a baseline, a wipe found at unlock) go into their rows' registers first: they
      // took their readings in prepare, before the lines below
      for (const p of puts) {
        const row = p.row as ChangeRow;
        if (p.table !== 'changes' || row.ref === undefined) continue;
        await registers.get(row.ref);
        registers.fold(row.ref, await openLine(log.cipher, row), row.id, row.w ? 'w' : 'r');
      }
      const unchanged: { readonly put: Put; readonly ref: string }[] = [];
      const input = { db, cipher: log.cipher, puts, stamp: log.stamp, newId: () => uuidv7(now()), seen: log.seen, clock, registers, unchanged };
      const lines = await changeRows(input);
      const wiping = await wipeRows(input);
      wipes = [...wiping.wipes, ...(log.wipes ?? [])];
      // a row that keeps its values is not put again: no line says it changed, so it keeps the stamps the log gives
      // it (rows = the replay of the log, design §5.1); unless a wipe is about it, which is a change of its own
      const wiped = new Set([...wiping.lines.map(l => l.ref), ...wipes.map(w => w.ref)]);
      const same = new Set(unchanged.filter(u => !wiped.has(u.ref)).map(u => u.put));
      if (same.size > 0) {
        puts = puts.filter(p => !same.has(p));
        // nothing left to store: the write changed nothing, so it moves no stamp and no clock
        if (puts.length === 0 && lines.length === 0 && wiping.lines.length === 0) return 'unchanged';
      }
      puts = await stampedByNewest(db, log.cipher, puts, registers, [...lines, ...wiping.lines]);
      const registerPuts = await registers.puts();
      puts = [...puts, ...[...lines, ...wiping.lines].map((row): Put => ({ table: 'changes', row })), ...registerPuts];
      tables = withLog(tables);
      if (registerPuts.length > 0 && !tables.includes('registers')) tables = [...tables, 'registers'];
      // the order clock is kept past every line it gave a reading to, in the same transaction
      if (clock.moved && clock.last !== undefined) {
        puts = [...puts, { table: 'device', row: hlcRow(clock.last) }];
        if (!tables.includes('device')) tables = [...tables, 'device'];
      }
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
    rules,
    get session() { return session; },
    newId: () => uuidv7(now()),
    hasVault: async () => (await db.vault.count()) > 0,
    unlock: (cipher, backup, opts) => serial(async () => {
      if ((await db.vault.count()) === 0) throw new Error('nothing to unlock: first run has not finished');
      const raw = await db.transaction('r', SYNCED.map(t => db.table(t)), async () =>
        Object.fromEntries(await Promise.all(SYNCED.map(async t => [t, await db.table(t).toArray()] as const))) as unknown as RawTables);
      const device = await db.device.get('device_id');
      let lastWriteMs = await ownLastStamp(db);
      if (lastWriteMs === undefined && !(await keepsOwnClock(db))) {
        // a record keeping no own clock is one from before it (0.1.x), made wholly on this device, so its newest
        // stamp, once. A restore sets the own clock from the backup, and a record that has received keeps one (even
        // `OWN_NONE`), so received stamps never get here
        lastWriteMs = await newestStamp(db);
        if (lastWriteMs !== undefined) await db.device.put({ key: OWN_LAST_AT, value: lastWriteMs });
      }
      // what is worked out from the log after merging (counted days, reopen counts) comes in with the rest
      const model = withDerived(await openModel(cipher, raw), await readCountLines(db, cipher));
      session = {
        cipher, backup, model, deviceId: String(device?.value ?? ''), lastWriteMs, changed: false, hlc: await storedHlc(db),
        ...((opts?.wordsOff === true || cipher.wordsOff === true) && { wordsOff: true }),
      };
    }),
    lock: <T>(beforeDrop?: (session: Session) => Promise<T>) => {
      if (session) {
        for (const l of [...lockListeners]) {
          try {
            l();
          } catch {
            // a listener that fails never stops the lock
          }
        }
      }
      return serial(async (): Promise<T | undefined> => {
        const open = session;
        try {
          return open && beforeDrop ? await beforeDrop(open) : undefined;
        } finally {
          session = undefined;
        }
      });
    },
    onLock(listener) {
      lockListeners.add(listener);
      return () => { lockListeners.delete(listener); };
    },
    write: <T>(spec: WriteSpec<T>) => serial(async (): Promise<Result<T>> => {
      const s = session;
      if (!s) return locked();
      const stamp: Stamp = { updated_at: nextStamp(now(), s.lastWriteMs), updated_by: s.deviceId };
      const clock = lineClock(s.hlc, stamp.updated_at);
      let plan: Plan<T> | Refusal;
      try {
        plan = await spec.prepare(s, stamp, clock);
      } catch (e) {
        if (needsWords(e)) return invalid(WORDS_OFF);       // nothing was stored: prepare only reads and seals
        throw e;
      }
      if ('kind' in plan) return plan;
      // a quiet write moves no stamp, so a change to the record in one would never reach a backup
      if (spec.quiet && plan.puts.some(p => !quietPut(p))) throw new Error('a quiet write only adds lines to the log');
      if (plan.puts.length === 0) return saved(plan.value);   // nothing to store: nothing changes, not even the last-write stamp
      const seen: StoredLine[] = [];
      let outcome: CommitOutcome;
      try {
        outcome = await commit(spec.tables, plan.puts, plan.check, { cipher: s.cipher, stamp, wipes: plan.wipes, quiet: spec.quiet === true, seen, clock });
      } catch (e) {
        if (needsWords(e)) return invalid(WORDS_OFF);       // a line or a register that needs W is sealed before the transaction opens
        throw e;
      }
      if (outcome === 'quota-full') return quotaFull();
      if (outcome === 'unchanged') {
        plan.apply(s.model);   // memory takes the same values; no stamp, no clock and no line moved
        return saved(plan.value);
      }
      if (outcome !== 'committed') return outcome;
      // the order clock moves with every stored write, quiet ones too: it orders lines, it says nothing about "today"
      s.hlc = clock.last;
      if (!spec.quiet) {
        s.lastWriteMs = stamp.updated_at;
        s.changed = true;
      }
      plan.apply(s.model);
      noteLines(s.model, seen);
      return saved(plan.value);
    }),
    apply: (rows, opts) => serial(async (): Promise<Result<ApplyOutcome>> => {
      const s = session;
      if (!s) return locked();
      const prepared = await prepareApply(db, now(), s, rows, { ...opts, rules: opts.rules ?? rules });
      if (prepared.lines.length > 0) {
        try {
          await db.transaction('rw', prepared.tables.map(t => db.table(t)), async () => {
            // the write queue kept the log as it was read; a line stored since would mean it didn't
            for (const row of prepared.lines) {
              if ((await db.changes.get(row.id)) !== undefined) throw new Error('the log changed while received lines were prepared');
            }
            for (const p of prepared.puts) await db.table(p.table).put(p.row);
            await storeLines(db, prepared.lines);
            if (prepared.wipes.length > 0) await wipeLines(db, prepared.wipes);
          });
        } catch (e) {
          if (isQuotaFull(e)) return quotaFull();
          throw e;
        }
        // the order clock follows what it saw; this device's own clock and `changed` stay as they were (F7)
        s.hlc = prepared.hlc;
        prepared.apply(s.model);
      }
      return saved(prepared.outcome);
    }),
    serial,
    commit,
  };
}
