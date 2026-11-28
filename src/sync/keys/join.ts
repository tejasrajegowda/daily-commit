import { sortedJson } from '../../vault/aad.ts';
import { CipherError } from '../../vault/cipher.ts';
import { fromBase64url, toBase64url, utf8Bytes } from '../../vault/encoding.ts';
import { gcmOpen, gcmSeal, IV_BYTES, KEY_BYTES, sameBytes, TAG_BYTES } from '../../vault/gcm.ts';
import { systemRandom, type Random } from '../../vault/random.ts';
import type { StoredVault } from '../../vault/stored.ts';
import { plainP256, type SignedBlob } from './cert.ts';
import { PURPOSES } from '../../vault/purposes.ts';

// The crypto of joining a new device by approval from one already in use (design §3.4), in the
// order "commit, then reveal":
//   1. the new device posts only a commitment C to its one-time key PN, its nonce, its name id, its
//      two public keys and its device id;
//   2. the approver posts its own one-time key PE and nonce;
//   3. the new device reveals, its device id sealed under the join key, never plain;
//   4. both show the same code, the first 40 bits of SHA-256 over the transcript of everything both
//      saw (C, PN, PE, both nonces, both name ids, the vault tag, the new device's two public keys);
//   5. the approver seals the answer under the join key, ECDH(PE, PN) through HKDF, salted with that
//      same transcript's digest: a key that matches only the code that was shown.
// Because the new device commits before it sees PE, and the approver picks PE before it sees PN,
// someone carrying the messages can't search for keys that give the same code: each try is one
// blind 2^-40 guess. Every field is length-prefixed, and each kind of hash or seal carries its own
// context, so no value made for one purpose can pass as another. The messages themselves, the
// order of the steps and the "they match" taps are Task 2.5's (joinFlow.ts); this is the crypto only.

/** The HKDF info of the join key. */
export const JOIN_INFO = PURPOSES.join;
/** The first field of the code's transcript. */
export const CODE_CONTEXT = PURPOSES.joinCode;
/** The first field of the commitment. */
export const COMMIT_CONTEXT = PURPOSES.joinCommit;
/** The AAD of a sealed device id. */
export const ID_CONTEXT = PURPOSES.joinId;
/** The AAD of a sealed answer. */
export const ANSWER_CONTEXT = PURPOSES.joinAnswer;
/** Crockford's base32: no I, L, O or U, so the code can't be misread. */
export const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

const JOIN_ALG = Object.freeze({ name: 'ECDH', namedCurve: 'P-256' } as const);
const POINT_BYTES = 65;
const NONCE_BYTES = 32;
const DIGEST_BYTES = 32;
const CODE_BYTES = 5;
const MAX_FIELD = 0xffff;

/** What the new device reveals in step 3. */
export interface Reveal {
  /** its one-time ECDH P-256 public key, raw (uncompressed, 65 bytes) */
  readonly pn: Uint8Array;
  /** 32 random bytes */
  readonly nonce: Uint8Array;
  /** its name id in Drive file names */
  readonly nameId: string;
  /** its signing public key (ECDSA P-256), exactly `{ kty, crv, x, y }` */
  readonly signPub: JsonWebKey;
  /** its box public key (ECDH P-256), exactly `{ kty, crv, x, y }` */
  readonly boxPub: JsonWebKey;
  /** its device id, sealed under the join key (sealDeviceId) */
  readonly sealedId: Uint8Array;
}

/** Everything the code covers: what both devices hold once the new device has revealed. */
export interface CodeInput {
  /** the commitment of step 1 */
  readonly c: Uint8Array;
  /** the new device's one-time public key, raw */
  readonly pn: Uint8Array;
  /** the approver's one-time public key, raw */
  readonly pe: Uint8Array;
  /** the new device's nonce */
  readonly nN: Uint8Array;
  /** the approver's nonce */
  readonly nE: Uint8Array;
  readonly joinerName: string;
  readonly approverName: string;
  /** the tag of the vault the request was posted under: the new device can't know the vault id yet */
  readonly vaultTag: string;
  /** the new device's signing public key */
  readonly signPub: JsonWebKey;
  /** the new device's box public key */
  readonly boxPub: JsonWebKey;
}

