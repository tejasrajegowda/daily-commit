// What a received line may say, decided so that every device holding the same lines stores the same log (design
// §3.6, §5.3, §5.5): a words-off device's reminder lines are judged from the line alone, never from what this device
// has merged so far; a wipe exists only for the tables a wipe is made for; a day and a setting hold words; a private
// reminder holds no record-key text; v1 lines give one result whatever order they arrive in. Invented data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openLine, sealLine, type ChangeLine } from '../../src/record/changes.ts';
import type { RecordCore } from '../../src/record/core.ts';
import type { ApplyOptions } from '../../src/record/apply.ts';
import { openRegister, rebuildRegisters } from '../../src/record/registers.ts';
import { openParts } from '../../src/record/payload.ts';
import type { ChangeRow } from '../../src/record/rows.ts';
import { createHabit, type NewHabit } from '../../src/record/ops/habits.ts';
import { saveCue } from '../../src/record/ops/cues.ts';
import { openedRecord } from './helpers.ts';
import { stubCipher } from './stubCipher.ts';

const walk: NewHabit = {
  id: 'h-walk', name: 'CANARY-TEST walk', kind: 'tri', days: [0, 1, 2, 3, 4, 5, 6], asked: 'evening', target: {}, tier: 'focus', startedOn: '2026-01-01',
};
type Device = Awaited<ReturnType<typeof openedRecord>>;
const idOf = (d: Device): string => d.core.session!.deviceId;
const WORDS_OFF = 'dev-words-off';

/** Every device trusted; one named device is certified words off. */
const certified = (origin: string): ApplyOptions => ({
  originOf: d => ({ wordsOn: d !== WORDS_OFF }), expect: { kind: 'relay' }, originDevice: origin,
});

async function mustSave(pending: Promise<{ readonly kind: string }>, what: string): Promise<void> {
  const r = await pending;
  if (r.kind !== 'Saved') throw new Error(`${what}: ${r.kind}`);
}

async function lastSeq(core: RecordCore): Promise<number> {
  return (await core.db.changes.orderBy('seq').last())?.seq ?? 0;
}

async function linesAfter(core: RecordCore, after = 0): Promise<ChangeRow[]> {
  const rows = (await core.db.changes.toArray()).filter(r => (r.seq ?? 0) > after).sort((x, y) => (x.seq ?? 0) - (y.seq ?? 0));
  return rows.map(({ seq: _seq, ...row }) => row);
}

async function applied(core: RecordCore, rows: readonly ChangeRow[], opts: ApplyOptions) {
  const result = await core.apply(rows, opts);
  if (result.kind !== 'Saved') throw new Error(`apply: ${result.kind}`);
  return result.value;
}

/** A line as another device would send it, sealed under the vault's (stand-in) key. */
async function sent(id: string, line: ChangeLine, slot: 'r' | 'w' = 'r'): Promise<ChangeRow> {
  return { id, at: line.changed_at, ...(line.ref !== undefined && { ref: line.ref }), [slot]: await sealLine(stubCipher(), id, slot, line) };
}

/** A v2 line about a row from another device, at clock `t`. */
const v2 = (device: string, t: number, rest: Partial<ChangeLine> & Pick<ChangeLine, 'kind' | 'ref' | 'table'>): ChangeLine =>
  ({ v: 2, changed_at: t, device, hlc: [t, 0], pv: 1, base: {}, ...rest } as ChangeLine);

/** Device A makes a habit with a public reminder, then makes the reminder private. */
async function reminderMadePrivate(a: Device) {
  await mustSave(createHabit(a.core, {
    ...walk, cues: [{ id: 'c-walk', text: 'CANARY-TEST stretch', times: { every: 60, from: 420, to: 1320 }, private: false }],
  }), 'habit');
  const made = await linesAfter(a.core);
  const cue = a.core.session!.model.cues.get('c-walk');
  assert.ok(cue, 'the habit made its reminder');
  const mid = await lastSeq(a.core);
  a.clock.advance(60_000);
  await mustSave(saveCue(a.core, { ...cue, private: true }), 'made private');
  const flip = await linesAfter(a.core, mid);
  const createdText = (await Promise.all(made.map(r => openLine(a.core.session!.cipher, r)))).find(l => l.ref === 'cues|c-walk')!;
  return { made, flip, createdHlc: createdText.hlc! };
}

