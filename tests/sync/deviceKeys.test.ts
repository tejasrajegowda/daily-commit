import { test } from 'node:test';
import assert from 'node:assert/strict';
import { aad } from '../../src/vault/aad.ts';
import { CipherError, type Envelope } from '../../src/vault/cipher.ts';
import { fromBase64url, toBase64url } from '../../src/vault/encoding.ts';
import { importMaster } from '../../src/vault/keys.ts';
import { DEVKEYS_INFO, DEVKEYS_K, deviceKeysHold, devicePublicJwks, importDeviceKeys, makeDeviceKeys, openDeviceKeys, sealDeviceKeys, type DeviceKeys } from '../../src/sync/keys/deviceKeys.ts';
import { flipByte, hex } from '../vault/helpers.ts';

// A device's own signing and box key pairs. Made once, sealed at rest under a key derived from the
// master key M, and opened at unlock as keys that can't be read back out. Only invented keys here.

/** M's HKDF import, from a fixed invented master key. */
const masterBase = async (fill = 0): Promise<CryptoKey> =>
  (await importMaster(Uint8Array.from({ length: 32 }, (_, i) => (i + fill) & 0xff))).base;

const isFailure = (failure: string) => (e: unknown) => e instanceof CipherError && e.failure === failure;
const SIG = { name: 'ECDSA', hash: 'SHA-256' } as const;
const probe = new TextEncoder().encode('CANARY-TEST');

const copy = (p: { readonly sign: Uint8Array; readonly box: Uint8Array }) => ({ sign: p.sign.slice(), box: p.box.slice() });
const allZero = (b: Uint8Array) => b.length > 0 && b.every(x => x === 0);

/** Whether `opened` is the same signing and box key pair as `made`: each one's private half answers to the other's public half. */
async function samePairs(opened: DeviceKeys, made: DeviceKeys): Promise<void> {
  const sig = await crypto.subtle.sign(SIG, opened.sign.privateKey, probe);
  assert.equal(await crypto.subtle.verify(SIG, made.sign.publicKey, sig, probe), true);
  const other = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const mine = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: other.publicKey }, opened.box.privateKey, 256));
  const theirs = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: made.box.publicKey }, other.privateKey, 256));
  assert.equal(hex(mine), hex(theirs));
}

async function cannotBeRead(keys: DeviceKeys): Promise<void> {
  for (const priv of [keys.sign.privateKey, keys.box.privateKey]) {
    assert.equal(priv.extractable, false);
    await assert.rejects(crypto.subtle.exportKey('pkcs8', priv));
    await assert.rejects(crypto.subtle.exportKey('jwk', priv));
  }
}

test('new device keys: ECDSA and ECDH on P-256, private halves that cannot be read out, public halves that can', async () => {
  const { keys, pkcs8 } = await makeDeviceKeys();
  assert.deepEqual(keys.sign.privateKey.algorithm, { name: 'ECDSA', namedCurve: 'P-256' });
  assert.deepEqual(keys.box.privateKey.algorithm, { name: 'ECDH', namedCurve: 'P-256' });
  assert.deepEqual([...keys.sign.privateKey.usages], ['sign']);
  assert.deepEqual([...keys.box.privateKey.usages].sort(), ['deriveBits', 'deriveKey']);
  await cannotBeRead(keys);
  const pub = await devicePublicJwks(keys);
  for (const jwk of [pub.sign, pub.box]) {
    assert.deepEqual(Object.keys(jwk).sort(), ['crv', 'kty', 'x', 'y']);
    assert.equal(jwk.crv, 'P-256');
  }
  assert.notEqual(pub.sign.x, pub.box.x);
  // the pkcs8 bytes are the same pairs
  await samePairs(await importDeviceKeys(copy(pkcs8)), keys);
});

test('sealing zero-fills the pkcs8 bytes, and the keys open again only under the same master key', async () => {
  const { keys, pkcs8 } = await makeDeviceKeys();
  const kept = copy(pkcs8);
  const env = await sealDeviceKeys(pkcs8, await masterBase());
  assert.equal(allZero(pkcs8.sign), true);
  assert.equal(allZero(pkcs8.box), true);
  assert.equal(env.v, 1);
  assert.equal(env.k, DEVKEYS_K);
  // nothing of either private key is in the envelope's plain fields
  const plain = JSON.stringify(env);
  for (const bytes of [kept.sign, kept.box]) {
    assert.equal(plain.includes(toBase64url(bytes.subarray(36, 68))), false);
    assert.equal(plain.includes(hex(bytes.subarray(36, 68))), false);
  }
  const opened = await openDeviceKeys(env, await masterBase());
  await samePairs(opened, keys);
  await cannotBeRead(opened);
  // a different master key opens nothing
  await assert.rejects(openDeviceKeys(env, await masterBase(1)), isFailure('damaged'));
});

