import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dkAad, sortedJson } from '../../src/vault/aad.ts';
import { CipherError, type Secret } from '../../src/vault/cipher.ts';
import { fromBase64url, toBase64url } from '../../src/vault/encoding.ts';
import { importMaster } from '../../src/vault/keys.ts';
import type { StoredVault } from '../../src/vault/stored.ts';
import type { VaultRowsIn } from '../../src/vault/vault.ts';
import { addSyncKey, enableSync, openSyncKeys, syncIsOn } from '../../src/sync/keys/syncKeys.ts';
import { currentS } from '../../src/sync/keys/removal.ts';
import { counterRandom, GOLDEN_CODE, GOLDEN_MADE, GOLDEN_PASSPHRASE } from '../vault/vectors.ts';
import { goldenVault, hex } from '../vault/helpers.ts';

// The sync key S (every version kept) and the vault signing key VK, both wrapped under the master
// key M in the vault row. Only invented secrets and the golden vault's fixed keys are used here.

const DEVICE = 'device-a';
const LATER = GOLDEN_MADE + 86_400_000;
const PASS: Secret = { method: 'passphrase', text: GOLDEN_PASSPHRASE };

/** The golden master key: the first 32 bytes of the counting source. */
const goldenRaw = () => Uint8Array.from({ length: 32 }, (_, i) => i);
const goldenMaster = async () => (await importMaster(goldenRaw())).master;

async function goldenRows(): Promise<VaultRowsIn> {
  const { vault, wrappers: [passphrase, recovery] } = await goldenVault();
  return { vault, passphrase, recovery };
}

let synced: Promise<StoredVault> | undefined;
/** The golden vault with sync turned on once, from a fixed random source. */
function syncedVault(): Promise<StoredVault> {
  synced ??= (async () => {
    const made = await enableSync(await goldenRows(), PASS, DEVICE, counterRandom(1000), LATER);
    assert.equal(made.kind, 'Saved');
    if (made.kind !== 'Saved') throw new Error('unreachable');
    return made.value;
  })();
  return synced;
}

const isFailure = (failure: string) => (e: unknown) => e instanceof CipherError && e.failure === failure;
const probe = new TextEncoder().encode('CANARY-TEST');

test('a vault made before sync has no sync key, no signing key and no origin, and sync is off', async () => {
  const { vault } = await goldenVault();
  assert.equal(vault.keys.s, undefined);
  assert.equal(vault.keys.v, undefined);
  assert.equal(vault.sync_origin, undefined);
  assert.equal(syncIsOn(vault), false);
  await assert.rejects(openSyncKeys(await goldenMaster(), vault), /sync is not on/);
});

test('turning sync on needs the passphrase once and adds one S, VK and the origin device, one generation on', async () => {
  const before = (await goldenRows()).vault;
  const after = await syncedVault();
  assert.equal(syncIsOn(after), true);
  assert.equal(after.generation, before.generation + 1);
  assert.equal(after.updated_at, LATER);
  assert.equal(after.created_at, before.created_at);
  assert.equal(after.sync_origin, DEVICE);
  assert.equal(after.keys.s?.length, 1);
  assert.equal(after.keys.s?.[0]?.made_at, LATER);
  // nothing that was there before changes
  assert.deepEqual(after.keys.w, before.keys.w);
  assert.deepEqual(after.keys.r, before.keys.r);
  assert.equal(after.vault_id, before.vault_id);
  assert.equal(after.kid, before.kid);
  // the new wraps are bound to the master key like W and R, each under its own id
  const s = after.keys.s?.[0], v = after.keys.v;
  assert.ok(s && v);
  assert.equal(s.wrap.k, before.kid);
  assert.equal(v.wrap.k, before.kid);
  assert.equal(new Set([s.id, v.id, before.keys.w.id, before.keys.r.id]).size, 4);
  // VK's public half is plain, and is only the public half
  assert.deepEqual(Object.keys(v.pub).sort(), ['crv', 'kty', 'x', 'y']);
  assert.equal(v.pub.kty, 'EC');
  assert.equal(v.pub.crv, 'P-256');
});

test('the recovery code turns sync on too; a wrong passphrase makes nothing; a second turn-on is refused', async () => {
  const rows = await goldenRows();
  const byCode = await enableSync(rows, { method: 'recovery', text: GOLDEN_CODE }, DEVICE, counterRandom(1000), LATER);
  assert.equal(byCode.kind, 'Saved');
  assert.deepEqual(await enableSync(rows, { method: 'passphrase', text: 'CANARY wrong' }, DEVICE, counterRandom(1000), LATER), { kind: 'WrongSecret' });
  const on = await syncedVault();
  const again = await enableSync({ ...rows, vault: on }, PASS, DEVICE, counterRandom(1000), LATER);
  assert.equal(again.kind, 'Invalid');
  const noDevice = await enableSync(rows, PASS, '', counterRandom(1000), LATER);
  assert.equal(noDevice.kind, 'Invalid');
});