/** The answer, sealed under the join key. Raw keys are base64url. */
export interface JoinAnswer {
  readonly vaultId: string;
  /** the vault's sync origin: the device whose version-1 change lines are accepted */
  readonly origin: string;
  /** the new device's own id, as the approver read it from the reveal; its certificate names it */
  readonly deviceId: string;
  /** the master key M: full devices only */
  readonly m?: string;
  /** the words key W: full devices only */
  readonly w?: string;
  /** the record key R */
  readonly r: string;
  /** every sync key version */
  readonly s: readonly { readonly id: string; readonly key: string }[];
  /** VK's public half, exactly `{ kty, crv, x, y }` */
  readonly vkPub: JsonWebKey;
  readonly vaultRow: StoredVault;
  /** the new device's certificate, signed with VK */
  readonly cert: SignedBlob;
  /** every current certificate */
  readonly certs: readonly SignedBlob[];
  /** the signed removed list(s) */
  readonly removed: readonly SignedBlob[];
  /** the approver's seen vector: the highest manifest sequence it has seen from each device */
  readonly seen: Readonly<Record<string, number>>;
}

export type RevealCheck = { readonly deviceId: string } | { readonly refused: 'shape' | 'sealed-id' | 'commitment' };

// ---- checks of single values ----

const isBytes = (v: unknown, n?: number): v is Uint8Array => v instanceof Uint8Array && (n === undefined || v.length === n);
const isPoint = (v: unknown): v is Uint8Array => isBytes(v, POINT_BYTES) && v[0] === 0x04;
const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v !== '';
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function rawKey(v: unknown): boolean {
  if (typeof v !== 'string') return false;
  try {
    return fromBase64url(v).length === KEY_BYTES;
  } catch {
    return false;
  }
}

function need(ok: boolean, what: string): asserts ok {
  if (!ok) throw new TypeError(`join: ${what}`);
}

/** A public key as hashed: the sorted JSON of exactly its four fields. */
function jwkBytes(key: unknown, what: string): Uint8Array<ArrayBuffer> {
  need(plainP256(key), `${what} is not a plain P-256 public key`);
  return utf8Bytes(sortedJson({ kty: key.kty, crv: key.crv, x: key.x, y: key.y }));
}

/** The fields one after another, each behind a 2-byte big-endian length. */
function lengthPrefixed(fields: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(fields.reduce((n, f) => n + 2 + f.length, 0));
  let at = 0;
  for (const f of fields) {
    if (f.length > MAX_FIELD) throw new RangeError('join: a field is too long');
    out[at] = f.length >> 8;
    out[at + 1] = f.length & 0xff;
    out.set(f, at + 2);
    at += 2 + f.length;
  }
  return out;
}

const sha256 = async (bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));

// ---- step 1: the commitment ----

/** The reveal's fields as the commitment hashes them; throws TypeError on any malformed one. */
function commitFields(r: Omit<Reveal, 'sealedId'>, deviceId: string): Uint8Array<ArrayBuffer> {
  need(isPoint(r.pn), 'PN is not an uncompressed P-256 point');
  need(isBytes(r.nonce, NONCE_BYTES), 'the nonce is not 32 bytes');
  need(nonEmpty(r.nameId), 'the name id is empty');
  need(nonEmpty(deviceId), 'the device id is empty');
  return lengthPrefixed([utf8Bytes(COMMIT_CONTEXT), r.pn, r.nonce, utf8Bytes(r.nameId),
    jwkBytes(r.signPub, 'the signing key'), jwkBytes(r.boxPub, 'the box key'), utf8Bytes(deviceId)]);
}

/**
 * The commitment the new device posts first: SHA-256 over the context and, each length-prefixed,
 * PN, its nonce, its name id, its signing and box public keys, and its device id.
 */
export async function commitment(r: Omit<Reveal, 'sealedId'>, deviceId: string): Promise<Uint8Array> {
  return sha256(commitFields(r, deviceId));
}

// ---- step 4: the code ----

/**
 * The transcript both devices build once the new device has revealed: the context and, each
 * length-prefixed, C, PN, PE, nN, nE, the joiner's and the approver's name ids, the vault tag, and
 * the joiner's signing and box public keys. The code is its digest's first 40 bits; the join key is
 * salted with the same digest. Throws TypeError on any malformed field.
 */
