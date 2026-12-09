import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CipherError, type Envelope } from '../../src/vault/cipher.ts';
import { DATA_COPY_V, decodeDataCopy, encodeDataCopy, openDataCopy, zeroDataCopy, type DataCopy } from '../../src/vault/dataCopy.ts';
import { toBase64url } from '../../src/vault/encoding.ts';
import { gcmSeal, importAesKey } from '../../src/vault/gcm.ts';
import { MAX_DATA_BYTES } from '../../src/vault/plugin.ts';
import { rowCipher } from '../../src/vault/rowCipher.ts';
import { TABLE_TAGS } from '../../src/vault/tags.ts';
import { makeDeviceKeys } from '../../src/sync/keys/deviceKeys.ts';
import { currentS } from '../../src/sync/keys/removal.ts';
import { hex, utf8 } from './helpers.ts';

// A words-off device's own copy (design §3.3): its record key R, every version of the sync key S,
// the vault signing key's public half it pinned at its join, and its own device keys, as one payload
// its device unlock wraps. It never holds the master key or the words key. Invented keys only.

const bytes = (n: number, fill: number) => Uint8Array.from({ length: n }, (_, i) => (fill + i * 13) & 0xff);
const id = (fill: number) => toBase64url(new Uint8Array(16).fill(fill));
const VAULT_ID = id(0x31), R_ID = id(0x32), W_ID = id(0x33);
const OBS = { table: TABLE_TAGS.observations, id: 'h-walk|2026-01-05', slot: 'r' } as const;
const SIG = { name: 'ECDSA', hash: 'SHA-256' } as const;
const isFailure = (failure: string) => (e: unknown) => e instanceof CipherError && e.failure === failure;
const allZero = (b: Uint8Array) => b.length > 0 && b.every(x => x === 0);

/** A vault signing key pair, its public half as the 65-byte point a copy pins. */
async function vaultSigningKey() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  return { pair, point: new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)) };
}

/** A copy with three S versions: about 600 bytes, as the Java tests' payload. */
async function aCopy(sCount = 3): Promise<{ readonly copy: DataCopy; readonly vk: CryptoKeyPair; readonly made: Awaited<ReturnType<typeof makeDeviceKeys>> }> {
  const vk = await vaultSigningKey();
  const made = await makeDeviceKeys();
  const copy: DataCopy = {
    vaultId: VAULT_ID,
    r: { id: R_ID, key: bytes(32, 1) },
    s: Array.from({ length: sCount }, (_, i) => ({ id: id(0x40 + i), madeAt: 1_767_600_000_000 + i * 1000, key: bytes(32, 50 + i) })),
    vkPub: vk.point,
    device: { sign: made.pkcs8.sign.slice(), box: made.pkcs8.box.slice() },
  };
  return { copy, vk: vk.pair, made };
}

/** A deep copy, so a test can zero one and still compare with the other. */
const cloned = (c: DataCopy): DataCopy => ({
  vaultId: c.vaultId, r: { id: c.r.id, key: c.r.key.slice() }, s: c.s.map(s => ({ ...s, key: s.key.slice() })),
  vkPub: c.vkPub.slice(), device: { sign: c.device.sign.slice(), box: c.device.box.slice() },
});

const vaultRow = { vault_id: VAULT_ID, keys: { r: { id: R_ID }, w: { id: W_ID } } };

test('a copy encodes to one payload of a few hundred bytes, and decodes back to the same keys', async () => {
  const { copy } = await aCopy();
  const encoded = encodeDataCopy(cloned(copy));
  assert.equal(encoded[0], DATA_COPY_V);
  assert.ok(encoded.length > 500 && encoded.length < 700, `payload is ${encoded.length} bytes`);
  const back = decodeDataCopy(encoded);
  assert.equal(back.vaultId, copy.vaultId);
  assert.equal(back.r.id, copy.r.id);
  assert.equal(hex(back.r.key), hex(copy.r.key));
  assert.deepEqual(back.s.map(s => [s.id, s.madeAt, hex(s.key)]), copy.s.map(s => [s.id, s.madeAt, hex(s.key)]));
  assert.equal(hex(back.vkPub), hex(copy.vkPub));
  assert.equal(hex(back.device.sign), hex(copy.device.sign));
  assert.equal(hex(back.device.box), hex(copy.device.box));
});

