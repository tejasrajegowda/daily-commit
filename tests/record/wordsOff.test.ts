import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openRecord, type RecordCore } from '../../src/record/core.ts';
import type { ApplyOptions } from '../../src/record/apply.ts';
import type { ChangeRow } from '../../src/record/rows.ts';
import { WORDS_OFF } from '../../src/record/results.ts';
import { firstRun } from '../../src/record/ops/firstRun.ts';
import { openSession } from '../../src/record/ops/session.ts';
import { createHabit } from '../../src/record/ops/habits.ts';
import { logObservation, planDay } from '../../src/record/ops/observations.ts';
import { closeDay, saveDayWords } from '../../src/record/ops/days.ts';
import { saveEntry, saveNotYet, trashEntry } from '../../src/record/ops/words.ts';
import { saveCue } from '../../src/record/ops/cues.ts';
import { saveReview } from '../../src/record/ops/reviews.ts';
import { setSetting } from '../../src/record/ops/settings.ts';
import type { RowCipher } from '../../src/vault/cipher.ts';
import { encodeDataCopy, openDataCopy } from '../../src/vault/dataCopy.ts';
import { importAesKey } from '../../src/vault/gcm.ts';
import { rowCipher } from '../../src/vault/rowCipher.ts';
import { sessionCiphers } from '../../src/vault/vault.ts';
import { makeDeviceKeys } from '../../src/sync/keys/deviceKeys.ts';
import { SETTINGS, VAULT, WRAPPERS, testClock } from './fixtures.ts';
import { freshDb } from './helpers.ts';
import { STUB_KEYS } from './stubCipher.ts';
import { stubBackup } from './stubBackup.ts';
import { guardedBackup } from './txGuard.ts';

// A words-off device (design §3.3, §5.4) opens its record with the record key R only: its device copy holds R and
// S, never the master key or the words key W. Its session builds the record with every words field absent, takes
// no words lines in, and writes record-key lines only; a write that would need W is refused plainly, and stores
// nothing. Real AES-GCM keys throughout (the full device's R and the words-off device's R are the same key), so
// any path that reaches for W fails here as it would on the device. Invented data only.

const raw = (fill: number) => Uint8Array.from({ length: 32 }, (_, i) => (fill + i * 7) & 0xff);
const R_RAW = 1, W_RAW = 2;

/** The full device's keys: W and R, as an open vault holds them (ids as the fixture vault row names them). */
async function fullCipher(): Promise<RowCipher> {
  return rowCipher({
    r: { id: STUB_KEYS.r, key: await importAesKey(raw(R_RAW), ['encrypt', 'decrypt']) },
    w: { id: STUB_KEYS.w, key: await importAesKey(raw(W_RAW), ['encrypt', 'decrypt']) },
  });
}

/** The words-off device's cipher, made the way its unlock makes it: its own copy opened, then the session ciphers. */
async function wordsOffCipher(): Promise<RowCipher> {
  const vk = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const device = await makeDeviceKeys();
  const payload = encodeDataCopy({
    vaultId: VAULT.vault_id,
    r: { id: STUB_KEYS.r, key: raw(R_RAW) },
    s: [{ id: 'c3luYy1rZXktb25lLWlkLTE', madeAt: 1, key: raw(9) }],
    vkPub: new Uint8Array(await crypto.subtle.exportKey('raw', vk.publicKey)),
    device: device.pkcs8,
  });
  const keys = await openDataCopy(payload, VAULT);
  const { cipher, backup } = sessionCiphers(keys);
  assert.equal(backup, undefined);
  return cipher;
}

const trusting = (origin: string): ApplyOptions => ({ originOf: () => ({ wordsOn: true }), expect: { kind: 'relay' }, originDevice: origin });

async function mustSave(pending: Promise<{ readonly kind: string }>, what: string): Promise<void> {
  const r = await pending;
  assert.equal(r.kind, 'Saved', `${what}: ${JSON.stringify(r)}`);
}

async function linesAfter(core: RecordCore, after = 0): Promise<ChangeRow[]> {
  return (await core.db.changes.toArray()).filter(r => (r.seq ?? 0) > after).sort((x, y) => (x.seq ?? 0) - (y.seq ?? 0));
}