test('the sealing key is HKDF over the master key with info dc/devkeys/v1, and no other key', async () => {
  assert.equal(DEVKEYS_INFO, 'dc/devkeys/v1');
  const { pkcs8 } = await makeDeviceKeys();
  const base = await masterBase();
  const env = await sealDeviceKeys(pkcs8, base);
  // the master key's own AES import is not the sealing base
  const { master } = await importMaster(Uint8Array.from({ length: 32 }, (_, i) => i));
  await assert.rejects(openDeviceKeys(env, master));
  const derived = await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: new TextEncoder().encode(DEVKEYS_INFO) },
    base, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
  // opened by hand with the derived key, the plain bytes are the two pkcs8 blobs, each behind a 2-byte length
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64url(env.iv), additionalData: aad(['devkeys', '1', DEVKEYS_K]) },
    derived, fromBase64url(env.ct)));
  const signLen = (plain[0]! << 8) | plain[1]!;
  const boxLen = (plain[2 + signLen]! << 8) | plain[3 + signLen]!;
  assert.equal(plain.length, 4 + signLen + boxLen);
  plain.fill(0);
});

test('a changed envelope is refused: a changed byte, a newer version, an unknown version, another key label', async () => {
  const { pkcs8 } = await makeDeviceKeys();
  const base = await masterBase();
  const env = await sealDeviceKeys(pkcs8, base);
  const tries: [Envelope, string][] = [
    [{ ...env, ct: flipByte(env.ct, 5) }, 'damaged'],
    [{ ...env, iv: flipByte(env.iv) }, 'damaged'],
    [{ ...env, v: 2 }, 'newer-app'],
    [{ ...env, v: 0 }, 'damaged'],
    [{ ...env, v: 1.5 }, 'damaged'],
    [{ ...env, k: 'another' }, 'damaged'],
    [{ ...env, ct: '!!' }, 'damaged'],
  ];
  for (const [bad, failure] of tries) await assert.rejects(openDeviceKeys(bad, base), isFailure(failure), JSON.stringify(bad));
  // the untouched envelope still opens
  await openDeviceKeys(env, base);
});

test('importing pkcs8 bytes zero-fills them and checks each private half against its own public half', async () => {
  const a = await makeDeviceKeys(), b = await makeDeviceKeys();
  const given = copy(a.pkcs8);
  await importDeviceKeys(given);
  assert.equal(allZero(given.sign), true);
  assert.equal(allZero(given.box), true);

  // a public half swapped for another key's: the pair check refuses it, for either key
  const swapTail = (mine: Uint8Array, other: Uint8Array) => {
    const out = mine.slice();
    out.set(other.subarray(other.length - 65), out.length - 65);
    return out;
  };
  await assert.rejects(importDeviceKeys({ sign: swapTail(a.pkcs8.sign, b.pkcs8.sign), box: a.pkcs8.box.slice() }), isFailure('damaged'));
  await assert.rejects(importDeviceKeys({ sign: a.pkcs8.sign.slice(), box: swapTail(a.pkcs8.box, b.pkcs8.box) }), isFailure('damaged'));
  // no public half at all, or bytes that are not a key
  await assert.rejects(importDeviceKeys({ sign: a.pkcs8.sign.slice(0, a.pkcs8.sign.length - 70), box: a.pkcs8.box.slice() }), isFailure('damaged'));
  await assert.rejects(importDeviceKeys({ sign: new Uint8Array(138), box: a.pkcs8.box.slice() }), isFailure('damaged'));
  // a key on another curve
  const p384 = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-384' }, true, ['sign']);
  const other = new Uint8Array(await crypto.subtle.exportKey('pkcs8', p384.privateKey));
  await assert.rejects(importDeviceKeys({ sign: other, box: a.pkcs8.box.slice() }), isFailure('damaged'));
  // a refused import still zero-fills what it was given
  const refused = { sign: new Uint8Array(138).fill(7), box: a.pkcs8.box.slice() };
  await assert.rejects(importDeviceKeys(refused));
  assert.equal(allZero(refused.sign) && allZero(refused.box), true);
});

test('sealing refuses what is not a sealing base, and still zero-fills the bytes', async () => {
  const { pkcs8 } = await makeDeviceKeys();
  const { master } = await importMaster(Uint8Array.from({ length: 32 }, (_, i) => i));
  await assert.rejects(sealDeviceKeys(pkcs8, master), /HKDF/);
  assert.equal(allZero(pkcs8.sign) && allZero(pkcs8.box), true);
});

test('the pair check refuses a signing or box private half that does not answer to the public half beside it', async () => {
  const a = (await makeDeviceKeys()).keys, b = (await makeDeviceKeys()).keys;
  assert.equal(await deviceKeysHold(a), true);
  assert.equal(await deviceKeysHold({ sign: { privateKey: a.sign.privateKey, publicKey: b.sign.publicKey }, box: a.box }), false);
  assert.equal(await deviceKeysHold({ sign: a.sign, box: { privateKey: a.box.privateKey, publicKey: b.box.publicKey } }), false);
});
