import { compareAt, type BaseRef, type Hlc } from './hlc.ts';
import { READS_LINE_VERSION, READS_PAYLOAD_VERSION, stampOf, type LineStamp, type OrderedLine } from './lineV2.ts';
import { EMPTY, add, newestHead, type Register, type Version } from './register.ts';
import {
  ALIVE, FIRST, RULES, aliveRegister, compositeOf, compositesOf, crossingOf, knowsTable, lifeOf, registerOf, resolve, ruleOf, type MergeRules,
} from './rules.ts';

// Folding change lines into a row (design §5.3, §5.5). A row's state is its registers: one per field, one per
// composite (a habit's day, a day's rest state), one for alive-or-deleted, and one for when it was first logged.
// Each line adds versions to the registers it touched, and what the row shows is resolved from them by each
// field's rule. A line about a table with no rules waits instead (§5.5 step 5, 0.3.0 ask A1): the caller stores it
// unapplied, marked waiting for a newer app, and every other line keeps applying; a wipe of such a row still folds,
// so the row's words lines are dropped by ref whatever its table (ask A2). A line from a newer app (a newer line or
// payload version), or a field of a known table with no rule, could change what a known row means: it stops instead,
// and the caller stops applying that device's lines, keeps what it applied, and says "update the app".
//
// The fold is pure: the row passed in is never changed, and the same set of lines gives the same state
// whatever order they arrive in, repeats included. v1 lines (from before sync, all from the vault's origin
// device, lineV2.ts) wrote down no base; each is read as having seen its own device's earlier values, so they
// are folded in that device's order (the log's storing order).

/** A locked row's values by field. */
export type Fields = Readonly<Record<string, unknown>>;

/** The fields of a change line the fold reads; the record's `ChangeLine`, plus the stored line's id. */
export interface FoldLine extends OrderedLine {
  /** the stored line's id: a version is the same version when its line is */
  readonly id: string;
  readonly kind: string;
  readonly ref?: string;
  readonly table?: string;
  readonly field_changes?: Readonly<Record<string, { readonly old?: unknown; readonly new?: unknown }>>;
  readonly first_logged_at?: number | null;
}

/** Why a line stopped the merge: a newer line or payload version, or a field of a known table with no rule. */
export type Stop = { readonly kind: 'newer-line' | 'newer-payload' | 'unknown-field'; readonly line: string };

/** A line about a table these rules don't know: stored, unapplied, until an app whose rules know it folds it. */
export type Waiting = { readonly kind: 'waiting'; readonly line: string };

/** A row as the merge holds it: its registers by name, and whether it was deleted for good. */
export interface RowState {
  readonly fields: Readonly<Record<string, Register<unknown>>>;
  readonly wiped: boolean;
  /**
   * The wipe that shows: of every `wiped` line about the row, the one with the highest (hlc, device), so every
   * device keeps the same one whatever order they arrived in. A row holding only words (a Not yet item) has no
   * other line left once its words lines go, so its tombstone is stamped by this (record/apply.ts).
   */
  readonly wipe?: { readonly at: Hlc; readonly device: string; readonly line: string };
}

/** A composite register's value: the whole unit's fields, and whether the unit is alive (not cleared). */
type Composite = Readonly<Record<string, unknown>> & { readonly alive: boolean };

const EMPTY_ROW: RowState = Object.freeze({ fields: Object.freeze({}), wiped: false });

/** The change kinds this app knows; any other comes from a newer app. */
const KINDS: ReadonlySet<string> = new Set(['create', 'update', 'delete', 'recreate', 'baseline', 'restore', 'migration', 'wiped', 'event']);

/** Lines that record an event, never a row's values: never merged, only collected (§5.3). */
const NOT_ABOUT_A_ROW: ReadonlySet<string> = new Set(['restore', 'migration', 'event']);

/** Kinds that start a row's life: alive, and a composite starts from nothing. */
const STARTS: ReadonlySet<string> = new Set(['create', 'baseline', 'recreate']);

/** A line's new values as it wrote them: what `foldLine` takes when the line's payload version is today's. */
export function newValues(line: FoldLine): Fields {
  const out: Record<string, unknown> = {};
  for (const [f, change] of Object.entries(line.field_changes ?? {})) if ('new' in change) out[f] = change.new;
  return out;
}

const refOf = (v: Version<unknown>): BaseRef => [v.at.t, v.at.c, v.device];

/**
 * What a line replaced in one register: what it wrote down (v2), or for a v1 line, every head its own device
 * wrote earlier, since a v1 line's device was the only one and saw all its own values.
 */
