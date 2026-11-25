import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import fc from 'fast-check';
import type { BaseRef } from '../../src/sync/merge/hlc.ts';
import { add, EMPTY, type Register, type Version } from '../../src/sync/merge/register.ts';
import {
  HABIT_DAY_FIELDS, REST_STATE_FIELDS, resolveHabitDay, resolveRestState, type HabitDayState, type RestState,
} from '../../src/sync/merge/composite.ts';
import { foldLine, newValues, shownRow, type FoldLine, type RowState, type Stop } from '../../src/sync/merge/fold.ts';
import { COMPOSITE_FIELDS, HABIT_DAY, resolve } from '../../src/sync/merge/rules.ts';
import { validReason, validValue } from '../../src/record/validate.ts';
import { DEFAULT_BOUNDARY, lastDayMinute } from '../../src/rules/clock.ts';
import type { HabitKind } from '../../src/rules/types.ts';

// A habit's day and a day's rest state each merge as one unit (design §5.3, F5, F6, R2-12). Among concurrent
// heads of a habit's day, a recorded value beats a plan or an unplan (B-2); between log heads (a value, or a
// clear of one) the newest wins; otherwise the newest head wins. A clear or an unplan is a head that is not
// alive. Whatever order the heads arrive in, the result is the same, and it is a state a local write could make.

const WALL = Date.UTC(2026, 0, 5, 9);
const DAY = 86_400_000;
const YEAR = 365 * DAY;

let lineNo = 0;
function version<V>(value: V, t: number, device = 'dev-a', base: readonly BaseRef[] = [], c = 0): Version<V> {
  lineNo += 1;
  return { at: { t: WALL + t, c }, device, line: `l-${lineNo}`, base, value };
}
const refOf = (v: Version<unknown>): BaseRef => [v.at.t, v.at.c, v.device];

function registerOf<V>(versions: readonly Version<V>[]): Register<V> {
  return versions.reduce<Register<V>>((reg, v) => add(reg, v), EMPTY);
}

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [items.slice()];
  return items.flatMap((item, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map(rest => [item, ...rest]));
}

/** The result for every arrival order: asserts they agree, and returns it. */
function onlyResult<V, R>(versions: readonly Version<V>[], resolveIt: (reg: Register<V>) => R): R {
  const results = permutations(versions).map(order => resolveIt(registerOf(order)));
  for (const r of results) assert.deepEqual(r, results[0]);
  return results[0]!;
}

const did: HabitDayState = { kind: 'tri', value: 'did', logged_at: WALL, alive: true };
const partly: HabitDayState = { kind: 'tri', value: 'partly', logged_at: WALL + 7, alive: true };
const advanceNotToday: HabitDayState = {
  kind: 'tri', planned: 'travelling', in_advance: true, marked_on: '2026-01-03', keeps_run: true, logged_at: WALL - DAY, alive: true,
};
const sameDayNotToday: HabitDayState = { kind: 'tri', planned: 'unwell', in_advance: false, marked_on: '2026-01-05', keeps_run: false, logged_at: WALL, alive: true };
const clearOfLog: HabitDayState = { alive: false, cleared: 'log' };
const unplan: HabitDayState = { alive: false, cleared: 'plan' };

test('the unit\'s members are the ones the rules table names', () => {
  assert.deepEqual([...HABIT_DAY_FIELDS].sort(), ['in_advance', 'keeps_run', 'kind', 'logged_at', 'marked_on', 'planned', 'value']);
  assert.deepEqual([...REST_STATE_FIELDS].sort(), ['rest_day', 'rest_in_advance', 'rest_marked_on']);
  assert.equal(COMPOSITE_FIELDS.habitDay, HABIT_DAY_FIELDS);
  assert.equal(COMPOSITE_FIELDS.restState, REST_STATE_FIELDS);
});

test('F5: a did and a concurrent advance not-today: the did shows, whichever is newer', () => {
  for (const [planAt, didAt] of [[10, 20], [20, 10], [10, 10 + YEAR]] as const) {
    const plan = version(advanceNotToday, planAt, 'dev-a');
    const log = version(did, didAt, 'dev-b');
    assert.deepEqual(onlyResult([plan, log], resolveHabitDay), did);
  }
  // and a not-today made on the day itself: a recorded value still wins (B-2)
  assert.deepEqual(onlyResult([version(did, 10, 'dev-a'), version(sameDayNotToday, 20, 'dev-b')], resolveHabitDay), did);
});

