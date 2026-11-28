import { sortedJson } from '../../vault/aad.ts';
import { fromBase64url, utf8Bytes } from '../../vault/encoding.ts';
import { PURPOSES } from '../../vault/purposes.ts';

// Device certificates. A certificate says which keys belong to which device of which vault, and
// whether that device holds the words. It is signed with the vault signing key VK and nothing else:
// no chains, so trust never depends on which device approved. Only a full device holds VK's private
// half; every device holds its public half and checks with it. A device's own key, another vault's
// VK, or a certificate naming another vault is refused. For one device the highest serial wins (a
// re-join gets a higher one).

export interface Certificate {
  /** the device id */
  readonly device: string;
  /** the device's name id in Drive file names */
  readonly nameId: string;
  /** ECDSA P-256, exactly `{ kty, crv, x, y }` */
  readonly signPub: JsonWebKey;
  /** ECDH P-256, exactly `{ kty, crv, x, y }` */
  readonly boxPub: JsonWebKey;
  readonly wordsOn: boolean;
  readonly vaultId: string;
  /** 1 and up; a higher one replaces a lower one for the same device */
  readonly serial: number;
}

/** A signed body as it travels: the exact bytes signed, and the signature over them. */
export interface SignedBlob {
  /** the certificate as sorted JSON, UTF-8 */
  readonly body: Uint8Array;
  /** ECDSA P-256 / SHA-256, 64 bytes (r ‖ s) */
  readonly sig: Uint8Array;
}

export type CertRefusal = { readonly refused: 'signature' | 'vault' | 'shape' };

/** What VK signs for a certificate is this context, length-prefixed, then the body: VK's other signatures can't pass as one. */
export const CERT_CONTEXT = PURPOSES.cert;

const SIG = Object.freeze({ name: 'ECDSA', hash: 'SHA-256' } as const);
const SIG_BYTES = 64;
const CERT_FIELDS = ['boxPub', 'device', 'nameId', 'serial', 'signPub', 'vaultId', 'wordsOn'] as const;
const JWK_FIELDS = ['crv', 'kty', 'x', 'y'] as const;

/** The exact bytes VK signs for a certificate body: a 2-byte big-endian length, the context, then the body. */
export function certSignedBytes(body: Uint8Array): Uint8Array<ArrayBuffer> {
  const context = utf8Bytes(CERT_CONTEXT);
  const out = new Uint8Array(2 + context.length + body.length);
  out[0] = context.length >> 8;
  out[1] = context.length & 0xff;
  out.set(context, 2);
  out.set(body, 2 + context.length);
  return out;
}

const exactKeys = (value: object, keys: readonly string[]): boolean => {
  const own = Object.keys(value).sort();
  return own.length === keys.length && own.every((k, i) => k === keys[i]);
};

const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value !== '';

/** A public P-256 key with nothing else in it: x and y each 32 bytes of base64url. */
export function plainP256(value: unknown): value is JsonWebKey {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || !exactKeys(value, JWK_FIELDS)) return false;
  const { kty, crv, x, y } = value as Record<string, unknown>;
  if (kty !== 'EC' || crv !== 'P-256' || typeof x !== 'string' || typeof y !== 'string') return false;
  try {
    return fromBase64url(x).length === 32 && fromBase64url(y).length === 32;
  } catch {
    return false;
  }
}

/** Whether a value is exactly a certificate: these fields and no others, each of its kind. */
function isCertificate(value: unknown): value is Certificate {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || !exactKeys(value, CERT_FIELDS)) return false;
  const c = value as Record<string, unknown>;
  return nonEmpty(c.device) && nonEmpty(c.nameId) && nonEmpty(c.vaultId) && typeof c.wordsOn === 'boolean'
    && typeof c.serial === 'number' && Number.isSafeInteger(c.serial) && c.serial >= 1
    && plainP256(c.signPub) && plainP256(c.boxPub);
}

/** Whether both public keys are points on the curve: WebCrypto imports them. */
async function keysImport(cert: Certificate): Promise<boolean> {
  try {
    await crypto.subtle.importKey('jwk', cert.signPub, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['verify']);
    await crypto.subtle.importKey('jwk', cert.boxPub, { name: 'ECDH', namedCurve: 'P-256' }, true, []);
    return true;
  } catch {
    return false;
  }
}