export function codeTranscript(input: CodeInput): Uint8Array<ArrayBuffer> {
  need(isBytes(input.c, DIGEST_BYTES), 'the commitment is not 32 bytes');
  need(isPoint(input.pn), 'PN is not an uncompressed P-256 point');
  need(isPoint(input.pe), 'PE is not an uncompressed P-256 point');
  need(isBytes(input.nN, NONCE_BYTES) && isBytes(input.nE, NONCE_BYTES), 'a nonce is not 32 bytes');
  need(nonEmpty(input.joinerName) && nonEmpty(input.approverName), 'a name id is empty');
  need(nonEmpty(input.vaultTag), 'the vault tag is empty');
  return lengthPrefixed([utf8Bytes(CODE_CONTEXT), input.c, input.pn, input.pe, input.nN, input.nE,
    utf8Bytes(input.joinerName), utf8Bytes(input.approverName), utf8Bytes(input.vaultTag),
    jwkBytes(input.signPub, 'the signing key'), jwkBytes(input.boxPub, 'the box key')]);
}

/** Five bytes (40 bits) as 8 Crockford base32 characters, most significant first, written "XXXX-XXXX". */
export function crockford40(bytes: Uint8Array): string {
  if (bytes.length !== CODE_BYTES) throw new RangeError('join: the code takes 5 bytes');
  let out = '';
  for (let i = 0; i < 8; i++) {
    const bit = i * 5;
    // the 5 bits starting at `bit`, read across at most two bytes
    const pair = ((bytes[bit >> 3] ?? 0) << 8) | (bytes[(bit >> 3) + 1] ?? 0);
    out += CROCKFORD[(pair >> (11 - (bit & 7))) & 31];
    if (i === 3) out += '-';
  }
  return out;
}

/** The code both devices show: the first 40 bits of SHA-256(transcript), e.g. "K63B-1YAK". */
export async function code(input: CodeInput): Promise<string> {
  const digest = await sha256(codeTranscript(input));
  return crockford40(digest.subarray(0, CODE_BYTES));
}

// ---- the one-time keys and the join key ----

/** A one-time ECDH P-256 pair (PN or PE): the private half can't be read out; it lives in memory only. */
export async function makeJoinPair(): Promise<{ readonly priv: CryptoKey; readonly raw: Uint8Array<ArrayBuffer> }> {
  const pair = await crypto.subtle.generateKey(JOIN_ALG, false, ['deriveBits']);
  return { priv: pair.privateKey, raw: new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)) };
}

/** The other side's one-time public key from its raw bytes; rejects anything that isn't a point on P-256. */
export async function importJoinPub(raw: Uint8Array): Promise<CryptoKey> {
  need(isPoint(raw), 'a one-time key is not an uncompressed P-256 point');
  return crypto.subtle.importKey('raw', raw.slice(), JOIN_ALG, true, []);
}

/**
 * The join key: ECDH between this side's one-time private key and the other side's one-time public
 * key, through HKDF-SHA256 with info dc/join/v1 and salt SHA-256(transcript), to an AES-256-GCM key
 * that can't be read out. Both sides get the same key only if they built the same transcript, so a
 * key matches exactly the code that was shown. The shared secret is zero-filled.
 */
export async function joinKey(myPriv: CryptoKey, theirPub: CryptoKey, transcript: Uint8Array): Promise<CryptoKey> {
  need(isBytes(transcript) && transcript.length > 0, 'the transcript is empty');
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: theirPub }, myPriv, 256));
  try {
    const ikm = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
    return await crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt: await sha256(transcript.slice()), info: utf8Bytes(JOIN_INFO) },
      ikm, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  } finally {
    shared.fill(0);
  }
}

// ---- sealing under the join key: IV ‖ AES-GCM(plain, AAD = the purpose's context) ----

async function seal(key: CryptoKey, context: string, plain: Uint8Array<ArrayBuffer>, random: Random): Promise<Uint8Array<ArrayBuffer>> {
  const iv = random(IV_BYTES);
  const ct = await gcmSeal(key, iv, utf8Bytes(context), plain);
  const out = new Uint8Array(IV_BYTES + ct.length);
  out.set(iv);
  out.set(ct, IV_BYTES);
  return out;
}

async function open(key: CryptoKey, context: string, bytes: Uint8Array): Promise<Uint8Array<ArrayBuffer> | undefined> {
  if (!isBytes(bytes) || bytes.length < IV_BYTES + TAG_BYTES) return undefined;
  return gcmOpen(key, bytes.slice(0, IV_BYTES), utf8Bytes(context), bytes.slice(IV_BYTES));
}