function baseIn(stamp: LineStamp, name: string, reg: Register<unknown>): readonly BaseRef[] {
  if (stamp.base !== undefined) return stamp.base[name] ?? [];
  return reg.heads.filter(h => h.device === stamp.device && compareAt(h.at, h.device, stamp.at, stamp.device) < 0).map(refOf);
}

/**
 * Folds one line into a row. `opened` is the line's new values, opened and brought to today's payload shape
 * (`newValues(line)` when its `pv` is today's); a field the line changed but `opened` lacks was removed.
 * Returns the row state after the line (the same state for a line not about a row), or why it stopped.
 * Throws `LineError` for a v2 line whose clock, payload version or base makes no sense: it is damaged.
 */
export function foldLine(row: RowState | undefined, line: FoldLine, opened: Fields, rules: MergeRules = RULES): { readonly row: RowState | undefined } | Stop | Waiting {
  const stop = (kind: Stop['kind']): Stop => ({ kind, line: line.id });
  if (line.v > READS_LINE_VERSION || !KINDS.has(line.kind)) return stop('newer-line');
  const stamp = stampOf(line);
  if (stamp.pv > READS_PAYLOAD_VERSION) return stop('newer-payload');
  if (NOT_ABOUT_A_ROW.has(line.kind) || line.table === undefined) return { row };
  const known = knowsTable(line.table, rules);
  // a wipe is terminal for its ref whatever the table: it folds even here, so the row's words lines are dropped
  if (!known && line.kind !== 'wiped') return { kind: 'waiting', line: line.id };
  const table = line.table;
  const changed = Object.keys(line.field_changes ?? {});
  if (known && changed.some(f => ruleOf(table, f, rules) === undefined)) return stop('unknown-field');

  const state = row ?? EMPTY_ROW;
  const regs: Record<string, Register<unknown>> = { ...state.fields };
  const words = rules.words[table] ?? [];
  const version = <V>(name: string, value: V): Version<V> => ({
    at: stamp.at, device: stamp.device, line: line.id, base: baseIn(stamp, name, regs[name] ?? EMPTY), value,
  });
  const put = (name: string, value: unknown) => {
    regs[name] = add(regs[name] ?? EMPTY, version(name, value));
  };

  const kept = (fields: Readonly<Record<string, Register<unknown>>>): RowState =>
    ({ fields, wiped: state.wiped, ...(state.wipe !== undefined && { wipe: state.wipe }) });

  if (line.kind === 'wiped') {
    // terminal for the ref: its words go, now and whenever a words line arrives later (§5.3, F10)
    for (const f of words) delete regs[f];
    const held = state.wipe;
    const wipe = held === undefined || compareAt(stamp.at, stamp.device, held.at, held.device) > 0
      ? { at: stamp.at, device: stamp.device, line: line.id }
      : held;
    return { row: { fields: regs, wiped: true, wipe } };
  }

  // when the row was first logged: the lowest stamp of any line that says, never moved by a later one
  if (typeof line.first_logged_at === 'number') {
    const held = newestHead(regs[FIRST] ?? EMPTY);
    if (held === undefined || compareAt(stamp.at, stamp.device, held.at, held.device) < 0) {
      regs[FIRST] = add(EMPTY, { at: stamp.at, device: stamp.device, line: line.id, base: [], value: line.first_logged_at });
    }
  }

  // a composite register merges its members as one unit (rules.ts COMPOSITES); one may hold the row's life
  const composites = compositesOf(table, rules);
  const life = lifeOf(table, rules);
  if (line.kind === 'delete') {
    // a delete changes only whether the row is alive; its field registers stay as they were (§5.3, F11). A unit
    // holding the life keeps what the delete took back (a habit's day: a recorded value or a plan) for its set rule
    if (life?.life !== undefined) put(life.register, life.life.deleted(line.field_changes));
    else put(ALIVE, false);
    return { row: kept(regs) };
  }

  if (STARTS.has(line.kind) && life === undefined) put(ALIVE, true);
  const units = new Map<string, Record<string, unknown>>();
  const unitOf = (name: string): Record<string, unknown> => {
    let unit = units.get(name);
    if (unit === undefined) {
      unit = { ...startOf(line.kind, stamp, regs[name], baseIn(stamp, name, regs[name] ?? EMPTY)) };
      units.set(name, unit);
    }
    return unit;
  };
  for (const f of changed) {
    if (state.wiped && words.includes(f)) continue;           // a wiped row's words never come back
    const name = registerOf(table, f, rules);
    if (name === undefined) continue;                         // derived: worked out after merging
    const value = Object.hasOwn(opened, f) ? opened[f] : undefined;
    if (composites.some(c => c.register === name)) {
      const unit = unitOf(name);
      if (value === undefined) delete unit[f]; else unit[f] = value;
    } else {
      put(name, value);
    }
  }
  for (const c of composites) {
    // a line that starts the row's life starts the unit holding it, even with no member changed
    if (!units.has(c.register) && !(STARTS.has(line.kind) && c.life !== undefined)) continue;
    const unit = unitOf(c.register);
    put(c.register, { ...unit, alive: unit.alive ?? true });
  }
  return { row: kept(regs) };
}

