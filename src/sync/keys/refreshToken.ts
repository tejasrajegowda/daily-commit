import { refreshAad } from '../../vault/aad.ts';
import { CipherError, type Envelope } from '../../vault/cipher.ts';
import { fromBase64url, toBase64url, utf8Bytes } from '../../vault/encoding.ts';
import { gcmOpen, gcmSeal, IV_BYTES } from '../../vault/gcm.ts';
import { ENVELOPE_V } from '../../vault/keys.ts';
import { PURPOSES } from '../../vault/purposes.ts';
import { systemRandom } from '../../vault/random.ts';

// The sign-in refresh token of a device that holds its own (the PC, design §9.3), at rest on a full device: sealed
// under a key derived from the master key M (HKDF-SHA256, empty salt, info dc/refresh/v1) and bound to the purpose
// the grant was for (drive now, calendar later), so a token kept for one purpose never opens as another's. The
// device keeps the envelopes in its device row `sync_refresh`, keyed by purpose. The token's bytes are zero-filled
// after sealing and after opening; the string the caller holds is the caller's.

export const REFRESH_INFO = PURPOSES.refresh;
/** The `k` of a sealed refresh-token envelope: the key that seals it is named by its HKDF info, not stored. */
export const REFRESH_K = 'refresh';
/** A purpose is a short lowercase word, as the Rust side keys its tokens. */
export const PURPOSE_ID = /^[a-z]{1,32}$/;
const MAX_TOKEN_BYTES = 4096;

const damaged = () => new CipherError('damaged');

function sealingKey(base: CryptoKey, uses: readonly KeyUsage[]): Promise<CryptoKey> {
  if (base.algorithm.name !== 'HKDF') throw new TypeError('a refresh token is sealed under the master key\'s HKDF import');
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: utf8Bytes(REFRESH_INFO) },
    base, { name: 'AES-GCM', length: 256 }, false, [...uses]);
}

/** Seals `token` for `purpose` under M's HKDF import (`importMaster(raw).base`). RangeError for an empty or overlong token or a bad purpose. */
export async function sealRefreshToken(token: string, purpose: string, master: CryptoKey): Promise<Envelope> {
  if (!PURPOSE_ID.test(purpose)) throw new RangeError('a purpose is a short lowercase word');
  const plain = utf8Bytes(token);
  try {
    if (plain.length === 0 || plain.length > MAX_TOKEN_BYTES) throw new RangeError('a refresh token is 1 to 4096 bytes');
    const key = await sealingKey(master, ['encrypt']);
    const iv = systemRandom(IV_BYTES);
    const ct = await gcmSeal(key, iv, refreshAad(ENVELOPE_V, REFRESH_K, purpose), plain);
    return { v: ENVELOPE_V, k: REFRESH_K, iv: toBase64url(iv), ct: toBase64url(ct) };
  } finally {
    plain.fill(0);
  }
}

/**
 * Opens a sealed token for `purpose` under M's HKDF import. CipherError('newer-app') for an envelope this app can't
 * read; CipherError('damaged') for anything else: another master key, another purpose, a changed byte.
 */
export async function openRefreshToken(env: Envelope, purpose: string, master: CryptoKey): Promise<string> {
  if (typeof env.v !== 'number' || !Number.isInteger(env.v) || env.v < ENVELOPE_V) throw damaged();
  if (env.v > ENVELOPE_V) throw new CipherError('newer-app');
  if (env.k !== REFRESH_K || !PURPOSE_ID.test(purpose)) throw damaged();
  const key = await sealingKey(master, ['decrypt']);
  let iv: Uint8Array<ArrayBuffer>, ct: Uint8Array<ArrayBuffer>;
  try {
    iv = fromBase64url(env.iv);
    ct = fromBase64url(env.ct);
  } catch {
    throw damaged();
  }
  const plain = await gcmOpen(key, iv, refreshAad(env.v, env.k, purpose), ct);
  if (!plain) throw damaged();
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(plain);
  } catch {
    throw damaged();
  } finally {
    plain.fill(0);
  }
}
