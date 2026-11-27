import { BackupError } from '../../vault/cipher.ts';
import type { RecordCore, Session } from '../core.ts';
import { SCHEMA_VERSION, type RecordDb } from '../db.ts';
import type { SnapshotFiles } from '../files.ts';
import type { ChangeRow } from '../rows.ts';
import { jsonBytes, parseJsonBytes, toBase64url } from '../bytes.ts';
import { appDay, todayOf } from '../time.ts';
import { gzip } from './body.ts';
import { REPLACED } from './copies.ts';
import { LOG_ARCHIVE, NO_CURSOR, cursorValue, parseCursor, type LogCursor, type LogRange } from './cursor.ts';
import type { BackupOptions } from './export.ts';
import { LOG_FORMAT, LOG_FORMAT_VERSION, frame, headerBytes, type BackupHeader, type LogFile } from './format.ts';

export { LOG_ARCHIVE, NO_CURSOR, cursorValue, parseCursor, type LogCursor, type LogRange } from './cursor.ts';

// The change log, month by month (design §2.4). The database keeps every line; a month file in
// backup/log/ is a sealed copy of the timed lines in one run of storing numbers (sync design §5.5
// step 6), so it is never opened again: when one is missing it is simply made again from the database.
// A plain cursor on this device says which runs are in files (`ranges`) and where the lines the
// automatic copy carries begin (`before`). Every line, one received late with an old time included, is
// numbered after every line stored before it, so it never falls behind the cursor: it is in latest until
// a later file takes it, and no file is ever sealed again for it. The cursor never compares plain times;
// they only name a file and say when a month is over. What the phone's copy relies on is bound into its
// header: each month file's name and digest. When the trash wipes words a month file holds (D-33), that
// file is sealed again from the database under a new name; the old one is removed once a latest naming
// the new one is on disk, so the phone's copy never names a file that is gone.

export const LOG_DIR = 'backup/log';
/** At most this many month files are sealed at one lock, so a lock always fits its time. */
export const MONTHS_A_LOCK = 3;
const TMP = 'tmp/month.dclog';
const NAME = /^\d{4}-\d{2}(?:\.\d+)?\.dclog$/;

/** Files that may hold wiped words, so they are removed, never kept aside: waiting to be sealed again, replaced, or not yet removed. */
const wordyFiles = (c: LogCursor): readonly string[] => [...c.rewrite, ...c.retired, ...c.unremoved];

/** Inside a wipe's transaction: the listed month files holding a line of any of these storing numbers are to be sealed again. */
export async function markRewrite(db: RecordDb, seqs: readonly number[]): Promise<void> {
  const c = parseCursor((await db.device.get(LOG_ARCHIVE))?.value);
  const add = c.ranges.filter(r => !c.rewrite.includes(r.name) && seqs.some(seq => r.from <= seq && seq < r.before)).map(r => r.name);
  if (add.length > 0) await db.device.put({ key: LOG_ARCHIVE, value: cursorValue({ ...c, rewrite: [...c.rewrite, ...add] }) });
}

/** Month work a lock does even when nothing changed: a file still holding wiped words, or a replaced file still there. */
export async function monthsPending(db: RecordDb): Promise<boolean> {
  const c = parseCursor((await db.device.get(LOG_ARCHIVE))?.value);
  return c.retired.length > 0 || c.rewrite.some(name => c.ranges.some(r => r.name === name));
}

/**
 * A month file sealed at lock, waiting to be written once the keys are gone: a new range of lines, one
 * whose file had gone and was made again, or one sealed again without wiped words. Or a range the
 * trash left with no lines at all: dropped, its file removed like a replaced one.
 */
export type SealedMonth =
  | { readonly kind: 'archive' | 'rebuild' | 'rewrite'; readonly range: LogRange; readonly bytes: Uint8Array; readonly replaces?: string }
  | { readonly kind: 'drop'; readonly replaces: string };

/** The month work of one lock, filled in as it is sealed, so a lock past its time still keeps what finished. */
export interface MonthWork {
  /** the cursor row as read; the files are written only if it is still that */
  expected: string | undefined;
  base: LogCursor;
  readonly sealed: SealedMonth[];
}

export const monthWork = (): MonthWork => ({ expected: undefined, base: NO_CURSOR, sealed: [] });

export const digestOf = async (bytes: Uint8Array): Promise<string> =>
  toBase64url(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes.slice())));

const byId = (a: ChangeRow, b: ChangeRow) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

