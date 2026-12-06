import type { Register, Version } from './register.ts';
import { compareAt } from './hlc.ts';
import { newestHead } from './register.ts';
import { HABIT_DAY_FIELDS, REST_STATE_FIELDS, resolveHabitDay, resolveRestState, type HabitDayState, type RestState } from './composite.ts';

// The merge rules as data (design §5.3, Ruling P4). Every locked field of every synced table has exactly one
// rule kind here, and every composite register is a row of one table, so 0.3.0 adds rows, not code paths
// (0.3.0 asks A1–A5). A line about a table with no rules is stored and waits for an app that knows it (§5.5
// step 5, ask A1); a field of a known table with no rule stops the merge for the device that sent it. The merge
// is pure and can't import the record's own lists, so it names the tables and fields itself;
// tests/sync/rules.test.ts holds the two lists together. Every function takes the rules as data (`RULES`, today's,
// by default), so a test can run a device on other rules: an older app's, or one with a test-only table.

/** The synced tables, by the names the record gives them. */
export const MERGE_TABLES = ['settings', 'habits', 'observations', 'days', 'entries', 'notyet', 'cues', 'reviews'] as const;
export type MergeTable = (typeof MERGE_TABLES)[number];

/**
 * How a field merges:
 * - `lww`: the newest head shows.
 * - `order`: the newest head shows; every list sorts by (order, id), so equal numbers still give one order.
 * - `firstRecord`: the head with the lowest stamp; a later line can't change when something first happened.
 * - `text`: the newest head shows, and the other concurrent texts are kept beside it (D-39) until an edit saw them.
 * - `alive`: the row's alive-or-deleted register; the newest head shows.
 * - `habitDay`, `restState`: a member of a composite register, merged as one unit (composite.ts): among
 *   concurrent heads of a habit's day a recorded value beats a plan or an unplan; a day's rest state: the newest.
 * - `derived`: not merged at all; worked out from the merged record (Task 1.6).
 */
export const RULE_KINDS = ['lww', 'order', 'firstRecord', 'text', 'alive', 'habitDay', 'restState', 'derived'] as const;
export type RuleKind = (typeof RULE_KINDS)[number];

/**
 * Each table's locked fields and the rule each merges by, and the plain fields a line also carries besides the
 * row's key (`OTHER_PLAIN`: a page's date, a review's period), which merge like any ordinary field.
 */
export const FIELD_RULES: Readonly<Record<MergeTable, Readonly<Record<string, RuleKind>>>> = {
  settings: { value: 'lww' },
  habits: {
    name: 'lww', sub: 'lww', kind: 'lww', periods: 'lww', tiers: 'lww', schedule: 'lww', target: 'lww',
    order: 'order', settled_at: 'lww', replaces: 'lww',
  },
  observations: {
    kind: 'habitDay', value: 'habitDay', planned: 'habitDay', logged_at: 'habitDay', in_advance: 'habitDay',
    marked_on: 'habitDay', keeps_run: 'lww', is_backfill: 'lww', edited_after_close: 'lww',
  },
  days: {
    closed_at: 'lww', lights_out: 'lww', rest_day: 'restState', rest_in_advance: 'restState', rest_marked_on: 'restState',
    reopened_count: 'derived', intent: 'text', remark: 'text', bad_night_note: 'text',
  },
  entries: { local_date: 'lww', body: 'text', trashed_at: 'lww' },
  notyet: { text: 'text', why: 'text', started_at: 'lww', trashed_at: 'lww', secret: 'lww' },
  cues: {
    habit_id: 'lww', kind: 'lww', times: 'lww', fade: 'lww', enabled: 'lww', private: 'lww', created_on: 'lww', text: 'lww',
  },
  reviews: { period_start: 'lww', period_end: 'lww', answers: 'text', closed_at: 'lww' },
};

/** Each table's fields that are (or can be) under the words key: a wipe drops them for good (§5.3, F10). */
export const WORD_FIELDS: Readonly<Record<MergeTable, readonly string[]>> = {
  settings: ['value'], habits: [], observations: [], days: ['intent', 'remark', 'bad_night_note'],
  entries: ['body', 'trashed_at'], notyet: ['text', 'why', 'started_at', 'trashed_at', 'secret'], cues: ['text'], reviews: ['answers', 'closed_at'],
};

