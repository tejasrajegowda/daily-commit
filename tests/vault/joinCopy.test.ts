import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Secret } from '../../src/vault/cipher.ts';
import type { DataCopy } from '../../src/vault/dataCopy.ts';
import { enrolMode, joinEnrolment, offeredModes, unlockWithDevice } from '../../src/vault/devices.ts';
import type { NewVault } from '../../src/vault/keys.ts';
import { sessionCiphers, withRawMasterKey, type VaultRowsIn } from '../../src/vault/vault.ts';
import { makeDeviceKeys } from '../../src/sync/keys/deviceKeys.ts';
import { counterRandom, GOLDEN_PASSPHRASE } from './vectors.ts';
import { fakePlugin } from './fakePlugin.ts';
import { goldenVault } from './helpers.ts';

// The device unlock a finished join sets up (design §3.4; ledger R5-9): the joined device's own copy is made from what
// the join gave (a full device's M, a words-off device's payload) and opened back, without touching any other copy
// until the join is kept; if the record then doesn't keep the join, the enrolment is undone, and once it is kept the
// copies the new one replaces go. Invented secrets only.

const PASS: Secret = { method: 'passphrase', text: GOLDEN_PASSPHRASE };
const CODE = '13572468';
const rowsOf = (made: NewVault): VaultRowsIn => ({ vault: made.vault, passphrase: made.wrappers[0], recovery: made.wrappers[1] });
const goldenR = () => counterRandom(64)(32);

async function rawM(made: NewVault): Promise<Uint8Array<ArrayBuffer>> {
  const r = await withRawMasterKey(rowsOf(made), PASS, async raw => raw.slice());
  if (r.kind !== 'Done') throw new Error('the golden passphrase did not open');
  return r.value;
}

async function wordsOffCopy(made: NewVault): Promise<DataCopy> {
  const vk = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const device = await makeDeviceKeys();
  return {
    vaultId: made.vault.vault_id,
    r: { id: made.vault.keys.r.id, key: goldenR() },
    s: [{ id: 'c3luYy1rZXktb25lLWlkLTE', madeAt: 1, key: new Uint8Array(32).fill(5) }],
    vkPub: new Uint8Array(await crypto.subtle.exportKey('raw', vk.publicKey)),
    device: device.pkcs8,
  };
}

test('a full device\'s join: M enrols the chosen mode, opens back, and unlocks the vault; the raw M handed in is zero-filled', async () => {
  const made = await goldenVault();
  const f = fakePlugin();
  const m = await rawM(made);
  const e = joinEnrolment(f.plugin, 'own-code', CODE);
  assert.equal(await e.enrol({ kind: 'full', master: m }), true);
  assert.ok(m.every(b => b === 0), 'the raw M is zero-filled');
  assert.deepEqual(await offeredModes(f.plugin), ['own-code']);
  const opened = await unlockWithDevice(rowsOf(made), f.plugin, { mode: 'own-code', code: CODE });
  assert.equal(opened.kind, 'Unlocked');
  if (opened.kind === 'Unlocked') assert.ok(sessionCiphers(opened.keys).backup, 'a full device\'s keys, backup key included');
});

test('a words-off device\'s join: its payload enrols as a data copy; a wrong-length own code enrols nothing', async () => {
  const made = await goldenVault();
  const f = fakePlugin();
  assert.equal(await joinEnrolment(f.plugin, 'own-code', '12').enrol({ kind: 'words-off', copy: await wordsOffCopy(made) }), false);
  assert.deepEqual(await offeredModes(f.plugin), []);
  const e = joinEnrolment(f.plugin, 'phone-lock');
  assert.equal(await e.enrol({ kind: 'words-off', copy: await wordsOffCopy(made) }), true);
  assert.deepEqual((await f.plugin.status()).flavours, { 'phone-lock': 'data' });
  const opened = await unlockWithDevice(rowsOf(made), f.plugin, { mode: 'phone-lock' });
  assert.ok(opened.kind === 'Unlocked' && 'wordsOff' in opened.keys);
});

test('R5-9: a new device\'s enrolment undone leaves no copy at all', async () => {
  const made = await goldenVault();
  const f = fakePlugin();
  const e = joinEnrolment(f.plugin, 'phone-lock');
  assert.equal(await e.enrol({ kind: 'full', master: await rawM(made) }), true);
  await e.undo();
  assert.deepEqual(await offeredModes(f.plugin), []);
});

test('R5-9: a re-join keeps the copies it had (another mode) until the join is kept; undone, they still open as before', async () => {
  const made = await goldenVault();
  const f = fakePlugin();
  await enrolMode(rowsOf(made), PASS, f.plugin, 'phone-lock');
  const e = joinEnrolment(f.plugin, 'own-code', CODE);
  assert.equal(await e.enrol({ kind: 'words-off', copy: await wordsOffCopy(made) }), true);
  assert.deepEqual(await offeredModes(f.plugin), ['phone-lock', 'own-code'], 'nothing else is deleted before the join is kept');
  await e.undo();
  assert.deepEqual(await offeredModes(f.plugin), ['phone-lock'], 'the previous copy is back as the only one');
  assert.equal((await unlockWithDevice(rowsOf(made), f.plugin, { mode: 'phone-lock' })).kind, 'Unlocked');
});

test('R5-9: once the join is kept, settling removes the copies the new one replaces (one flavour per device)', async () => {
  const made = await goldenVault();
  const f = fakePlugin();
  await enrolMode(rowsOf(made), PASS, f.plugin, 'phone-lock');
  const e = joinEnrolment(f.plugin, 'own-code', CODE);
  assert.equal(await e.enrol({ kind: 'words-off', copy: await wordsOffCopy(made) }), true);
  await e.settle();
  assert.deepEqual(await offeredModes(f.plugin), ['own-code']);
  assert.deepEqual((await f.plugin.status()).flavours, { 'own-code': 'data' });
});

test('R5-9: a re-join into the same mode replaces that copy at once (the phone keeps one per mode); undone, the new copy goes too', async () => {
  const made = await goldenVault();
  const f = fakePlugin();
  await enrolMode(rowsOf(made), PASS, f.plugin, 'phone-lock');
  await enrolMode(rowsOf(made), PASS, f.plugin, 'own-code', CODE);   // phone lock replaced by the code
  const e = joinEnrolment(f.plugin, 'own-code', CODE);
  assert.equal(await e.enrol({ kind: 'full', master: await rawM(made) }), true);
  await e.undo();
  assert.deepEqual(await offeredModes(f.plugin), [], 'a copy holding keys the record does not keep never stays');
});

test('a copy that does not open back is never kept, and undo then changes nothing more', async () => {
  const made = await goldenVault();
  const f = fakePlugin();
  f.lieNext('AAAA');
  const e = joinEnrolment(f.plugin, 'phone-lock');
  assert.equal(await e.enrol({ kind: 'full', master: await rawM(made) }), false);
  assert.deepEqual(await offeredModes(f.plugin), []);
  await e.undo();
  assert.deepEqual(await offeredModes(f.plugin), []);
});