/** The new device's id sealed under the join key, for its reveal: the id never travels plain. */
export async function sealDeviceId(deviceId: string, key: CryptoKey, random: Random = systemRandom): Promise<Uint8Array<ArrayBuffer>> {
  need(nonEmpty(deviceId), 'the device id is empty');
  return seal(key, ID_CONTEXT, utf8Bytes(deviceId), random);
}

/**
 * The approver's check of a reveal, under the join key it derived from the reveal's PN: opens the
 * sealed device id and checks that the reveal, with that id, hashes to the commitment posted first.
 * 'shape' for a malformed reveal, 'sealed-id' if the id doesn't open under this key (another PN,
 * another transcript, changed bytes), 'commitment' if it opens but isn't what was committed to.
 */
export async function checkReveal(reveal: Reveal, c: Uint8Array, key: CryptoKey): Promise<RevealCheck> {
  try {
    need(isBytes(c, DIGEST_BYTES), 'the commitment is not 32 bytes');
    // every field but the sealed id, checked as the commitment will hash them
    commitFields(reveal, 'shape-check');
  } catch {
    return { refused: 'shape' };
  }
  const plain = await open(key, ID_CONTEXT, reveal.sealedId);
  if (!plain) return { refused: 'sealed-id' };
  let deviceId: string;
  try {
    deviceId = new TextDecoder('utf-8', { fatal: true }).decode(plain);
  } catch {
    return { refused: 'sealed-id' };
  }
  if (!nonEmpty(deviceId)) return { refused: 'sealed-id' };
  return sameBytes(await commitment(reveal, deviceId), c) ? { deviceId } : { refused: 'commitment' };
}

// ---- step 5: the answer ----

const ANSWER_FIELDS = ['cert', 'certs', 'deviceId', 'origin', 'r', 'removed', 's', 'seen', 'vaultId', 'vaultRow', 'vkPub'] as const;
const SIG_BYTES = 64;

type WireBlob = { readonly body: string; readonly sig: string };

const isBlob = (v: unknown): v is SignedBlob => isObject(v) && isBytes(v.body) && isBytes(v.sig, SIG_BYTES);
const blobOut = (b: SignedBlob): WireBlob => ({ body: toBase64url(b.body), sig: toBase64url(b.sig) });
function blobIn(v: unknown): SignedBlob | undefined {
  if (!isObject(v) || typeof v.body !== 'string' || typeof v.sig !== 'string' || Object.keys(v).length !== 2) return undefined;
  try {
    return { body: fromBase64url(v.body), sig: fromBase64url(v.sig) };
  } catch {
    return undefined;
  }
}

const sameSet = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && [...a].sort().every((x, i) => x === [...b].sort()[i]);

/**
 * Why an answer is not one this module seals or accepts, or undefined if it is. Its parts must
 * agree: M and W both present or both absent, and present exactly when the new device's certificate
 * says words on; that certificate names the answer's device and vault (its signature is checked
 * against VK by the joiner, Task 2.5); the vault row is the same vault, with the same VK, origin and
 * sync key versions as the answer carries.
 */