test('S and VK open under M: S seals and opens, VK signs and its public half checks, and neither can be read out', async () => {
  const vault = await syncedVault();
  const keys = await openSyncKeys(await goldenMaster(), vault);
  const sId = vault.keys.s?.[0]?.id;
  assert.ok(sId);
  assert.equal(keys.current, undefined, 'opening picks no sealing version (R3-2)');
  assert.deepEqual([...keys.s.keys()], [sId]);
  const s = keys.s.get(sId);
  assert.ok(s && keys.vkPriv);
  const iv = new Uint8Array(12);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, s, probe);
  assert.deepEqual(new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, s, ct)), probe);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.vkPriv, probe);
  assert.equal(sig.byteLength, 64);
  assert.equal(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, keys.vkPub, sig, probe), true);
  assert.equal(s.extractable, false);
  assert.equal(keys.vkPriv.extractable, false);
  await assert.rejects(crypto.subtle.exportKey('raw', s));
  await assert.rejects(crypto.subtle.exportKey('pkcs8', keys.vkPriv));
});

test('a master key that is not this vault\'s opens neither S nor VK', async () => {
  const vault = await syncedVault();
  // the right key id but other bytes: damaged
  const wrong = (await importMaster(Uint8Array.from({ length: 32 }, (_, i) => 255 - i))).master;
  await assert.rejects(openSyncKeys(wrong, vault), isFailure('damaged'));
  // a row naming another master key than the one its wraps were made under
  await assert.rejects(openSyncKeys(wrong, { ...vault, kid: toBase64url(new Uint8Array(16).fill(9)) }), isFailure('other-vault'));
});

test('a changed row is refused: a moved id, a newer envelope, a public half not VK\'s, a private half in the plain field', async () => {
  const vault = await syncedVault();
  const master = await goldenMaster();
  const s = vault.keys.s?.[0], v = vault.keys.v;
  assert.ok(s && v);
  // an S wrap relabelled with another id no longer opens (its AAD names its id)
  await assert.rejects(openSyncKeys(master, { ...vault, keys: { ...vault.keys, s: [{ ...s, id: toBase64url(new Uint8Array(16).fill(7)) }] } }), isFailure('damaged'));
  // W's wrap offered as an S version, or an S id reused: refused before anything opens
  await assert.rejects(openSyncKeys(master, { ...vault, keys: { ...vault.keys, s: [{ ...vault.keys.w, made_at: LATER }] } }), isFailure('damaged'));
  await assert.rejects(openSyncKeys(master, { ...vault, keys: { ...vault.keys, s: [s, s] } }), isFailure('damaged'));
  await assert.rejects(openSyncKeys(master, { ...vault, keys: { ...vault.keys, s: [] } }), isFailure('damaged'));
  await assert.rejects(openSyncKeys(master, { ...vault, keys: { ...vault.keys, v: { ...v, id: s.id } } }), isFailure('damaged'));
  // an envelope from a newer app
  await assert.rejects(openSyncKeys(master, { ...vault, keys: { ...vault.keys, s: [{ ...s, wrap: { ...s.wrap, v: 2 } }] } }), isFailure('newer-app'));
  // VK's public half swapped for another key's: the private half doesn't match it
  const stranger = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const strangerPub = await crypto.subtle.exportKey('jwk', stranger.publicKey);
  await assert.rejects(openSyncKeys(master, { ...vault, keys: { ...vault.keys, v: { ...v, pub: { kty: 'EC', crv: 'P-256', x: strangerPub.x, y: strangerPub.y } } } }), isFailure('damaged'));
  // a public half carrying a private half, or of another curve
  const strangerFull = await crypto.subtle.exportKey('jwk', stranger.privateKey);
  await assert.rejects(openSyncKeys(master, { ...vault, keys: { ...vault.keys, v: { ...v, pub: { ...v.pub, d: strangerFull.d } } } }), isFailure('damaged'));
  await assert.rejects(openSyncKeys(master, { ...vault, keys: { ...vault.keys, v: { ...v, pub: { ...v.pub, crv: 'P-384' } } } }), isFailure('damaged'));
});

