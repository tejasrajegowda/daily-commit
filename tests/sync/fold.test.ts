import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import type { BaseRef } from '../../src/sync/merge/hlc.ts';
import { foldLine, newValues, shownRow, type FoldLine, type RowState, type Stop, type Waiting } from '../../src/sync/merge/fold.ts';
import { LineError } from '../../src/sync/merge/lineV2.ts';
import { ALIVE, type MergeTable } from '../../src/sync/merge/rules.ts';

// Folding change lines into a row's registers (design §5.3, §5.5 step 5): each line adds versions to the
// registers of the fields it changed, and what the row shows is resolved from the registers by each field's
// rule. Lines from a newer app, or about a table or field this app has no rule for, stop: nothing is guessed.

const WALL = Date.UTC(2026, 0, 5, 9);
const DAY = 86_400_000;
const YEAR = 365 * DAY;
const REMOVED = Symbol('removed');

interface Spec {
  readonly id: string;
  readonly kind?: string;
  readonly table?: MergeTable | string;
  readonly device?: string;
  readonly t: number;
  readonly c?: number;
  readonly fields?: Readonly<Record<string, unknown>>;
  readonly base?: Readonly<Record<string, readonly BaseRef[]>>;
  readonly v?: number;
  readonly pv?: number;
  readonly first?: number | null;
}

/** A v2 line (v1 when asked), its values new unless REMOVED. */
function line(s: Spec): FoldLine {
  const changes: Record<string, { old?: unknown; new?: unknown }> = {};
  for (const [f, value] of Object.entries(s.fields ?? {})) changes[f] = value === REMOVED ? { old: 'x' } : { new: value };
  const v = s.v ?? 2;
  return {
    id: s.id, v, kind: s.kind ?? 'update', ref: 'r-1', table: s.table ?? 'days', field_changes: changes,
    changed_at: WALL + s.t, device: s.device ?? 'dev-a', first_logged_at: s.first ?? WALL,
    ...(v !== 1 && { hlc: [WALL + s.t, s.c ?? 0] as const, pv: s.pv ?? 1, base: s.base ?? {} }),
  };
}

const at = (l: FoldLine): BaseRef => l.v === 1 ? [l.changed_at, 0, l.device] : [l.hlc![0], l.hlc![1], l.device];

function isStop(x: { readonly row: RowState | undefined } | Stop | Waiting): x is Stop | Waiting {
  return 'kind' in x;
}

/** Folds lines in the order given; a stop fails the test. */
function foldAll(lines: readonly FoldLine[], start?: RowState): RowState | undefined {
  let row = start;
  for (const l of lines) {
    const out = foldLine(row, l, newValues(l));
    if (isStop(out)) throw new Error(`stopped at ${l.id}: ${out.kind}`);
    row = out.row;
  }
  return row;
}

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [items.slice()];
  return items.flatMap((item, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map(rest => [item, ...rest]));
}

test('a create then an edit that saw it: the edit shows, the row is alive, the first record is the create\'s', () => {
  const create = line({ id: 'l-0', kind: 'create', t: 0, fields: { lights_out: 1380, intent: 'CANARY-TEST one' } });
  const edit = line({ id: 'l-1', t: 10, fields: { lights_out: 1320 }, base: { lights_out: [at(create)] }, first: WALL });
  for (const order of [[create, edit], [edit, create]]) {
    const shown = shownRow('days', foldAll(order)!);
    assert.deepEqual(shown, { fields: { lights_out: 1320, intent: 'CANARY-TEST one' }, also: {}, alive: true, firstLoggedAt: WALL });
  }
});

