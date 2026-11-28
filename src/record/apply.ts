import Dexie from 'dexie';
import { CipherError, type Slot } from '../vault/cipher.ts';
import type { LockedTable } from '../vault/tags.ts';
import { receive, type Hlc } from '../sync/merge/hlc.ts';
import { LineError, stampOf, v1Allowed } from '../sync/merge/lineV2.ts';
import { foldLine, shownRow, type RowState, type Stop } from '../sync/merge/fold.ts';
import { ALIVE, HABIT_DAY, isMergeTable } from '../sync/merge/rules.ts';
import { WIPE_TABLES, openLine, stampOfLine, type ChangeLine, type Wipe } from './changes.ts';
import { hlcRow } from './clock.ts';
import { OWN_LAST_AT, OWN_NONE, keepsOwnClock, type Put, type Session } from './core.ts';
import { noteLines, reopenCounts } from './counted.ts';
import type { RecordDb, TableName } from './db.ts';
import {
  SETTING_KEYS, cueFromParts, dayFromParts, entryFromParts, habitFromParts, notYetFromParts, observationFromParts, reviewFromParts,
  settingEntries, settingsFromValues,
} from './mapping.ts';
import type { Model } from './model.ts';
import { KEY_FIELDS, LOCKED, OTHER_PLAIN, sealParts, type Fields, type Opened, type Plain } from './payload.ts';
import { newestVersion, registerWork, type Halves } from './registers.ts';
import type { ChangeRow } from './rows.ts';

// The third write kind (design §5.5 step 2, F17): lines received from another device. The other two kinds would both
// go wrong here: a local write logs every change again under this device's id (an echo that never ends) and moves
// this device's own clock, and a commit aborts the whole batch on an id already stored (a retry, a re-upload). So a
// received batch has its own rules:
// - each line is stored once, as it came (its sealed body is bound to its own id, so it opens the same anywhere),
//   skipping any id already stored, with this device's next storing numbers;
// - a line is refused (counted, never stored) when the sender may not send it: an unknown device, another device's
//   line in a device's own segment (R2-5), a v1 line from any device but the vault's origin (§5.2), one past a
//   removed device's watermark (§3.5), or one from a words-off device about a row holding words (§3.6, R2-23);
// - a wipe is terminal (F10): a words line about a wiped row is dropped on arrival, and the words lines already
//   stored about a row a received wipe covers go in the same write;
// - every line is folded into its row's merge registers (sync/merge/fold.ts), each touched row is worked out from
//   them, sealed again with this device's keys and stamped with the line that shows, and nothing is logged locally:
//   the received lines are the log. This device's own clock, "today" and "changed" never move; the order clock
//   follows what it saw (capped by the drift guard, §5.2);
// - a line from a newer app, or about a table or field this app has no rule for, stops the batch there (§5.5 step
//   5): what came before it is kept, nothing after it is applied.
// Everything is worked out here, before the transaction; the core stores the rows, registers and lines in one
// transaction, so the log and the rows never disagree (record/core.ts).

/** Who may send what: the certified origins, and what kind of segment the lines came in. */
export interface ApplyOptions {
  /**
   * The certified origin of each line's device; undefined = an unknown device (refused). `watermark`, for a removed
   * device: the clock time (`hlc` t, ms) of the last of its lines accepted; any later line is refused.
   */
  readonly originOf: (device: string) => { readonly wordsOn: boolean; readonly watermark?: number } | undefined;
  /** own segment: every line must be from this device; relay: any certified device (R2-5) */
  readonly expect: { readonly kind: 'own'; readonly device: string } | { readonly kind: 'relay' };
  /** the vault's origin device, for v1 lines (§5.2) */
  readonly originDevice: string;
}

/** What a received batch came to: lines stored, skipped (already here, or words this device keeps none of), refused. */
export type ApplyOutcome =
  | { readonly kind: 'applied'; readonly stored: number; readonly skipped: number; readonly refused: number }
  | { readonly kind: 'stopped'; readonly stop: Stop; readonly stored: number; readonly skipped: number; readonly refused: number };

