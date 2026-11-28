import { CipherError } from './cipher.ts';
import { utf8Bytes } from './encoding.ts';
import { sameBytes } from './gcm.ts';
import { PURPOSES } from './purposes.ts';

// A device's own two key pairs, as they come back at unlock: each private half imported from its
// PKCS #8 bytes so it can't be read out, its public half taken from those same bytes, and the two
// checked against each other. The bytes are zero-filled whatever happens. It sits in vault/ because
// a words-off device's unlock opens them straight out of its own device copy (design §3.3, §3.4),
// so no private key byte ever leaves the lock; sync/keys/deviceKeys.ts makes and seals them.

export interface DeviceKeys {
  /** ECDSA P-256: signs this device's manifests */
  readonly sign: CryptoKeyPair;
  /** ECDH P-256: what other devices seal boxes to */
  readonly box: CryptoKeyPair;
}

/** The two private halves as PKCS #8 bytes, each carrying its public half. */
export interface DeviceKeyBytes {
  readonly sign: Uint8Array;
  readonly box: Uint8Array;
}

export const SIGN_ALG = Object.freeze({ name: 'ECDSA', namedCurve: 'P-256' } as const);
export const BOX_ALG = Object.freeze({ name: 'ECDH', namedCurve: 'P-256' } as const);
const SIG = Object.freeze({ name: 'ECDSA', hash: 'SHA-256' } as const);
const PROBE = utf8Bytes(PURPOSES.devkeysProbe);
/** A P-256 PKCS #8 from WebCrypto ends with its public half: [1] { BIT STRING { 0x00, 0x04 ‖ x ‖ y } }. */
const PUBLIC_TAIL = Uint8Array.of(0xa1, 0x44, 0x03, 0x42, 0x00);
const POINT_BYTES = 65;

const damaged = () => new CipherError('damaged');

/** The uncompressed public point inside a PKCS #8, or undefined if it carries none. */
function publicPoint(pkcs8: Uint8Array): Uint8Array<ArrayBuffer> | undefined {
  const at = pkcs8.length - POINT_BYTES - PUBLIC_TAIL.length;
  if (at < 0 || !sameBytes(pkcs8.subarray(at, at + PUBLIC_TAIL.length), PUBLIC_TAIL) || pkcs8[at + PUBLIC_TAIL.length] !== 0x04) return undefined;
  return pkcs8.slice(pkcs8.length - POINT_BYTES);
}

/** One private half and its public half; the private half can't be read out, the public half can. */
async function importPair(pkcs8: Uint8Array, alg: EcKeyImportParams, uses: readonly KeyUsage[]): Promise<CryptoKeyPair> {
  const point = publicPoint(pkcs8);
  if (!point) throw damaged();
  const bytes = new Uint8Array(pkcs8);
  try {
    const privateKey = await crypto.subtle.importKey('pkcs8', bytes, alg, false, [...uses]);
    const publicKey = await crypto.subtle.importKey('raw', point, alg, true, alg.name === 'ECDSA' ? ['verify'] : []);
    return { privateKey, publicKey };
  } catch {
    throw damaged();
  } finally {
    bytes.fill(0);
  }
}

/**
 * Whether each private half answers to its own public half: one signature, one key agreement each
 * way. Some WebCrypto builds already refuse a PKCS #8 whose public half isn't its own; this check
 * doesn't rely on it.
 */
export async function deviceKeysHold(keys: DeviceKeys): Promise<boolean> {
  const sig = await crypto.subtle.sign(SIG, keys.sign.privateKey, PROBE);
  if (!(await crypto.subtle.verify(SIG, keys.sign.publicKey, sig, PROBE))) return false;
  const other = await crypto.subtle.generateKey(BOX_ALG, false, ['deriveBits']);
  const mine = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: other.publicKey }, keys.box.privateKey, 256));
  const theirs = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: keys.box.publicKey }, other.privateKey, 256));
  const same = sameBytes(mine, theirs);
  mine.fill(0);
  theirs.fill(0);
  return same;
}

/**
 * The device keys from their PKCS #8 bytes, which are zero-filled whatever happens. Each private
 * half is imported so it can't be read out and checked against the public half its bytes carry.
 * Rejects with CipherError('damaged') for bytes that aren't a P-256 key with its public half, or
 * whose halves don't belong together.
 */
export async function importDeviceKeys(pkcs8: DeviceKeyBytes): Promise<DeviceKeys> {
  try {
    const keys: DeviceKeys = {
      sign: await importPair(pkcs8.sign, SIGN_ALG, ['sign']),
      box: await importPair(pkcs8.box, BOX_ALG, ['deriveKey', 'deriveBits']),
    };
    if (!(await deviceKeysHold(keys))) throw damaged();
    return keys;
  } finally {
    pkcs8.sign.fill(0);
    pkcs8.box.fill(0);
  }
}