test('D-39: two concurrent intents: the newer shows, the older is kept beside it; an edit that saw both settles it', () => {
  const create = line({ id: 'l-0', kind: 'create', t: 0, fields: { intent: 'CANARY-TEST one' } });
  const phone = line({ id: 'l-1', device: 'dev-a', t: 10, fields: { intent: 'CANARY-TEST phone' }, base: { intent: [at(create)] } });
  const tablet = line({ id: 'l-2', device: 'dev-b', t: 20, fields: { intent: 'CANARY-TEST tablet' }, base: { intent: [at(create)] } });
  for (const order of permutations([create, phone, tablet])) {
    const shown = shownRow('days', foldAll(order)!);
    assert.deepEqual(shown.fields, { intent: 'CANARY-TEST tablet' });
    assert.deepEqual(shown.also, { intent: ['CANARY-TEST phone'] });
  }
  const settle = line({ id: 'l-3', t: 30, fields: { intent: 'CANARY-TEST both' }, base: { intent: [at(phone), at(tablet)] } });
  for (const order of permutations([create, phone, tablet, settle])) {
    const shown = shownRow('days', foldAll(order)!);
    assert.deepEqual(shown.fields, { intent: 'CANARY-TEST both' });
    assert.deepEqual(shown.also, {});
  }
});

test('a delete beats an edit made without seeing it, in any order; the edit\'s value stays in its register', () => {
  const create = line({ id: 'l-0', kind: 'create', table: 'cues', t: 0, fields: { times: [480], enabled: true } });
  const del = line({ id: 'l-1', kind: 'delete', table: 'cues', device: 'dev-a', t: 10, fields: { times: REMOVED, enabled: REMOVED }, base: { [ALIVE]: [at(create)] } });
  const edit = line({ id: 'l-2', table: 'cues', device: 'dev-b', t: 20, fields: { times: [540] }, base: { times: [at(create)] } });
  for (const order of permutations([create, del, edit])) {
    const row = foldAll(order)!;
    const shown = shownRow('cues', row);
    assert.equal(shown.alive, false, order.map(l => l.id).join(','));
    assert.deepEqual(shown.fields, { times: [540], enabled: true }, 'a delete leaves the field registers as they were');
  }
});

test('a recreate after the delete it saw brings the row back with the recreate\'s values', () => {
  const create = line({ id: 'l-0', kind: 'create', table: 'cues', t: 0, fields: { times: [480] } });
  const del = line({ id: 'l-1', kind: 'delete', table: 'cues', t: 10, fields: { times: REMOVED }, base: { [ALIVE]: [at(create)] } });
  const again = line({ id: 'l-2', kind: 'recreate', table: 'cues', device: 'dev-b', t: 20, fields: { times: [600] }, base: { [ALIVE]: [at(del)], times: [at(create)] } });
  for (const order of permutations([create, del, again])) {
    const shown = shownRow('cues', foldAll(order)!);
    assert.equal(shown.alive, true);
    assert.deepEqual(shown.fields, { times: [600] });
  }
});

test('a wipe is terminal: a words edit arriving later (or earlier) leaves no value, and the row stays gone', () => {
  const create = line({ id: 'l-0', kind: 'create', table: 'entries', t: 0, fields: { body: 'CANARY-TEST page' } });
  const trash = line({ id: 'l-1', table: 'entries', t: 10, fields: { trashed_at: WALL + 10 }, base: { trashed_at: [] } });
  const wipe = line({ id: 'l-2', kind: 'wiped', table: 'entries', t: 20 });
  const late = line({ id: 'l-3', table: 'entries', device: 'dev-b', t: 5, fields: { body: 'CANARY-TEST late' }, base: { body: [at(create)] } });
  for (const order of permutations([create, trash, wipe, late])) {
    const row = foldAll(order)!;
    assert.equal(row.wiped, true);
    const shown = shownRow('entries', row);
    assert.equal(shown.alive, false);
    assert.deepEqual(shown.fields, {}, order.map(l => l.id).join(','));
    assert.deepEqual(shown.also, {});
    assert.ok(!JSON.stringify(row).includes('CANARY-TEST'), 'no words left anywhere in the row\'s registers');
  }
});