test('F5: two concurrent not-todays: the newest shows', () => {
  const a = version(advanceNotToday, 10, 'dev-a');
  const b = version(sameDayNotToday, 20, 'dev-b');
  assert.deepEqual(onlyResult([a, b], resolveHabitDay), sameDayNotToday);
  const ahead = version(advanceNotToday, 5 + YEAR, 'dev-ahead');
  assert.deepEqual(onlyResult([b, ahead], resolveHabitDay), advanceNotToday);
});

test('F5: a clear of a log and a concurrent log: the newest log head shows', () => {
  const first = version(did, 0, 'dev-a');
  const clearNewer = version(clearOfLog, 30, 'dev-b', [refOf(first)]);
  const redo = version(partly, 20, 'dev-a', [refOf(first)]);
  assert.deepEqual(onlyResult([first, clearNewer, redo], resolveHabitDay), { alive: false });
  const clearOlder = version(clearOfLog, 10, 'dev-b', [refOf(first)]);
  const redo2 = version(partly, 20, 'dev-a', [refOf(first)]);
  assert.deepEqual(onlyResult([first, clearOlder, redo2], resolveHabitDay), partly);
});

test('F5 / R2-12: an unplan and a concurrent did: the did shows, even when the unplan is newer', () => {
  const plan = version(advanceNotToday, 0, 'dev-a');
  const gone = version(unplan, 30, 'dev-b', [refOf(plan)]);
  const log = version(did, 20, 'dev-a', [refOf(plan)]);
  assert.deepEqual(onlyResult([plan, gone, log], resolveHabitDay), did);
  // an unplan and a concurrent plan: neither is a log, so the newest
  const replan = version(sameDayNotToday, 40, 'dev-c', [refOf(plan)]);
  assert.deepEqual(onlyResult([plan, gone, replan], resolveHabitDay), sameDayNotToday);
  const replanOlder = version(sameDayNotToday, 20, 'dev-c', [refOf(plan)]);
  assert.deepEqual(onlyResult([plan, gone, replanOlder], resolveHabitDay), { alive: false });
});

test('a change that saw the other wins, whatever kind it is (no set rule between versions that saw each other)', () => {
  const log = version(did, 0, 'dev-a');
  const clear = version(clearOfLog, 10, 'dev-b', [refOf(log)]);
  assert.deepEqual(onlyResult([log, clear], resolveHabitDay), { alive: false });
  const plan = version(advanceNotToday, 0, 'dev-a');
  const logAfter = version(did, 10, 'dev-b', [refOf(plan)]);
  assert.deepEqual(onlyResult([plan, logAfter], resolveHabitDay), did);
});

test('a clear shows as not alive and nothing else; an empty register is nothing', () => {
  assert.deepEqual(resolveHabitDay(registerOf([version(clearOfLog, 0)])), { alive: false });
  assert.deepEqual(resolveHabitDay(EMPTY), { alive: false });
  assert.equal(resolve('habitDay', EMPTY).value, undefined);
  assert.deepEqual(resolve('habitDay', registerOf([version(did, 0)])).value, did);
});

test('a head holding both a value and a plan shows the value only (B-2: a value and a plan are never both set)', () => {
  const both: HabitDayState = { kind: 'tri', value: 'did', planned: 'chose', logged_at: WALL, alive: true };
  assert.deepEqual(resolveHabitDay(registerOf([version(both, 0)])), { kind: 'tri', value: 'did', logged_at: WALL, alive: true });
});

// ---- through the fold: lines, deletes and lives ----

