import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ChangeLine } from '../../src/record/changes.ts';
import { LineError, stampOf, v1Allowed } from '../../src/sync/merge/lineV2.ts';

// Reading a change line's order fields (design §5.2): a v2 line carries `hlc`, `base` and `pv`; an
// older v1 line is read as v2 with its wall time as the clock, no base, and payload version 1.

const AT = Date.UTC(2026, 0, 5, 9);

const v1: ChangeLine = {
  v: 1, kind: 'update', ref: 'habits|h-1', table: 'habits', field_changes: { name: { old: 'Walk', new: 'Read' } },
  first_logged_at: AT - 1000, changed_at: AT, device: 'dev-origin',
};

test('a v1 line reads as v2: its wall time is the clock, no base, payload version 1', () => {
  assert.deepEqual(stampOf(v1), { at: { t: AT, c: 0 }, device: 'dev-origin', pv: 1, base: undefined });
});

test('a v2 line gives its own clock, base and payload version', () => {
  const v2: ChangeLine = { ...v1, v: 2, hlc: [AT + 5, 3], pv: 2, base: { name: [[AT - 10, 0, 'dev-other'], [AT - 20, 1, 'dev-third']], note: [] } };
  assert.deepEqual(stampOf(v2), {
    at: { t: AT + 5, c: 3 }, device: 'dev-origin', pv: 2, base: { name: [[AT - 10, 0, 'dev-other'], [AT - 20, 1, 'dev-third']], note: [] },
  });
});

test('a v2 line whose base is not a list of (t, c, device) references is refused', () => {
  const ok = { ...v1, v: 2 as const, hlc: [AT, 0] as const, pv: 1 };
  const broken: unknown[] = [
    { name: [AT, 0, 'dev-other'] },                 // one reference, not a list of them
    { name: null },
    { name: [[AT, 0]] },
    { name: [[AT, -1, 'dev-other']] },
    { name: [[AT, 0.5, 'dev-other']] },
    { name: [[AT, 0, 7]] },
    { name: [[AT, 0, '']] },
    [],
    'name',
  ];
  for (const base of broken) {
    assert.throws(() => stampOf({ ...ok, base } as unknown as ChangeLine), LineError, JSON.stringify(base));
  }
});

test('a v2 line without a clock or a payload version, or with a broken one, is refused', () => {
  const broken: ChangeLine[] = [
    { ...v1, v: 2, pv: 1 },
    { ...v1, v: 2, hlc: [AT, 0] },
    { ...v1, v: 2, hlc: [AT, -1], pv: 1 },
    { ...v1, v: 2, hlc: [AT + 0.5, 0], pv: 1 },
    { ...v1, v: 2, hlc: [AT, 0], pv: 0 },
  ];
  for (const line of broken) assert.throws(() => stampOf(line), LineError, JSON.stringify(line));
});

test('a v1 line is allowed only from the vault\'s origin device; v2 lines from any', () => {
  assert.equal(v1Allowed(v1, 'dev-origin'), true);
  assert.equal(v1Allowed(v1, 'dev-other'), false);
  assert.equal(v1Allowed({ ...v1, device: 'dev-other', v: 2, hlc: [AT, 0], pv: 1 }, 'dev-origin'), true);
});
