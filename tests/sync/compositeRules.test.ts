import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { BaseRef } from '../../src/sync/merge/hlc.ts';
import { newestHead, type Register } from '../../src/sync/merge/register.ts';
import { HABIT_DAY_FIELDS, REST_STATE_FIELDS, resolveHabitDay, resolveRestState, type HabitDayState } from '../../src/sync/merge/composite.ts';
import { foldLine, newValues, registersTouched, shownRow, type FoldLine, type RowState } from '../../src/sync/merge/fold.ts';
import { COMPOSITES, RULES, registerOf, resolve, type MergeRules } from '../../src/sync/merge/rules.ts';

// The composite registers are data (0.3.0 ask A5): one table of (kind, table, register, members, resolver), so a
// later app adds a composite as a row of it. A test-only composite on a test-only table must merge as one unit
// with nothing in the fold or the rules' code knowing its name.

const WALL = Date.UTC(2026, 0, 5, 9);

/** The newest version of the unit shows, whole. */
const newestUnit = (reg: Register<unknown>) => (newestHead(reg)?.value ?? { alive: false }) as Readonly<Record<string, unknown>>;

/** Today's rules plus a test-only table `shelf`: `from` and `until` merge as one unit, `label` on its own. */
const SHELF: MergeRules = {
  ...RULES,
  fields: { ...RULES.fields, shelf: { from: 'span', until: 'span', label: 'lww' } },
  composites: { ...RULES.composites, span: { table: 'shelf', register: '_span', members: ['from', 'until'], resolve: newestUnit } },
};

/** And a test-only `done` composite reusing the habit-day resolver on its own members, holding the row's life. */
const DONE_MEMBERS = ['value', 'planned', 'logged_at'] as const;
const CHORES: MergeRules = {
  ...RULES,
  fields: { ...RULES.fields, chores: { value: 'done', planned: 'done', logged_at: 'done', title: 'lww' } },
  composites: {
    ...RULES.composites,
    done: {
      table: 'chores', register: '_done', members: DONE_MEMBERS,
      resolve: reg => resolveHabitDay(reg as Register<HabitDayState>, DONE_MEMBERS) as unknown as Readonly<Record<string, unknown>>,
      life: { deleted: changes => ({ alive: false, cleared: changes?.value?.old !== undefined ? 'log' : 'plan' }) },
    },
  },
};

function line(id: string, table: string, t: number, device: string, fields: Record<string, unknown>, opts: { kind?: string; base?: Record<string, readonly BaseRef[]> } = {}): FoldLine {
  const changes: Record<string, { old?: unknown; new?: unknown }> = {};
  for (const [f, v] of Object.entries(fields)) changes[f] = v === undefined ? { old: 1 } : { new: v };
  return {
    id, v: 2, kind: opts.kind ?? 'update', ref: `${table}|x`, table, field_changes: changes, changed_at: WALL + t, device,
    first_logged_at: WALL, hlc: [WALL + t, 0], pv: 1, base: opts.base ?? {},
  };
}
const at = (l: FoldLine): BaseRef => [l.hlc![0], l.hlc![1], l.device];

function foldAll(rules: MergeRules, lines: readonly FoldLine[]): RowState {
  let row: RowState | undefined;
  for (const l of lines) {
    const out = foldLine(row, l, newValues(l), rules);
    if ('kind' in out) throw new Error(`${l.id}: ${out.kind}`);
    row = out.row;
  }
  return row!;
}

test('A5: today\'s two composites are rows of one table, each with its resolver as before', () => {
  assert.deepEqual(Object.keys(COMPOSITES).sort(), ['habitDay', 'restState']);
  assert.equal(COMPOSITES.habitDay!.table, 'observations');
  assert.equal(COMPOSITES.habitDay!.register, '_habitDay');
  assert.equal(COMPOSITES.habitDay!.members, HABIT_DAY_FIELDS);
  assert.ok(COMPOSITES.habitDay!.life !== undefined, 'an observation\'s life is its habit day');
  assert.equal(COMPOSITES.restState!.table, 'days');
  assert.equal(COMPOSITES.restState!.register, '_restState');
  assert.equal(COMPOSITES.restState!.members, REST_STATE_FIELDS);
  assert.equal(COMPOSITES.restState!.life, undefined);
  assert.equal(RULES.composites, COMPOSITES);
  const empty = { heads: [] } as unknown as Register<unknown>;
  assert.equal(resolve('habitDay', empty).value, undefined);
  const one = { heads: [{ at: { t: WALL, c: 0 }, device: 'd', line: 'l', base: [], value: { rest_day: true, alive: true } }] } as unknown as Register<never>;
  assert.deepEqual(resolve('restState', one).value, resolveRestState(one));
});