const REMOVED = Symbol('removed');
interface Spec {
  readonly id: string;
  readonly kind?: string;
  readonly table?: 'observations' | 'days';
  readonly device?: string;
  readonly t: number;
  readonly fields: Readonly<Record<string, unknown>>;
  readonly base?: Readonly<Record<string, readonly BaseRef[]>>;
}
function line(s: Spec): FoldLine {
  const changes: Record<string, { old?: unknown; new?: unknown }> = {};
  for (const [f, value] of Object.entries(s.fields)) changes[f] = value === REMOVED ? { old: 'x' } : { new: value };
  return {
    id: s.id, v: 2, kind: s.kind ?? 'update', ref: 'r-1', table: s.table ?? 'observations', field_changes: changes,
    changed_at: WALL + s.t, device: s.device ?? 'dev-a', first_logged_at: WALL, hlc: [WALL + s.t, 0], pv: 1, base: s.base ?? {},
  };
}
const at = (l: FoldLine): BaseRef => [l.hlc![0], l.hlc![1], l.device];
function isStop(x: { readonly row: RowState | undefined } | Stop): x is Stop {
  return 'kind' in x;
}
function foldAll(lines: readonly FoldLine[]): RowState | undefined {
  let row: RowState | undefined;
  for (const l of lines) {
    const out = foldLine(row, l, newValues(l));
    if (isStop(out)) throw new Error(`stopped at ${l.id}: ${out.kind}`);
    row = out.row;
  }
  return row;
}
function shownEveryOrder(table: 'observations' | 'days', lines: readonly FoldLine[]) {
  const all = permutations(lines).map(order => shownRow(table, foldAll(order)!));
  for (const s of all) assert.deepEqual(s, all[0]);
  return all[0]!;
}

const PLAN = { kind: 'tri', planned: 'travelling', in_advance: true, marked_on: '2026-01-03', keeps_run: true, logged_at: WALL };
const NO_PLAN = { planned: REMOVED, in_advance: REMOVED, marked_on: REMOVED, keeps_run: REMOVED };

test('through the fold: an unplan line and a concurrent log line: the log shows (the delete says it took back a plan)', () => {
  const plan = line({ id: 'l-0', kind: 'create', t: 0, fields: PLAN });
  const gone = line({ id: 'l-1', kind: 'delete', device: 'dev-b', t: 30, fields: { kind: REMOVED, logged_at: REMOVED, ...NO_PLAN }, base: { [HABIT_DAY]: [at(plan)] } });
  const log = line({ id: 'l-2', device: 'dev-a', t: 20, fields: { kind: 'tri', value: 'did', logged_at: WALL + 20, ...NO_PLAN }, base: { [HABIT_DAY]: [at(plan)] } });
  const shown = shownEveryOrder('observations', [plan, gone, log]);
  assert.equal(shown.alive, true);
  assert.deepEqual(shown.fields, { kind: 'tri', value: 'did', logged_at: WALL + 20 });
});

test('through the fold: a clear of a log line and a concurrent re-log: the newest shows (the delete says it took back a log)', () => {
  const log = line({ id: 'l-0', kind: 'create', t: 0, fields: { kind: 'tri', value: 'did', logged_at: WALL } });
  const clear = line({ id: 'l-1', kind: 'delete', device: 'dev-b', t: 30, fields: { kind: REMOVED, value: REMOVED, logged_at: REMOVED }, base: { [HABIT_DAY]: [at(log)] } });
  const relog = line({ id: 'l-2', device: 'dev-a', t: 20, fields: { kind: 'tri', value: 'partly', logged_at: WALL + 20 }, base: { [HABIT_DAY]: [at(log)] } });
  const shown = shownEveryOrder('observations', [log, clear, relog]);
  assert.equal(shown.alive, false);
  assert.deepEqual(shown.fields, {});
});

test('a clear and a redo start a new life: the redo carries none of the old plan\'s in-advance mark or day', () => {
  const plan = line({ id: 'l-0', kind: 'create', t: 0, fields: PLAN });
  const gone = line({ id: 'l-1', kind: 'delete', t: 10, fields: { kind: REMOVED, logged_at: REMOVED, ...NO_PLAN }, base: { [HABIT_DAY]: [at(plan)] } });
  const replan = line({
    id: 'l-2', kind: 'recreate', t: 20,
    fields: { kind: 'tri', planned: 'chose', in_advance: false, marked_on: '2026-01-05', keeps_run: false, logged_at: WALL + 20 },
    base: { [HABIT_DAY]: [at(gone)] },
  });
  assert.deepEqual(shownEveryOrder('observations', [plan, gone, replan]).fields,
    { kind: 'tri', planned: 'chose', in_advance: false, marked_on: '2026-01-05', keeps_run: false, logged_at: WALL + 20 });
  const redoLog = line({ id: 'l-3', kind: 'recreate', t: 20, fields: { kind: 'tri', value: 'did', logged_at: WALL + 20 }, base: { [HABIT_DAY]: [at(gone)] } });
  assert.deepEqual(shownEveryOrder('observations', [plan, gone, redoLog]).fields, { kind: 'tri', value: 'did', logged_at: WALL + 20 });
});