type Timed = ChangeRow & { readonly at: number; readonly seq: number };
const isTimed = (l: ChangeRow): l is Timed => typeof l.at === 'number' && typeof l.seq === 'number';

/** The timed lines of a run of storing numbers, as its file holds them. */
async function linesOf(db: RecordDb, r: LogRange): Promise<ChangeRow[]> {
  if (!(r.from < r.before)) return [];
  return (await db.changes.where('seq').between(r.from, r.before, true, false).toArray()).filter(isTimed).sort(byId);
}

/**
 * At a lock that seals a snapshot: seals up to three month files (first any listed file that has gone,
 * then any that still holds wiped words, then the lines stored before this app month's first line, in
 * storing order, a file per month), and says where the snapshot's lines start (a storing number) and
 * which files its header names, as they will be once these are written.
 */
export async function sealMonths(db: RecordDb, session: Session, files: SnapshotFiles, now: number, options: BackupOptions, work: MonthWork): Promise<{ readonly from: number; readonly files: readonly LogFile[] }> {
  const raw = (await db.device.get(LOG_ARCHIVE))?.value;
  work.expected = raw === undefined ? undefined : String(raw);
  const base = parseCursor(raw);
  work.base = base;
  let names: Set<string>;
  try {
    names = new Set(await files.list(LOG_DIR));
  } catch {
    return { from: -Infinity, files: [] };                  // nothing can be vouched for: the snapshot carries every line
  }
  let budget = MONTHS_A_LOCK;
  let ranges = new Map(base.ranges.map(r => [r.name, r]));
  let unbuilt = Infinity;                                   // the first listed run still missing after this lock
  for (const r of base.ranges.filter(r => !names.has(r.name)).sort((a, b) => a.from - b.from)) {
    if (budget === 0) { unbuilt = Math.min(unbuilt, r.from); continue; }
    budget--;
    const lines = await linesOf(db, r);
    if (lines.length === 0) {
      ranges.delete(r.name);
      work.sealed.push({ kind: 'drop', replaces: r.name });
      continue;
    }
    const sealed = await sealLines(db, session, lines, options);
    const range: LogRange = { ...r, sha256: sealed.sha256 };
    ranges.set(r.name, range);
    work.sealed.push({ range, bytes: sealed.bytes, kind: 'rebuild' });
  }
  // files still holding wiped words: sealed again from the database, which no longer has them, under a
  // new name, so the file the last latest names stays exactly as it was until a new latest is written
  const taken = new Set([...names, ...ranges.keys(), ...base.retired, ...base.unremoved]);
  for (const name of base.rewrite) {
    const r = ranges.get(name);
    if (budget === 0 || !r || !names.has(name)) continue;  // one that has gone was just made again from the database
    budget--;
    const lines = await linesOf(db, r);
    if (lines.length === 0) {                               // the wiped words were all it held
      ranges.delete(name);
      work.sealed.push({ kind: 'drop', replaces: name });
      continue;
    }
    const sealed = await sealLines(db, session, lines, options);
    const fresh = freeName(name.slice(0, 7), taken);
    taken.add(fresh);
    const range: LogRange = { ...r, name: fresh, sha256: sealed.sha256 };
    ranges = new Map([...ranges].map(([k, v]) => (k === name ? [fresh, range] : [k, v])));
    work.sealed.push({ range, bytes: sealed.bytes, kind: 'rewrite', replaces: name });
  }
  // the lines stored since the cursor, in storing order, filed while they come before this app month's first
  let before = base.before;
  const current = todayOf(now, session.lastWriteMs, session.model.settings).slice(0, 7);
  const monthOf = (at: number) => appDay(at, session.model.settings).slice(0, 7);
  const since = () => db.changes.where('seq').aboveOrEqual(before ?? -Infinity);
  const first = budget > 0 ? await since().filter(isTimed).first() : undefined;
  if (first !== undefined && isTimed(first) && monthOf(first.at) !== current) {
    // whole rows, in storing order: reading only the keys is far slower in some stores
    const timed = (await since().toArray()).filter(isTimed);
    for (const group of monthGroups(timed, current, monthOf, budget)) {
      const lines = timed.slice(group.start, group.end);
      const head = lines[0], tail = lines[lines.length - 1];
      if (!head || !tail) continue;
      const name = freeName(group.month ?? monthOf(head.at), taken);
      taken.add(name);
      const sealed = await sealLines(db, session, [...lines].sort(byId), options);
      const range: LogRange = { name, from: head.seq, before: tail.seq + 1, sha256: sealed.sha256 };
      ranges.set(name, range);
      work.sealed.push({ range, bytes: sealed.bytes, kind: 'archive' });
      before = range.before;
    }
  }
  return { from: Math.min(before ?? -Infinity, unbuilt), files: [...ranges.values()].map(r => ({ name: r.name, sha256: r.sha256 })) };
}

