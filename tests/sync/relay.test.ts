import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openLine } from '../../src/record/changes.ts';
import type { ApplyOptions } from '../../src/record/apply.ts';
import type { RecordCore } from '../../src/record/core.ts';
import type { ChangeRow } from '../../src/record/rows.ts';
import { createHabit, type NewHabit } from '../../src/record/ops/habits.ts';
import { saveEntry } from '../../src/record/ops/words.ts';
import { clearSync, nextFileNumber, syncRow, takeFileNumbers, takeManifestSeq, writeSync } from '../../src/record/ops/sync.ts';
import type { Certificate } from '../../src/sync/keys/cert.ts';
import type { SyncKeys } from '../../src/sync/keys/syncKeys.ts';
import type { ManifestEntry } from '../../src/sync/format/manifest.ts';
import { vaultTag } from '../../src/sync/format/names.ts';
import { readSegment, segmentAuthority, splitIntoSegments, writeSegment, type SegmentKind } from '../../src/sync/format/segment.ts';
import { openedRecord } from '../record/helpers.ts';
import { openSession } from '../../src/record/ops/session.ts';
import { stubCipher } from '../record/stubCipher.ts';
import { stubBackup } from '../record/stubBackup.ts';
import { guarded, guardedBackup } from '../record/txGuard.ts';

// Whose lines a segment may hold (design §3.6, R2-5; plan Task 3.3, RF4): a device's own segments hold only its own
// lines, and a reader refuses any other line in them; other devices' lines travel only in relay segments, made by a
// device with words on, each line judged by its origin device's certificate (up to its watermark, if removed). And
// segment and relay numbers per name id never restart (R2-13): the counters are kept on the device, so a re-upload
// after a Drive loss continues the numbering and no reader's cursor skips it. Invented data only.

const TAG = await vaultTag('vault-canary-relay');
const S_ID = 'AAAAAAAAAAAAAAAAAAAAAA';
const vk = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
const keys: SyncKeys = {
  s: new Map([[S_ID, await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])]]),
  current: S_ID,
  vkPub: vk.publicKey,
};
const JWK: JsonWebKey = { kty: 'EC', crv: 'P-256', x: 'invented-x', y: 'invented-y' };

type Device = Awaited<ReturnType<typeof openedRecord>>;
const idOf = (d: Device): string => d.core.session!.deviceId;
const nameOf = (n: number): string => n.toString(16).padStart(2, '0').repeat(16);

/** A certificate for a device (the keys are invented: only the device, its words choice and serial are judged here). */
const certOf = (d: Device, n: number, wordsOn = true, serial = 1): Certificate =>
  ({ device: idOf(d), nameId: nameOf(n), signPub: JWK, boxPub: JWK, wordsOn, vaultId: 'vault-canary-relay', serial });

const walk: NewHabit = {
  id: 'h-walk', name: 'CANARY-TEST walk', kind: 'tri', days: [0, 1, 2, 3, 4, 5, 6], asked: 'evening', target: {}, tier: 'focus', startedOn: '2026-01-01',
};

async function mustSave(pending: Promise<{ readonly kind: string }>, what = 'write'): Promise<void> {
  const r = await pending;
  if (r.kind !== 'Saved') throw new Error(`${what}: ${r.kind}`);
}

/** A device's lines stored after `after`, in storing order, as they travel (no storing number). */
async function linesAfter(core: RecordCore, after = 0): Promise<ChangeRow[]> {
  const rows = (await core.db.changes.toArray()).filter(r => (r.seq ?? 0) > after).sort((x, y) => (x.seq ?? 0) - (y.seq ?? 0));
  return rows.map(({ seq: _seq, ...row }) => row);
}
const lastSeq = async (core: RecordCore): Promise<number> => (await core.db.changes.orderBy('seq').last())?.seq ?? 0;