/** A received batch, worked out and sealed, ready for the core's one transaction. */
export interface PreparedApply {
  /** the lines to store, in the order received */
  readonly lines: readonly ChangeRow[];
  /** the touched rows, their registers, and the order clock */
  readonly puts: readonly Put[];
  readonly tables: readonly TableName[];
  /** stored words lines of rows a received wipe covers */
  readonly wipes: readonly Wipe[];
  /** the order clock once the lines are stored */
  readonly hlc: Hlc | undefined;
  readonly outcome: ApplyOutcome;
  /** brings memory up to date, once the transaction has committed */
  readonly apply: (model: Model) => void;
}

/** Tables every row of which holds words: a words-off device may send nothing about them (§3.6). */
const WORDS_TABLES: ReadonlySet<string> = new Set(['entries', 'notyet', 'reviews']);

/** Tables some of whose rows hold words (a day's intent, remark and bad-night note; a setting under the words key). */
const SOME_WORDS_TABLES: ReadonlySet<string> = new Set(['days', 'settings']);

/** Kinds that end or bring back a row. */
const LIFE_KINDS: ReadonlySet<string> = new Set(['delete', 'wiped', 'recreate']);

type Taken = { readonly row: ChangeRow; readonly line: ChangeLine; readonly slot: Slot };

/**
 * Whether a line touches a row holding words (§3.6, R2-23), judged from the line alone, never from what this device
 * has merged so far, so every device decides the same whatever order lines arrive in:
 * - any words line, and anything about a page, a Not yet item or a review;
 * - ending or bringing back a day or a setting (either may hold words);
 * - for a reminder: a wipe, and any line whose own fields say it was or becomes private (making it private or
 *   public moves its text between the keys; a delete or a re-creation of a private one carries `private` true).
 *   An edit of a public reminder's text writes only record-key text, which a words-off device holds, so it is its
 *   to send; while the reminder is private that text never shows (sync/merge/fold.ts).
 */
function touchesWords(line: ChangeLine, slot: Slot): boolean {
  if (slot === 'w') return true;
  if (line.table === undefined) return false;
  if (WORDS_TABLES.has(line.table)) return true;
  if (SOME_WORDS_TABLES.has(line.table)) return LIFE_KINDS.has(line.kind);
  if (line.table !== 'cues') return false;
  if (line.kind === 'wiped') return true;
  const privacy = line.field_changes?.private;
  return privacy !== undefined && (privacy.old === true || privacy.new === true);
}

/** The table a ref is about, and its key fields as plain text. */
function plainOfRef(table: LockedTable, ref: string): Record<string, string> {
  const key = ref.slice(ref.indexOf('|') + 1);
  const fields = KEY_FIELDS[table];
  if (fields.length === 1) return { [fields[0]!]: key };
  // an observation: `<habit id>|<date>`, the date last
  const at = key.lastIndexOf('|');
  return { [fields[0]!]: key.slice(0, at), [fields[1]!]: key.slice(at + 1) };
}

/** Whether a half holds the row's alive-or-deleted state. */
const holdsAlive = (table: LockedTable, half: RowState | undefined): boolean =>
  half !== undefined && (table === 'observations' ? HABIT_DAY : ALIVE) in half.fields;

/**
 * The key whose line makes a row: the record key for every table whose rows hold anything under it or a plain
 * field besides the key (a page's date, a review's period: carried by the record-key line), so a row is never made
 * without them; the words key for a Not yet item, which holds nothing else; either for a setting, which lives
 * under one key or the other.
 */
const MAKING_KEY: Readonly<Record<LockedTable, Slot | 'either'>> = {
  settings: 'either', habits: 'r', observations: 'r', days: 'r', entries: 'r', notyet: 'w', cues: 'r', reviews: 'r',
};

/**
 * Whether a row's life has begun on this device: a line that makes it (create, baseline, recreate), ends it
 * (delete) or wipes it has been folded, under the key that makes it. Lines from several devices arrive in any order,
 * so an edit can come before the row it edits (this device applied the editing device's lines before the making
 * device's), and a row's words line before its record-key line. Until the row's own line comes, such a line is kept
 * in the log and the registers but makes no row: one changed field is no row (a page with no date, a habit with no
 * kind).
 */
function begun(table: LockedTable, halves: Halves): boolean {
  if (halves.r?.wiped === true || halves.w?.wiped === true) return true;
  const key = MAKING_KEY[table];
  return key === 'either' ? holdsAlive(table, halves.r) || holdsAlive(table, halves.w) : holdsAlive(table, halves[key]);
}

