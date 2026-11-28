import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MERGE_TABLES, RULES, WORDS_AUTHORITY, touchesWords, type MergeRules } from '../../src/sync/merge/rules.ts';
import { sealLine, type ChangeLine } from '../../src/record/changes.ts';
import type { ApplyOptions } from '../../src/record/apply.ts';
import type { ChangeRow } from '../../src/record/rows.ts';
import { openedRecord } from '../record/helpers.ts';
import { stubCipher } from '../record/stubCipher.ts';

// Who may touch words, as data (design §3.6, R2-23; 0.3.0 ask A3): each table says which of its lines a words-off
// device may not send, judged from the line alone. A later app adds its tables as rows of WORDS_AUTHORITY. A table
// the rules don't know is judged by its slot only here, and again by the newer rules when its lines are folded.

type Judged = Pick<ChangeLine, 'kind' | 'table' | 'field_changes'>;
const l = (table: string | undefined, kind: string, field_changes?: ChangeLine['field_changes']): Judged =>
  ({ kind, table, ...(field_changes !== undefined && { field_changes }) } as Judged);

test('A3: every synced table has exactly one authority entry', () => {
  assert.deepEqual(Object.keys(WORDS_AUTHORITY).sort(), [...MERGE_TABLES].sort());
  assert.equal(RULES.authority, WORDS_AUTHORITY);
  assert.deepEqual(WORDS_AUTHORITY, {
    settings: 'life', habits: 'none', observations: 'none', days: 'life', entries: 'all', notyet: 'all', cues: 'private', reviews: 'all',
  });
});

test('A3: the data gives today\'s decisions', () => {
  const cases: [Judged, 'r' | 'w', boolean][] = [
    [l('habits', 'update', { name: { new: 'Walk' } }), 'w', true],               // any words line
    [l(undefined, 'event'), 'r', false],
    [l('entries', 'update', { local_date: { new: '2026-01-05' } }), 'r', true],
    [l('notyet', 'create'), 'r', true],
    [l('reviews', 'update'), 'r', true],
    [l('days', 'update', { lights_out: { new: 1380 } }), 'r', false],
    [l('days', 'delete'), 'r', true], [l('days', 'recreate'), 'r', true], [l('settings', 'wiped'), 'r', true],
    [l('settings', 'update', { value: { new: 1 } }), 'r', false],
    [l('habits', 'delete'), 'r', false], [l('observations', 'create'), 'r', false],
    [l('cues', 'wiped'), 'r', true],
    [l('cues', 'update', { private: { old: false, new: true } }), 'r', true],
    [l('cues', 'delete', { private: { old: true } }), 'r', true],
    [l('cues', 'update', { text: { old: 'a', new: 'b' } }), 'r', false],
    [l('cues', 'delete', { private: { old: false } }), 'r', false],
    // a table these rules don't know: only its slot says, here
    [l('planner', 'delete'), 'r', false], [l('planner', 'update'), 'w', true],
    // a wipe, whatever the table: a words-off device never holds words to wipe (A2)
    [l('planner', 'wiped'), 'r', true], [l('habits', 'wiped'), 'r', true],
  ];
  for (const [line, slot, touches] of cases) assert.equal(touchesWords(line, slot), touches, `${line.table} ${line.kind} ${slot}`);
});

test('A3: a test-only entry changes the decision with no code edit', () => {
  const as = (authority: string): MergeRules => ({ ...RULES, authority: { ...RULES.authority, shelf: authority } as MergeRules['authority'] });
  const edit = l('shelf', 'update', { size: { new: 2 } });
  const hide = l('shelf', 'update', { private: { old: false, new: true } });
  const gone = l('shelf', 'delete');
  assert.deepEqual([edit, hide, gone].map(x => touchesWords(x, 'r', as('all'))), [true, true, true]);
  assert.deepEqual([edit, hide, gone].map(x => touchesWords(x, 'r', as('life'))), [false, false, true]);
  assert.deepEqual([edit, hide, gone].map(x => touchesWords(x, 'r', as('private'))), [false, true, false]);
  assert.deepEqual([edit, hide, gone].map(x => touchesWords(x, 'r', as('none'))), [false, false, false]);
});

test('A3: apply judges a words-off device\'s lines by the rules it runs', async () => {
  const b = await openedRecord();
  const off = 'dev-words-off';
  const line: ChangeLine = {
    v: 2, kind: 'create', ref: 'habits|h-1', table: 'habits', changed_at: Date.UTC(2026, 0, 5), device: off, hlc: [Date.UTC(2026, 0, 5), 0], pv: 1, base: {},
    field_changes: { name: { new: 'Walk' }, kind: { new: 'tri' } }, first_logged_at: Date.UTC(2026, 0, 5),
  };
  const row: ChangeRow = { id: 'line-off-habit', at: line.changed_at, ref: line.ref, r: await sealLine(stubCipher(), 'line-off-habit', 'r', line) };
  const opts = (rules?: MergeRules): ApplyOptions => ({
    originOf: d => ({ wordsOn: d !== off }), expect: { kind: 'relay' }, originDevice: 'dev-origin', ...(rules !== undefined && { rules }),
  });
  const strict: MergeRules = { ...RULES, authority: { ...RULES.authority, habits: 'all' } };
  const refused = await b.core.apply([row], opts(strict));
  assert.ok(refused.kind === 'Saved' && refused.value.refused === 1 && refused.value.stored === 0);
  const taken = await b.core.apply([row], opts());
  assert.ok(taken.kind === 'Saved' && taken.value.refused === 0 && taken.value.stored === 1);
});