test('A5: a test-only composite on a test-only table merges as one unit, from data alone', () => {
  assert.equal(registerOf('shelf', 'from', SHELF), '_span');
  assert.equal(registerOf('shelf', 'label', SHELF), 'label');
  assert.deepEqual(registersTouched('shelf', 'create', ['from', 'label'], SHELF).sort(), ['_alive', '_span', 'label']);
  const make = line('l-0', 'shelf', 0, 'dev-a', { from: 1, until: 2, label: 'Walk' }, { kind: 'create' });
  // two devices change the span concurrently, each a different member: the newest unit shows whole, never a mix
  const a = line('l-1', 'shelf', 10, 'dev-a', { from: 5, until: 2 }, { base: { _span: [at(make)] } });
  const b = line('l-2', 'shelf', 20, 'dev-b', { from: 1, until: 9 }, { base: { _span: [at(make)] } });
  for (const order of [[make, a, b], [make, b, a], [b, a, make]]) {
    const shown = shownRow('shelf', foldAll(SHELF, order), SHELF);
    assert.deepEqual(shown.fields, { from: 1, until: 9, label: 'Walk' }, order.map(l => l.id).join(','));
    assert.equal(shown.alive, true);
  }
  // a delete of the row goes in `_alive`: this composite doesn't hold the row's life
  const gone = line('l-3', 'shelf', 30, 'dev-a', {}, { kind: 'delete', base: { _alive: [at(make)] } });
  assert.equal(shownRow('shelf', foldAll(SHELF, [make, a, b, gone]), SHELF).alive, false);
});

test('A5: a test-only composite reusing the habit-day resolver on its own members holds the row\'s life', () => {
  const plan = line('l-0', 'chores', 0, 'dev-a', { planned: 'travelling', title: 'Sweep' }, { kind: 'create' });
  // a value beats a plan made without seeing it, whatever arrives first (B-2)
  const logged = line('l-1', 'chores', 10, 'dev-b', { value: 3, logged_at: WALL + 10, planned: undefined }, { base: { _done: [at(plan)] } });
  const replan = line('l-2', 'chores', 20, 'dev-a', { planned: 'unwell' }, { base: { _done: [at(plan)] } });
  for (const order of [[plan, logged, replan], [replan, plan, logged]]) {
    const shown = shownRow('chores', foldAll(CHORES, order), CHORES);
    assert.deepEqual(shown.fields, { value: 3, logged_at: WALL + 10, title: 'Sweep' }, order.map(l => l.id).join(','));
    assert.equal(shown.alive, true);
  }
  assert.deepEqual(registersTouched('chores', 'delete', [], CHORES), ['_done']);
  // a delete that took back the value ends the row's life through its unit
  const clear = line('l-3', 'chores', 30, 'dev-a', { value: undefined, logged_at: undefined }, { kind: 'delete', base: { _done: [at(logged), at(replan)] } });
  const row = foldAll(CHORES, [plan, logged, replan, clear]);
  assert.equal(row.fields._alive, undefined, 'the unit holds the life: no `_alive` register');
  assert.equal(shownRow('chores', row, CHORES).alive, false);
});

test('A5: the default rules still need no rules passed in', () => {
  const l = line('l-0', 'days', 0, 'dev-a', { rest_day: true, lights_out: 1380 }, { kind: 'create' });
  const out = foldLine(undefined, l, newValues(l));
  assert.ok(!('kind' in out));
  assert.deepEqual(shownRow('days', out.row!).fields, shownRow('days', out.row!, RULES).fields);
});