test('encoding refuses a copy of the wrong shape, and one longer than a device copy holds', async () => {
  const { copy } = await aCopy();
  const bad: [string, DataCopy][] = [
    ['empty vault id', { ...cloned(copy), vaultId: '' }],
    ['R not 32 bytes', { ...cloned(copy), r: { id: R_ID, key: bytes(31, 1) } }],
    ['no S', { ...cloned(copy), s: [] }],
    ['S not 32 bytes', { ...cloned(copy), s: [{ id: id(0x40), madeAt: 1, key: bytes(16, 1) }] }],
    ['S time not a whole number', { ...cloned(copy), s: [{ id: id(0x40), madeAt: 1.5, key: bytes(32, 1) }] }],
    ['two S with one id', { ...cloned(copy), s: [{ id: id(0x40), madeAt: 1, key: bytes(32, 1) }, { id: id(0x40), madeAt: 2, key: bytes(32, 2) }] }],
    ['S with R\'s id', { ...cloned(copy), s: [{ id: R_ID, madeAt: 1, key: bytes(32, 1) }] }],
    ['VK not a 65-byte point', { ...cloned(copy), vkPub: bytes(64, 4) }],
    ['no device key', { ...cloned(copy), device: { sign: new Uint8Array(0), box: copy.device.box.slice() } }],
  ];
  for (const [what, c] of bad) assert.throws(() => encodeDataCopy(c), RangeError, what);
  const many = { ...cloned(copy), s: Array.from({ length: 70 }, (_, i) => ({ id: id(0x80 + i), madeAt: i, key: bytes(32, i) })) };
  assert.throws(() => encodeDataCopy(many), /4096/);
  assert.equal(MAX_DATA_BYTES, 4096);
});

test('a copy with real device keys holds as many S versions as fit in 4096 bytes, about 58, and refuses one more plainly', async () => {
  const { copy } = await aCopy(1);
  const sId = (i: number) => toBase64url(Uint8Array.from({ length: 16 }, (_, k) => (k === 0 ? i : 0x55)));
  const withS = (n: number): DataCopy => ({ ...cloned(copy), s: Array.from({ length: n }, (_, i) => ({ id: sId(i), madeAt: 1_767_600_000_000 + i, key: bytes(32, i) })) });
  // u8 version · vault id · R id · R · u8 n · VK point · two u16-prefixed PKCS #8 keys; then 63 bytes per S version
  const fixed = 1 + (1 + VAULT_ID.length) + (1 + R_ID.length) + 32 + 1 + 65 + 2 + copy.device.sign.length + 2 + copy.device.box.length;
  const perS = 1 + sId(0).length + 8 + 32;
  const fits = Math.floor((MAX_DATA_BYTES - fixed) / perS);
  assert.ok(fits >= 55 && fits < 255, `fits ${fits}`);
  assert.ok(encodeDataCopy(withS(fits)).length <= MAX_DATA_BYTES);
  assert.throws(() => encodeDataCopy(withS(fits + 1)), /at most 4096 bytes/);
});

test('decoding refuses anything but a whole payload of a known version: a changed version, a cut or an extra byte', async () => {
  const { copy } = await aCopy();
  const good = encodeDataCopy(cloned(copy));
  const cases: [string, Uint8Array][] = [
    ['version 3', Uint8Array.of(3, ...good.subarray(1))],
    ['version 2 without its token tail', Uint8Array.of(2, ...good.subarray(1))],
    ['version 0', Uint8Array.of(0, ...good.subarray(1))],
    ['cut short', good.slice(0, good.length - 1)],
    ['an extra byte', Uint8Array.of(...good, 0)],
    ['empty', new Uint8Array(0)],
    ['too long', new Uint8Array(MAX_DATA_BYTES + 1)],
  ];
  for (const [what, b] of cases) assert.throws(() => decodeDataCopy(b), isFailure(what === 'version 3' ? 'newer-app' : 'damaged'), what);
});

test('zeroing a copy fills every key byte with zeros', async () => {
  const { copy } = await aCopy();
  zeroDataCopy(copy);
  for (const b of [copy.r.key, ...copy.s.map(s => s.key), copy.device.sign, copy.device.box]) assert.ok(allZero(b));
});

