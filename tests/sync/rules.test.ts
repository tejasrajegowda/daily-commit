import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DRIFT_MS, type BaseRef, type Hlc } from '../../src/sync/merge/hlc.ts';
import { READS_LINE_VERSION, READS_PAYLOAD_VERSION } from '../../src/sync/merge/lineV2.ts';
import { EMPTY, add, baseFor, type Register, type Version } from '../../src/sync/merge/register.ts';
import {
  ALIVE, COMPOSITE_FIELDS, FIELD_RULES, MERGE_TABLES, RULE_KINDS, WORD_FIELDS, registerOf, resolve,
  type MergeTable, type RuleKind,
} from '../../src/sync/merge/rules.ts';
import { CHANGE_LINE_VERSION } from '../../src/record/changes.ts';
import { SYNCED } from '../../src/record/db.ts';
import { LOCKED, OTHER_PLAIN, PAYLOAD_VERSION } from '../../src/record/payload.ts';
import { TABLE_TAGS, type LockedTable } from '../../src/vault/tags.ts';

// The merge rules as data (design §5.3, Ruling P4): every locked field of every synced table has exactly one
// rule, so a field added to the record can't slip into sync unruled, and the merge names the tables and fields
// itself (it is pure, so it can't import the record's lists; these tests hold the two lists together).

const WALL = Date.UTC(2026, 0, 5, 9);
const DAY = 86_400_000;

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

test('the merge names exactly the synced tables', () => {
  const same: Same<MergeTable, LockedTable> = true;
  assert.equal(same, true);
  assert.deepEqual([...MERGE_TABLES].sort(), [...SYNCED].sort());
  assert.deepEqual([...MERGE_TABLES].sort(), Object.keys(TABLE_TAGS).sort());
});

test('FIELD_RULES rules every locked field of every table, and every other plain field a line carries, and nothing else', () => {
  for (const table of MERGE_TABLES) {
    const locked = [...new Set([...LOCKED[table].r, ...LOCKED[table].w, ...OTHER_PLAIN[table]])].sort();
    assert.deepEqual(Object.keys(FIELD_RULES[table]).sort(), locked, table);
    for (const [field, kind] of Object.entries(FIELD_RULES[table])) {
      assert.ok(RULE_KINDS.includes(kind), `${table}.${field}: ${kind}`);
      assert.ok(!field.startsWith('_'), `${table}.${field}: a field never starts with "_", the registers that aren't fields do`);
    }
  }
});

test('the words fields are the words key\'s fields', () => {
  for (const table of MERGE_TABLES) assert.deepEqual([...WORD_FIELDS[table]].sort(), [...LOCKED[table].w].sort(), table);
});

test('the free-text rule is on the words written by hand (D-39), nowhere else', () => {
  const text = MERGE_TABLES.flatMap(t => Object.entries(FIELD_RULES[t]).filter(([, k]) => k === 'text').map(([f]) => `${t}.${f}`));
  assert.deepEqual(text.sort(), [
    'days.bad_night_note', 'days.intent', 'days.remark', 'entries.body', 'notyet.text', 'notyet.why', 'reviews.answers',
  ]);
});

test('the other kinds sit where §5.3 puts them', () => {
  const expect: [MergeTable, string, RuleKind][] = [
    ['habits', 'order', 'order'], ['habits', 'name', 'lww'], ['cues', 'times', 'lww'], ['cues', 'text', 'lww'],
    ['settings', 'value', 'lww'], ['days', 'lights_out', 'lww'], ['days', 'closed_at', 'lww'],
    ['days', 'reopened_count', 'derived'], ['days', 'rest_day', 'restState'], ['observations', 'value', 'habitDay'],
    ['observations', 'is_backfill', 'lww'], ['entries', 'trashed_at', 'lww'], ['reviews', 'closed_at', 'lww'],
  ];
  for (const [table, field, kind] of expect) assert.equal(FIELD_RULES[table][field], kind, `${table}.${field}`);
});

test('the composite registers hold the fields whose rule names them, and each field names its register', () => {
  assert.deepEqual([...COMPOSITE_FIELDS.habitDay].sort(),
    ['in_advance', 'kind', 'logged_at', 'marked_on', 'planned', 'value']);
  assert.deepEqual([...COMPOSITE_FIELDS.restState].sort(), ['rest_day', 'rest_in_advance', 'rest_marked_on']);
  const ruled = (kind: RuleKind) => MERGE_TABLES.flatMap(t => Object.entries(FIELD_RULES[t]).filter(([, k]) => k === kind).map(([f]) => f));
  assert.deepEqual(ruled('habitDay').sort(), [...COMPOSITE_FIELDS.habitDay].sort());
  assert.deepEqual(ruled('restState').sort(), [...COMPOSITE_FIELDS.restState].sort());
  assert.equal(registerOf('observations', 'value'), '_habitDay');
  assert.equal(registerOf('observations', 'keeps_run'), 'keeps_run', 'bookkeeping merges on its own (review R1 M3)');
  assert.equal(registerOf('days', 'rest_marked_on'), '_restState');
  assert.equal(registerOf('days', 'intent'), 'intent');
  assert.equal(registerOf('days', 'reopened_count'), undefined, 'a derived field has no register');
  assert.equal(ALIVE, '_alive');
});

