import { devkeysAad } from '../../vault/aad.ts';
import { CipherError, type Envelope } from '../../vault/cipher.ts';
import { BOX_ALG, SIGN_ALG, deviceKeysHold, importDeviceKeys, type DeviceKeyBytes, type DeviceKeys } from '../../vault/ecKeys.ts';
import { fromBase64url, toBase64url, utf8Bytes } from '../../vault/encoding.ts';
import { gcmOpen, gcmSeal, IV_BYTES } from '../../vault/gcm.ts';
import { ENVELOPE_V } from '../../vault/keys.ts';
import { systemRandom } from '../../vault/random.ts';
import { PURPOSES } from '../../vault/purposes.ts';

// A device's own two key pairs: one to sign what it puts into Drive (ECDSA P-256), one that other
// devices seal boxes to (ECDH P-256). They are made once, extractable, and exported as PKCS #8
// bytes. Those bytes are never kept as they are: a full device seals them under a key derived from
// the master key M (HKDF, info dc/devkeys/v1), and a words-off device keeps them inside its own
// device copy. At unlock they are imported back as keys whose private halves can't be read out,
// each checked against its own public half, and the bytes are zero-filled, as M's are (that import
// lives in vault/ecKeys.ts, so a words-off device's unlock can use it; it is re-exported here).

export { deviceKeysHold, importDeviceKeys, type DeviceKeyBytes, type DeviceKeys };

/** The two public halves as JWK, exactly `{ kty, crv, x, y }`: what a certificate carries. */
export interface DevicePublicJwks {
  readonly sign: JsonWebKey;
  readonly box: JsonWebKey;
}

export const DEVKEYS_INFO = PURPOSES.devkeys;
/** The `k` of a sealed device-keys envelope: the key that seals it is named by its HKDF info, not stored. */
export const DEVKEYS_K = 'devkeys';

const MAX_PART = 0xffff;
const damaged = () => new CipherError('damaged');

/**
 * A new device's two key pairs, made once. The keys returned can't be read out; the PKCS #8 bytes
 * are for sealing at rest (sealDeviceKeys, or a words-off device's own copy), which zero-fills them.
 */
export async function makeDeviceKeys(): Promise<{ readonly keys: DeviceKeys; readonly pkcs8: { readonly sign: Uint8Array; readonly box: Uint8Array } }> {
  const sign = await crypto.subtle.generateKey(SIGN_ALG, true, ['sign', 'verify']);
  const box = await crypto.subtle.generateKey(BOX_ALG, true, ['deriveKey', 'deriveBits']);
  const pkcs8 = {
    sign: new Uint8Array(await crypto.subtle.exportKey('pkcs8', sign.privateKey)),
    box: new Uint8Array(await crypto.subtle.exportKey('pkcs8', box.privateKey)),
  };
  const keys = await importDeviceKeys({ sign: pkcs8.sign.slice(), box: pkcs8.box.slice() });
  return { keys, pkcs8 };
}

/** The public halves as a certificate carries them. */
export async function devicePublicJwks(keys: DeviceKeys): Promise<DevicePublicJwks> {
  const only = async (key: CryptoKey): Promise<JsonWebKey> => {
    const { kty, crv, x, y } = await crypto.subtle.exportKey('jwk', key);
    return { kty, crv, x, y };
  };
  return { sign: await only(keys.sign.publicKey), box: await only(keys.box.publicKey) };
}

/** The key that seals device keys at rest: HKDF-SHA256 over M (its HKDF import), empty salt, info dc/devkeys/v1. */
function sealingKey(base: CryptoKey, uses: readonly KeyUsage[]): Promise<CryptoKey> {
  if (base.algorithm.name !== 'HKDF') throw new TypeError('device keys are sealed under the master key\'s HKDF import');
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: utf8Bytes(DEVKEYS_INFO) },
    base, { name: 'AES-GCM', length: 256 }, false, [...uses]);
}

/** The two PKCS #8 blobs as one plain text: each behind a 2-byte big-endian length. */
function joinParts(pkcs8: DeviceKeyBytes): Uint8Array<ArrayBuffer> {
  const parts = [pkcs8.sign, pkcs8.box];
  if (parts.some(p => p.length === 0 || p.length > MAX_PART)) throw new RangeError('a device key is empty or too long');
  const out = new Uint8Array(parts.reduce((n, p) => n + 2 + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out[at] = p.length >> 8;
    out[at + 1] = p.length & 0xff;
    out.set(p, at + 2);
    at += 2 + p.length;
  }
  return out;
}

function splitParts(plain: Uint8Array): DeviceKeyBytes {
  const parts: Uint8Array[] = [];
  let at = 0;
  while (at + 2 <= plain.length && parts.length < 2) {
    const len = ((plain[at] ?? 0) << 8) | (plain[at + 1] ?? 0);
    if (len === 0 || at + 2 + len > plain.length) break;
    parts.push(plain.slice(at + 2, at + 2 + len));
    at += 2 + len;
  }
  const [sign, box] = parts;
  if (at !== plain.length || !sign || !box) {
    for (const p of parts) p.fill(0);
    throw damaged();
  }
  return { sign, box };
}

/**
 * Seals the device keys' PKCS #8 bytes under the key derived from M, given as M's HKDF import
 * (`importMaster(raw).base`). The bytes are zero-filled whatever happens. A full device keeps the
 * envelope in its device row `sync_devkeys`.
 */
export async function sealDeviceKeys(pkcs8: { sign: Uint8Array; box: Uint8Array }, master: CryptoKey): Promise<Envelope> {
  let plain: Uint8Array<ArrayBuffer> | undefined;
  try {
    const key = await sealingKey(master, ['encrypt']);
    plain = joinParts(pkcs8);
    const iv = systemRandom(IV_BYTES);
    const ct = await gcmSeal(key, iv, devkeysAad(ENVELOPE_V, DEVKEYS_K), plain);
    return { v: ENVELOPE_V, k: DEVKEYS_K, iv: toBase64url(iv), ct: toBase64url(ct) };
  } finally {
    plain?.fill(0);
    pkcs8.sign.fill(0);
    pkcs8.box.fill(0);
  }
}

/**
 * Opens sealed device keys under M's HKDF import. Rejects with CipherError('newer-app') for an
 * envelope this app can't read, and CipherError('damaged') for anything else: another master key,
 * a changed byte, or keys whose halves don't belong together.
 */
export async function openDeviceKeys(env: Envelope, master: CryptoKey): Promise<DeviceKeys> {
  if (typeof env.v !== 'number' || !Number.isInteger(env.v) || env.v < ENVELOPE_V) throw damaged();
  if (env.v > ENVELOPE_V) throw new CipherError('newer-app');
  if (env.k !== DEVKEYS_K) throw damaged();
  const key = await sealingKey(master, ['decrypt']);
  let iv: Uint8Array<ArrayBuffer>, ct: Uint8Array<ArrayBuffer>;
  try {
    iv = fromBase64url(env.iv);
    ct = fromBase64url(env.ct);
  } catch {
    throw damaged();
  }
  const plain = await gcmOpen(key, iv, devkeysAad(env.v, env.k), ct);
  if (!plain) throw damaged();
  try {
    return await importDeviceKeys(splitParts(plain));
  } finally {
    plain.fill(0);
  }
}