/** What a touched row comes to: as stored, and as memory holds it. */
interface BuiltRow {
  readonly table: LockedTable;
  readonly ref: string;
  readonly put: Put;
  /** its values, unsealed; undefined for a tombstone */
  readonly parts?: { readonly plain: Plain; readonly r?: Fields; readonly w?: Fields };
}

/**
 * Works a received batch out (design §5.5): which lines to store, skip or refuse, where it stops, the rows and
 * registers they come to, sealed with this session's keys. Reads storage and opens lines; writes nothing. The write
 * queue keeps the record as it is read here until the core's transaction commits.
 */
export async function prepareApply(db: RecordDb, wallMs: number, s: Session, rows: readonly ChangeRow[], opts: ApplyOptions): Promise<PreparedApply> {
  let skipped = 0, refused = 0;
  let stop: Stop | undefined;
  const seen = new Set<string>();
  const taken: Taken[] = [];
  const work = registerWork(db, s.cipher, openLine);

  for (const row of rows) {
    if (seen.has(row.id) || (await db.changes.get(row.id)) !== undefined) { skipped++; continue; }
    seen.add(row.id);
    const slot: Slot = row.w !== undefined ? 'w' : 'r';
    // a words-off device keeps no words, not even sealed (§5.4)
    if (slot === 'w' && s.wordsOff === true) { skipped++; continue; }
    let line: ChangeLine;
    try {
      line = await openLine(s.cipher, row);
    } catch (e) {
      if (e instanceof CipherError && e.failure === 'newer-app') { stop = { kind: 'newer-line', line: row.id }; break; }
      refused++;                                            // damaged, or not of this vault
      continue;
    }
    // who may send it
    const origin = opts.originOf(line.device);
    if (origin === undefined || (opts.expect.kind === 'own' && line.device !== opts.expect.device) || !v1Allowed(line, opts.originDevice)) {
      refused++;
      continue;
    }
    let at: Hlc;
    try {
      at = stampOf(line).at;
    } catch (e) {
      if (!(e instanceof LineError)) throw e;
      refused++;
      continue;
    }
    if (origin.watermark !== undefined && at.t > origin.watermark) { refused++; continue; }
    // a line about a row names its table; one that doesn't is damaged
    if (line.ref !== undefined && line.table === undefined) { refused++; continue; }
    // a wipe exists only for the rows a wipe is made for (pages, Not yet items, reminders): no app writes another,
    // and it is terminal, so one about a habit, a day or a setting is refused from every device (F10)
    if (line.kind === 'wiped' && (line.table === undefined || !WIPE_TABLES.includes(line.table))) { refused++; continue; }
    if (!origin.wordsOn && touchesWords(line, slot)) { refused++; continue; }

    if (line.ref === undefined) {
      // not about a row (a usage event, a restore, a migration): collected as it is, once the merge can read it
      const out = foldLine(undefined, { ...line, id: row.id }, {});
      if ('kind' in out) { stop = out; break; }
      taken.push({ row, line, slot });
      continue;
    }
    const halves = await work.get(line.ref);
    // a wipe is terminal: a words line about a wiped row is dropped on arrival (F10)
    if (slot === 'w' && halves.r?.wiped === true) { skipped++; continue; }
    let stopped: Stop | undefined;
    try {
      stopped = work.step(line.ref, line, row.id, slot);
    } catch (e) {
      if (!(e instanceof LineError)) throw e;
      refused++;
      continue;
    }
    if (stopped) { stop = stopped; break; }
    taken.push({ row, line, slot });
  }

  // rows a received wipe covers: their words lines go, those stored and those that came before the wipe in this batch
  const wipedRefs = new Set(taken.filter(t => t.line.kind === 'wiped').map(t => t.line.ref!));
  const keep = taken.filter(t => !(t.slot === 'w' && wipedRefs.has(t.line.ref ?? '')));
  skipped += taken.length - keep.length;
  const wipes: Wipe[] = [];
  for (const ref of wipedRefs) {
    const words = (await db.changes.where('[ref+at]').between([ref, Dexie.minKey], [ref, Dexie.maxKey]).toArray()).filter(l => l.w !== undefined);
    if (words.length > 0) wipes.push({ ref, ids: words.map(l => l.id), seqs: words.flatMap(l => (typeof l.seq === 'number' ? [l.seq] : [])), all: true });
  }

  // a v1 line names no base, so it folds in its device's order (§5.2): a row a v1 line came for is folded again
  // from its stored lines and this batch's, in the order they were made, whatever order they arrived in
  const v1Refs = new Set(keep.flatMap(t => (t.line.v === 1 && t.line.ref !== undefined ? [t.line.ref] : [])));
  for (const ref of v1Refs) {
    await work.refold(ref, keep.filter(t => t.line.ref === ref).map(t => ({ line: t.line, id: t.row.id, slot: t.slot })));
  }

  // the order clock follows every stored line, no further than a day past this device's wall clock
  let hlc = s.hlc;
  for (const t of keep) hlc = receive(hlc, stampOf(t.line).at, wallMs);

  // each touched row, worked out from its registers
  const byId = new Map(keep.map(t => [t.row.id, t.line] as const));
  const refs = [...new Set(keep.flatMap(t => (t.line.ref !== undefined && t.line.table !== undefined && isMergeTable(t.line.table) ? [t.line.ref] : [])))];
  const built: BuiltRow[] = [];
  for (const ref of refs) {
    const row = await buildRow(db, s, ref, await work.get(ref), byId, keep);
    if (row !== undefined) built.push(row);
  }

  const registerPuts = await work.puts();
  const puts: Put[] = [...built.map(b => b.put), ...registerPuts];
  if (hlc !== undefined && hlc !== s.hlc) puts.push({ table: 'device', row: hlcRow(hlc) });
  // a record that keeps no own clock yet starts keeping one now, holding nothing: from here it holds received
  // stamps, which must never be read as its own (record/core.ts `keepsOwnClock`)
  if (keep.length > 0 && !(await keepsOwnClock(db))) puts.push({ table: 'device', row: { key: OWN_LAST_AT, value: OWN_NONE } });
  const tables = [...new Set<TableName>(['changes', 'device', 'registers', ...built.map(b => b.table)])];
  const stored = keep.length;
  const outcome: ApplyOutcome = stop
    ? { kind: 'stopped', stop, stored, skipped, refused }
    : { kind: 'applied', stored, skipped, refused };
  const counted = keep.filter(t => t.slot === 'r').map(t => ({ ...t.line, id: t.row.id }));
  return {
    lines: keep.map(t => t.row),
    puts,
    tables,
    wipes,
    hlc,
    outcome,
    apply: model => {
      for (const b of built) followRow(model, b);
      // received lines join the count, which folds each row's lines in clock order with this device's own (D-40a)
      noteLines(model, counted);
    },
  };
}

