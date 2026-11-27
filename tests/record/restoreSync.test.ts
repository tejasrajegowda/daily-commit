import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Secret } from '../../src/vault/cipher.ts';
import { openRecord, type RecordCore } from '../../src/record/core.ts';
import type { RecordDb } from '../../src/record/db.ts';
import { exportBackup } from '../../src/record/backup/export.ts';
import { restore } from '../../src/record/backup/restore.ts';
import { openSession } from '../../src/record/ops/session.ts';
import { setSetting } from '../../src/record/ops/settings.ts';
import { REGISTERS_STALE, openRegister, type Halves } from '../../src/record/registers.ts';
import { SYNC_PREFIX, clearSync, readSync, syncRow, writeSync } from '../../src/record/ops/sync.ts';
import { filledRecord, freshDb } from './helpers.ts';
import { failAtRow } from './faults.ts';
import { testClock } from './fixtures.ts';
import { memoryFiles } from './memoryFiles.ts';
import { STUB_SECRETS, stubBackup } from './stubBackup.ts';
import { stubCipher } from './stubCipher.ts';
import { guarded, guardedBackup } from './txGuard.ts';

// Every restore starts this device as a new writer (design §5.7, F9): a new device id, no sync device row left
// (so a new name id at the next sync-on), and the merge registers worked out again from the restored log.

const PASS: Secret = { method: 'passphrase', text: STUB_SECRETS.passphrase };
const OPTS = { appVersion: '0.1.0', iv: new Uint8Array(12).fill(7) };
const opener = () => guardedBackup(stubBackup());

async function exportOf(core: RecordCore): Promise<Uint8Array> {
  const result = await exportBackup(core, OPTS);
  if (result.kind !== 'Saved') throw new Error(result.kind);
  return result.value.bytes;
}

const deviceIdOf = async (db: RecordDb) => (await db.device.get('device_id'))?.value;
const syncKeys = async (db: RecordDb) => (await db.device.toArray()).map(r => r.key).filter(k => k.startsWith(SYNC_PREFIX));

/** The rows a synced device keeps: its name id, how far it read each device, its segment counter, its manifest sequence. */
async function syncOn(db: RecordDb): Promise<void> {
  await writeSync(db, 'name_id', 'CANARY-TEST-name');
  await writeSync(db, 'cursor', JSON.stringify({ 'CANARY-TEST-other': 4 }));
  await writeSync(db, 'seg_next', 7);
  await writeSync(db, 'manifest_seq', 12);
}

async function openedRegisters(core: RecordCore): Promise<Map<string, Halves>> {
  const out = new Map<string, Halves>();
  for (const row of await core.db.registers.toArray()) out.set(row.ref, await openRegister(core.session!.cipher, row));
  return out;
}

/** Every row the log has a line about. */
async function refOfEveryLoggedRow(db: RecordDb): Promise<Set<string>> {
  return new Set((await db.changes.toArray()).flatMap(l => (l.ref === undefined ? [] : [l.ref])));
}

test('an in-app "replace everything" restore on a synced device: a new device id, no sync row left, registers rebuilt at unlock', async () => {
  const a = await filledRecord();
  const file = await exportOf(a.core);
  const c = await filledRecord();
  await syncOn(c.db);
  assert.equal(await readSync(c.db, 'name_id'), 'CANARY-TEST-name');
  const before = await deviceIdOf(c.db);
  assert.ok((await c.db.registers.count()) > 0);
  assert.deepEqual(await restore(c.core, { file, secret: PASS, backupCipher: opener(), replace: { files: memoryFiles().files, appVersion: '0.1.0' } }), { kind: 'Restored' });
  const after = await deviceIdOf(c.db);
  assert.equal(typeof after, 'string');
  assert.notEqual(after, before);
  assert.notEqual(after, await deviceIdOf(a.db));                    // not the backup's writer either
  assert.deepEqual(await syncKeys(c.db), []);
  assert.equal(await readSync(c.db, 'name_id'), undefined);
  assert.equal(await c.db.registers.count(), 0);                     // derived from the log it replaced: gone with it
  assert.equal((await c.db.device.get(REGISTERS_STALE))?.value, true);

  await openSession(c.core, guarded(stubCipher()), guardedBackup(stubBackup()));
  assert.equal(c.core.session?.deviceId, after);
  assert.equal(await c.db.device.get(REGISTERS_STALE), undefined);
  const held = await openedRegisters(c.core);
  assert.deepEqual(new Set(held.keys()), await refOfEveryLoggedRow(c.db));   // every logged row has its registers again
  // and they are the registers the writer had for the same log
  assert.deepEqual(held, await openedRegisters(a.core));

  // the first write after it is this new writer's
  assert.equal((await setSetting(c.core, 'wakePlan', 400)).kind, 'Saved');
  const newest = (await c.db.settings.toArray()).sort((x, y) => y.updated_at - x.updated_at)[0];
  assert.equal(newest?.updated_by, after);
});