test('opening a copy gives R, every S, the pinned VK and the device keys, none readable; the payload is zero-filled', async () => {
  const { copy, vk, made } = await aCopy();
  const payload = encodeDataCopy(cloned(copy));
  const keys = await openDataCopy(payload, vaultRow);
  assert.ok(allZero(payload), 'the payload is zero-filled');
  assert.equal(keys.wordsOff, true);
  assert.equal(keys.vaultId, VAULT_ID);
  assert.equal(keys.r.id, R_ID);
  // R opens what the full device's R sealed, and is no use for words
  const fullR = { id: R_ID, key: await importAesKey(copy.r.key.slice(), ['encrypt', 'decrypt']) };
  const fullW = { id: W_ID, key: await importAesKey(bytes(32, 9), ['encrypt', 'decrypt']) };
  const env: Envelope = await rowCipher({ r: fullR, w: fullW }).seal(OBS, utf8('CANARY-TEST'));
  assert.equal(new TextDecoder().decode(await rowCipher({ r: keys.r }).open(OBS, env)), 'CANARY-TEST');
  // every S version, each with its time; the copy picks no sealing version (R3-2)
  assert.deepEqual([...keys.s.keys()].sort(), copy.s.map(s => s.id).sort());
  assert.deepEqual(keys.versions, copy.s.map(s => ({ id: s.id, made_at: s.madeAt })));
  assert.equal('current' in keys, false);
  const iv = new Uint8Array(12);
  const sealed = await gcmSeal(await importAesKey(copy.s[0]!.key.slice(), ['encrypt']), iv, new Uint8Array(0), utf8('CANARY-TEST'));
  const opened = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, keys.s.get(copy.s[0]!.id)!, sealed));
  assert.equal(new TextDecoder().decode(opened), 'CANARY-TEST');
  // VK checks the vault's signatures
  const sig = await crypto.subtle.sign(SIG, vk.privateKey, utf8('CANARY-TEST'));
  assert.equal(await crypto.subtle.verify(SIG, keys.vkPub, sig, utf8('CANARY-TEST')), true);
  // the device keys are the ones made, and can't be read out
  const dsig = await crypto.subtle.sign(SIG, keys.device.sign.privateKey, utf8('CANARY-TEST'));
  assert.equal(await crypto.subtle.verify(SIG, made.keys.sign.publicKey, dsig, utf8('CANARY-TEST')), true);
  for (const k of [keys.r.key, ...keys.s.values(), keys.device.sign.privateKey, keys.device.box.privateKey]) {
    assert.equal(k.extractable, false);
    await assert.rejects(crypto.subtle.exportKey('raw', k).catch(() => crypto.subtle.exportKey('pkcs8', k)));
  }
});

test('the copy hands on each S version\'s time: with nobody removed the newest (latest time, then larger id) seals, whatever order the copy lists them in', async () => {
  const { copy } = await aCopy();
  const s = [
    { id: id(0x41), madeAt: 5, key: bytes(32, 1) },
    { id: id(0x49), madeAt: 7, key: bytes(32, 2) },
    { id: id(0x48), madeAt: 7, key: bytes(32, 3) },
  ];
  const keys = await openDataCopy(encodeDataCopy({ ...cloned(copy), s }), vaultRow);
  assert.equal(currentS(keys.versions, [], []), id(0x49));
});

test('a copy for another vault, or holding another R, opens nothing', async () => {
  const { copy } = await aCopy();
  await assert.rejects(openDataCopy(encodeDataCopy({ ...cloned(copy), vaultId: id(0x39) }), vaultRow), isFailure('other-vault'));
  await assert.rejects(openDataCopy(encodeDataCopy({ ...cloned(copy), r: { id: id(0x38), key: bytes(32, 1) } }), vaultRow), isFailure('other-vault'));
});

test('a damaged payload, a VK that is no P-256 point, or device keys whose halves differ open nothing, and are still zero-filled', async () => {
  const { copy } = await aCopy();
  const other = await makeDeviceKeys();
  const offCurve = Uint8Array.of(4, ...new Uint8Array(64).fill(7));
  for (const [what, c] of [
    ['VK off the curve', { ...cloned(copy), vkPub: offCurve }],
    ['device keys of two devices', { ...cloned(copy), device: { sign: copy.device.sign.slice(), box: other.pkcs8.box.slice().fill(1, 40, 60) } }],
  ] as const) {
    const payload = encodeDataCopy(c);
    await assert.rejects(openDataCopy(payload, vaultRow), isFailure('damaged'), what);
    assert.ok(allZero(payload), what);
  }
  const cut = encodeDataCopy(cloned(copy)).slice(0, 100);
  await assert.rejects(openDataCopy(cut, vaultRow), isFailure('damaged'));
  assert.ok(allZero(cut));
});
