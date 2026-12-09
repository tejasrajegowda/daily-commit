import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CipherError } from '../../src/vault/cipher.ts';
import { DATA_COPY_V, DATA_COPY_V_TOKENS, decodeDataCopy, encodeDataCopy, openDataCopy, zeroDataCopy, type DataCopy } from '../../src/vault/dataCopy.ts';
import { toBase64url, utf8Bytes } from '../../src/vault/encoding.ts';
import { makeDeviceKeys } from '../../src/sync/keys/deviceKeys.ts';

// A words-off PC's copy also holds its sign-in refresh token (design §9.3: a device without the master key has nothing
// else to seal it under), as a tail after the version-1 parts, by purpose. A copy without a token is written exactly as
// before (version 1), so a phone's copy never changes. Invented keys and tokens only.

const bytes = (n: number, fill: number) => Uint8Array.from({ length: n }, (_, i) => (fill + i * 13) & 0xff);
const id = (fill: number) => toBase64url(new Uint8Array(16).fill(fill));
const VAULT_ID = id(0x31), R_ID = id(0x32);
const TOKEN = 'CANARY-refresh-1//0abc';
const isFailure = (failure: string) => (e: unknown) => e instanceof CipherError && e.failure === failure;
const allZero = (b: Uint8Array) => b.length > 0 && b.every(x => x === 0);
const vaultRow = { vault_id: VAULT_ID, keys: { r: { id: R_ID } } };

async function aCopy(refresh?: DataCopy['refresh']): Promise<DataCopy> {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const made = await makeDeviceKeys();
  return {
    vaultId: VAULT_ID,
    r: { id: R_ID, key: bytes(32, 1) },
    s: [{ id: id(0x40), madeAt: 1_767_600_000_000, key: bytes(32, 50) }],
    vkPub: new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)),
    device: { sign: made.pkcs8.sign, box: made.pkcs8.box },
    ...(refresh !== undefined ? { refresh } : {}),
  };
}
const drive = (token = TOKEN) => [{ purpose: 'drive', token: utf8Bytes(token) }];

test('a copy with a token is written as version 2 and reads back with it; without one, version 1 exactly as before', async () => {
  const plain = await aCopy();
  const v1 = encodeDataCopy(plain);
  assert.equal(v1[0], DATA_COPY_V);
  assert.equal(DATA_COPY_V_TOKENS, 2);
  const withToken = { ...plain, refresh: drive() };
  const v2 = encodeDataCopy(withToken);
  assert.equal(v2[0], DATA_COPY_V_TOKENS);
  assert.deepEqual(v2.slice(1, v1.length), v1.slice(1), 'the version-1 parts unchanged, the tail after them');
  const back = decodeDataCopy(v2);
  assert.equal(back.refresh?.length, 1);
  assert.equal(back.refresh?.[0]?.purpose, 'drive');
  assert.equal(new TextDecoder().decode(back.refresh?.[0]?.token), TOKEN);
  assert.equal(decodeDataCopy(v1).refresh, undefined);
});

test('opening a version-2 copy gives the tokens by purpose and zero-fills every byte', async () => {
  const copy = await aCopy(drive());
  const payload = encodeDataCopy(copy);
  const keys = await openDataCopy(payload, vaultRow);
  assert.equal(keys.refresh?.get('drive'), TOKEN);
  assert.ok(allZero(payload));
  const decoded = decodeDataCopy(encodeDataCopy(copy));
  zeroDataCopy(decoded);
  assert.ok(allZero(decoded.refresh![0]!.token), 'zeroDataCopy fills the token too');
  const v1 = await openDataCopy(encodeDataCopy(await aCopy()), vaultRow);
  assert.equal(v1.refresh, undefined);
});

test('a token tail of the wrong shape is refused when written and damaged when read', async () => {
  const base = await aCopy();
  assert.throws(() => encodeDataCopy({ ...base, refresh: drive('') }), RangeError);
  assert.throws(() => encodeDataCopy({ ...base, refresh: [{ purpose: 'Drive!', token: utf8Bytes(TOKEN) }] }), RangeError);
  assert.throws(() => encodeDataCopy({ ...base, refresh: [...drive(), ...drive()] }), RangeError);
  assert.throws(() => encodeDataCopy({ ...base, refresh: [] }), RangeError);
  const v2 = encodeDataCopy({ ...base, refresh: drive() });
  const v1 = encodeDataCopy(base);
  // a version-1 payload carrying a tail, and a version-2 payload without one
  assert.throws(() => decodeDataCopy(Uint8Array.of(...v2.slice(0, 1).fill(DATA_COPY_V), ...v2.slice(1))), isFailure('damaged'));
  assert.throws(() => decodeDataCopy(Uint8Array.of(DATA_COPY_V_TOKENS, ...v1.slice(1))), isFailure('damaged'));
  assert.throws(() => decodeDataCopy(v2.slice(0, -1)), isFailure('damaged'));
  assert.throws(() => decodeDataCopy(Uint8Array.of(DATA_COPY_V_TOKENS + 1, ...v2.slice(1))), isFailure('newer-app'));
});