/** One file to seal: the timed lines `[start, end)` in storing order, named by `month` when it has one. */
export interface MonthGroup {
  readonly start: number;
  readonly end: number;
  readonly month: string | undefined;
}

/**
 * The files to seal from timed lines in storing order: runs `[start, end)`, at most `budget` of them,
 * ending before the first line of the current app month (that one and every line after it stay in
 * latest). A line of a later month than its run's starts a new run; a line of an earlier month (one
 * received late) joins the run it was stored in, and so does one dated after the current month (another
 * device's clock running ahead), which neither names a file nor holds the archive back. A run is named by
 * the latest month among its lines. Under one day rule a later instant is never in an earlier month, so
 * each stretch whose times only go up (a device stamps its own lines in order) is cut by binary search: a
 * few dozen date lookups, not one per line.
 */
export function monthGroups(timed: readonly { readonly at: number }[], current: string, monthOf: (at: number) => string, budget: number): MonthGroup[] {
  const n = timed.length;
  const rising = new Array<number>(n);                     // where the stretch from i whose times only go up ends
  for (let i = n - 1; i >= 0; i--) rising[i] = i + 1 < n && (timed[i + 1]?.at ?? 0) >= (timed[i]?.at ?? 0) ? (rising[i + 1] ?? n) : i + 1;
  const out: MonthGroup[] = [];
  let open: { readonly start: number; month: string | undefined } | undefined;
  let i = 0;
  while (i < n) {
    const month = monthOf(timed[i]?.at ?? 0);
    if (month === current) break;
    let lo = i + 1, hi = rising[i] ?? n;                     // timed[i..lo) are all of this month
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (monthOf(timed[mid]?.at ?? 0) <= month) lo = mid + 1;
      else hi = mid;
    }
    if (month > current) open ??= { start: i, month: undefined };
    else if (open && (open.month === undefined || month <= open.month)) open.month ??= month;
    else {
      if (open) out.push({ start: open.start, end: i, month: open.month });
      open = undefined;
      if (out.length >= budget) return out;
      open = { start: i, month };
    }
    i = lo;
  }
  if (open && out.length < budget) out.push({ start: open.start, end: i, month: open.month });
  return out;
}

/** `YYYY-MM.dclog`, or `YYYY-MM.2.dclog` and on when that name is taken (a clock that jumped, a changed day rule). */
function freeName(month: string, taken: ReadonlySet<string>): string {
  if (!taken.has(`${month}.dclog`)) return `${month}.dclog`;
  for (let n = 2; ; n++) if (!taken.has(`${month}.${n}.dclog`)) return `${month}.${n}.dclog`;
}

/** A month file: the backup's frame and header, its body the lines exactly as stored, under a fresh IV. */
async function sealLines(db: RecordDb, session: Session, lines: readonly ChangeRow[], options: BackupOptions): Promise<{ readonly bytes: Uint8Array; readonly sha256: string }> {
  const backup = session.backup;
  if (!backup) throw new Error('this session has no backup key');
  const vault = await db.vault.get('main');
  const wrappers = await db.wrappers.toArray();
  const passphrase = wrappers.find(w => w.method === 'passphrase');
  const recovery = wrappers.find(w => w.method === 'recovery');
  if (!vault || !passphrase || !recovery) throw new Error('the vault is incomplete');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const header: BackupHeader = {
    // no time in the plain header: when each month was sealed would say when the app was first used that month
    format: LOG_FORMAT, format_version: LOG_FORMAT_VERSION, schema_version: SCHEMA_VERSION, app_version: options.appVersion, exported_at: 0,
    vault_id: vault.vault_id, kid: vault.kid, generation: vault.generation, iv: toBase64url(iv),
    wrappers: { passphrase, recovery },
  };
  const head = headerBytes(header);
  const bytes = frame(head, await backup.sealBody(await gzip(jsonBytes({ changes: lines })), head, iv));
  return { bytes, sha256: await digestOf(bytes) };
}