/** A habit made on a device, a minute after its last change: the lines it wrote. */
async function habitOn(d: Device, id: string): Promise<ChangeRow[]> {
  const from = await lastSeq(d.core);
  d.clock.advance(60_000);
  await mustSave(createHabit(d.core, { ...walk, id, name: `CANARY-TEST ${id}` }), id);
  return linesAfter(d.core, from);
}

/** A page made on a device: the lines it wrote (a record-key line and a words line). */
async function pageOn(d: Device, id: string): Promise<ChangeRow[]> {
  const from = await lastSeq(d.core);
  d.clock.advance(60_000);
  await mustSave(saveEntry(d.core, { id, body: 'CANARY-TEST page' }), id);
  return linesAfter(d.core, from);
}

/** What a writer publishes and a reader takes back: a segment of these lines, through the file format and its entry. */
async function travel(rows: readonly ChangeRow[], kind: SegmentKind, nameId: string, n = 1): Promise<readonly ChangeRow[]> {
  const { bytes, digest } = await writeSegment(rows, kind, nameId, n, TAG, keys);
  const entry: ManifestEntry = { n, kind, fileId: `file-id-${kind}-${n}`, digest, lines: rows.length };
  const out = await readSegment(bytes, entry, keys, { tag: TAG, nameId });
  if ('refused' in out) throw new Error(`segment refused: ${out.refused}`);
  return out;
}

/** Applies a received segment's lines on a reader, as the segment's authority allows, or says why the whole segment is refused. */
async function receive(reader: Device, rows: readonly ChangeRow[], kind: SegmentKind, writer: string, held: Parameters<typeof segmentAuthority>[2], origin: string) {
  const authority = segmentAuthority(kind, writer, held);
  if ('refused' in authority) return authority;
  const opts: ApplyOptions = { ...authority, originDevice: origin };
  const result = await reader.core.apply(rows, opts);
  if (result.kind !== 'Saved') throw new Error(`apply: ${result.kind}`);
  return result.value;
}

const none = new Map<string, number>();

// ---- own segments hold only their writer's lines ----

test('an own segment holding another device\'s line: that line is refused, the writer\'s own applied (RF4)', async () => {
  const phone = await openedRecord(), tablet = await openedRecord(), reader = await openedRecord();
  const mine = await habitOn(phone, 'h-walk');
  const theirs = await habitOn(tablet, 'h-read');
  // any holder of S can write a segment under its own name holding someone else's line
  const rows = await travel([...mine, ...theirs], 'seg', nameOf(1));
  const held = { certs: [certOf(phone, 1), certOf(tablet, 2)], watermarks: none };
  const out = await receive(reader, rows, 'seg', idOf(phone), held, idOf(phone));
  assert.deepEqual(out, { kind: 'applied', stored: mine.length, skipped: 0, refused: theirs.length });
  for (const r of theirs) assert.equal(await reader.core.db.changes.get(r.id), undefined);
  assert.equal(reader.core.session!.model.habits.has('h-walk'), true);
  assert.equal(reader.core.session!.model.habits.has('h-read'), false);
  // the tablet's line was never lost: from the tablet's own segment it applies
  const own = await travel(theirs, 'seg', nameOf(2));
  assert.deepEqual(await receive(reader, own, 'seg', idOf(tablet), held, idOf(phone)), { kind: 'applied', stored: theirs.length, skipped: 0, refused: 0 });
  assert.equal(reader.core.session!.model.habits.has('h-read'), true);
});

test('an own segment is judged by its writer\'s current certificate: a words-off writer\'s page lines are refused', async () => {
  const phone = await openedRecord(), reader = await openedRecord();
  const page = await pageOn(phone, 'e-page');
  const habit = await habitOn(phone, 'h-walk');
  const rows = await travel([...page.filter(r => r.w === undefined), ...habit], 'seg', nameOf(1));
  // serial 2 (words off) replaces serial 1 (words on)
  const held = { certs: [certOf(phone, 1, true, 1), certOf(phone, 1, false, 2)], watermarks: none };
  const out = await receive(reader, rows, 'seg', idOf(phone), held, idOf(phone));
  assert.deepEqual(out, { kind: 'applied', stored: habit.length, skipped: 0, refused: page.filter(r => r.w === undefined).length });
  assert.equal(await reader.core.db.entries.get('e-page'), undefined);
});