// ---- a day's rest state ----

const rest1: RestState = { rest_day: true, rest_in_advance: true, rest_marked_on: '2026-01-02' };
const rest2: RestState = { rest_day: true, rest_in_advance: true, rest_marked_on: '2026-01-04' };
const unmarked: RestState = { rest_day: false };

test('a day\'s rest state: one unit, the newest head shows', () => {
  assert.deepEqual(onlyResult([version(rest1, 10, 'dev-a'), version(rest2, 20, 'dev-b')], resolveRestState), rest2);
  assert.deepEqual(onlyResult([version(rest2, 10, 'dev-a'), version(rest1, 10 + YEAR, 'dev-ahead')], resolveRestState), rest1);
  assert.deepEqual(onlyResult([version(rest1, 10, 'dev-a'), version(unmarked, 20, 'dev-b')], resolveRestState), unmarked);
  assert.deepEqual(onlyResult([version(unmarked, 10, 'dev-a'), version(rest1, 20, 'dev-b')], resolveRestState), rest1);
  assert.deepEqual(resolveRestState(EMPTY), { rest_day: false });
});

test('a day\'s rest state: an unmarked day never shows an old life\'s in-advance mark or day', () => {
  const stale = { rest_day: false, rest_in_advance: true, rest_marked_on: '2026-01-02', alive: true } as RestState;
  assert.deepEqual(resolveRestState(registerOf([version(stale, 0)])), { rest_day: false });
});

test('through the fold: mark, unmark, mark again: the second life\'s day shows', () => {
  const mark = line({ id: 'l-0', kind: 'create', table: 'days', t: 0, fields: { rest_day: true, rest_in_advance: true, rest_marked_on: '2026-01-02' } });
  const unmark = line({
    id: 'l-1', table: 'days', t: 10, fields: { rest_day: false, rest_in_advance: REMOVED, rest_marked_on: REMOVED },
    base: { _restState: [at(mark)] },
  });
  const again = line({
    id: 'l-2', table: 'days', device: 'dev-b', t: 20, fields: { rest_day: true, rest_in_advance: true, rest_marked_on: '2026-01-04' },
    base: { _restState: [at(unmark)] },
  });
  assert.deepEqual(shownEveryOrder('days', [mark, unmark, again]).fields, { rest_day: true, rest_in_advance: true, rest_marked_on: '2026-01-04' });
  assert.deepEqual(shownEveryOrder('days', [mark, unmark]).fields, { rest_day: false });
});

// ---- property: every order of 3–4 concurrent heads gives one result, and it is a state a write could make ----

const KINDS: readonly HabitKind[] = ['time', 'min', 'count', 'mood', 'tri'];
const valueFor = (kind: HabitKind): fc.Arbitrary<number | string> => {
  switch (kind) {
    case 'time': return fc.integer({ min: 0, max: lastDayMinute(DEFAULT_BOUNDARY) });
    case 'min': return fc.integer({ min: 0, max: 1440 });
    case 'count': return fc.integer({ min: 0, max: 999 });
    case 'mood': return fc.integer({ min: 1, max: 5 });
    case 'tri': return fc.constantFrom('did', 'partly', 'not');
  }
};
const REASONS = ['meeting', 'travelling', 'unwell', 'chose', 'rest'] as const;

/** One head a local write could make: a log, a plan, a clear of a log, or an unplan. */
const head = (kind: HabitKind): fc.Arbitrary<HabitDayState> => fc.oneof(
  fc.record({ value: valueFor(kind), logged_at: fc.integer({ min: 0, max: 9 * DAY }) })
    .map(r => ({ kind, value: r.value, logged_at: WALL + r.logged_at, alive: true })),
  fc.record({
    planned: fc.constantFrom(...REASONS), in_advance: fc.boolean(), marked_on: fc.constantFrom('2026-01-01', '2026-01-03', '2026-01-05'),
    keeps_run: fc.boolean(), logged_at: fc.integer({ min: 0, max: 9 * DAY }),
  }).map(r => ({ kind, ...r, logged_at: WALL + r.logged_at, alive: true })),
  fc.constant<HabitDayState>({ alive: false, cleared: 'log' }),
  fc.constant<HabitDayState>({ alive: false, cleared: 'plan' }),
);

