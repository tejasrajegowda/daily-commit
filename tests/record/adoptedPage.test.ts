// What a 0.2.0 device does with a page whose words are Markdown (0.3.0 stores a page's first block in `entries.body` and
// keeps a photo, the text below it and anything past 16 KB in tables this app has no rules for). It keeps `entries.body`
// exactly as given, marks and all, and shows nothing else; a save to the page writes `entries.body` and leaves every
// waiting line, its mark and the registers alone. Invented data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sealLine, type ChangeLine } from '../../src/record/changes.ts';
import type { ApplyOptions } from '../../src/record/apply.ts';
import type { ChangeRow } from '../../src/record/rows.ts';
import { saveEntry } from '../../src/record/ops/words.ts';
import { WAITING_PREFIX, waitingCount } from '../../src/record/waiting.ts';
import { fieldText } from '../../src/diary/diaryView.ts';
import { openedRecord } from './helpers.ts';
import { stubCipher } from './stubCipher.ts';
import { readRows } from '../sync/fixtures/rows.ts';

const ORIGIN = 'dev-newer';
const relay: ApplyOptions = { originOf: () => ({ wordsOn: true }), expect: { kind: 'relay' }, originDevice: ORIGIN };

const MARKED = '# CANARY heading\n\nSome **bold**, _italic_, `code` and ~~strike~~ words.\n\n- one\n  - nested\n\n> quoted\n\n[a link](https://example.invalid/x)\n\n```\nfenced\n```\n\* \_ <b>not bold</b>';
const ODD = ['\n\nCANARY blank ends\n\n', 'CANARY crlf\r\nline two\r\n', 'CANARY  two  spaces\t tab   \n   indented', 'CANARY caf\u00e9 \u65e5\u672c\u8a9e \u00a0 \u200b'];

async function sent(id: string, line: ChangeLine): Promise<ChangeRow> {
  return { id, at: line.changed_at, ...(line.ref !== undefined && { ref: line.ref }), r: await sealLine(stubCipher(), id, 'r', line) };
}
const v2 = (t: number, rest: Omit<Partial<ChangeLine>, 'kind' | 'table'> & { kind: string; ref: string; table: string }): ChangeLine =>
  ({ v: 2, changed_at: t, device: ORIGIN, hlc: [t, 0], pv: 1, base: {}, ...rest } as ChangeLine);

test('a page holding Markdown marks is kept byte for byte, and is the same after the device is locked and opened again', async () => {
  const a = await openedRecord();
  for (const [i, body] of [MARKED, ...ODD].entries()) {
    const id = `CANARY-page-${i}`;
    const saved = await saveEntry(a.core, { id, body });
    assert.equal(saved.kind, 'Saved');
    assert.equal(a.core.session!.model.entries.get(id)?.body, body, `case ${i}: shown as written`);
  }
  await a.core.lock();
  const { openRecord } = await import('../../src/record/core.ts');
  const { openSession } = await import('../../src/record/ops/session.ts');
  const { stubBackup } = await import('./stubBackup.ts');
  const again = openRecord({ db: a.db, now: a.clock.now });
  await openSession(again, stubCipher(), stubBackup());
  for (const [i, body] of [MARKED, ...ODD].entries()) assert.equal(again.session!.model.entries.get(`CANARY-page-${i}`)?.body, body, `case ${i}: after a reopen`);
});

test('what the page field holds for a saved page is the page as it already is, so opening and leaving it changes nothing', () => {
  assert.equal(fieldText(MARKED), MARKED, 'marks are plain characters');
  assert.equal(fieldText('CANARY a\r\nb\r\n'), 'CANARY a\nb');
  assert.equal(fieldText('\n\nCANARY x\n\n'), '\n\nCANARY x');
  assert.equal(fieldText('CANARY  two  spaces\t tab   \n   indented'), 'CANARY  two  spaces\t tab   \n   indented');
});

test('an adopted page shows only its entries.body; a save to it writes only that, and the waiting lines, their marks and registers are untouched', async () => {
  const a = await openedRecord();
  const id = 'CANARY-adopted';
  const head = `${MARKED}\n${'x'.repeat(16 * 1024 - MARKED.length - 1)}`;                    // a first block of exactly 16 KB
  assert.equal(new TextEncoder().encode(head).length, 16 * 1024);
  assert.equal((await saveEntry(a.core, { id, body: head })).kind, 'Saved');
  const t = a.clock.now();
  const waiting = [
    await sent('line-nb-page', v2(t + 1, { kind: 'create', ref: `nb_pages|${id}`, table: 'nb_pages', field_changes: { adopts: { new: id } } })),
    await sent('line-nb-photo', v2(t + 2, { kind: 'create', ref: 'nb_parts|part-photo', table: 'nb_parts', field_changes: { page: { new: id }, kind: { new: 'photo' }, ref: { new: 'CANARY-attachment' } } })),
    await sent('line-nb-below', v2(t + 3, { kind: 'create', ref: 'nb_parts|part-below', table: 'nb_parts', field_changes: { page: { new: id }, kind: { new: 'text' }, body: { new: 'CANARY text below the photo' } } })),
    await sent('line-nb-spill', v2(t + 4, { kind: 'create', ref: 'nb_parts|part-spill', table: 'nb_parts', field_changes: { page: { new: id }, kind: { new: 'text' }, body: { new: 'CANARY past 16 KB' } } })),
  ];
  const out = await a.core.apply(waiting, relay);
  assert.equal(out.kind, 'Saved');
  assert.equal(await waitingCount(a.db), 4);

  const snap = async () => ({
    lines: (await a.db.changes.toArray()).filter(r => String(r.id).startsWith('line-nb-')).sort((x, y) => (x.id < y.id ? -1 : 1)),
    marks: (await a.db.device.toArray()).filter(r => String(r.key).startsWith(WAITING_PREFIX)).sort((x, y) => (x.key < y.key ? -1 : 1)),
    registers: (await a.db.registers.toCollection().primaryKeys()).map(String).filter(k => k.startsWith('nb_')),
  });
  const before = await snap();
  const model = a.core.session!.model;
  assert.equal(model.entries.get(id)?.body, head, 'shown: entries.body only');
  assert.equal(JSON.stringify([...model.entries.values()]).includes('CANARY text below'), false, 'nothing of the text below the photo');
  assert.equal(JSON.stringify([...model.entries.values()]).includes('CANARY past 16 KB'), false, 'nothing past the first block');
  const rowBefore = (await readRows(a.core)).get(`entries|${id}`);

  a.clock.advance(60_000);
  const edited = `${head}\nCANARY added on the older device`;
  assert.equal((await saveEntry(a.core, { id, body: edited })).kind, 'Saved');
  assert.equal(a.core.session!.model.entries.get(id)?.body, edited);
  assert.equal(a.core.session!.model.entries.get(id)?.date, model.entries.get(id)?.date, 'the page keeps its day');
  const after = await snap();
  assert.deepEqual(after.lines, before.lines, 'every waiting line is as it came');
  assert.deepEqual(after.marks, before.marks, 'every mark is as it was');
  assert.deepEqual(after.registers, before.registers, 'no register for the waiting tables was made or changed');
  assert.equal(await waitingCount(a.db), 4);
  assert.notDeepEqual((await readRows(a.core)).get(`entries|${id}`), rowBefore, 'only the page row changed');
});