test('a replace of a record that refused to open, while locked, takes a new device id and clears the sync rows too', async () => {
  const a = await filledRecord();
  const file = await exportOf(a.core);
  const c = await filledRecord();
  await syncOn(c.db);
  const before = await deviceIdOf(c.db);
  await c.core.lock();
  const result = await restore(c.core, { file, secret: PASS, backupCipher: opener(), replace: { files: memoryFiles().files, appVersion: '0.1.0', unopened: true } });
  assert.deepEqual(result, { kind: 'Restored' });
  assert.notEqual(await deviceIdOf(c.db), before);
  assert.deepEqual(await syncKeys(c.db), []);
  assert.equal((await c.db.device.get(REGISTERS_STALE))?.value, true);
});

test('the Auto Backup path (an empty device table) gets a fresh device id and its registers at the first unlock', async () => {
  const a = await filledRecord();
  const file = await exportOf(a.core);
  const db = freshDb();
  const b = openRecord({ db, now: testClock('2026-01-07T09:00:00Z').now });
  assert.equal(await db.device.count(), 0);
  assert.deepEqual(await restore(b, { file, secret: PASS, backupCipher: opener() }), { kind: 'Restored' });
  const id = await deviceIdOf(db);
  assert.equal(typeof id, 'string');
  assert.notEqual(id, await deviceIdOf(a.db));
  await openSession(b, guarded(stubCipher()), guardedBackup(stubBackup()));
  assert.deepEqual(await openedRegisters(b), await openedRegisters(a.core));
  assert.equal(await db.device.get(REGISTERS_STALE), undefined);
});

test('a restore into an empty record whose device table kept an id and sync rows replaces the id and clears them', async () => {
  const a = await filledRecord();
  const file = await exportOf(a.core);
  const db = freshDb();
  const b = openRecord({ db, now: testClock('2026-01-07T09:00:00Z').now });
  // left behind by an install whose record was never finished or was emptied: sync rows bound to no vault here
  await db.device.bulkPut([{ key: 'device_id', value: 'CANARY-TEST-old-device' }, syncRow('CANARY-TEST-vault', 'name_id', 'CANARY-TEST-name')]);
  assert.deepEqual(await restore(b, { file, secret: PASS, backupCipher: opener() }), { kind: 'Restored' });
  assert.notEqual(await deviceIdOf(db), 'CANARY-TEST-old-device');
  assert.deepEqual(await syncKeys(db), []);
});

test('a restore that fails part-way keeps the old device id and the sync rows', async () => {
  const a = await filledRecord();
  const file = await exportOf(a.core);
  const db = freshDb();
  db.use(failAtRow(3));
  const b = openRecord({ db, now: testClock('2026-01-07T09:00:00Z').now });
  await db.device.bulkPut([{ key: 'device_id', value: 'CANARY-TEST-old-device' }, syncRow('CANARY-TEST-vault', 'name_id', 'CANARY-TEST-name')]);
  // the two rows above were rows 1 and 2; the restore's first add is row 3
  await assert.rejects(restore(b, { file, secret: PASS, backupCipher: opener() }));
  assert.equal(await deviceIdOf(db), 'CANARY-TEST-old-device');
  assert.deepEqual(await syncKeys(db), [`${SYNC_PREFIX}name_id`]);
  assert.equal(await db.device.get(REGISTERS_STALE), undefined);
});

test('sync rows are bound to the vault id: one made under another vault, or with no vault, reads as absent', async () => {
  const c = await filledRecord();
  const vault = (await c.db.vault.get('main'))?.vault_id ?? '';
  await writeSync(c.db, 'name_id', 'CANARY-TEST-name');
  assert.equal(await readSync(c.db, 'name_id'), 'CANARY-TEST-name');
  assert.deepEqual(await c.db.device.get(`${SYNC_PREFIX}name_id`), syncRow(vault, 'name_id', 'CANARY-TEST-name'));
  await c.db.device.put(syncRow('CANARY-TEST-another-vault', 'cursor', 5));
  assert.equal(await readSync(c.db, 'cursor'), undefined);
  // a value that doesn't read as a bound row is absent too, never guessed at
  await c.db.device.put({ key: `${SYNC_PREFIX}seg_next`, value: 9 });
  await c.db.device.put({ key: `${SYNC_PREFIX}manifest_seq`, value: '{"vault":' });
  assert.equal(await readSync(c.db, 'seg_next'), undefined);
  assert.equal(await readSync(c.db, 'manifest_seq'), undefined);
  // writing one needs a vault to bind it to
  const empty = freshDb();
  await empty.device.put(syncRow('CANARY-TEST-vault', 'name_id', 'x'));
  assert.equal(await readSync(empty, 'name_id'), undefined);
  await assert.rejects(writeSync(empty, 'name_id', 'x'));
  // clearSync removes every sync row and nothing else
  const others = (await c.db.device.toArray()).filter(r => !r.key.startsWith(SYNC_PREFIX));
  await c.db.transaction('rw', c.db.device, () => clearSync(c.db));
  assert.deepEqual(await syncKeys(c.db), []);
  assert.deepEqual(await c.db.device.toArray(), others);
});