function answerFault(a: unknown): string | undefined {
  if (!isObject(a)) return 'not an object';
  const hasM = 'm' in a, hasW = 'w' in a;
  const expected = hasM || hasW ? [...ANSWER_FIELDS, 'm', 'w'] : [...ANSWER_FIELDS];
  if (!sameSet(Object.keys(a), expected)) return 'not exactly the answer\'s fields';
  if (hasM && !(rawKey(a.m) && rawKey(a.w))) return 'M or W is not a 32-byte key';
  if (!nonEmpty(a.vaultId) || !nonEmpty(a.origin) || !nonEmpty(a.deviceId)) return 'an id is empty';
  if (!rawKey(a.r)) return 'R is not a 32-byte key';
  const s = a.s;
  if (!Array.isArray(s) || s.length === 0) return 'no sync key';
  for (const v of s as unknown[]) {
    if (!isObject(v) || !sameSet(Object.keys(v), ['id', 'key']) || !nonEmpty(v.id) || !rawKey(v.key)) return 'a sync key is malformed';
  }
  const sIds = (s as { id: string }[]).map(v => v.id);
  if (new Set(sIds).size !== sIds.length) return 'a sync key id repeats';
  if (!plainP256(a.vkPub)) return 'VK is not a plain P-256 public key';
  if (!isBlob(a.cert) || !Array.isArray(a.certs) || !a.certs.every(isBlob) || !Array.isArray(a.removed) || !a.removed.every(isBlob)) return 'a signed blob is malformed';
  if (!isObject(a.seen) || !Object.entries(a.seen).every(([k, n]) => k !== '' && typeof n === 'number' && Number.isSafeInteger(n) && n >= 0)) return 'the seen vector is malformed';

  const row = a.vaultRow;
  if (!isObject(row) || row.key !== 'main' || row.vault_id !== a.vaultId || row.sync_origin !== a.origin || !isObject(row.keys)) return 'the vault row is not this vault\'s';
  const keys = row.keys;
  if (!isObject(keys.v) || !plainP256(keys.v.pub) || sortedJson(keys.v.pub) !== sortedJson({ kty: a.vkPub.kty, crv: a.vkPub.crv, x: a.vkPub.x, y: a.vkPub.y })) return 'the vault row holds another VK';
  if (!Array.isArray(keys.s) || !sameSet(keys.s.map(v => (isObject(v) ? String(v.id) : '')), sIds)) return 'the vault row holds other sync key versions';

  let cert: unknown;
  try {
    cert = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(a.cert.body));
  } catch {
    return 'the certificate is not JSON';
  }
  if (!isObject(cert) || cert.device !== a.deviceId || cert.vaultId !== a.vaultId) return 'the certificate names another device or vault';
  if (typeof cert.wordsOn !== 'boolean' || cert.wordsOn !== hasM) return cert.wordsOn ? 'a words-on device gets M and W' : 'a words-off device never gets M or W';
  return undefined;
}

/**
 * Seals the answer under the join key: its sorted JSON (signed blobs as base64url), IV ‖ AES-GCM
 * with the answer's context as AAD. Throws TypeError, sealing nothing, if the answer's parts don't
 * agree (answerFault): above all, M or W for a device certified words off. The plain bytes are
 * zero-filled.
 */
export async function sealAnswer(a: JoinAnswer, key: CryptoKey, random: Random = systemRandom): Promise<Uint8Array> {
  const fault = answerFault(a);
  need(fault === undefined, fault ?? '');
  const wire = {
    vaultId: a.vaultId, origin: a.origin, deviceId: a.deviceId,
    ...(a.m !== undefined && a.w !== undefined ? { m: a.m, w: a.w } : {}),
    r: a.r, s: a.s.map(v => ({ id: v.id, key: v.key })), vkPub: { kty: a.vkPub.kty, crv: a.vkPub.crv, x: a.vkPub.x, y: a.vkPub.y },
    vaultRow: a.vaultRow, cert: blobOut(a.cert), certs: a.certs.map(blobOut), removed: a.removed.map(blobOut), seen: a.seen,
  };
  const plain = utf8Bytes(sortedJson(wire));
  try {
    return await seal(key, ANSWER_CONTEXT, plain, random);
  } finally {
    plain.fill(0);
  }
}

/**
 * Opens an answer under the join key. Rejects with CipherError('damaged') if it doesn't open (another
 * key, changed bytes, something sealed for another purpose) or if what opens is not an answer whose
 * parts agree. The plain bytes are zero-filled.
 */
export async function openAnswer(bytes: Uint8Array, key: CryptoKey): Promise<JoinAnswer> {
  const plain = await open(key, ANSWER_CONTEXT, bytes);
  if (!plain) throw new CipherError('damaged');
  let wire: unknown;
  try {
    wire = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plain));
  } catch {
    throw new CipherError('damaged');
  } finally {
    plain.fill(0);
  }
  if (!isObject(wire) || !Array.isArray(wire.certs) || !Array.isArray(wire.removed)) throw new CipherError('damaged');
  const cert = blobIn(wire.cert);
  const certs = wire.certs.map(blobIn);
  const removed = wire.removed.map(blobIn);
  if (!cert || certs.some(b => !b) || removed.some(b => !b)) throw new CipherError('damaged');
  const answer = { ...wire, cert, certs, removed };
  if (answerFault(answer) !== undefined) throw new CipherError('damaged');
  return answer as unknown as JoinAnswer;
}
