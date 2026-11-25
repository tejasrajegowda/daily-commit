import type { Register, Version } from './register.ts';
import { compareAt } from './hlc.ts';
import { newestHead } from './register.ts';
import { HABIT_DAY_FIELDS, REST_STATE_FIELDS, resolveHabitDay, resolveRestState, type HabitDayState, type RestState } from './composite.ts';

// The merge rules as data (design §5.3, Ruling P4). Every locked field of every synced table has exactly one
// rule kind here; a table or field missing from it stops the merge for the device that sent the line (§5.5
// step 5), so 0.3.0 adds rows to this table, not code paths. The merge is pure and can't import the record's
// own lists, so it names the tables and fields itself; tests/sync/rules.test.ts holds the two lists together.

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
    marked_on: 'habitDay', keeps_run: 'habitDay', is_backfill: 'lww', edited_after_close: 'lww',
  },
  days: {
    closed_at: 'lww', lights_out: 'lww', rest_day: 'restState', rest_in_advance: 'restState', rest_marked_on: 'restState',
    reopened_count: 'derived', intent: 'text', remark: 'text', bad_night_note: 'text',
  },
  entries: { local_date: 'lww', body: 'text', trashed_at: 'lww' },
  notyet: { text: 'text', why: 'text', started_at: 'lww', trashed_at: 'lww' },
  cues: {
    habit_id: 'lww', kind: 'lww', times: 'lww', fade: 'lww', enabled: 'lww', private: 'lww', created_on: 'lww', text: 'lww',
  },
  reviews: { period_start: 'lww', period_end: 'lww', answers: 'text', closed_at: 'lww' },
};

/** Each table's fields that are (or can be) under the words key: a wipe drops them for good (§5.3, F10). */
export const WORD_FIELDS: Readonly<Record<MergeTable, readonly string[]>> = {
  settings: ['value'], habits: [], observations: [], days: ['intent', 'remark', 'bad_night_note'],
  entries: ['body', 'trashed_at'], notyet: ['text', 'why', 'started_at', 'trashed_at'], cues: ['text'], reviews: ['answers', 'closed_at'],
};

/** The fields each composite register holds, merged as one unit (§5.3, F5, F6). */
export const COMPOSITE_FIELDS: { readonly habitDay: readonly string[]; readonly restState: readonly string[] } = {
  habitDay: HABIT_DAY_FIELDS,
  restState: REST_STATE_FIELDS,
};

// Registers that aren't one field each are named with a leading "_", which no field name has. A line's `base`
// is keyed by these register names.

/** The alive-or-deleted register of a row (every table but observations, whose alive is in its habit day). */
export const ALIVE = '_alive';
/** The habit-day composite register of an observation. */
export const HABIT_DAY = '_habitDay';
/** The rest-state composite register of a day. */
export const REST_STATE = '_restState';
/** When the row was first logged: the line field `first_logged_at`, ruled `firstRecord`. */
export const FIRST = '_first';

/** Whether the merge has rules for a table. */
export function isMergeTable(table: string): table is MergeTable {
  return (MERGE_TABLES as readonly string[]).includes(table);
}

/** A field's rule, or undefined when the table has none for it (an own key only: "constructor" is no field). */
export function ruleOf(table: MergeTable, field: string): RuleKind | undefined {
  return Object.hasOwn(FIELD_RULES[table], field) ? FIELD_RULES[table][field] : undefined;
}

/** The register a field's values go into: its own, its composite's, or none for a derived (or unknown) field. */
export function registerOf(table: MergeTable, field: string): string | undefined {
  const kind = ruleOf(table, field);
  if (kind === undefined || kind === 'derived') return undefined;
  if (kind === 'habitDay') return HABIT_DAY;
  if (kind === 'restState') return REST_STATE;
  return field;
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
 * among the heads only. The composites resolve as whole units by their set rules (composite.ts); a register
 * holding nothing resolves to nothing. A derived field is never merged, so its register (there is none)
 * resolves to nothing.
 */
export function resolve<V>(kind: RuleKind, reg: Register<V>): Resolved<V | undefined> {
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
    case 'habitDay':
      return { value: reg.heads.length === 0 ? undefined : resolveHabitDay(reg as Register<unknown> as Register<HabitDayState>) as V };
    case 'restState':
      return { value: reg.heads.length === 0 ? undefined : resolveRestState(reg as Register<unknown> as Register<RestState>) as V };
    case 'lww': case 'order': case 'alive':
      return { value: newestHead(reg)?.value };
  }
}