test('a row keeps the wipe that shows: of its wipes, the one with the highest (hlc, device), in any order and repeated', () => {
  // a Not yet item holds only words: once its words lines are gone, its wipe is all that says when it went
  const first = line({ id: 'l-1', kind: 'wiped', table: 'notyet', t: 20 });
  const other = line({ id: 'l-2', kind: 'wiped', table: 'notyet', device: 'dev-b', t: 20 });
  const older = line({ id: 'l-3', kind: 'wiped', table: 'notyet', device: 'dev-c', t: 5 });
  assert.deepEqual(foldAll([first])!.wipe, { at: { t: WALL + 20, c: 0 }, device: 'dev-a', line: 'l-1' });
  for (const order of permutations([first, other, older, other])) {
    const row = foldAll(order)!;
    assert.equal(row.wiped, true);
    assert.deepEqual(row.wipe, { at: { t: WALL + 20, c: 0 }, device: 'dev-b', line: 'l-2' }, order.map(l => l.id).join(','));
  }
  // and a line after it, about the row's other fields, keeps it
  const create = line({ id: 'l-0', kind: 'create', table: 'cues', t: 0, fields: { times: [480] } });
  const edit = line({ id: 'l-4', table: 'cues', device: 'dev-b', t: 30, fields: { times: [500] }, base: { times: [at(create)] } });
  const wipe = line({ id: 'l-5', kind: 'wiped', table: 'cues', t: 10 });
  for (const order of permutations([create, edit, wipe])) assert.equal(foldAll(order)!.wipe?.line, 'l-5');
  assert.equal(foldAll([create, edit])!.wipe, undefined, 'no wipe, none kept');
});

test('a wiped reminder keeps no text, from either key, but keeps its other fields', () => {
  const create = line({ id: 'l-0', kind: 'create', table: 'cues', t: 0, fields: { times: [480], text: 'CANARY-TEST cue' } });
  const wipe = line({ id: 'l-1', kind: 'wiped', table: 'cues', t: 10 });
  const shown = shownRow('cues', foldAll([create, wipe])!);
  assert.deepEqual(shown.fields, { times: [480] });
  assert.equal(shown.alive, false);
});

test('RF5: a line from a newer app, or about a field with no rule, stops with its id; one about a table with no rules waits (0.3.0 ask A1); the row is not touched', () => {
  const create = line({ id: 'l-0', kind: 'create', t: 0, fields: { lights_out: 1380 } });
  const row = foldAll([create]);
  const cases: [FoldLine, Stop['kind'] | Waiting['kind']][] = [
    [line({ id: 'l-v3', v: 3, t: 10, fields: { lights_out: 1 } }), 'newer-line'],
    [line({ id: 'l-pv2', pv: 2, t: 10, fields: { lights_out: 1 } }), 'newer-payload'],
    [line({ id: 'l-plan', table: 'planner', t: 10, fields: { slot: 1 } }), 'waiting'],
    [line({ id: 'l-field', t: 10, fields: { lights_out: 1, mood: 3 } }), 'unknown-field'],
    [line({ id: 'l-proto', t: 10, fields: { constructor: 1 } }), 'unknown-field'],
    [line({ id: 'l-kind', kind: 'merge', t: 10, fields: { lights_out: 1 } }), 'newer-line'],
  ];
  for (const [l, kind] of cases) {
    assert.deepEqual(foldLine(row, l, newValues(l)), { kind, line: l.id }, l.id);
  }
  assert.deepEqual(row, foldAll([create]), 'folding is pure: the row passed in is unchanged');
});

test('a v2 line with a broken clock or base is refused as damaged, not stopped', () => {
  const broken = { ...line({ id: 'l-x', t: 0, fields: { lights_out: 1 } }), hlc: undefined };
  assert.throws(() => foldLine(undefined, broken, newValues(broken)), LineError);
});