/** The fields each composite register holds, merged as one unit (§5.3, F5, F6). */
export const COMPOSITE_FIELDS: { readonly habitDay: readonly string[]; readonly restState: readonly string[] } = {
  habitDay: HABIT_DAY_FIELDS,
  restState: REST_STATE_FIELDS,
};

// Registers that aren't one field each are named with a leading "_", which no field name has. A line's `base`
// is keyed by these register names.

/** The alive-or-deleted register of a row (every table but one whose composite holds the row's life). */
export const ALIVE = '_alive';
/** The habit-day composite register of an observation. */
export const HABIT_DAY = '_habitDay';
/** The rest-state composite register of a day. */
export const REST_STATE = '_restState';
/** When the row was first logged: the line field `first_logged_at`, ruled `firstRecord`. */
export const FIRST = '_first';

/** A line's changed fields, as a composite's delete reads them. */
export type FieldChanges = Readonly<Record<string, { readonly old?: unknown; readonly new?: unknown }>> | undefined;

/**
 * A composite register (§5.3, F5, F6, R2-12; 0.3.0 ask A5): fields of one table merged as one unit, never field by
 * field. Its kind name is the rule its members carry in `FIELD_RULES`.
 */
export interface CompositeRule {
  /** the table whose fields it holds */
  readonly table: string;
  /** the register it merges in: a name starting "_" */
  readonly register: string;
  /** the fields it holds; a line touching any of them carries them all (record/changes.ts) */
  readonly members: readonly string[];
  /** what the unit shows, from a register holding at least one version */
  readonly resolve: (reg: Register<unknown>) => Readonly<Record<string, unknown>>;
  /**
   * Set when the unit also holds whether the row is alive (a habit's day is the observation): the table then keeps
   * no `_alive` register, a line that starts the row's life starts the unit even with no member changed, a delete
   * puts `deleted(its changes)` in the unit, and a row whose unit is not alive shows no fields.
   */
  readonly life?: { readonly deleted: (changes: FieldChanges) => Readonly<Record<string, unknown>> & { readonly alive: false } };
}

/** Whether a delete of a habit's day took back a recorded value (its line says the value it removed), not a plan. */
function tookBackValue(changes: FieldChanges): boolean {
  const change = changes?.value;
  return change !== undefined && Object.hasOwn(change, 'old') && change.old !== undefined;
}

/** Today's composites, by kind name. */
export const COMPOSITES: Readonly<Record<string, CompositeRule>> = {
  habitDay: {
    table: 'observations', register: HABIT_DAY, members: HABIT_DAY_FIELDS,
    resolve: reg => resolveHabitDay(reg as Register<HabitDayState>) as unknown as Readonly<Record<string, unknown>>,
    // a delete of a habit's day keeps what it took back, a recorded value or a plan, for the set rule (composite.ts)
    life: { deleted: changes => ({ alive: false, cleared: tookBackValue(changes) ? 'log' : 'plan' }) },
  },
  restState: {
    table: 'days', register: REST_STATE, members: REST_STATE_FIELDS,
    resolve: reg => resolveRestState(reg as Register<RestState>) as unknown as Readonly<Record<string, unknown>>,
  },
};

/**
 * Private text (§5.4; 0.3.0 ask A4): per table, the one field that sits under the words key while its row's
 * `private` is true and under the record key otherwise. It decides where a write puts the field (`splitCrossing`:
 * a switch between private and public moves it between the keys, so the write's log has a words line and a
 * record-key line, record/changes.ts), where a read finds it (`crossedValue`), and that the record-key copy never
 * shows while the row is private (fold.ts `shownRow`: a record-key edit made concurrently with the switch may be
 * the newest head). A words-off device judges a line about such a row by its `private` (`WORDS_AUTHORITY`).
 */
export const SLOT_CROSSING: Readonly<Record<string, string>> = { cues: 'text' };