/** Opens a stored line's order fields and stamp, for the row it wins. */
async function lineById(db: RecordDb, s: Session, id: string, received: ReadonlyMap<string, ChangeLine>): Promise<ChangeLine | undefined> {
  const known = received.get(id);
  if (known) return known;
  const row = await db.changes.get(id);
  if (!row) return undefined;
  try {
    return await openLine(s.cipher, row);
  } catch {
    return undefined;
  }
}

/** A day's reopen count, worked out from every line about it (design §5.3, F19): stored and received. */
async function reopenedOf(db: RecordDb, s: Session, ref: string, date: string, taken: readonly Taken[]): Promise<number> {
  const lines: ChangeLine[] = [];
  for (const row of await db.changes.where('[ref+at]').between([ref, Dexie.minKey], [ref, Dexie.maxKey]).toArray()) {
    if (row.r === undefined) continue;
    try {
      lines.push(await openLine(s.cipher, row));
    } catch {
      // a damaged line says nothing here, as at unlock
    }
  }
  for (const t of taken) if (t.slot === 'r' && t.line.ref === ref) lines.push(t.line);
  return reopenCounts(lines).get(date) ?? 0;
}

/**
 * One touched row as its registers show it: alive, sealed again with this session's keys in the slots its table
 * keeps (a words-off session keeps no words slot), or a tombstone; stamped by the line whose version shows last.
 * Nothing for a row whose life hasn't begun here (`begun`): it is built once its own line arrives.
 */
