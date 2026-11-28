// This device's own clock (design §5.2, F7) is never taken from another device's stamps: received rows and lines are
// stamped by the device that made them, which may run far ahead. A payload migration and a restore are this device's
// own history, so each takes the own clock, never the newest stamp in storage. Invented data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Secret } from '../../src/vault/cipher.ts';
import { OWN_LAST_AT, ownLastStamp, openRecord, type RecordCore } from '../../src/record/core.ts';
import type { ApplyOptions } from '../../src/record/apply.ts';
import type { ChangeRow } from '../../src/record/rows.ts';
import { runMigrations } from '../../src/record/migrations.ts';
import { createHabit, type NewHabit } from '../../src/record/ops/habits.ts';
import { logObservation } from '../../src/record/ops/observations.ts';
import { saveNotYet } from '../../src/record/ops/words.ts';
import { judgedNow } from '../../src/record/ops/common.ts';
import { exportBackup } from '../../src/record/backup/export.ts';
import { readFrame } from '../../src/record/backup/format.ts';
import { restore } from '../../src/record/backup/restore.ts';
import { freshDb, openedRecord } from './helpers.ts';
import { VAULT, WRAPPERS, testClock } from './fixtures.ts';
import { memoryFiles } from './memoryFiles.ts';
import { STUB_SECRETS, stubBackup } from './stubBackup.ts';
import { stubCipher } from './stubCipher.ts';
import { guarded, guardedBackup } from './txGuard.ts';
import { TEST_V2 } from './v2.ts';

const walk: NewHabit = {
  id: 'h-walk', name: 'CANARY-TEST walk', kind: 'tri', days: [0, 1, 2, 3, 4, 5, 6], asked: 'evening', target: {}, tier: 'focus', startedOn: '2026-01-01',
};
const PASS: Secret = { method: 'passphrase', text: STUB_SECRETS.passphrase };
const trusting = (origin: string): ApplyOptions => ({ originOf: () => ({ wordsOn: true }), expect: { kind: 'relay' }, originDevice: origin });
/** The day after this device's own days in these tests: nothing stamped by its own clock may reach it. */
const JAN_6 = Date.parse('2026-01-06T00:00:00Z');

async function mustSave(pending: Promise<{ readonly kind: string }>, what: string): Promise<void> {
  const r = await pending;
  if (r.kind !== 'Saved') throw new Error(`${what}: ${r.kind}`);
}

/** A device ten days ahead makes a habit and logs it; this device (5 Jan) receives those lines. */
async function receivedFarAhead(core: RecordCore): Promise<void> {
  const a = await openedRecord('2026-01-15T09:00:00Z');
  await mustSave(createHabit(a.core, walk), 'habit');
  await mustSave(logObservation(a.core, { habitId: 'h-walk', date: '2026-01-15', value: 'did' }), 'log');
  const rows: ChangeRow[] = (await a.core.db.changes.toArray()).sort((x, y) => (x.seq ?? 0) - (y.seq ?? 0)).map(({ seq: _seq, ...row }) => row);
  const result = await core.apply(rows, trusting(a.core.session!.deviceId));
  if (result.kind !== 'Saved' || result.value.kind !== 'applied' || result.value.stored === 0) throw new Error('apply');
  assert.ok(((await core.db.changes.orderBy('at').last())?.at ?? 0) > JAN_6, 'a far-ahead line is stored');
}

test('a payload migration stamps its line and the own clock from this device\'s own clock, never a received far-ahead stamp', async () => {
  const b = await openedRecord();
  await mustSave(saveNotYet(b.core, { id: 'n-a', text: 'CANARY-TEST' }), 'not yet');
  await receivedFarAhead(b.core);
  await b.core.lock();
  const own = await ownLastStamp(b.db);
  assert.equal(await runMigrations(b.core, guarded(stubCipher()), [TEST_V2], 50), 1);
  const line = await b.db.changes.orderBy('seq').last();
  assert.ok(line !== undefined, 'the migration wrote its line');
  assert.ok(line.at !== undefined && line.at < JAN_6 && line.at > (own ?? 0), 'stamped after the own clock, not after the received lines');
  // the own clock the next unlock takes (a test migration's rows need its own app to open, so it is read as stored)
  assert.equal(await ownLastStamp(b.db), line.at);
});

test('a migration run while the record is open follows the session\'s own clock, and the session follows the batch', async () => {
  const b = await openedRecord();
  await mustSave(saveNotYet(b.core, { id: 'n-a', text: 'CANARY-TEST' }), 'not yet');
  await receivedFarAhead(b.core);
  const before = b.core.session!.lastWriteMs ?? 0;
  assert.equal(await runMigrations(b.core, guarded(stubCipher()), [TEST_V2], 50), 1);
  const own = await ownLastStamp(b.db);
  assert.ok(own !== undefined && own > before && own < JAN_6);
  assert.equal(b.core.session!.lastWriteMs, own, 'the session\'s own clock is the one just stored');
});

