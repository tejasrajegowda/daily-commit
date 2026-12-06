import { test } from 'node:test';
import assert from 'node:assert/strict';
import { notYetFromParts, notYetToParts } from '../../src/record/mapping.ts';
import type { NotYetRecord } from '../../src/record/model.ts';
import { openParts, sealParts, LOCKED } from '../../src/record/payload.ts';
import { saveNotYet, setNotYetSecret, trashNotYet } from '../../src/record/ops/words.ts';
import { openSession } from '../../src/record/ops/session.ts';
import { foldLine, newValues, shownRow, type FoldLine, type RowState } from '../../src/sync/merge/fold.ts';
import { FIELD_RULES, RULES, WORD_FIELDS, WORDS_AUTHORITY, type MergeRules } from '../../src/sync/merge/rules.ts';
import { openedRecord } from './helpers.ts';
import { stubCipher } from './stubCipher.ts';
import { guarded } from './txGuard.ts';

// Back Pocket (D-49, D-50 Q1): the table keeps its stored name `notyet`; each line gains a Secret switch, stored
// now, in 0.2.0's saved data and merge rules, because an app that doesn't know a field stops syncing at the first
// line that carries it. The switch sits under the words key with the line itself, so a words-off device never
// holds it. Invented words only.

const cipher = () => guarded(stubCipher());

test('a line\'s Secret switch comes back from storage as it went in, and sits under the words key only', async () => {
  const c = stubCipher();
  const line: NotYetRecord = { id: 'n1', text: 'CANARY-TEST code 0000', secret: true };
  const parts = notYetToParts(line);
  assert.equal(parts.w?.secret, true);
  assert.equal(parts.r, undefined);
  const opened = await openParts(c, 'notyet', parts.plain, await sealParts(c, 'notyet', parts));
  assert.deepEqual(notYetFromParts(parts.plain, opened), line);
  assert.ok(LOCKED.notyet.w.includes('secret'));
  assert.ok(!LOCKED.notyet.r.includes('secret'));
  // a line written before the switch existed reads as not secret
  assert.equal(notYetFromParts({ id: 'n2' }, { w: { text: 'CANARY-TEST' } }).secret, undefined);
});

test('the switch is set and cleared on its own, an edit of the words keeps it, and a line in the trash can\'t be changed', async () => {
  const { core, db } = await openedRecord();
  assert.equal((await saveNotYet(core, { id: 'n1', text: 'CANARY-TEST one' })).kind, 'Saved');
  assert.equal((await setNotYetSecret(core, { id: 'n1', secret: true })).kind, 'Saved');
  assert.equal(core.session?.model.notyet.get('n1')?.secret, true);
  assert.equal((await saveNotYet(core, { id: 'n1', text: 'CANARY-TEST one, edited' })).kind, 'Saved');
  assert.deepEqual(core.session?.model.notyet.get('n1'), { id: 'n1', text: 'CANARY-TEST one, edited', secret: true });
  // it survives a lock and an unlock: it is in the stored row, not only the model
  await core.lock();
  await openSession(core, cipher());
  assert.equal(core.session?.model.notyet.get('n1')?.secret, true);
  assert.equal((await setNotYetSecret(core, { id: 'n1', secret: false })).kind, 'Saved');
  assert.equal(core.session?.model.notyet.get('n1')?.secret, undefined, 'off is stored as absent, like a line that never had it');
  assert.deepEqual(await setNotYetSecret(core, { id: 'nope', secret: true }), { kind: 'Invalid', reason: 'no such item' });
  await trashNotYet(core, { id: 'n1' });
  assert.deepEqual(await setNotYetSecret(core, { id: 'n1', secret: true }), { kind: 'Invalid', reason: 'in the trash' });
  assert.equal(await db.notyet.count(), 1);
  // a new line can be written secret in the one save
  assert.equal((await saveNotYet(core, { id: 'n2', text: 'CANARY-TEST two', secret: true })).kind, 'Saved');
  assert.equal(core.session?.model.notyet.get('n2')?.secret, true);
  assert.equal(await db.notyet.count(), 2);
});

test('the switch is a newest-wins field of the words key, and every Back Pocket line stays one a words-off device never sends', () => {
  assert.equal(FIELD_RULES.notyet.secret, 'lww');
  assert.ok(WORD_FIELDS.notyet.includes('secret'));
  assert.equal(WORDS_AUTHORITY.notyet, 'all');
});

const WALL = Date.UTC(2026, 0, 5, 9);
function line(id: string, t: number, fields: Readonly<Record<string, unknown>>, device = 'dev-a', kind = 'update'): FoldLine {
  const changes: Record<string, { new: unknown }> = {};
  for (const [f, v] of Object.entries(fields)) changes[f] = { new: v };
  return {
    id, v: 2, kind, ref: 'n-1', table: 'notyet', field_changes: changes, changed_at: WALL + t, device,
    first_logged_at: WALL, hlc: [WALL + t, 0] as const, pv: 1, base: {},
  };
}
function fold(lines: readonly FoldLine[], rules: MergeRules = RULES): RowState | undefined {
  let row: RowState | undefined;
  for (const l of lines) {
    const out = foldLine(row, l, newValues(l), rules);
    if ('kind' in out) throw new Error(`${l.id}: ${out.kind}`);
    row = out.row;
  }
  return row;
}

test('two devices that flip the switch at once end on the newer flip, in either order', () => {
  const create = line('l-0', 0, { text: 'CANARY-TEST' }, 'dev-a', 'create');
  const on = line('l-1', 10, { secret: true }, 'dev-a');
  const off = line('l-2', 20, { secret: false }, 'dev-b');
  for (const order of [[create, on, off], [create, off, on]]) {
    const row = fold(order);
    assert.ok(row);
    assert.equal(shownRow('notyet', row).fields.secret, false);
  }
});

test('why the switch ships in 0.2.0: an app whose rules lack the field stops at the first line that carries it', () => {
  const { secret: _dropped, ...older } = FIELD_RULES.notyet;
  const olderRules: MergeRules = { ...RULES, fields: { ...RULES.fields, notyet: older } };
  const create = line('l-0', 0, { text: 'CANARY-TEST' }, 'dev-a', 'create');
  const row = fold([create], olderRules);
  const flip = line('l-1', 10, { secret: true });
  assert.deepEqual(foldLine(row, flip, newValues(flip), olderRules), { kind: 'unknown-field', line: 'l-1' });
  assert.ok(!('kind' in foldLine(row, flip, newValues(flip))), 'today\'s rules take it');
});