async function lastSeq(core: RecordCore): Promise<number> {
  return Math.max(0, ...(await core.db.changes.toArray()).map(r => r.seq ?? 0));
}

async function dump(core: RecordCore): Promise<Record<string, unknown[]>> {
  return Object.fromEntries(await Promise.all(core.db.tables.map(async t => [t.name, await t.toArray()] as const)));
}

/** Every stored row, line and register of a record that holds a words slot. */
async function wordsHeld(core: RecordCore): Promise<string[]> {
  const out: string[] = [];
  for (const t of core.db.tables) for (const row of (await t.toArray()) as { w?: unknown }[]) if (row.w !== undefined) out.push(t.name);
  return out;
}

const HABIT = {
  id: 'h-walk', name: 'CANARY-TEST walk', kind: 'tri', days: [0, 1, 2, 3, 4, 5, 6], asked: 'evening', target: {}, tier: 'focus',
  cues: [
    { id: 'c-public', text: 'Stand up and stretch', times: { every: 60, from: 420, to: 1320 }, private: false },
    { id: 'c-private', text: 'CANARY-TEST private reminder', times: { every: 90, from: 480, to: 1200 }, private: true },
  ],
} as const;

/** A full device that made the vault and wrote some of everything, and a words-off device of the same vault that received all of it. */
async function twoDevices() {
  const clock = testClock('2026-01-05T09:00:00Z');
  const full = openRecord({ db: freshDb(), now: clock.now });
  const made = await firstRun(full, { cipher: await fullCipher(), backup: guardedBackup(stubBackup()), vault: VAULT, wrappers: WRAPPERS, settings: SETTINGS });
  assert.equal(made.kind, 'Saved');
  await mustSave(createHabit(full, HABIT), 'habit');
  await mustSave(logObservation(full, { habitId: 'h-walk', date: '2026-01-05', value: 'did' }), 'log');
  await mustSave(saveDayWords(full, { date: '2026-01-05', intent: 'CANARY-TEST intent', remark: 'CANARY-TEST remark' }), 'day words');
  await mustSave(saveEntry(full, { id: 'e-page', body: 'CANARY-TEST page' }), 'page');
  await mustSave(saveNotYet(full, { id: 'n-later', text: 'CANARY-TEST later' }), 'not yet');
  await mustSave(saveReview(full, { period: 'week', start: '2026-01-05', answers: { went: 'CANARY-TEST' } }), 'review');
  await mustSave(setSetting(full, 'contact', 'CANARY-TEST contact'), 'contact');
  const fullLines = await linesAfter(full);

  const db = freshDb();
  await db.vault.put(VAULT);
  await db.wrappers.bulkPut([...WRAPPERS]);
  await db.device.put({ key: 'device_id', value: 'dev-words-off' });
  const off = openRecord({ db, now: clock.now });
  const cipher = await wordsOffCipher();
  await openSession(off, cipher);                       // the app's own unlock path, with no backup cipher
  const received = await off.apply(fullLines, trusting(full.session!.deviceId));
  return { clock, full, off, cipher, fullLines, received };
}

test('a words-off session: the R-only cipher makes the session words-off, and no words line is taken in', async () => {
  const { off, fullLines, received } = await twoDevices();
  assert.equal(off.session?.wordsOff, true);
  assert.equal(off.session?.backup, undefined);
  const words = fullLines.filter(r => r.w !== undefined).length;
  assert.ok(words >= 5, 'the full device wrote words lines');
  assert.deepEqual(received, { kind: 'Saved', value: { kind: 'applied', stored: fullLines.length - words, skipped: words, refused: 0 } });
  assert.deepEqual(await wordsHeld(off), []);
});

