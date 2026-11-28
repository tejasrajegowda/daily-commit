import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OWN_LAST_AT, newestStamp, openRecord, ownLastStamp } from '../../src/record/core.ts';
import { firstRun } from '../../src/record/ops/firstRun.ts';
import { setSetting } from '../../src/record/ops/settings.ts';
import { rulesInput } from '../../src/record/read.ts';
import { todayOf } from '../../src/record/time.ts';
import type { RecordDb } from '../../src/record/db.ts';
import { freshDb } from './helpers.ts';
import { stubCipher } from './stubCipher.ts';
import { stubBackup } from './stubBackup.ts';
import { guarded } from './txGuard.ts';
import { failAtRow } from './faults.ts';
import { SETTINGS, VAULT, WRAPPERS, testClock } from './fixtures.ts';

const cipher = () => guarded(stubCipher());
const setup = { backup: stubBackup(), vault: VAULT, wrappers: WRAPPERS, settings: SETTINGS };

function begin(db: RecordDb = freshDb()) {
  const clock = testClock('2026-01-05T09:00:00Z');
  return { db, clock, core: openRecord({ db, now: clock.now }) };
}

async function opened(db?: RecordDb) {
  const t = begin(db);
  assert.equal((await firstRun(t.core, { cipher: cipher(), ...setup })).kind, 'Saved');
  return t;
}

test('before first run there is no vault, and a write is refused as locked', async () => {
  const { core } = begin();
  assert.equal(await core.hasVault(), false);
  assert.deepEqual(await setSetting(core, 'cuesOn', false), { kind: 'Locked' });
});

test('first run writes the vault, both wrappers, the settings and this device together, then opens the record', async () => {
  const { core, db } = await opened();
  assert.equal(await core.hasVault(), true);
  assert.deepEqual(core.session?.model.settings, SETTINGS);
  assert.equal(await db.wrappers.count(), 2);
  assert.equal(await db.settings.count(), 6);
  const device = await db.device.get('device_id');
  assert.equal(core.session?.deviceId, device?.value);
  for (const row of await db.settings.toArray()) {
    assert.deepEqual(Object.keys(row).sort(), ['key', 'r', 'updated_at', 'updated_by']);   // nothing else is plain
    assert.equal(row.updated_by, device?.value);
  }
});

test('a first run that fails at any row leaves nothing behind, so it simply starts again', async () => {
  for (let n = 1; n <= 25; n++) {                     // 2 wrappers, the vault, 6 settings, the device id, 6 registers, the order clock, the own clock, 6 log lines, the line counter
    const db = freshDb();
    db.use(failAtRow(n));
    const { core } = begin(db);
    await assert.rejects(firstRun(core, { cipher: cipher(), ...setup }), /injected failure/, `row ${n}`);
    assert.equal(await core.hasVault(), false, `row ${n}`);
    for (const table of db.tables) assert.equal(await table.count(), 0, `${table.name} after a failure at row ${n}`);
    assert.equal(core.session, undefined);
  }
});

test('first run is refused once a vault exists', async () => {
  const { core } = await opened();
  assert.deepEqual(await firstRun(core, { cipher: cipher(), ...setup }), { kind: 'Invalid', reason: 'already set up' });
});

test('settings that make no sense are refused before anything is written', async () => {
  const { core } = begin();
  assert.equal((await firstRun(core, { cipher: cipher(), ...setup, settings: { ...SETTINGS, tz: 'Not/AZone' } })).kind, 'Invalid');
  assert.equal(await core.hasVault(), false);
});

test('a setting saved is in memory and in storage, locked', async () => {
  const { core, db } = await opened();
  assert.deepEqual(await setSetting(core, 'wakePlan', 400), { kind: 'Saved', value: undefined });
  assert.equal(core.session?.model.settings.wakePlan, 400);
  assert.equal((await db.settings.get('wake_plan'))?.r?.v, 1);
  assert.equal((await setSetting(core, 'boundary', 2000)).kind, 'Invalid');
});

test('a full disk is reported as QuotaFull, and nothing changes in storage or in memory', async () => {
  const db = freshDb();
  db.use(failAtRow(26, () => new DOMException('disk full', 'QuotaExceededError')));   // first run writes 10 rows, 6 registers, its two clocks, 6 log lines and the line counter
  const { core } = await opened(db);
  const before = await db.settings.get('wake_plan');
  assert.deepEqual(await setSetting(core, 'wakePlan', 400), { kind: 'QuotaFull' });
  assert.deepEqual(await db.settings.get('wake_plan'), before);
  assert.equal(core.session?.model.settings.wakePlan, 390);
});

test('a full disk on the change line itself is QuotaFull too, and the change is not stored (review 4 #9)', async () => {
  const db = freshDb();
  db.use(failAtRow(30, () => new DOMException('disk full', 'QuotaExceededError')));   // first run 25; the setting's row 26, its register 27, the order clock 28, the own clock 29, its line 30
  const { core } = await opened(db);
  const before = await db.settings.get('wake_plan');
  assert.deepEqual(await setSetting(core, 'wakePlan', 400), { kind: 'QuotaFull' });
  assert.deepEqual(await db.settings.get('wake_plan'), before);
  assert.equal(core.session?.model.settings.wakePlan, 390);
});