/**
 * The registers a line about a row adds a version to, by name: what its `base` is keyed by. A local line names,
 * for each, every head this device held (record/changes.ts). Its first-logged time is not one: the lowest stamp
 * decides it, never a base. None for a wipe or a line not about a row.
 */
export function registersTouched(table: string, kind: string, changed: readonly string[], rules: MergeRules = RULES): string[] {
  if (kind === 'wiped' || NOT_ABOUT_A_ROW.has(kind)) return [];
  if (kind === 'delete') return [aliveRegister(table, rules)];
  const out = new Set<string>();
  if (STARTS.has(kind)) out.add(aliveRegister(table, rules));
  for (const f of changed) {
    const name = registerOf(table, f, rules);
    if (name !== undefined) out.add(name);
  }
  return [...out];
}


/**
 * The state a composite version starts from before the line's own changes: nothing for a line that starts a
 * life (create, baseline, recreate: a clear and a redo is a new life), and nothing for a v2 line, which writes
 * every member its unit holds (record/changes.ts), so its unit never depends on which versions this device
 * happened to hold when it arrived. A v1 line (one device, in order) follows the newest version it replaced.
 */
function startOf(kind: string, stamp: LineStamp, reg: Register<unknown> | undefined, base: readonly BaseRef[]): Composite {
  if (STARTS.has(kind) || stamp.base !== undefined || reg === undefined) return { alive: true };
  let from: Version<unknown> | undefined;
  for (const h of reg.heads) {
    if (!base.some(b => b[0] === h.at.t && b[1] === h.at.c && b[2] === h.device)) continue;
    if (from === undefined || compareAt(h.at, h.device, from.at, from.device) > 0) from = h;
  }
  return (from?.value as Composite | undefined) ?? { alive: true };
}

/**
 * What a row shows: each field's value by its rule (a field holding nothing is left out), the other concurrent
 * texts kept beside a free-text field, whether the row is alive, and when it was first logged.
 */
export function shownRow(table: string, row: RowState, rules: MergeRules = RULES): {
  readonly fields: Fields;
  readonly also: Readonly<Record<string, readonly unknown[]>>;
  readonly alive: boolean;
  readonly firstLoggedAt: number | undefined;
} {
  const fields: Record<string, unknown> = {};
  const also: Record<string, readonly unknown[]> = {};
  let unitAlive: boolean | undefined;
  for (const [field, kind] of Object.entries(rules.fields[table] ?? {})) {
    if (kind === 'derived' || compositeOf(kind, rules) !== undefined) continue;
    const reg = row.fields[field];
    if (reg === undefined) continue;
    const shown = resolve(kind, reg, rules);
    if (shown.value !== undefined) fields[field] = shown.value;
    if (shown.also !== undefined) also[field] = shown.also;
  }
  const life = lifeOf(table, rules);
  for (const c of compositesOf(table, rules)) {
    const reg = row.fields[c.register];
    if (reg === undefined || reg.heads.length === 0) continue;
    const unit = c.resolve(reg) as Composite;
    if (c === life) unitAlive = unit.alive;
    for (const [f, value] of Object.entries(unit)) if (f !== 'alive' && value !== undefined) fields[f] = value;
  }
  // whether a plan keeps its run belongs to a plan: it shows only while the habit's day shows one
  if (table === 'observations' && fields.planned === undefined) delete fields.keeps_run;
  // a private row keeps its crossing field (a reminder's text) under the words key only (§5.4, rules.ts SLOT_CROSSING):
  // a record-key edit made concurrently with the switch to private (ruled lww, so it may be the newest head) never
  // shows while the row is private
  const crossing = crossingOf(table, rules);
  if (crossing !== undefined && fields.private === true) delete fields[crossing];
  const aliveReg = row.fields[ALIVE];
  const alive = !row.wiped && (life !== undefined
    ? (unitAlive ?? true)
    : ((aliveReg === undefined ? undefined : resolve('alive', aliveReg).value as boolean | undefined) ?? true));
  const first = row.fields[FIRST];
  const firstLoggedAt = first === undefined ? undefined : resolve('firstRecord', first).value as number | undefined;
  // a row whose life is its unit shows nothing once the unit is not alive (a cleared habit's day)
  return { fields: alive || life === undefined ? fields : {}, also, alive, firstLoggedAt };
}
