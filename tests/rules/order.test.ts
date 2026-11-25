import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { byOrder } from '../../src/rules/order.ts';
import { focusOn, planLists } from '../../src/plan/planView.ts';
import { createHabit, editHabit } from '../../src/record/ops/habits.ts';
import { openedRecord } from '../record/helpers.ts';

// Every habit list sorts by (order, id) (design §5.3, F23): two devices reordering at once can leave equal numbers.

test('by order, then by id when the numbers are equal', () => {
  const list = [{ order: 1, id: 'h-c' }, { order: 0, id: 'h-b' }, { order: 1, id: 'h-a' }, { order: 0, id: 'h-a' }];
  assert.deepEqual([...list].sort(byOrder), [{ order: 0, id: 'h-a' }, { order: 0, id: 'h-b' }, { order: 1, id: 'h-a' }, { order: 1, id: 'h-c' }]);
  assert.deepEqual([...list].reverse().sort(byOrder), [...list].sort(byOrder));
});

test('two habits left with the same order show in id order on Plan, whichever was stored first', async () => {
  const { core } = await openedRecord();
  for (const id of ['h-zz', 'h-aa']) {
    await createHabit(core, { id, name: `CANARY-TEST ${id}`, kind: 'tri', days: [0, 1, 2, 3, 4, 5, 6], asked: 'evening', target: {}, tier: 'focus', startedOn: '2026-01-01' });
  }
  assert.equal((await editHabit(core, { id: 'h-zz', order: 5 })).kind, 'Saved');
  assert.equal((await editHabit(core, { id: 'h-aa', order: 5 })).kind, 'Saved');
  const model = core.session!.model;
  assert.deepEqual(focusOn(model, '2026-01-07').map(h => h.id), ['h-aa', 'h-zz']);
  assert.deepEqual(planLists(model, '2026-01-05').focus.filter(h => h !== undefined).map(h => h.id), ['h-aa', 'h-zz']);
});

test('no list in the app sorts habits by order alone', () => {
  const src = join(import.meta.dirname, '..', '..', 'src');
  const files = (dir: string): string[] => readdirSync(dir).flatMap(name => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? files(p) : /\.(ts|tsx)$/.test(name) ? [p] : [];
  });
  const found = files(src).flatMap(f => (/\.order\s*-|order\s*\?\?\s*0\)\s*-/.test(readFileSync(f, 'utf8')) && !f.endsWith('order.ts') ? [relative(src, f)] : []));
  assert.deepEqual(found, []);
});