// ---- relay segments ----

test('a relay segment from a words-on device: each line judged by its origin\'s certificate, a removed one up to its watermark', async () => {
  const relayer = await openedRecord(), gone = await openedRecord(), quiet = await openedRecord(), stranger = await openedRecord();
  const reader = await openedRecord();
  const early = await habitOn(gone, 'h-early');
  const late = await habitOn(gone, 'h-late');
  // the removed device's watermark: the clock time of the last of its lines accepted
  const upTo = Math.max(...await Promise.all(early.map(async r => (await openLine(gone.core.session!.cipher, r)).hlc![0])));
  assert.ok((await openLine(gone.core.session!.cipher, late[0]!)).hlc![0] > upTo);
  // a words-off device's page lines may not come even through a relay; its habit lines may
  const quietPage = (await pageOn(quiet, 'e-quiet')).filter(r => r.w === undefined);
  const quietHabit = await habitOn(quiet, 'h-quiet');
  // a device nobody certified
  const unknown = await habitOn(stranger, 'h-stranger');
  const rows = await travel([...early, ...late, ...quietPage, ...quietHabit, ...unknown], 'relay', nameOf(3));
  const held = {
    certs: [certOf(relayer, 3), certOf(gone, 4), certOf(quiet, 5, false)],
    watermarks: new Map([[idOf(gone), upTo]]),
  };
  const out = await receive(reader, rows, 'relay', idOf(relayer), held, idOf(relayer));
  assert.deepEqual(out, {
    kind: 'applied', stored: early.length + quietHabit.length, skipped: 0, refused: late.length + quietPage.length + unknown.length,
  });
  const habits = reader.core.session!.model.habits;
  assert.deepEqual(['h-early', 'h-late', 'h-quiet', 'h-stranger'].map(h => habits.has(h)), [true, false, true, false]);
  assert.equal(await reader.core.db.entries.get('e-quiet'), undefined);
});

test('a relay segment from a words-off device is refused whole, however valid its lines', async () => {
  const relayer = await openedRecord(), origin = await openedRecord(), reader = await openedRecord();
  const lines = await habitOn(origin, 'h-walk');
  const rows = await travel(lines, 'relay', nameOf(6));
  const held = { certs: [certOf(relayer, 6, false), certOf(origin, 7)], watermarks: none };
  assert.deepEqual(await receive(reader, rows, 'relay', idOf(relayer), held, idOf(origin)), { refused: 'relay-words-off' });
  assert.equal(await reader.core.db.changes.get(lines[0]!.id), undefined);
  // the writer's current certificate decides: a words-on serial 1 replaced by a words-off serial 2 still can't relay
  const reissued = { certs: [certOf(relayer, 6, true, 1), certOf(relayer, 6, false, 2), certOf(origin, 7)], watermarks: none };
  assert.deepEqual(segmentAuthority('relay', idOf(relayer), reissued), { refused: 'relay-words-off' });
  // and once it is words on again (a higher serial), its relay is read
  const back = { certs: [...reissued.certs, certOf(relayer, 6, true, 3)], watermarks: none };
  assert.equal('refused' in segmentAuthority('relay', idOf(relayer), back), false);
});