test('the versions the merge reads are the record\'s', () => {
  assert.equal(READS_PAYLOAD_VERSION, PAYLOAD_VERSION);
  // one payload version for every table, and 1 through this release (0.3.0 ask A6): an older app stops on every line
  // of a newer payload version, whatever its table, so a bump would stop every older device on every line a newer
  // one writes. A later release puts new fields in new tables instead; a bump here needs that release's design first
  assert.equal(PAYLOAD_VERSION, 1, 'the payload version stays 1');
  assert.equal(READS_LINE_VERSION, 2);
  assert.ok(CHANGE_LINE_VERSION <= READS_LINE_VERSION, 'the merge reads every line this app writes');
});

// ---- resolve: each kind's example from §5.3 ----

const ref = (v: Version<unknown>): BaseRef => [v.at.t, v.at.c, v.device];

function ver<V>(line: string, device: string, at: Hlc, base: readonly BaseRef[], value: V): Version<V> {
  return { at, device, line, base, value };
}

const fold = <V>(...vs: Version<V>[]): Register<V> => vs.reduce<Register<V>>((r, v) => add(r, v), EMPTY);

test('lww and order: the newest head, and an edit that saw a value a year ahead still replaces it', () => {
  const a = ver('l-a', 'dev-a', { t: WALL, c: 0 }, [], 'Walk');
  const b = ver('l-b', 'dev-b', { t: WALL + 60_000, c: 0 }, [ref(a)], 'Read');
  const c = ver('l-c', 'dev-c', { t: WALL + 30_000, c: 0 }, [ref(a)], 'Stretch');
  for (const kind of ['lww', 'order'] as const) {
    assert.deepEqual(resolve(kind, fold(a, b, c)), { value: 'Read' });
    assert.deepEqual(resolve(kind, fold(c, a, b)), { value: 'Read' });
  }
  const ahead = ver('l-x', 'dev-ahead', { t: WALL + 365 * DAY, c: 0 }, [], 3);
  const edit = ver('l-y', 'dev-b', { t: WALL + DRIFT_MS, c: 0 }, [ref(ahead)], 1);
  assert.deepEqual(resolve('order', fold(edit, ahead)), { value: 1 });
});

test('firstRecord: the lowest stamp among the heads, whatever came later', () => {
  const later = ver('l-b', 'dev-b', { t: WALL + 5, c: 0 }, [], WALL + 5);
  const first = ver('l-a', 'dev-a', { t: WALL, c: 0 }, [], WALL);
  assert.deepEqual(resolve('firstRecord', fold(later, first)), { value: WALL });
  assert.deepEqual(resolve('firstRecord', fold(first, later)), { value: WALL });
});

test('text (D-39): the newest head shows, the other concurrent texts are kept beside it, until an edit saw them all', () => {
  const create = ver('l-0', 'dev-a', { t: WALL, c: 0 }, [], 'CANARY-TEST one');
  const phone = ver('l-1', 'dev-a', { t: WALL + 10, c: 0 }, [ref(create)], 'CANARY-TEST phone');
  const tablet = ver('l-2', 'dev-b', { t: WALL + 20, c: 0 }, [ref(create)], 'CANARY-TEST tablet');
  const both = fold(create, phone, tablet);
  assert.deepEqual(resolve('text', both), { value: 'CANARY-TEST tablet', also: ['CANARY-TEST phone'] });
  assert.deepEqual(resolve('text', fold(tablet, phone, create)), resolve('text', both));
  const settled = ver('l-3', 'dev-a', { t: WALL + 30, c: 0 }, baseFor(both), 'CANARY-TEST settled');
  assert.deepEqual(resolve('text', add(both, settled)), { value: 'CANARY-TEST settled' });
  // an edit that saw only the shown one leaves the other beside it
  const partial = ver('l-4', 'dev-a', { t: WALL + 30, c: 1 }, [ref(tablet)], 'CANARY-TEST partial');
  assert.deepEqual(resolve('text', add(both, partial)), { value: 'CANARY-TEST partial', also: ['CANARY-TEST phone'] });
});

test('text: a text cleared on one device while written on another keeps the words; repeats and blanks are not listed', () => {
  const create = ver('l-0', 'dev-a', { t: WALL, c: 0 }, [], 'CANARY-TEST one');
  const cleared = ver('l-1', 'dev-b', { t: WALL + 20, c: 0 }, [ref(create)], undefined);
  const written = ver('l-2', 'dev-a', { t: WALL + 10, c: 0 }, [ref(create)], 'CANARY-TEST kept');
  assert.deepEqual(resolve('text', fold(create, cleared, written)), { value: undefined, also: ['CANARY-TEST kept'] });
  const same1 = ver('l-3', 'dev-a', { t: WALL + 10, c: 0 }, [ref(create)], 'CANARY-TEST same');
  const same2 = ver('l-4', 'dev-b', { t: WALL + 20, c: 0 }, [ref(create)], 'CANARY-TEST same');
  assert.deepEqual(resolve('text', fold(create, same1, same2)), { value: 'CANARY-TEST same' });
  const blankOld = ver('l-5', 'dev-a', { t: WALL + 10, c: 0 }, [ref(create)], undefined);
  assert.deepEqual(resolve('text', fold(create, blankOld, same2)), { value: 'CANARY-TEST same' });
});

test('alive: the newest head; derived and empty registers resolve to nothing', () => {
  const made = ver('l-0', 'dev-a', { t: WALL, c: 0 }, [], true);
  const gone = ver('l-1', 'dev-a', { t: WALL + 1, c: 0 }, [ref(made)], false);
  assert.deepEqual(resolve('alive', fold(made, gone)), { value: false });
  assert.deepEqual(resolve('derived', fold(made)), { value: undefined });
  for (const kind of RULE_KINDS) assert.deepEqual(resolve(kind, EMPTY), { value: undefined }, kind);
});