async function buildRow(db: RecordDb, s: Session, ref: string, halves: Halves, received: ReadonlyMap<string, ChangeLine>, taken: readonly Taken[]): Promise<BuiltRow | undefined> {
  const table = ref.slice(0, ref.indexOf('|')) as LockedTable;
  if (!begun(table, halves)) return undefined;
  const r = halves.r ? shownRow(table, halves.r) : undefined;
  const w = halves.w ? shownRow(table, halves.w) : undefined;
  const wiped = halves.r?.wiped === true || halves.w?.wiped === true;
  // the record half decides alive-or-deleted when it holds it; a row with only words lines (a Not yet item) has it there
  const alive = !wiped && (holdsAlive(table, halves.r) ? r!.alive : holdsAlive(table, halves.w) ? w!.alive : true);

  const top = newestVersion(halves);
  const winner = top === undefined ? undefined : await lineById(db, s, top.line, received);
  const storedRow = (await db.table(table).get(plainKey(table, ref) as never)) as { updated_at?: number; updated_by?: string } | undefined;
  const stamp = winner === undefined ? undefined : stampOfLine(winner);
  const updated_at = stamp?.at ?? storedRow?.updated_at ?? top?.at.t ?? 0;
  const updated_by = stamp?.by ?? storedRow?.updated_by ?? top?.device ?? '';

  const plain: Record<string, string> = plainOfRef(table, ref);
  for (const f of OTHER_PLAIN[table]) {
    const v = r?.fields[f];
    if (typeof v === 'string') plain[f] = v;
  }
  if (!alive) {
    return { table, ref, put: { table, row: { ...plain, updated_at, updated_by, deleted_at: updated_at } } };
  }
  const pick = (slot: Slot, shown: Fields | undefined): Fields => {
    const out: Record<string, unknown> = {};
    for (const f of LOCKED[table][slot]) if (shown !== undefined && shown[f] !== undefined) out[f] = shown[f];
    return out;
  };
  let rFields: Fields | undefined, wFields: Fields | undefined;
  if (table === 'settings') {
    // a setting lives under one key: the words key for someone's own words, the record key for every other
    if (halves.w?.fields.value !== undefined) wFields = pick('w', w?.fields);
    else rFields = pick('r', r?.fields);
  } else {
    if (LOCKED[table].r.length > 0) rFields = pick('r', r?.fields);
    if (LOCKED[table].w.length > 0) wFields = pick('w', w?.fields);
  }
  if (table === 'days' && rFields !== undefined) {
    const date = plain.local_date ?? '';
    rFields = { ...rFields, reopened_count: await reopenedOf(db, s, ref, date, taken) };
  }
  if (s.wordsOff === true) wFields = undefined;
  const parts = { plain, ...(rFields !== undefined && { r: rFields }), ...(wFields !== undefined && { w: wFields }) };
  const slots = await sealParts(s.cipher, table, parts);
  return { table, ref, parts, put: { table, row: { ...plain, updated_at, updated_by, ...slots } } };
}

/** A row's primary key in the shape its table looks it up by. */
function plainKey(table: LockedTable, ref: string): unknown {
  const plain = plainOfRef(table, ref);
  const fields = KEY_FIELDS[table];
  return fields.length === 1 ? plain[fields[0]!] : fields.map(f => plain[f]);
}

/** Memory follows one row the transaction stored. */
function followRow(model: Model, b: BuiltRow): void {
  const opened: Opened = { ...(b.parts?.r && { r: b.parts.r }), ...(b.parts?.w && { w: b.parts.w }) };
  const plain = b.parts?.plain ?? plainOfRef(b.table, b.ref);
  const key = b.ref.slice(b.ref.indexOf('|') + 1);
  const set = <V>(map: Map<string, V>, make: () => V) => { if (b.parts) map.set(key, make()); else map.delete(key); };
  switch (b.table) {
    case 'settings': {
      const values = new Map<string, unknown>(settingEntries(model.settings).map(([name, value]) => [SETTING_KEYS[name], value] as const));
      const value = (opened.r ?? opened.w)?.value;
      if (b.parts && value !== undefined) values.set(key, value); else values.delete(key);
      model.settings = settingsFromValues(values);
      return;
    }
    case 'habits': return set(model.habits, () => habitFromParts(plain, opened));
    case 'observations': return set(model.observations, () => observationFromParts(plain, opened));
    case 'days': return set(model.days, () => dayFromParts(plain, opened));
    case 'entries': return set(model.entries, () => entryFromParts(plain, opened));
    case 'notyet': return set(model.notyet, () => notYetFromParts(plain, opened));
    case 'cues': return set(model.cues, () => cueFromParts(plain, opened));
    case 'reviews': return set(model.reviews, () => reviewFromParts(plain, opened));
  }
}