/** A month file's body back to its lines; anything else is damaged. */
export function parseMonth(bytes: Uint8Array): readonly ChangeRow[] {
  let value: unknown;
  try {
    value = parseJsonBytes(bytes);
  } catch {
    throw new BackupError('damaged');
  }
  const lines = typeof value === 'object' && value !== null && Object.keys(value).join() === 'changes' ? (value as { changes: unknown }).changes : undefined;
  if (!Array.isArray(lines) || !lines.every(l => typeof l === 'object' && l !== null && !Array.isArray(l))) throw new BackupError('damaged');
  return lines as ChangeRow[];
}

/**
 * After the lock, in the write queue: writes the sealed month files in order, through tmp/, and
 * stops at the first that fails; puts the cursor past those written; moves aside any file the
 * cursor neither lists nor waits to remove. Returns whether all were written. The caller has checked
 * that no restore came between (the cursor row is still what was read at sealing).
 */
export async function writeMonths(core: RecordCore, files: SnapshotFiles, work: MonthWork, sealed: readonly SealedMonth[]): Promise<boolean> {
  let cursor = work.base;
  let all = true;
  for (const m of sealed) {
    if (m.kind === 'drop') {
      cursor = {
        ...cursor,
        ranges: cursor.ranges.filter(r => r.name !== m.replaces),
        rewrite: cursor.rewrite.filter(n => n !== m.replaces),
        retired: [...cursor.retired, m.replaces],
      };
      continue;
    }
    try {
      await files.write(TMP, m.bytes);
      await files.rename(TMP, `${LOG_DIR}/${m.range.name}`);
    } catch {
      all = false;
      break;
    }
    const old = m.replaces ?? m.range.name;
    cursor = m.kind === 'archive'
      ? { ...cursor, before: m.range.before, ranges: [...cursor.ranges, m.range] }
      : {
        ...cursor,
        ranges: cursor.ranges.map(r => (r.name === old ? m.range : r)),
        // made from the database, so either way the file holds no wiped words now
        rewrite: cursor.rewrite.filter(n => n !== old),
        retired: m.kind === 'rewrite' ? [...cursor.retired, old] : cursor.retired,
      };
  }
  if (cursor !== work.base) await core.db.device.put({ key: LOG_ARCHIVE, value: cursorValue(cursor) });
  await moveStrays(files, new Set([...cursor.ranges.map(r => r.name), ...cursor.retired, ...cursor.unremoved]), core.now()).catch(() => {});
  return all;
}

/**
 * Right after a latest naming their replacements is written, in the same write-queue turn: removes the
 * files rewrites replaced (they may hold wiped words, so they are not kept aside) and drops them from
 * the cursor. One that can't be removed goes to `unremoved`: tried again after the next latest, but
 * never a reason to write one, since no latest names it any more.
 */
export async function removeRetired(core: RecordCore, files: SnapshotFiles): Promise<void> {
  const c = parseCursor((await core.db.device.get(LOG_ARCHIVE))?.value);
  const due = [...c.retired, ...c.unremoved];
  if (due.length === 0) return;
  const there = await files.list(LOG_DIR).then(n => new Set(n), () => undefined);
  const left: string[] = [];
  for (const name of due) {
    if (there && !there.has(name)) continue;
    try {
      await files.remove(`${LOG_DIR}/${name}`);
    } catch {
      left.push(name);
    }
  }
  await core.db.device.put({ key: LOG_ARCHIVE, value: cursorValue({ ...c, retired: [], unremoved: left }) });
}

/**
 * At a restore, before the old cursor is replaced: removes the files it said may hold wiped words and
 * the new one doesn't keep. Moving them aside would keep the words; the safety copy holds the replaced
 * record's lines anyway.
 */
export async function removeWordy(files: SnapshotFiles, old: LogCursor, keep: ReadonlySet<string>): Promise<void> {
  for (const name of wordyFiles(old)) {
    if (!keep.has(name)) await files.remove(`${LOG_DIR}/${name}`).catch(() => {});
  }
}

/** Moves every month file not in `keep` to log-replaced/ (pruned after 7 days, like the safety copies); never deletes one. */
export async function moveStrays(files: SnapshotFiles, keep: ReadonlySet<string>, nowMs: number): Promise<void> {
  for (const name of await files.list(LOG_DIR)) {
    if (keep.has(name) || !NAME.test(name)) continue;
    await files.rename(`${LOG_DIR}/${name}`, `${REPLACED}/${String(nowMs).padStart(13, '0')}.${name}`);
  }
}