test('N4: a relayed line claiming the reader\'s own device id is refused, words or not; the relayer\'s own lines in it apply (R3-12)', async () => {
  const reader = await openedRecord(), relayer = await openedRecord(), forger = await openedRecord();
  // a full device (it holds R and W) seals lines naming the reader's device id: a twin record with the reader's id
  await forger.core.lock();
  await forger.db.device.put({ key: 'device_id', value: idOf(reader) });
  await openSession(forger.core, guarded(stubCipher()), guardedBackup(stubBackup()));
  assert.equal(idOf(forger), idOf(reader));
  const forged = [...await habitOn(forger, 'h-forged'), ...await pageOn(forger, 'e-forged')];
  const real = await habitOn(relayer, 'h-relayer');
  const rows = await travel([...forged, ...real], 'relay', nameOf(8));
  const held = { certs: [certOf(relayer, 8), certOf(reader, 9)], watermarks: none };
  const out = await receive(reader, rows, 'relay', idOf(relayer), held, idOf(relayer));
  assert.deepEqual(out, { kind: 'applied', stored: real.length, skipped: 0, refused: forged.length });
  for (const r of forged) assert.equal(await reader.core.db.changes.get(r.id), undefined);
  assert.equal(reader.core.session!.model.habits.has('h-forged'), false);
  assert.equal(reader.core.session!.model.habits.has('h-relayer'), true);
  assert.equal(await reader.core.db.entries.get('e-forged'), undefined);
  // the reader's own lines, already stored, are skipped as before, never refused
  const mine = await habitOn(reader, 'h-mine');
  const again = await travel(mine, 'relay', nameOf(8), 2);
  assert.deepEqual(await receive(reader, again, 'relay', idOf(relayer), held, idOf(relayer)), { kind: 'applied', stored: 0, skipped: mine.length, refused: 0 });
});

test('a segment whose writer holds no certificate is refused whole, own or relay', () => {
  const held = { certs: [] as Certificate[], watermarks: none };
  assert.deepEqual(segmentAuthority('seg', 'device-canary-unknown', held), { refused: 'cert' });
  assert.deepEqual(segmentAuthority('relay', 'device-canary-unknown', held), { refused: 'cert' });
});

test('the authority a segment gives: own expects only its writer; relay any certified origin; the watermark rides on the origin', () => {
  const cert = (device: string, wordsOn: boolean, serial = 1): Certificate =>
    ({ device, nameId: nameOf(9), signPub: JWK, boxPub: JWK, wordsOn, vaultId: 'vault-canary-relay', serial });
  const held = { certs: [cert('device-a', true), cert('device-b', false), cert('device-b', true, 2)], watermarks: new Map([['device-b', 1_000]]) };
  const own = segmentAuthority('seg', 'device-a', held);
  assert.ok(!('refused' in own));
  assert.deepEqual(own.expect, { kind: 'own', device: 'device-a' });
  const relay = segmentAuthority('relay', 'device-a', held);
  assert.ok(!('refused' in relay));
  assert.deepEqual(relay.expect, { kind: 'relay' });
  for (const a of [own, relay]) {
    assert.deepEqual(a.originOf('device-a'), { wordsOn: true });
    assert.deepEqual(a.originOf('device-b'), { wordsOn: true, watermark: 1_000 });   // serial 2 is the current one
    assert.equal(a.originOf('device-c'), undefined);
  }
});

// ---- counters that never restart ----

test('file numbers and the manifest sequence are taken from counters on the device: 1 first, then on, never twice', async () => {
  const { db } = await openedRecord();
  assert.equal(await nextFileNumber(db, 'seg'), 1);
  assert.equal(await takeFileNumbers(db, 'seg', 3), 1);
  assert.equal(await nextFileNumber(db, 'seg'), 4);
  assert.equal(await takeFileNumbers(db, 'seg'), 4);
  // relay numbers are their own run
  assert.equal(await takeFileNumbers(db, 'relay', 2), 1);
  assert.equal(await takeFileNumbers(db, 'relay'), 3);
  assert.equal(await nextFileNumber(db, 'seg'), 5);
  assert.equal(await takeManifestSeq(db), 1);
  assert.equal(await takeManifestSeq(db), 2);
  // takes running at once each get their own numbers
  const firsts = await Promise.all([takeFileNumbers(db, 'seg', 2), takeFileNumbers(db, 'seg', 2), takeFileNumbers(db, 'seg', 2)]);
  assert.deepEqual([...firsts].sort((x, y) => x - y), [5, 7, 9]);
  assert.equal(await nextFileNumber(db, 'seg'), 11);
  await assert.rejects(takeFileNumbers(db, 'seg', 0), RangeError);
  await assert.rejects(takeFileNumbers(db, 'seg', 1.5), RangeError);
});

