import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { BaseRef } from '../../src/sync/merge/hlc.ts';
import { foldLine, newValues, shownRow, type FoldLine, type RowState } from '../../src/sync/merge/fold.ts';
import { RULES, SLOT_CROSSING, crossedValue, splitCrossing, type MergeRules } from '../../src/sync/merge/rules.ts';
import { cueFromParts, cueToParts } from '../../src/record/mapping.ts';
import type { CueRecord } from '../../src/record/model.ts';

// Private text as data (0.3.0 ask A4): a field that sits under the words key while its row is private and under
// the record key otherwise is listed in SLOT_CROSSING. The list decides where a write puts the text (so a switch
// between private and public writes a words line and a record-key line), where a read finds it, and that the fold
// never shows a record-key text while the row is private. A test-only entry for another table gets all three.

const WALL = Date.UTC(2026, 0, 5, 9);

const cue = (privateText: boolean): CueRecord => ({
  id: 'c-1', habitId: null, kind: 'checkin', text: 'CANARY-TEST cue', times: { at: [480] }, enabled: true, createdOn: '2026-01-05', private: privateText,
});

test('A4: today\'s list holds one crossing, a reminder\'s text', () => {
  assert.deepEqual(SLOT_CROSSING, { cues: 'text' });
  assert.equal(RULES.crossing, SLOT_CROSSING);
});

test('A4: a reminder\'s parts are split by the list: its text under the words key only while private', () => {
  for (const isPrivate of [true, false]) {
    const parts = cueToParts(cue(isPrivate));
    const split = splitCrossing('cues', { ...parts.r, text: 'CANARY-TEST cue' });
    assert.deepEqual(split, { r: parts.r, w: parts.w }, `private ${isPrivate}`);
    assert.equal(parts.r!.text, isPrivate ? undefined : 'CANARY-TEST cue');
    assert.equal(parts.w!.text, isPrivate ? 'CANARY-TEST cue' : undefined);
    assert.deepEqual(cueFromParts(parts.plain, { r: parts.r, w: parts.w }), cue(isPrivate));
  }
});

/** A test-only table `shelf` whose `title` crosses like a reminder's text. */
const SHELF: MergeRules = {
  ...RULES,
  fields: { ...RULES.fields, shelf: { title: 'lww', private: 'lww', size: 'lww' } },
  words: { ...RULES.words, shelf: ['title'] },
  crossing: { ...RULES.crossing, shelf: 'title' },
};

test('A4: a test-only crossing entry splits, reads and hides its field with no code naming the table', () => {
  assert.deepEqual(splitCrossing('shelf', { title: 'CANARY-TEST t', private: true, size: 2 }, SHELF), {
    r: { title: undefined, private: true, size: 2 }, w: { title: 'CANARY-TEST t' },
  });
  assert.deepEqual(splitCrossing('shelf', { title: 'CANARY-TEST t', private: false, size: 2 }, SHELF), {
    r: { title: 'CANARY-TEST t', private: false, size: 2 }, w: { title: undefined },
  });
  assert.equal(crossedValue('shelf', { private: true, title: 'r-side' }, { title: 'w-side' }, SHELF), 'w-side');
  assert.equal(crossedValue('shelf', { private: false, title: 'r-side' }, { title: 'w-side' }, SHELF), 'r-side');
  // a table with no entry keeps everything where it is
  assert.deepEqual(splitCrossing('habits', { name: 'Walk' }), { r: { name: 'Walk' } });

  // concurrent: one device makes the row private (its text leaves the record key), another edits the public text,
  // newer: the record-key text it wrote never shows while the row is private
  const line = (id: string, t: number, device: string, fields: Record<string, unknown>, kind = 'update', base: Record<string, readonly BaseRef[]> = {}): FoldLine => {
    const changes: Record<string, { old?: unknown; new?: unknown }> = {};
    for (const [f, v] of Object.entries(fields)) changes[f] = v === undefined ? { old: 'x' } : { new: v };
    return { id, v: 2, kind, ref: 'shelf|s-1', table: 'shelf', field_changes: changes, changed_at: WALL + t, device, first_logged_at: WALL, hlc: [WALL + t, 0], pv: 1, base };
  };
  const make = line('l-0', 0, 'dev-a', { title: 'CANARY-TEST public', private: false, size: 1 }, 'create');
  const at = (l: FoldLine): BaseRef => [l.hlc![0], l.hlc![1], l.device];
  const hide = line('l-1', 10, 'dev-a', { title: undefined, private: true }, 'update', { title: [at(make)], private: [at(make)] });
  const edit = line('l-2', 20, 'dev-b', { title: 'CANARY-TEST newer public' }, 'update', { title: [at(make)] });
  for (const order of [[make, hide, edit], [make, edit, hide]]) {
    let row: RowState | undefined;
    for (const l of order) {
      const out = foldLine(row, l, newValues(l), SHELF);
      assert.ok(!('kind' in out));
      row = out.row;
    }
    const shown = shownRow('shelf', row!, SHELF);
    assert.equal(shown.fields.private, true);
    assert.equal(shown.fields.title, undefined, order.map(l => l.id).join(','));
    // the same lines under rules with no crossing for the table show the newer record-key text
    assert.equal(shownRow('shelf', row!, { ...SHELF, crossing: RULES.crossing }).fields.title, 'CANARY-TEST newer public');
  }
});