/**
 * Which lines about a table a words-off device may not send (design §3.6, R2-23; 0.3.0 ask A3), judged from the
 * line alone, never from what a device has merged so far, so every device decides the same whatever order lines
 * arrive in:
 * - `all`: every line (each row holds words: a page, a Not yet item, a review);
 * - `life`: a line that ends or brings back a row (delete, wipe, recreate), since some rows hold words (a day's
 *   intent, remark and bad-night note; a setting under the words key);
 * - `private`: a wipe, and any line whose own fields say the row was or becomes private (its crossing field moves
 *   between the keys, SLOT_CROSSING; a delete or a re-creation of a private one carries `private` true). An edit of
 *   a public row's crossing field writes only record-key text, which a words-off device holds, so it is its to send;
 * - `none`: the table holds no words.
 * Any words line, and any wipe (0.3.0 ask A2: a words-off device never holds words to wipe), touches words whatever
 * the table.
 */
export type WordsAuthority = 'all' | 'life' | 'private' | 'none';

export const WORDS_AUTHORITY: Readonly<Record<MergeTable, WordsAuthority>> = {
  settings: 'life', habits: 'none', observations: 'none', days: 'life', entries: 'all', notyet: 'all', cues: 'private', reviews: 'all',
};

/** Kinds that end or bring back a row. */
const LIFE_KINDS: ReadonlySet<string> = new Set(['delete', 'wiped', 'recreate']);

/** Everything the merge decides by: the rules a device runs. */
export interface MergeRules {
  /** each table's fields and the kind each merges by: a simple kind, or a composite's name */
  readonly fields: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** each table's fields that are (or can be) under the words key: a wipe drops them for good */
  readonly words: Readonly<Record<string, readonly string[]>>;
  /** the composite registers, by kind name */
  readonly composites: Readonly<Record<string, CompositeRule>>;
  /** per table, the field that crosses between the keys with the row's `private` */
  readonly crossing: Readonly<Record<string, string>>;
  /** per table, which of its lines touch words (a words-off device may not send them) */
  readonly authority: Readonly<Record<string, WordsAuthority>>;
}

/** Today's rules. */
export const RULES: MergeRules = { fields: FIELD_RULES, words: WORD_FIELDS, composites: COMPOSITES, crossing: SLOT_CROSSING, authority: WORDS_AUTHORITY };

/** What the authority check reads of a line. */
export interface JudgedLine {
  readonly kind: string;
  readonly table?: string;
  readonly field_changes?: FieldChanges;
}

/**
 * Whether a line touches a row holding words, so a words-off device may not send it (`WORDS_AUTHORITY`). A line
 * about a table these rules don't know is judged by its slot and kind only: an app that knows the table judges it
 * again, by its own rules, when it folds the line (record/apply.ts, ask A1).
 */
export function touchesWords(line: JudgedLine, slot: 'r' | 'w', rules: MergeRules = RULES): boolean {
  if (slot === 'w' || line.kind === 'wiped') return true;
  if (line.table === undefined || !Object.hasOwn(rules.authority, line.table)) return false;
  switch (rules.authority[line.table]) {
    case 'all': return true;
    case 'life': return LIFE_KINDS.has(line.kind);
    case 'private': {
      if (line.kind === 'wiped') return true;
      const privacy = line.field_changes?.private;
      return privacy !== undefined && (privacy.old === true || privacy.new === true);
    }
    default: return false;
  }
}

/** The field of a table that crosses between the keys, if one does. */
export function crossingOf(table: string, rules: MergeRules = RULES): string | undefined {
  return Object.hasOwn(rules.crossing, table) ? rules.crossing[table] : undefined;
}

/**
 * A row's locked values split between the keys by the crossing list: `fields` holds them all, the crossing field
 * with its value whatever the row's privacy. Its value goes under the words key while `private` is true, under the
 * record key otherwise; the other key's copy is left empty, so a switch moves it. A table with no crossing keeps
 * everything under the record key here.
 */
export function splitCrossing(table: string, fields: Readonly<Record<string, unknown>>, rules: MergeRules = RULES): { readonly r: Readonly<Record<string, unknown>>; readonly w?: Readonly<Record<string, unknown>> } {
  const field = crossingOf(table, rules);
  if (field === undefined) return { r: { ...fields } };
  const isPrivate = fields.private === true;
  return { r: { ...fields, [field]: isPrivate ? undefined : fields[field] }, w: { [field]: isPrivate ? fields[field] : undefined } };
}