test('lines not about a row (events, restores, migration batches) leave the row as it is', () => {
  const row = foldAll([line({ id: 'l-0', kind: 'create', t: 0, fields: { lights_out: 1380 } })]);
  for (const kind of ['event', 'restore', 'migration']) {
    const l: FoldLine = { id: `l-${kind}`, v: 2, kind, changed_at: WALL + 5, device: 'dev-a', hlc: [WALL + 5, 0], pv: 1 };
    const out = foldLine(row, l, {});
    assert.ok(!isStop(out));
    assert.equal(out.row, row);
  }
});

test('v1 history from the origin device folds in order: each line follows the one before; the first record is the lowest', () => {
  const create = line({ id: 'l-0', v: 1, kind: 'create', t: 0, fields: { lights_out: 1380, intent: 'CANARY-TEST a' }, first: WALL });
  const edit1 = line({ id: 'l-1', v: 1, t: 10, fields: { intent: 'CANARY-TEST b' }, first: WALL });
  const edit2 = line({ id: 'l-2', v: 1, t: 20, fields: { intent: REMOVED, lights_out: 1320 }, first: WALL });
  const shown = shownRow('days', foldAll([create, edit1, edit2])!);
  assert.deepEqual(shown, { fields: { lights_out: 1320 }, also: {}, alive: true, firstLoggedAt: WALL });
  // a v2 line from another device that saw the last v1 value replaces it
  const v2 = line({ id: 'l-3', device: 'dev-b', t: 30, fields: { lights_out: 1300 }, base: { lights_out: [at(edit2)] } });
  assert.deepEqual(shownRow('days', foldAll([create, edit1, edit2, v2])!).fields, { lights_out: 1300 });
});

test('a derived field is never merged or shown; the line\'s other fields are', () => {
  const create = line({ id: 'l-0', kind: 'create', t: 0, fields: { reopened_count: 2, closed_at: WALL } });
  const row = foldAll([create])!;
  assert.deepEqual(shownRow('days', row).fields, { closed_at: WALL });
  assert.equal(row.fields.reopened_count, undefined);
});

test('a habit\'s day folds as one unit: a clear makes it not alive, a redo brings it back with only the redo\'s state', () => {
  const t = 'observations';
  const did = line({ id: 'l-0', v: 1, kind: 'create', table: t, t: 0, fields: { kind: 'log', value: 'did', logged_at: WALL } });
  const run = line({ id: 'l-1', v: 1, table: t, t: 5, fields: { logged_at: WALL + 5 } });   // a v1 patch: one member
  assert.deepEqual(shownRow(t, foldAll([did, run])!), {
    fields: { kind: 'log', value: 'did', logged_at: WALL + 5 }, also: {}, alive: true, firstLoggedAt: WALL,
  });
  const clear = line({ id: 'l-2', v: 1, kind: 'delete', table: t, t: 10, fields: { kind: REMOVED, value: REMOVED, logged_at: REMOVED, keeps_run: REMOVED } });
  const cleared = shownRow(t, foldAll([did, run, clear])!);
  assert.equal(cleared.alive, false);
  assert.deepEqual(cleared.fields, {});
  const redo = line({ id: 'l-3', v: 1, kind: 'recreate', table: t, t: 20, fields: { kind: 'log', value: 'partly', logged_at: WALL + 20 } });
  assert.deepEqual(shownRow(t, foldAll([did, run, clear, redo])!).fields, { kind: 'log', value: 'partly', logged_at: WALL + 20 });
});

test('a day\'s rest state folds as one unit beside the day\'s other fields', () => {
  const create = line({ id: 'l-0', v: 1, kind: 'create', t: 0, fields: { rest_day: true, rest_in_advance: true, rest_marked_on: '2026-01-04', lights_out: 1380 } });
  const unmark = line({ id: 'l-1', v: 1, t: 10, fields: { rest_day: REMOVED, rest_in_advance: REMOVED, rest_marked_on: REMOVED } });
  assert.deepEqual(shownRow('days', foldAll([create])!).fields, { rest_day: true, rest_in_advance: true, rest_marked_on: '2026-01-04', lights_out: 1380 });
  // the unit resolves as a whole: an unmarked day says so, with no mark left from the life before
  assert.deepEqual(shownRow('days', foldAll([create, unmark])!).fields, { rest_day: false, lights_out: 1380 });
});