test('a new S version is the newest (current while nobody is removed), every older one stays readable, and each one moves the generation', async () => {
  const master = await goldenMaster();
  const one = await syncedVault();
  const before = await openSyncKeys(master, one);
  const two = await addSyncKey(master, one, counterRandom(3000), LATER + 1000);
  const three = await addSyncKey(master, two, counterRandom(4000), LATER + 2000);
  assert.equal(two.generation, one.generation + 1);
  assert.equal(three.generation, one.generation + 2);
  assert.equal(three.updated_at, LATER + 2000);
  assert.equal(three.keys.s?.length, 3);
  // the earlier versions are kept exactly as they were; VK, W, R and the origin don't change
  assert.deepEqual(three.keys.s?.slice(0, 2), two.keys.s);
  assert.deepEqual(three.keys.v, one.keys.v);
  assert.deepEqual(three.keys.w, one.keys.w);
  assert.equal(three.sync_origin, DEVICE);
  const keys = await openSyncKeys(master, three);
  assert.equal(keys.s.size, 3);
  // opening picks no sealing version (R3-2); the removal rule does, and with nobody removed it is the newest
  assert.equal(keys.current, undefined);
  assert.equal(currentS(three.keys.s ?? [], [], []), three.keys.s?.[2]?.id);
  // a value sealed under the first S still opens after two more versions
  const iv = new Uint8Array(12).fill(1);
  const firstId = one.keys.s![0]!.id;
  const first = before.s.get(firstId);
  const firstAgain = keys.s.get(firstId);
  assert.ok(first && firstAgain);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, first, probe);
  assert.deepEqual(new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, firstAgain, ct)), probe);
});

test('a new S version made while the wall clock is behind the last one is still the newest', async () => {
  const master = await goldenMaster();
  const one = await syncedVault();
  const two = await addSyncKey(master, one, counterRandom(3000), GOLDEN_MADE);
  const made = two.keys.s?.map(s => s.made_at) ?? [];
  assert.ok((made[1] ?? 0) > (made[0] ?? 0));
  assert.equal(currentS(two.keys.s ?? [], [], []), two.keys.s?.[1]?.id);
});

test('a new S version needs sync on, and this vault\'s own master key', async () => {
  const { vault } = await goldenVault();
  await assert.rejects(addSyncKey(await goldenMaster(), vault, counterRandom(3000), LATER), /sync is not on/);
  const wrong = (await importMaster(Uint8Array.from({ length: 32 }, (_, i) => 255 - i))).master;
  await assert.rejects(addSyncKey(wrong, await syncedVault(), counterRandom(3000), LATER), isFailure('damaged'));
});

test('no key\'s bytes appear anywhere in the row as stored', async () => {
  const vault = await addSyncKey(await goldenMaster(), await syncedVault(), counterRandom(3000), LATER + 1000);
  const text = sortedJson(vault);
  // a master key that may unwrap into readable keys: only a test does this, to know what to look for
  const peek = await crypto.subtle.importKey('raw', goldenRaw(), 'AES-GCM', false, ['unwrapKey']);
  const needles: string[] = [];
  for (const s of vault.keys.s ?? []) {
    const key = await crypto.subtle.unwrapKey('raw', fromBase64url(s.wrap.ct), peek,
      { name: 'AES-GCM', iv: fromBase64url(s.wrap.iv), additionalData: dkAad(1, s.id, vault.kid) }, 'AES-GCM', true, ['encrypt']);
    const raw = new Uint8Array(await crypto.subtle.exportKey('raw', key));
    needles.push(toBase64url(raw), hex(raw), Buffer.from(raw).toString('base64'));
  }
  const v = vault.keys.v;
  assert.ok(v);
  const priv = await crypto.subtle.unwrapKey('pkcs8', fromBase64url(v.wrap.ct), peek,
    { name: 'AES-GCM', iv: fromBase64url(v.wrap.iv), additionalData: dkAad(1, v.id, vault.kid) }, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
  const jwk = await crypto.subtle.exportKey('jwk', priv);
  assert.ok(jwk.d);
  const d = fromBase64url(jwk.d);
  needles.push(jwk.d, hex(d), toBase64url(new Uint8Array(await crypto.subtle.exportKey('pkcs8', priv))));
  assert.equal(needles.length, 3 * 2 + 3);
  for (const needle of needles) assert.ok(!text.includes(needle), 'a key appears in the plain row');
  // and VK's plain public half is the one its private half belongs to
  assert.equal(jwk.x, v.pub.x);
  assert.equal(jwk.y, v.pub.y);
});