/** A row's crossing field as stored: under the words key while private, the record key otherwise. */
export function crossedValue(table: string, r: Readonly<Record<string, unknown>>, w: Readonly<Record<string, unknown>>, rules: MergeRules = RULES): unknown {
  const field = crossingOf(table, rules);
  if (field === undefined) return undefined;
  return r.private === true ? w[field] : r[field];
}

/** Whether the merge has rules for a table, by today's rules. */
export function isMergeTable(table: string): table is MergeTable {
  return (MERGE_TABLES as readonly string[]).includes(table);
}

/** Whether these rules know a table. */
export function knowsTable(table: string, rules: MergeRules = RULES): boolean {
  return Object.hasOwn(rules.fields, table);
}

/** A field's rule, or undefined when the table has none for it (an own key only: "constructor" is no field). */
export function ruleOf(table: string, field: string, rules: MergeRules = RULES): string | undefined {
  const fields = Object.hasOwn(rules.fields, table) ? rules.fields[table] : undefined;
  return fields !== undefined && Object.hasOwn(fields, field) ? fields[field] : undefined;
}

/** The composite a rule kind names, if it names one. */
export function compositeOf(kind: string, rules: MergeRules = RULES): CompositeRule | undefined {
  return Object.hasOwn(rules.composites, kind) ? rules.composites[kind] : undefined;
}

/** A table's composites, in the order the rules list them. */
export function compositesOf(table: string, rules: MergeRules = RULES): CompositeRule[] {
  return Object.values(rules.composites).filter(c => c.table === table);
}

/** The composite holding a table's rows' life, if one does. */
export function lifeOf(table: string, rules: MergeRules = RULES): CompositeRule | undefined {
  return compositesOf(table, rules).find(c => c.life !== undefined);
}

/** The register holding whether a row is alive: its life composite's, or `_alive`. */
export function aliveRegister(table: string, rules: MergeRules = RULES): string {
  return lifeOf(table, rules)?.register ?? ALIVE;
}

/** The register a field's values go into: its own, its composite's, or none for a derived (or unknown) field. */
export function registerOf(table: string, field: string, rules: MergeRules = RULES): string | undefined {
  const kind = ruleOf(table, field, rules);
  if (kind === undefined || kind === 'derived') return undefined;
  return compositeOf(kind, rules)?.register ?? field;
}

/** What a register shows: its value, and for free text the other concurrent texts kept beside it. */
export type Resolved<V> = { readonly value: V; readonly also?: readonly V[] };

/** The head with the lowest (at, device). */
function oldestHead<V>(reg: Register<V>): Version<V> | undefined {
  let low: Version<V> | undefined;
  for (const h of reg.heads) if (low === undefined || compareAt(h.at, h.device, low.at, low.device) < 0) low = h;
  return low;
}

/**
 * What a register shows under a rule. Heads are already decided by `base` (register.ts), so every rule chooses
 * among the heads only. A composite resolves as one unit by its own resolver (composite.ts); a register holding
 * nothing resolves to nothing. A derived field is never merged, so its register (there is none) resolves to nothing.
 */
export function resolve<V>(kind: string, reg: Register<V>, rules: MergeRules = RULES): Resolved<V | undefined> {
  switch (kind) {
    case 'derived':
      return { value: undefined };
    case 'firstRecord':
      return { value: oldestHead(reg)?.value };
    case 'text': {
      const shown = newestHead(reg)?.value;
      const key = (v: unknown) => JSON.stringify(v);
      const seen = new Set([key(shown)]);
      const also: V[] = [];
      for (const h of reg.heads) {
        if (h.value === undefined || seen.has(key(h.value))) continue;
        seen.add(key(h.value));
        also.push(h.value);
      }
      return also.length === 0 ? { value: shown } : { value: shown, also };
    }
    case 'lww': case 'order': case 'alive':
      return { value: newestHead(reg)?.value };
  }
  const unit = compositeOf(kind, rules);
  if (unit === undefined) throw new Error(`no merge rule named ${kind}`);
  return { value: reg.heads.length === 0 ? undefined : unit.resolve(reg as Register<unknown>) as V };
}