test('a words-off device\'s reminder lines are judged from the line alone: two devices receiving them in different orders store the same log and registers (R2-23)', async () => {
  const a = await openedRecord();
  const { made, flip } = await reminderMadePrivate(a);
  const t = a.clock.now() - 30_000;                                          // made while the reminder still looked public to it
  // a public-text edit writes only record-key text, which a words-off device holds: its to send, whatever the order
  const edit = await sent('line-off-edit', v2(WORDS_OFF, t, { kind: 'update', ref: 'cues|c-walk', table: 'cues', field_changes: { text: { old: 'CANARY-TEST stretch', new: 'CANARY-TEST meet' } } }));
  // making it public again is not
  const show = await sent('line-off-public', v2(WORDS_OFF, t + 1, { kind: 'update', ref: 'cues|c-walk', table: 'cues', field_changes: { private: { old: true, new: false } } }));
  const b = await openedRecord(), d = await openedRecord();
  await applied(b.core, made, certified(idOf(a)));
  await applied(d.core, made, certified(idOf(a)));
  const one = [await applied(b.core, flip, certified(idOf(a))), await applied(b.core, [edit, show], certified(idOf(a)))];
  const two = [await applied(d.core, [show, edit], certified(idOf(a))), await applied(d.core, flip, certified(idOf(a)))];
  const count = (outs: typeof one, k: 'stored' | 'refused') => outs.reduce((n, o) => n + o[k], 0);
  assert.equal(count(one, 'refused'), 1);
  assert.equal(count(two, 'refused'), 1, 'the same line refused whichever came first');
  assert.equal(count(one, 'stored'), count(two, 'stored'));
  for (const x of [b, d]) {
    assert.ok(await x.core.db.changes.get('line-off-edit'), 'the public-text edit is stored');
    assert.equal(await x.core.db.changes.get('line-off-public'), undefined, 'the privacy change is refused');
    assert.equal(x.core.session!.model.cues.get('c-walk')?.text, 'CANARY-TEST stretch', 'the words text shows while private');
  }
  const reg = async (x: Device) => openRegister(x.core.session!.cipher, (await x.core.db.registers.get('cues|c-walk'))!);
  assert.deepEqual(await reg(b), await reg(d));
  for (const id of [...made, ...flip].map(r => r.id)) assert.ok((await b.core.db.changes.get(id)) && (await d.core.db.changes.get(id)), id);
});

test('a words-off device: deleting a reminder it saw as public is accepted; deleting or bringing back a private one, wiping one, or changing privacy is refused, judged from the line', async () => {
  const a = await openedRecord();
  await mustSave(createHabit(a.core, {
    ...walk, cues: [{ id: 'c-walk', text: 'CANARY-TEST stretch', times: { every: 60, from: 420, to: 1320 }, private: false }],
  }), 'habit');
  const made = await linesAfter(a.core);
  const t = a.clock.now() + 60_000;
  const b = await openedRecord();
  await applied(b.core, made, certified(idOf(a)));
  const refusedOne = async (id: string, line: ChangeLine) => assert.deepEqual(await applied(b.core, [await sent(id, line)], certified(idOf(a))), { kind: 'applied', stored: 0, skipped: 0, refused: 1 }, id);
  await refusedOne('line-off-wipe', v2(WORDS_OFF, t, { kind: 'wiped', ref: 'cues|c-walk', table: 'cues' }));
  await refusedOne('line-off-del-private', v2(WORDS_OFF, t + 1, { kind: 'delete', ref: 'cues|c-walk', table: 'cues', field_changes: { private: { old: true }, kind: { old: 'cue' } } }));
  await refusedOne('line-off-recreate-private', v2(WORDS_OFF, t + 2, { kind: 'recreate', ref: 'cues|c-walk', table: 'cues', field_changes: { private: { new: true }, kind: { new: 'cue' } } }));
  await refusedOne('line-off-privacy', v2(WORDS_OFF, t + 3, { kind: 'update', ref: 'cues|c-walk', table: 'cues', field_changes: { private: { old: false, new: true } } }));
  const del = await sent('line-off-del-public', v2(WORDS_OFF, t + 4, { kind: 'delete', ref: 'cues|c-walk', table: 'cues', field_changes: { private: { old: false }, kind: { old: 'cue' }, text: { old: 'CANARY-TEST stretch' } } }));
  assert.deepEqual(await applied(b.core, [del], certified(idOf(a))), { kind: 'applied', stored: 1, skipped: 0, refused: 0 });
  assert.equal(b.core.session!.model.cues.has('c-walk'), false);
});

test('a wipe is refused for any table no wipe is made for, from every device; a words-off device may not delete or bring back a day or a setting (§3.6, F10)', async () => {
  const a = await openedRecord();
  const t = a.clock.now() + 60_000;
  const b = await openedRecord();
  const refused = async (id: string, line: ChangeLine) => assert.deepEqual(await applied(b.core, [await sent(id, line)], certified(idOf(a))), { kind: 'applied', stored: 0, skipped: 0, refused: 1 }, id);
  await refused('line-wipe-day', v2(idOf(a), t, { kind: 'wiped', ref: 'days|2026-01-05', table: 'days' }));
  await refused('line-wipe-habit', v2(idOf(a), t + 1, { kind: 'wiped', ref: 'habits|h-walk', table: 'habits' }));
  await refused('line-wipe-setting', v2(idOf(a), t + 2, { kind: 'wiped', ref: 'settings|wake_plan', table: 'settings' }));
  await refused('line-wipe-observation', v2(idOf(a), t + 3, { kind: 'wiped', ref: 'observations|h-walk|2026-01-05', table: 'observations' }));
  await refused('line-wipe-review', v2(idOf(a), t + 4, { kind: 'wiped', ref: 'reviews|r-1', table: 'reviews' }));
  await refused('line-off-del-day', v2(WORDS_OFF, t + 5, { kind: 'delete', ref: 'days|2026-01-05', table: 'days', field_changes: { closed_at: { old: t } } }));
  await refused('line-off-recreate-day', v2(WORDS_OFF, t + 6, { kind: 'recreate', ref: 'days|2026-01-05', table: 'days', field_changes: { closed_at: { new: t } } }));
  await refused('line-off-del-setting', v2(WORDS_OFF, t + 7, { kind: 'delete', ref: 'settings|wake_plan', table: 'settings', field_changes: { value: { old: 400 } } }));
  // a words-off device's day lines that touch no words are still its to send
  const closed = await sent('line-off-close', v2(WORDS_OFF, t + 8, { kind: 'create', ref: 'days|2026-01-04', table: 'days', field_changes: { closed_at: { new: t } }, first_logged_at: t }));
  assert.deepEqual(await applied(b.core, [closed], certified(idOf(a))), { kind: 'applied', stored: 1, skipped: 0, refused: 0 });
});