test('a change stamp never goes backwards, even with the clock set back a day', async () => {
  const { core, db, clock } = await opened();
  await setSetting(core, 'wakePlan', 400);
  const first = (await db.settings.get('wake_plan'))?.updated_at ?? 0;
  clock.advance(-86_400_000);
  await setSetting(core, 'wakePlan', 410);
  assert.equal((await db.settings.get('wake_plan'))?.updated_at, first + 1);
});

test('unlocking again reads everything back, and finds the last write from the stamps alone', async () => {
  const { core, db, clock } = await opened();
  clock.advance(60_000);
  await setSetting(core, 'cuesOn', false);
  const last = (await db.settings.get('cues_on'))?.updated_at;
  await core.lock();
  const again = openRecord({ db, now: clock.now });                    // the app started afresh
  await again.unlock(cipher());
  assert.deepEqual(again.session?.model.settings, { ...SETTINGS, cuesOn: false });
  assert.equal(again.session?.lastWriteMs, last);
});

test('lock waits for a write already started, then drops everything; a write after it is refused', async () => {
  const { core } = await opened();
  const write = setSetting(core, 'wakePlan', 400);
  const locking = core.lock();
  assert.equal((await write).kind, 'Saved');
  await locking;
  assert.equal(core.session, undefined);
  assert.deepEqual(await setSetting(core, 'wakePlan', 410), { kind: 'Locked' });
});

test('the guard catches a cipher call made inside a write\'s transaction', async () => {
  const { core } = await opened();
  const c = core.session?.cipher ?? cipher();
  await assert.rejects(core.write({
    tables: ['device'],
    prepare: async () => ({
      // an empty write opens no transaction, nor does one whose rows keep their values (a synced row with none):
      // a device row is always stored
      puts: [{ table: 'device', row: { key: 'guard-check', value: 1 } }],
      check: async () => { await c.seal({ table: 'set', id: 'x', slot: 'r' }, Uint8Array.of(1)); return undefined; },
      apply: () => {},
      value: undefined,
    }),
  }), /inside a storage transaction/);
});

test('the open record gives the rules their notification settings', async () => {
  const { core } = await opened();
  assert.ok(core.session);
  assert.deepEqual(rulesInput(core.session.model).cueSettings, { cuesOn: true, wake: 390, lightsOut: 1350, boundary: 240 });
});

// This device's own clock stays its own (design §5.2): the last write and "today" come only from
// writes made here, never from a line another device made with its clock ahead.

test('every local write stores its stamp as this device\'s own last write, in the same transaction', async () => {
  const { core, db, clock } = await opened();
  assert.equal(await ownLastStamp(db), core.session?.lastWriteMs);
  clock.advance(60_000);
  await setSetting(core, 'wakePlan', 400);
  const stamp = (await db.settings.get('wake_plan'))?.updated_at;
  assert.equal((await db.device.get(OWN_LAST_AT))?.value, stamp);
  assert.equal(await ownLastStamp(db), stamp);
  assert.equal(core.session?.lastWriteMs, stamp);
});

test('a line from another device stamped a day ahead moves neither the last write nor today at the next unlock', async () => {
  const { core, db, clock } = await opened();
  clock.advance(60_000);
  await setSetting(core, 'cuesOn', false);
  const last = core.session?.lastWriteMs;
  const rule = core.session?.model.settings ?? SETTINGS;
  const today = todayOf(clock.now(), last, rule);
  await core.lock();
  const ahead = clock.now() + 86_400_000;
  await db.changes.add({ id: 'CANARY-received', at: ahead, ref: 'habits|CANARY' });   // stored as received; only its time matters here
  assert.equal(await newestStamp(db), ahead);                        // what unlock used to take
  const again = openRecord({ db, now: clock.now });
  await again.unlock(cipher());
  assert.equal(again.session?.lastWriteMs, last);
  assert.equal(todayOf(clock.now(), again.session?.lastWriteMs, again.session?.model.settings ?? rule), today);
  assert.notEqual(todayOf(clock.now(), ahead, rule), today);         // the received stamp would have moved it
  await setSetting(again, 'wakePlan', 400);
  assert.ok(((await db.settings.get('wake_plan'))?.updated_at ?? 0) < ahead, 'the next local stamp follows this device\'s own clock');
});

test('a record from before the own clock takes the newest stamp once at unlock, and keeps it', async () => {
  const { core, db, clock } = await opened();
  clock.advance(60_000);
  await setSetting(core, 'wakePlan', 400);
  await core.lock();
  await db.device.delete(OWN_LAST_AT);
  const newest = await newestStamp(db);
  const again = openRecord({ db, now: clock.now });
  await again.unlock(cipher());
  assert.equal(again.session?.lastWriteMs, newest);
  assert.equal(await ownLastStamp(db), newest);
});

test('a quiet write (usage lines only) leaves this device\'s own last write where it was', async () => {
  const { core, db, clock } = await opened();
  const before = await ownLastStamp(db);
  clock.advance(60_000);
  const result = await core.write({
    tables: ['changes'], quiet: true,
    prepare: async () => ({ puts: [{ table: 'changes', row: { id: 'CANARY-event' } }], apply: () => {}, value: undefined }),
  });
  assert.equal(result.kind, 'Saved');
  assert.equal(await ownLastStamp(db), before);
});