test('a counter is never reset but by clearing sync at a restore; another vault\'s reads as none; a damaged one is not guessed at', async () => {
  const { db } = await openedRecord();
  await takeFileNumbers(db, 'seg', 5);
  await takeManifestSeq(db);
  // other sync rows come and go without touching it
  await writeSync(db, 'cursor', 'canary');
  assert.equal(await nextFileNumber(db, 'seg'), 6);
  // the restore's clear: the restored record starts as a new writer (with a new name id)
  await db.transaction('rw', db.device, () => clearSync(db));
  assert.equal(await nextFileNumber(db, 'seg'), 1);
  assert.equal(await takeManifestSeq(db), 1);
  // a counter made under another vault is none of this vault's
  await db.device.put(syncRow('vault-canary-other', 'seg_next', 40));
  assert.equal(await nextFileNumber(db, 'seg'), 1);
  // a counter that won't read stops the take: guessing 1 could number two different files alike
  await db.device.put({ key: 'sync_relay_next', value: 'not json' });
  await assert.rejects(takeFileNumbers(db, 'relay'), /counter/);
  await db.device.put(syncRow((await db.vault.get('main'))!.vault_id, 'relay_next', -3));
  await assert.rejects(takeFileNumbers(db, 'relay'), /counter/);
  // the last number a file can carry is 999999
  await db.device.put(syncRow((await db.vault.get('main'))!.vault_id, 'seg_next', 999_999));
  assert.equal(await takeFileNumbers(db, 'seg'), 999_999);
  await assert.rejects(takeFileNumbers(db, 'seg'), RangeError);
});

test('after a Drive loss the re-upload continues the numbering, so a reader\'s cursor skips none of it (R2-13)', async () => {
  const phone = await openedRecord(), reader = await openedRecord();
  const NAME = nameOf(1);
  const held = { certs: [certOf(phone, 1)], watermarks: none };
  /** The folder in Drive: file name → bytes and the manifest entry. */
  const folder = new Map<string, { bytes: Uint8Array; entry: ManifestEntry }>();
  const publish = async (rows: readonly ChangeRow[]) => {
    for (const run of await splitIntoSegments(rows)) {
      const n = await takeFileNumbers(phone.db, 'seg');
      const { bytes, digest } = await writeSegment(run, 'seg', NAME, n, TAG, keys);
      folder.set(`dc1.${TAG}.${NAME}.seg.${String(n).padStart(6, '0')}`, { bytes, entry: { n, kind: 'seg', fileId: `file-id-${n}`, digest, lines: run.length } });
    }
  };
  /** The reader applies every segment past its cursor ("applied up to n"), in number order. */
  let cursor = 0;
  const pull = async () => {
    const due = [...folder.values()].filter(f => f.entry.n > cursor).sort((x, y) => x.entry.n - y.entry.n);
    for (const f of due) {
      const rows = await readSegment(f.bytes, f.entry, keys, { tag: TAG, nameId: NAME });
      assert.ok(!('refused' in rows));
      await receive(reader, rows, 'seg', idOf(phone), held, idOf(phone));
      cursor = f.entry.n;
    }
  };
  await publish(await habitOn(phone, 'h-one'));
  await publish(await habitOn(phone, 'h-two'));
  await pull();
  assert.equal(cursor, 2);
  // the folder is lost, and the phone makes one more change before it notices
  folder.clear();
  const extra = await habitOn(phone, 'h-three');
  // the phone uploads its whole own log again, numbered on from its kept counter, not from the empty folder
  await publish(await linesAfter(phone.core));
  assert.deepEqual([...folder.values()].map(f => f.entry.n), [3]);
  await pull();
  assert.equal(cursor, 3);
  assert.equal(reader.core.session!.model.habits.has('h-three'), true);
  for (const r of extra) assert.notEqual(await reader.core.db.changes.get(r.id), undefined);
});