const DEVICES = ['dev-a', 'dev-b', 'dev-c', 'dev-ahead'] as const;
const concurrentHeads = fc.constantFrom(...KINDS).chain(kind => fc.array(fc.record({
  value: head(kind),
  device: fc.constantFrom(...DEVICES),
  t: fc.integer({ min: 1, max: 10 * DAY }),
  c: fc.integer({ min: 0, max: 3 }),
}), { minLength: 3, maxLength: 4 }).map(specs => ({
  kind,
  versions: specs.map((s, i) => {
    const t = s.t + (s.device === 'dev-ahead' ? YEAR : 0);
    return { at: { t: WALL + t, c: s.c * 10 + i }, device: s.device, line: `p-${i}`, base: [] as BaseRef[], value: s.value };
  }),
})));

test('property: every arrival order of 3–4 concurrent heads gives one result, and it passes the write rules', () => {
  fc.assert(fc.property(concurrentHeads, ({ kind, versions }) => {
    const results = permutations(versions).map(order => resolveHabitDay(registerOf(order)));
    for (const r of results) assert.deepEqual(r, results[0]);
    const r = results[0]!;
    if (!r.alive) {
      assert.deepEqual(r, { alive: false });
      return;
    }
    // never both a plan and a value; each as the write rules check it
    assert.ok((r.value === undefined) !== (r.planned === undefined), 'exactly one of a value and a plan');
    assert.equal(r.kind, kind);
    if (r.value !== undefined) assert.ok(validValue(kind, r.value, DEFAULT_BOUNDARY), `a valid ${kind} value`);
    if (r.planned !== undefined) assert.ok(validReason(r.planned), 'a valid reason');
    // B-2: a plan shows only when no head holds a value
    const anyLog = versions.some(v => v.value.alive && v.value.value !== undefined);
    if (r.planned !== undefined) assert.ok(!anyLog);
    // the result is one of the heads, with its own life's marks
    assert.ok(versions.some(v => isDeepStrictEqual(v.value, r)));
  }), { numRuns: 300 });
});

test('property: a day\'s rest state is the same whatever order its concurrent heads arrive in', () => {
  const restHead: fc.Arbitrary<RestState> = fc.oneof(
    fc.constant<RestState>({ rest_day: false }),
    fc.constantFrom('2026-01-01', '2026-01-03').map(d => ({ rest_day: true, rest_in_advance: true, rest_marked_on: d })),
  );
  fc.assert(fc.property(fc.array(fc.record({ value: restHead, device: fc.constantFrom(...DEVICES), t: fc.integer({ min: 1, max: 10 * DAY }) }),
    { minLength: 3, maxLength: 4 }), specs => {
    const versions = specs.map((s, i): Version<RestState> =>
      ({ at: { t: WALL + s.t + (s.device === 'dev-ahead' ? YEAR : 0), c: i }, device: s.device, line: `p-${i}`, base: [], value: s.value }));
    const r = onlyResult(versions, resolveRestState);
    if (!r.rest_day) assert.deepEqual(r, { rest_day: false });
  }), { numRuns: 200 });
});

test('through the fold: a v2 line touching a habit\'s day is its whole unit, whatever versions it replaced held', () => {
  // two concurrent heads: a log (dev-a) and a newer advance plan (dev-b); dev-a shows its log, edits the value, and
  // its line carries the unit it shows. Built from the newest head it named, the plan's members would come back.
  const log = line({ id: 'l-0', kind: 'create', t: 0, fields: { kind: 'tri', value: 'did', logged_at: WALL } });
  const plan = line({ id: 'l-1', kind: 'create', device: 'dev-b', t: 10, fields: PLAN });
  const edit = line({ id: 'l-2', t: 20, fields: { kind: 'tri', value: 'partly', logged_at: WALL + 20 }, base: { [HABIT_DAY]: [at(log), at(plan)] } });
  const shown = shownEveryOrder('observations', [log, plan, edit]);
  assert.deepEqual(shown.fields, { kind: 'tri', value: 'partly', logged_at: WALL + 20 });
  const unit = foldAll([log, plan, edit])!.fields[HABIT_DAY]!.heads.map(h => h.value);
  assert.deepEqual(unit, [{ kind: 'tri', value: 'partly', logged_at: WALL + 20, alive: true }], 'the stored version holds no plan member');
});