for (const path of ['into an empty database', 'replacing everything'] as const) {
  test(`a restore ${path} takes the backup's own clock: a received far-ahead stamp never becomes this device's "today"`, async () => {
    const b = await openedRecord();
    await receivedFarAhead(b.core);
    const exported = await exportBackup(b.core, { appVersion: '0.1.0', iv: new Uint8Array(12).fill(7) });
    if (exported.kind !== 'Saved') throw new Error(exported.kind);
    const file = exported.value.bytes;
    const madeAt = readFrame(file).header.exported_at;
    assert.ok(madeAt < JAN_6, 'the backup is stamped by its writer\'s own clock');
    let target: RecordCore;
    if (path === 'into an empty database') {
      const db = freshDb();
      target = openRecord({ db, now: testClock('2026-01-05T10:00:00Z').now });
      assert.deepEqual(await restore(target, { file, secret: PASS, backupCipher: guardedBackup(stubBackup()) }), { kind: 'Restored' });
    } else {
      target = b.core;
      const replace = { files: memoryFiles().files, appVersion: '0.1.0' };
      assert.deepEqual(await restore(target, { file, secret: PASS, backupCipher: guardedBackup(stubBackup()), replace }), { kind: 'Restored' });
    }
    assert.equal((await target.db.device.get(OWN_LAST_AT))?.value, madeAt, 'the own clock is the backup\'s');
    await target.unlock(guarded(stubCipher()));
    const s = target.session!;
    assert.equal(s.lastWriteMs, madeAt);
    assert.equal(judgedNow(target, s, undefined).today, '2026-01-05');
  });
}

/** A device that joined the vault: the vault, its wrappers and its own device id; nothing written by itself. */
async function joined(): Promise<{ readonly core: RecordCore; readonly db: ReturnType<typeof freshDb> }> {
  const db = freshDb();
  await db.open();
  await db.vault.put(VAULT);
  await db.wrappers.bulkPut([...WRAPPERS]);
  await db.device.put({ key: 'device_id', value: 'dev-joined' });
  const core = openRecord({ db, now: testClock('2026-01-05T09:00:00Z').now });
  await core.unlock(guarded(stubCipher()), guardedBackup(stubBackup()));
  return { core, db };
}

test('a device that has only received keeps its own day: at its next unlock received stamps never become its clock', async () => {
  const b = await joined();
  assert.equal(b.core.session!.lastWriteMs, undefined, 'nothing written here yet');
  const today = judgedNow(b.core, b.core.session!, undefined).today;
  await receivedFarAhead(b.core);
  assert.equal(judgedNow(b.core, b.core.session!, undefined).today, today);
  await b.core.lock();
  await b.core.unlock(guarded(stubCipher()), guardedBackup(stubBackup()));
  assert.equal(b.core.session!.lastWriteMs, undefined, 'still nothing written here: no own clock is taken from received stamps');
  assert.equal(judgedNow(b.core, b.core.session!, undefined).today, today, 'today is still this device\'s own');
  // its first own change is stamped by its own clock
  await mustSave(saveNotYet(b.core, { id: 'n-b', text: 'CANARY-TEST' }), 'not yet');
  assert.ok((await ownLastStamp(b.db))! < JAN_6);
});

test('a payload migration on a device that has only received is stamped by its own clock', async () => {
  const b = await joined();
  const a = await openedRecord('2026-01-15T09:00:00Z');                  // ten days ahead
  await mustSave(saveNotYet(a.core, { id: 'n-a', text: 'CANARY-TEST' }), 'not yet');
  const rows: ChangeRow[] = (await a.core.db.changes.toArray()).sort((x, y) => (x.seq ?? 0) - (y.seq ?? 0)).map(({ seq: _seq, ...row }) => row);
  const result = await b.core.apply(rows, trusting(a.core.session!.deviceId));
  assert.ok(result.kind === 'Saved' && result.value.kind === 'applied' && result.value.stored === rows.length);
  await b.core.lock();
  assert.equal(await runMigrations(b.core, guarded(stubCipher()), [TEST_V2], 50), 1);
  const line = await b.db.changes.orderBy('seq').last();
  assert.ok(line?.at !== undefined && line.at < JAN_6, 'the migration line is stamped by this device\'s clock');
  assert.equal(await ownLastStamp(b.db), line.at);
});
