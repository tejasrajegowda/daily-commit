import { test } from 'node:test';
import assert from 'node:assert/strict';
import { aad } from '../../src/vault/aad.ts';
import { CipherError, type Envelope } from '../../src/vault/cipher.ts';
import { fromBase64url } from '../../src/vault/encoding.ts';
import { gcmOpen } from '../../src/vault/gcm.ts';
import { importMaster } from '../../src/vault/keys.ts';
import { PURPOSES } from '../../src/vault/purposes.ts';
import { openRefreshToken, REFRESH_INFO, REFRESH_K, sealRefreshToken } from '../../src/sync/keys/refreshToken.ts';
import { flipByte } from '../vault/helpers.ts';

// The PC's sign-in refresh token at rest on a full device (design §9.3): sealed under a key derived from the master key
// M (HKDF, info dc/refresh/v1), bound to the purpose it was granted for. Only invented tokens here.

const TOKEN = 'CANARY-refresh-1//0abcDEF-ghi_jkl';

const masterBase = async (fill = 0): Promise<CryptoKey> =>
  (await importMaster(Uint8Array.from({ length: 32 }, (_, i) => (i + fill) & 0xff))).base;
const isFailure = (failure: string) => (e: unknown) => e instanceof CipherError && e.failure === failure;

test('a sealed token opens under the same master key and purpose, and holds no readable token', async () => {
  const base = await masterBase();
  const env = await sealRefreshToken(TOKEN, 'drive', base);
  assert.equal(env.k, REFRESH_K);
  assert.equal(env.v, 1);
  assert.equal(JSON.stringify(env).includes('CANARY'), false);
  assert.equal(await openRefreshToken(env, 'drive', base), TOKEN);
});

test('the key is HKDF(M, dc/refresh/v1) and the AAD names the purpose (A9: the string comes from the list)', async () => {
  assert.equal(REFRESH_INFO, PURPOSES.refresh);
  const base = await masterBase();
  const env = await sealRefreshToken(TOKEN, 'drive', base);
  const key = await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: new TextEncoder().encode('dc/refresh/v1') },
    base, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
  const plain = await gcmOpen(key, fromBase64url(env.iv), aad(['refresh', '1', 'refresh', 'drive']), fromBase64url(env.ct));
  assert.equal(new TextDecoder().decode(plain), TOKEN);
});

test('another master key, another purpose or a changed byte never opens: damaged', async () => {
  const base = await masterBase();
  const env = await sealRefreshToken(TOKEN, 'drive', base);
  await assert.rejects(openRefreshToken(env, 'drive', await masterBase(1)), isFailure('damaged'));
  await assert.rejects(openRefreshToken(env, 'calendar', base), isFailure('damaged'));
  await assert.rejects(openRefreshToken({ ...env, ct: flipByte(env.ct, 3) }, 'drive', base), isFailure('damaged'));
  await assert.rejects(openRefreshToken({ ...env, k: 'devkeys' }, 'drive', base), isFailure('damaged'));
  await assert.rejects(openRefreshToken({ ...env, iv: '%%' }, 'drive', base), isFailure('damaged'));
});

test('a later envelope version is newer-app, an earlier one damaged', async () => {
  const base = await masterBase();
  const env: Envelope = await sealRefreshToken(TOKEN, 'drive', base);
  await assert.rejects(openRefreshToken({ ...env, v: 2 }, 'drive', base), isFailure('newer-app'));
  await assert.rejects(openRefreshToken({ ...env, v: 0 }, 'drive', base), isFailure('damaged'));
});

test('an empty or overlong token, or an unknown purpose, is refused before sealing', async () => {
  const base = await masterBase();
  await assert.rejects(sealRefreshToken('', 'drive', base), RangeError);
  await assert.rejects(sealRefreshToken('x'.repeat(4097), 'drive', base), RangeError);
  await assert.rejects(sealRefreshToken(TOKEN, 'Drive!', base), RangeError);
});

test('two seals of one token differ (a fresh nonce each time)', async () => {
  const base = await masterBase();
  const a = await sealRefreshToken(TOKEN, 'drive', base);
  const b = await sealRefreshToken(TOKEN, 'drive', base);
  assert.notEqual(a.iv, b.iv);
  assert.notEqual(a.ct, b.ct);
});