test('a line about a row that names no table is damaged: refused, never stored', async () => {
  const a = await openedRecord(), b = await openedRecord();
  const t = a.clock.now() + 60_000;
  const line = { ...v2(idOf(a), t, { kind: 'update', ref: 'habits|h-walk', table: 'habits', field_changes: { name: { new: 'CANARY-TEST' } } }), table: undefined };
  assert.deepEqual(await applied(b.core, [await sent('line-no-table', line)], certified(idOf(a))), { kind: 'applied', stored: 0, skipped: 0, refused: 1 });
});

test('a private reminder keeps no record-key text, even when a public-text edit made concurrently with the switch is newer', async () => {
  const a = await openedRecord();
  const { made, flip, createdHlc } = await reminderMadePrivate(a);
  const t = a.clock.now() + 60_000;                                          // newer than the switch, made without seeing it
  const edit = await sent('line-public-edit', v2('dev-other', t, {
    kind: 'update', ref: 'cues|c-walk', table: 'cues', field_changes: { text: { old: 'CANARY-TEST stretch', new: 'CANARY-TEST meet' } },
    base: { text: [[createdHlc[0], createdHlc[1], idOf(a)]] },
  }));
  const b = await openedRecord();
  await applied(b.core, [...made, ...flip, edit], certified(idOf(a)));
  const row = (await b.core.db.cues.get('c-walk')) as unknown as Record<string, unknown>;
  const opened = await openParts(b.core.session!.cipher, 'cues', { id: 'c-walk' }, { r: row.r as never, w: row.w as never });
  assert.equal(opened.r?.private, true);
  assert.equal(opened.r?.text, undefined, 'no text under the record key while private');
  assert.equal(opened.w?.text, 'CANARY-TEST stretch');
  assert.equal(b.core.session!.model.cues.get('c-walk')?.text, 'CANARY-TEST stretch');
});

test('v1 lines from the origin give one row whatever order they arrive in, and a rebuild from the log agrees (§5.2)', async () => {
  const origin = 'dev-origin';
  const t1 = Date.parse('2026-01-04T09:00:00Z'), t2 = t1 + 60_000;
  const ref = 'observations|h-walk|2026-01-10';
  const first: ChangeLine = {
    v: 1, kind: 'create', ref, table: 'observations', changed_at: t1, device: origin, first_logged_at: t1,
    field_changes: {
      kind: { new: 'tri' }, planned: { new: 'chose' }, logged_at: { new: t1 }, is_backfill: { new: false }, edited_after_close: { new: false },
      in_advance: { new: true }, marked_on: { new: '2026-01-04' }, keeps_run: { new: false },
    },
  };
  // a pre-sync patch: only the field it changed
  const second: ChangeLine = { v: 1, kind: 'update', ref, table: 'observations', changed_at: t2, device: origin, first_logged_at: t1, field_changes: { planned: { old: 'chose', new: 'travelling' } } };
  const rows = [await sent('line-v1-a', first), await sent('line-v1-b', second)];
  const inOrder = await openedRecord(), reversed = await openedRecord(), apart = await openedRecord();
  await applied(inOrder.core, rows, certified(origin));
  await applied(reversed.core, [rows[1]!, rows[0]!], certified(origin));
  await applied(apart.core, [rows[1]!], certified(origin));                 // two batches, the later line first
  await applied(apart.core, [rows[0]!], certified(origin));
  const want = inOrder.core.session!.model.observations.get('h-walk|2026-01-10');
  assert.equal(want?.planned, 'travelling');
  assert.equal(want?.kind, 'tri');
  assert.equal(want?.inAdvance, true);
  for (const d of [reversed, apart]) {
    assert.deepEqual(d.core.session!.model.observations.get('h-walk|2026-01-10'), want);
    const reg = async (x: Device) => openRegister(x.core.session!.cipher, (await x.core.db.registers.get(ref))!);
    assert.deepEqual(await reg(d), await reg(inOrder));
    await rebuildRegisters(d.core);                                          // stored second-first: a rebuild folds by stamp
    assert.deepEqual(await reg(d), await reg(inOrder));
  }
});
