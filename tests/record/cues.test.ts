import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHabit } from '../../src/record/ops/habits.ts';
import { deleteCue, saveCue, type CueSave } from '../../src/record/ops/cues.ts';
import { openParts } from '../../src/record/payload.ts';
import { openedRecord } from './helpers.ts';
import { stubCipher } from './stubCipher.ts';
import { guarded } from './txGuard.ts';
import { openLine, type ChangeLine } from '../../src/record/changes.ts';
import type { RecordCore } from '../../src/record/core.ts';
import { foldLine, newValues, shownRow, type RowState } from '../../src/sync/merge/fold.ts';

const cue: CueSave = { id: 'c1', habitId: 'h-walk', kind: 'cue', text: 'Stand up and stretch', times: { at: [600] }, enabled: true, private: false };

async function withHabit() {
  const t = await openedRecord();
  await createHabit(t.core, { id: 'h-walk', name: 'CANARY-TEST walk', kind: 'tri', days: [0, 1, 2, 3, 4, 5, 6], asked: 'evening', target: {}, tier: 'focus' });
  return t;
}

test('editing a reminder keeps its first day, so its fade does not start again', async () => {
  const { core, clock } = await withHabit();
  await saveCue(core, cue);
  clock.set('2026-01-08T09:00:00Z');
  assert.equal((await saveCue(core, { ...cue, times: { at: [660] } })).kind, 'Saved');
  assert.equal(core.session?.model.cues.get('c1')?.createdOn, '2026-01-05');
});

test('a private reminder\'s words are stored under the words key, and a reminder that makes no sense is refused', async () => {
  const { core, db } = await withHabit();
  await saveCue(core, { ...cue, id: 'c2', text: 'CANARY-TEST private', private: true });
  const row = await db.cues.get('c2');
  const opened = await openParts(guarded(stubCipher()), 'cues', { id: 'c2' }, { r: row?.r, w: row?.w });
  assert.equal(opened.r?.text, undefined);
  assert.equal(opened.w?.text, 'CANARY-TEST private');
  assert.equal((await saveCue(core, { ...cue, id: 'c3', times: { every: 60, from: 180, to: 300 } })).kind, 'Invalid');   // across 04:00
  assert.equal((await saveCue(core, { ...cue, id: 'c4', kind: 'checkin' })).kind, 'Invalid');                           // a check-in has no habit
  assert.deepEqual(await saveCue(core, { ...cue, id: 'c5', habitId: 'nobody' }), { kind: 'Invalid', reason: 'no such habit' });
});

test('deleting a reminder leaves a tombstone with nothing locked', async () => {
  const { core, db } = await withHabit();
  await saveCue(core, cue);
  assert.equal((await deleteCue(core, { id: 'c1' })).kind, 'Saved');
  const row = await db.cues.get('c1');
  assert.equal(row?.r, undefined);
  assert.equal(row?.w, undefined);
  assert.ok(row?.deleted_at !== undefined);
  assert.equal(core.session?.model.cues.has('c1'), false);
});

// §5.4 (F13): a reminder's text moves between the keys when it is made private or public; the move is logged under
// both, so a device holding only the record key (and its lines) never keeps showing a text that went private.

/** A reminder's lines, opened, in storing order, each with the key it is under. */
async function cueLines(core: RecordCore, id: string): Promise<(ChangeLine & { readonly id: string; readonly slot: 'r' | 'w' })[]> {
  const rows = (await core.db.changes.where('ref').equals(`cues|${id}`).toArray()).sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  const out = [];
  for (const row of rows) out.push({ ...(await openLine(core.session!.cipher, row)), id: row.id, slot: row.w ? 'w' as const : 'r' as const });
  return out;
}

/** What a fold of only the record-key lines shows: what a device without the words key would show. */
function recordKeyView(lines: readonly (ChangeLine & { readonly id: string; readonly slot: 'r' | 'w' })[]) {
  let row: RowState | undefined;
  for (const l of lines.filter(x => x.slot === 'r')) {
    const out = foldLine(row, l, newValues(l));
    if ('kind' in out) throw new Error(out.kind);
    row = out.row;
  }
  return shownRow('cues', row!).fields;
}

test('a reminder made private writes a words line and a record line removing its text', async () => {
  const { core } = await withHabit();
  await saveCue(core, { ...cue, text: 'Stand up and stretch' });
  const before = (await cueLines(core, 'c1')).length;
  await saveCue(core, { ...cue, text: 'CANARY-TEST private', private: true });
  const flip = (await cueLines(core, 'c1')).slice(before);
  assert.deepEqual(flip.map(l => l.slot).sort(), ['r', 'w']);
  const r = flip.find(l => l.slot === 'r')!, w = flip.find(l => l.slot === 'w')!;
  assert.deepEqual(r.field_changes?.text, { old: 'Stand up and stretch' }, 'the record line removes the record text');
  assert.deepEqual(r.field_changes?.private, { old: false, new: true });
  assert.deepEqual(w.field_changes?.text, { new: 'CANARY-TEST private' });
  assert.equal(recordKeyView(await cueLines(core, 'c1')).text, undefined, 'the record key alone shows no text');
  assert.equal(recordKeyView(await cueLines(core, 'c1')).private, true);
});

test('a reminder made private with the same text still moves it: the record key stops showing it', async () => {
  const { core } = await withHabit();
  await saveCue(core, cue);
  await saveCue(core, { ...cue, private: true });
  const lines = await cueLines(core, 'c1');
  assert.equal(recordKeyView(lines).text, undefined);
  assert.ok(lines.some(l => l.slot === 'w' && l.field_changes?.text?.new === cue.text));
});

test('a reminder made public writes a words line removing its text and a record line adding the new one', async () => {
  const { core } = await withHabit();
  await saveCue(core, { ...cue, text: 'CANARY-TEST private', private: true });
  const before = (await cueLines(core, 'c1')).length;
  await saveCue(core, { ...cue, text: 'Stand up and stretch', private: false });
  const flip = (await cueLines(core, 'c1')).slice(before);
  assert.deepEqual(flip.map(l => l.slot).sort(), ['r', 'w']);
  assert.deepEqual(flip.find(l => l.slot === 'w')?.field_changes?.text, { old: 'CANARY-TEST private' });
  assert.deepEqual(flip.find(l => l.slot === 'r')?.field_changes?.text, { new: 'Stand up and stretch' });
  assert.equal(recordKeyView(await cueLines(core, 'c1')).text, 'Stand up and stretch');
  for (const l of await cueLines(core, 'c1')) if (l.slot === 'r') assert.ok(!JSON.stringify(l).includes('CANARY-TEST'), 'a private text reached a record line');
});

test('editing a private reminder\'s text writes only a words line', async () => {
  const { core } = await withHabit();
  await saveCue(core, { ...cue, text: 'CANARY-TEST private', private: true });
  const before = (await cueLines(core, 'c1')).length;
  await saveCue(core, { ...cue, text: 'CANARY-TEST private two', private: true });
  const edit = (await cueLines(core, 'c1')).slice(before);
  assert.deepEqual(edit.map(l => l.slot), ['w']);
  assert.deepEqual(edit[0]?.field_changes?.text, { old: 'CANARY-TEST private', new: 'CANARY-TEST private two' });
});