test('a words-off session builds the record with every words field absent', async () => {
  const { off } = await twoDevices();
  const check = (m: NonNullable<RecordCore['session']>['model']) => {
    assert.equal(m.habits.get('h-walk')?.name, 'CANARY-TEST walk');
    assert.equal(m.observations.get('h-walk|2026-01-05')?.value, 'did');
    const day = m.days.get('2026-01-05');
    assert.equal(day?.intent, undefined);
    assert.equal(day?.remark, undefined);
    assert.ok(!m.entries.get('e-page')?.body, 'a page keeps its date and no words');
    assert.equal(m.entries.get('e-page')?.date, '2026-01-05');
    assert.equal(m.notyet.size, 0);
    const review = [...m.reviews.values()][0];
    assert.ok(review !== undefined && (review.answers === undefined || Object.keys(review.answers).length === 0));
    assert.equal(m.cues.get('c-public')?.text, 'Stand up and stretch');
    assert.ok(!m.cues.get('c-private')?.text, 'a private reminder shows no text');
    assert.equal(m.settings.contact, undefined);
  };
  check(off.session!.model);
  await off.lock();
  await openSession(off, await wordsOffCipher());       // opened again from what it stored, with R alone
  check(off.session!.model);
});

test('a words-off device writes record-key lines only, with no words slot on any row, and a full device takes them keeping its words', async () => {
  const { clock, full, off } = await twoDevices();
  const from = await lastSeq(off);
  await mustSave(logObservation(off, { habitId: 'h-walk', date: '2026-01-05', value: 'partly' }), 'log');
  clock.advance(60_000);
  await mustSave(closeDay(off, { date: '2026-01-05' }), 'close');
  await mustSave(planDay(off, { date: '2026-01-07', restDay: true }), 'rest day');
  const own = await linesAfter(off, from);
  assert.ok(own.length >= 3);
  for (const line of own) assert.ok(line.r !== undefined && line.w === undefined, 'record-key lines only');
  assert.deepEqual(await wordsHeld(off), []);
  // the full device takes them: the day closes and keeps the words only it holds
  const out = await full.apply(own, trusting(off.session!.deviceId));
  assert.equal(out.kind, 'Saved');
  const day = full.session!.model.days.get('2026-01-05');
  assert.notEqual(day?.closedAt, undefined);
  assert.equal(day?.intent, 'CANARY-TEST intent');
  assert.equal(day?.remark, 'CANARY-TEST remark');
  assert.equal(full.session!.model.observations.get('h-walk|2026-01-05')?.value, 'partly');
});

test('a write that needs the words key is refused plainly on a words-off device, and stores nothing', async () => {
  const { off } = await twoDevices();
  const before = await dump(off);
  const refused = { kind: 'Invalid', reason: WORDS_OFF };
  const attempts: [string, Promise<unknown>][] = [
    ['page', saveEntry(off, { id: 'e-new', body: 'CANARY-TEST new page' })],
    ['page to the trash', trashEntry(off, { id: 'e-page' })],
    ['day words', saveDayWords(off, { date: '2026-01-05', intent: 'CANARY-TEST' })],
    ['not yet', saveNotYet(off, { id: 'n-new', text: 'CANARY-TEST' })],
    ['review', saveReview(off, { period: 'week', start: '2026-01-05', answers: { went: 'CANARY-TEST' } })],
    ['contact', setSetting(off, 'contact', 'CANARY-TEST')],
    ['private reminder', saveCue(off, { id: 'c-new', habitId: 'h-walk', kind: 'cue', text: 'CANARY-TEST', times: { every: 60, from: 420, to: 1320 }, enabled: true, private: true })],
  ];
  for (const [what, pending] of attempts) assert.deepEqual(await pending, refused, what);
  assert.deepEqual(await dump(off), before, 'nothing was stored');
  assert.equal(off.session!.model.entries.has('e-new'), false);
  assert.equal(off.session!.changed, false);
});

test('a words-off device has no words key at all: its cipher refuses to seal or open words', async () => {
  const { cipher } = await twoDevices();
  assert.equal(cipher.wordsOff, true);
  const ctx = { table: 'en', id: 'e-page', slot: 'w' } as const;
  await assert.rejects(cipher.seal(ctx as never, new Uint8Array(1)), /no-words-key/);
  const full = await fullCipher();
  const env = await full.seal(ctx as never, new Uint8Array(1));
  await assert.rejects(cipher.open(ctx as never, env), /no-words-key/);
});