// ---- property: every arrival order of a concurrent set gives one shown row ----

const DEVICES = ['dev-a', 'dev-b', 'dev-c', 'dev-ahead'] as const;

/**
 * A page made by one create, then 4 lines from random devices: words edits, trash marks, deletes, recreates and
 * wipes, each naming as its base a random subset of the earlier lines of the same register (or none).
 */
const concurrentSet = fc.array(fc.record({
  device: fc.constantFrom(...DEVICES),
  t: fc.integer({ min: 1, max: 10 * DAY }),
  c: fc.integer({ min: 0, max: 2 }),
  op: fc.constantFrom('body', 'body', 'clear', 'trash', 'delete', 'recreate', 'wiped'),
  saw: fc.array(fc.boolean(), { minLength: 5, maxLength: 5 }),
}), { minLength: 4, maxLength: 4 }).map(specs => {
  const create = line({ id: 'l-0', kind: 'create', table: 'entries', t: 0, fields: { body: 'CANARY-TEST 0' } });
  const out: FoldLine[] = [create];
  const regOf: Record<string, string> = { body: 'body', clear: 'body', trash: 'trashed_at', delete: ALIVE, recreate: ALIVE, wiped: '' };
  const touched: { line: FoldLine; reg: string }[] = [{ line: create, reg: 'body' }, { line: create, reg: ALIVE }];
  specs.forEach((s, i) => {
    const n = i + 1;
    const reg = regOf[s.op]!;
    const seen = touched.filter((x, k) => x.reg === reg && s.saw[k % 5]).map(x => at(x.line));
    const t = s.t + (s.device === 'dev-ahead' ? YEAR : 0);
    const fields = s.op === 'body' ? { body: `CANARY-TEST ${n}` } : s.op === 'clear' ? { body: REMOVED }
      : s.op === 'trash' ? { trashed_at: WALL + t } : s.op === 'recreate' ? { body: `CANARY-TEST again ${n}` } : {};
    const base = s.op === 'wiped' ? {} : s.op === 'recreate' ? { [ALIVE]: seen, body: [] } : { [reg]: seen };
    const kind = s.op === 'body' || s.op === 'clear' || s.op === 'trash' ? 'update' : s.op;
    const l = line({ id: `l-${n}`, kind, table: 'entries', device: s.device, t, c: s.c + n * 3, fields, base });
    out.push(l);
    if (reg !== '') touched.push({ line: l, reg });
    if (s.op === 'recreate') touched.push({ line: l, reg: 'body' });
  });
  return out;
});

test('property: folding every permutation of a 4-line concurrent set (one device a year ahead) gives one shown row', () => {
  fc.assert(fc.property(concurrentSet, lines => {
    const first = shownRow('entries', foldAll(lines)!);
    for (const order of permutations(lines)) {
      assert.deepEqual(shownRow('entries', foldAll(order)!), first, order.map(l => l.id).join(','));
    }
    if (lines.some(l => l.kind === 'wiped')) {
      assert.equal(first.alive, false);
      assert.deepEqual(first.fields, {});
    }
  }), { numRuns: 150 });
});

test('property: folding a line twice, anywhere in the arrival, changes nothing', () => {
  fc.assert(fc.property(concurrentSet, fc.integer({ min: 0, max: 4 }), fc.integer({ min: 0, max: 5 }), (lines, which, where) => {
    const once = foldAll(lines);
    const twice = [...lines];
    twice.splice(Math.min(where, twice.length), 0, lines[which]!);
    assert.deepEqual(foldAll(twice), once);
  }), { numRuns: 150 });
});