/** Only the certificate's own fields, so nothing extra is ever signed. */
const pick = (c: Certificate): Certificate => ({
  device: c.device, nameId: c.nameId, wordsOn: c.wordsOn, vaultId: c.vaultId, serial: c.serial,
  signPub: { kty: c.signPub.kty, crv: c.signPub.crv, x: c.signPub.x, y: c.signPub.y },
  boxPub: { kty: c.boxPub.kty, crv: c.boxPub.crv, x: c.boxPub.x, y: c.boxPub.y },
});

/**
 * Signs a certificate with VK's private half. Rejects a certificate that isn't exactly the shape,
 * with keys that are real P-256 points, and a key that can't sign.
 */
export async function signCert(cert: Certificate, vkPriv: CryptoKey): Promise<SignedBlob> {
  if (!isCertificate(cert) || !(await keysImport(cert))) throw new TypeError('not a device certificate');
  const body = utf8Bytes(sortedJson(pick(cert)));
  const sig = new Uint8Array(await crypto.subtle.sign(SIG, vkPriv, certSignedBytes(body)));
  return { body, sig };
}

/**
 * Checks a signed certificate against VK's public half and this vault's id. The signature is
 * checked before the body is read. Refused as 'signature' if VK didn't sign exactly these bytes as
 * a certificate, 'shape' if the body isn't exactly a certificate in sorted JSON, and 'vault' if it
 * names another vault.
 */
export async function verifyCert(blob: SignedBlob, vkPub: CryptoKey, vaultId: string): Promise<Certificate | CertRefusal> {
  if (!(blob.body instanceof Uint8Array) || !(blob.sig instanceof Uint8Array) || blob.sig.length !== SIG_BYTES) return { refused: 'signature' };
  let good = false;
  try {
    good = await crypto.subtle.verify(SIG, vkPub, new Uint8Array(blob.sig), certSignedBytes(blob.body));
  } catch {
    good = false;
  }
  if (!good) return { refused: 'signature' };
  let parsed: unknown;
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(blob.body);
    parsed = JSON.parse(text);
  } catch {
    return { refused: 'shape' };
  }
  if (!isCertificate(parsed) || sortedJson(parsed) !== text || !(await keysImport(parsed))) return { refused: 'shape' };
  if (parsed.vaultId !== vaultId) return { refused: 'vault' };
  return parsed;
}

/**
 * Whether `c` beats `held` for the same device: the higher serial; at the same serial, words off over
 * words on (the lesser authority, so a tie can never grant words), then the larger sorted JSON.
 */
function beats(c: Certificate, held: Certificate): boolean {
  if (c.serial !== held.serial) return c.serial > held.serial;
  if (c.wordsOn !== held.wordsOn) return !c.wordsOn;
  return sortedJson(c) > sortedJson(held);
}

/**
 * The certificate each device is known by: its highest serial. Two different certificates with the
 * same serial for one device (both signed with VK, e.g. two approvers re-certifying it while apart)
 * are settled the same way on every device, whatever order they arrived in: words off first, then
 * the larger sorted JSON. Such a tie is still a fault to report: see certDisputes.
 */
export function currentCerts(certs: readonly Certificate[]): ReadonlyMap<string, Certificate> {
  const out = new Map<string, Certificate>();
  for (const c of certs) {
    const held = out.get(c.device);
    if (!held || beats(c, held)) out.set(c.device, c);
  }
  return out;
}

/**
 * The devices whose current serial is held by two different certificates: two approvals of one device
 * that disagree. The pick above keeps every device agreeing; the sync status reports each such device
 * once, so the user can re-join it.
 */
export function certDisputes(certs: readonly Certificate[]): ReadonlySet<string> {
  const current = currentCerts(certs);
  const out = new Set<string>();
  for (const c of certs) {
    const top = current.get(c.device);
    if (top && c.serial === top.serial && sortedJson(c) !== sortedJson(top)) out.add(c.device);
  }
  return out;
}
