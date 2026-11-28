import { sortedJson } from '../../vault/aad.ts';
import { BOX_ALG, type DeviceKeys } from '../../vault/ecKeys.ts';
import { fromBase64url, toBase64url, utf8Bytes } from '../../vault/encoding.ts';
import { gcmOpen, gcmSeal, IV_BYTES, KEY_BYTES } from '../../vault/gcm.ts';
import { PURPOSES } from '../../vault/purposes.ts';
import { systemRandom, type Random } from '../../vault/random.ts';
import type { Certificate } from '../keys/cert.ts';
import type { SyncKeys } from '../keys/syncKeys.ts';
import { DRIFT_MS } from '../merge/hlc.ts';
import { fileName, isNameId, isSyncKeyId, isVaultTag, vaultTag } from './names.ts';
import { isRemoved, type RemovedEntry } from './removed.ts';
import { FileRefused, openFile, sealFile, type FileHeader, type FileRefusal } from './sealed.ts';

// A new version of the sync key, S′, on its way to the devices that remain (design §3.2, R2-6, R2-7): the file
// `dc1.<tag>.<writer's nameId>.skey.<S′ id>`. It holds one box per recipient, each S′ sealed to that device's box key
// (the ECDH P-256 key in its certificate), and the recipient list. The writer, a full device, signs the file over its
// header and body with its own signing key, so no other holder of S can hand out a key in its name, and the list says
// exactly who was given S′: what the "current S" rule reads (removal.ts, currentS).
//
// Each box: one throwaway ECDH pair per file; the box key is HKDF-SHA256 over ECDH(throwaway, recipient's box key),
// salt = the throwaway public point, info dc/skey/v1; AES-256-GCM with a fresh IV, the AAD naming the vault tag, the
// writer's and the recipient's name ids, S′'s id and when it was made, so a box can't be moved to another recipient,
// file or version. A device given no box (a removed one) can open the file's outer layer, if it holds the S version
// it is sealed under, and learns only who was given S′.
//
// The file is sealed under the version of S the writer passes (removal.ts uses the vault's first version, which every
// device of the vault holds whatever S′ it has missed), never under S′ itself, which the recipients don't have yet.
//
// R3-3: the signed content also says which removed devices the writer knew of when it made S′ (`after`, device ids).
// That, not a comparison of two devices' clocks, is what makes S′ "made after" a removal (removal.ts, currentS): a
// version made before a device's removal can't name it, however far ahead its maker's clock ran. R3-2: a reader
// refuses an skey file whose writer is on its removed list, and one made more than the drift bound (one day) ahead of
// its own clock: such a time would push every later rekey's time past it.

export const SKEY_INFO = PURPOSES.skey;

/** A version of S as raw bytes: what a box carries and a receiving device wraps under M (or into its own copy). */
export interface SyncKeyVersion {
  readonly id: string;
  readonly madeAt: number;
  /** 32 raw bytes; zero-filled by whoever holds them last */
  readonly key: Uint8Array<ArrayBuffer>;
}

/** A device as an skey file names it. */
export interface SkeyHolder {
  readonly device: string;
  readonly nameId: string;
}

/** What an skey file says, once its signature is checked: who made S′, when, and who was given it. */
export interface SkeyInfo {
  readonly sId: string;
  readonly madeAt: number;
  readonly writer: SkeyHolder;
  readonly recipients: readonly SkeyHolder[];
  /** the removed devices (ids, sorted) the writer knew of when it made S′: S′ was made after each of their removals */
  readonly after: readonly string[];
}

export type SkeyRefusal = 'cert' | 'name' | 'vault' | 'box' | 'removed' | 'time' | FileRefusal;

const CONTENT_KEYS = ['after', 'eph', 'madeAt', 'sId', 'to', 'writer'];
const BOX_KEYS = ['box', 'device', 'nameId'];
const POINT_BYTES = 65;
const MAX_DEVICE_ID = 128;
const VERIFY = { name: 'ECDSA', namedCurve: 'P-256' } as const;

const byName = (a: SkeyHolder, b: SkeyHolder): number => (a.nameId < b.nameId ? -1 : a.nameId > b.nameId ? 1 : 0);

/** The AAD of one box: everything it is bound to. */
const boxAad = (tag: string, from: string, to: string, sId: string, madeAt: number): Uint8Array<ArrayBuffer> =>
  utf8Bytes(sortedJson({ from, madeAt, sId, tag, to }));

/** The AES-GCM key of one box, from an ECDH agreement: HKDF-SHA256, salt the throwaway point, info dc/skey/v1. */
async function boxKey(priv: CryptoKey, pub: CryptoKey, salt: Uint8Array<ArrayBuffer>, uses: readonly KeyUsage[]): Promise<CryptoKey> {
  const bits = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: pub }, priv, 256));
  try {
    const base = await crypto.subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey']);
    return await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: utf8Bytes(SKEY_INFO) }, base, { name: 'AES-GCM', length: 256 }, false, [...uses]);
  } finally {
    bits.fill(0);
  }
}

const concat = (a: Uint8Array, b: Uint8Array): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
};

/** The skey file's name: the writer's name id and S′'s id. */
export function skeyFileName(tag: string, writerNameId: string, sId: string): string {
  return fileName({ tag, kind: 'skey', nameId: writerNameId, sId });
}

/**
 * S′ boxed to each recipient's box key, as a file signed by the writer (a full device) and sealed under the S version
 * `outer.sId`; `after` = the removed devices (ids) the writer knows of. The raw S′ bytes are left to the caller to
 * zero-fill. Throws a TypeError for an S′ that isn't 32 bytes under a valid id, a recipient twice, the writer or a
 * device named in `after` among them, an `after` that isn't distinct device ids, or an outer S version not held.
 */
export async function sealSkey(sPrime: SyncKeyVersion, recipients: readonly Certificate[], writer: { readonly cert: Certificate; readonly keys: DeviceKeys },
  outer: { readonly tag: string; readonly s: SyncKeys; readonly sId: string }, after: readonly string[], random: Random = systemRandom): Promise<{ readonly name: string; readonly bytes: Uint8Array }> {
  if (!isSyncKeyId(sPrime.id) || !(sPrime.key instanceof Uint8Array) || sPrime.key.length !== KEY_BYTES || !Number.isSafeInteger(sPrime.madeAt) || sPrime.madeAt < 0) {
    throw new TypeError('not a sync key version');
  }
  if (!isVaultTag(outer.tag) || !isNameId(writer.cert.nameId)) throw new TypeError('an skey file needs a vault tag and the writer\'s name id');
  const names = new Set(recipients.map(r => r.nameId)), devices = new Set(recipients.map(r => r.device));
  if (names.size !== recipients.length || devices.size !== recipients.length || names.has(writer.cert.nameId) || devices.has(writer.cert.device)) {
    throw new TypeError('each recipient once, and never the writer');
  }
  const knew = Array.isArray(after) ? [...new Set(after)].sort() : [];
  if (!Array.isArray(after) || knew.length !== after.length || !knew.every(isDevice) || knew.some(d => devices.has(d))) {
    throw new TypeError('after: distinct device ids, none of them a recipient');
  }
  const outerKey = outer.s.s.get(outer.sId);
  if (!outerKey) throw new TypeError('that S version is not held');
  const eph = await crypto.subtle.generateKey(BOX_ALG, false, ['deriveBits']);
  const ephRaw = new Uint8Array(await crypto.subtle.exportKey('raw', eph.publicKey));
  const to: { device: string; nameId: string; box: string }[] = [];
  for (const r of [...recipients].sort(byName)) {
    const pub = await crypto.subtle.importKey('jwk', { kty: r.boxPub.kty, crv: r.boxPub.crv, x: r.boxPub.x, y: r.boxPub.y }, BOX_ALG, true, []);
    const key = await boxKey(eph.privateKey, pub, ephRaw, ['encrypt']);
    const iv = random(IV_BYTES);
    if (iv.length !== IV_BYTES) throw new TypeError('an IV is 12 bytes');
    const ct = await gcmSeal(key, iv, boxAad(outer.tag, writer.cert.nameId, r.nameId, sPrime.id, sPrime.madeAt), sPrime.key.slice());
    to.push({ device: r.device, nameId: r.nameId, box: toBase64url(concat(iv, ct)) });
  }
  const header: FileHeader = { f: 1, kind: 'skey', tag: outer.tag, name: writer.cert.nameId, s: outer.sId };
  const content = { sId: sPrime.id, madeAt: sPrime.madeAt, writer: writer.cert.device, eph: toBase64url(ephRaw), to, after: knew };
  const bytes = await sealFile(header, content, outerKey, writer.keys.sign.privateKey, random);
  return { name: skeyFileName(outer.tag, writer.cert.nameId, sPrime.id), bytes };
}

function bytesOf(v: unknown, n?: number): Uint8Array<ArrayBuffer> | undefined {
  if (typeof v !== 'string') return undefined;
  try {
    const out = fromBase64url(v);
    return n === undefined || out.length === n ? out : undefined;
  } catch {
    return undefined;
  }
}

const exactKeys = (v: object, keys: readonly string[]): boolean => {
  const own = Object.keys(v).sort();
  return own.length === keys.length && own.every((k, i) => k === keys[i]);
};
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isDevice = (v: unknown): v is string => typeof v === 'string' && v !== '' && v.length <= MAX_DEVICE_ID;

export interface SkeyContext {
  /** this vault's tag */
  readonly tag: string;
  /** the writer's name id and S′'s id, as the file's name carries them (from parseName) */
  readonly nameIdFromFile: string;
  readonly sIdFromFile: string;
  readonly s: SyncKeys;
  /** the current certificate for a name id, already checked against VK */
  readonly certByName: (nameId: string) => Certificate | undefined;
  /** every device removed, as this device knows it (unionRemoved): a removed writer's file is refused */
  readonly removed: readonly RemovedEntry[];
  /** this device's wall clock, ms: a file made more than DRIFT_MS ahead of it is refused (for now) */
  readonly now: number;
}

/**
 * An skey file, read as far as it is trusted, and S′ when this device (`mine`) was given a box. In order:
 * - the writer's certificate (the file name's name id) must be held, of this vault and words on: only a full device
 *   makes S′ ('cert'); a writer on the removed list is refused ('removed');
 * - the file must open under a held S and carry the writer's signature over its exact header and body (openFile's
 *   refusals; 'signature' for a file whose header isn't an skey file's);
 * - the signed header's tag must be this vault's ('vault') and its name id the file name's ('name');
 * - the content must be exactly an skey file's ('shape'), for the S′ the file name names ('name'), written by the
 *   certificate's device ('cert'), made no more than DRIFT_MS ahead of `now` ('time');
 * - a box for `mine` must open ('box'). A device given no box gets the file's information and no key.
 * The raw S′ returned is for the caller to wrap and then zero-fill.
 */
export async function openSkey(bytes: Uint8Array, ctx: SkeyContext, mine?: { readonly device: string; readonly nameId: string; readonly keys: DeviceKeys }): Promise<{ readonly info: SkeyInfo; readonly key?: SyncKeyVersion } | { readonly refused: SkeyRefusal }> {
  const cert = ctx.certByName(ctx.nameIdFromFile);
  if (!cert || cert.nameId !== ctx.nameIdFromFile || !cert.wordsOn || (await vaultTag(cert.vaultId)) !== ctx.tag) return { refused: 'cert' };
  if (isRemoved(ctx.removed, { device: cert.device, nameId: cert.nameId })) return { refused: 'removed' };
  let verifier: CryptoKey;
  try {
    verifier = await crypto.subtle.importKey('jwk', cert.signPub, VERIFY, false, ['verify']);
  } catch {
    return { refused: 'cert' };
  }
  let opened;
  try {
    opened = await openFile(bytes, { s: id => ctx.s.s.get(id), verifier: () => verifier });
  } catch (e) {
    if (e instanceof FileRefused) return { refused: e.reason };
    throw e;
  }
  const { header, content } = opened;
  if (header.kind !== 'skey') return { refused: 'signature' };
  if (header.tag !== ctx.tag) return { refused: 'vault' };
  if (header.name !== ctx.nameIdFromFile) return { refused: 'name' };
  if (!isObject(content) || !exactKeys(content, CONTENT_KEYS)) return { refused: 'shape' };
  const { sId, madeAt, writer, eph, to, after } = content;
  if (!isSyncKeyId(sId) || !Number.isSafeInteger(madeAt) || (madeAt as number) < 0 || !isDevice(writer) || !Array.isArray(to)) return { refused: 'shape' };
  if (!Array.isArray(after) || !after.every(isDevice) || !after.every((d, i) => i === 0 || (after[i - 1] as string) < d)) return { refused: 'shape' };
  const knew = after as string[];
  const ephRaw = bytesOf(eph, POINT_BYTES);
  if (!ephRaw) return { refused: 'shape' };
  const boxes: { device: string; nameId: string; box: Uint8Array<ArrayBuffer> }[] = [];
  for (const b of to) {
    if (!isObject(b) || !exactKeys(b, BOX_KEYS) || !isDevice(b.device) || !isNameId(b.nameId)) return { refused: 'shape' };
    const box = bytesOf(b.box, IV_BYTES + KEY_BYTES + 16);
    if (!box) return { refused: 'shape' };
    boxes.push({ device: b.device, nameId: b.nameId, box });
  }
  const sorted = boxes.every((b, i) => i === 0 || byName(boxes[i - 1]!, b) < 0);
  if (!sorted || new Set(boxes.map(b => b.device)).size !== boxes.length || boxes.some(b => b.nameId === header.name || b.device === writer)) return { refused: 'shape' };
  if (boxes.some(b => knew.includes(b.device))) return { refused: 'shape' };
  if (sId !== ctx.sIdFromFile) return { refused: 'name' };
  if (writer !== cert.device) return { refused: 'cert' };
  if ((madeAt as number) > ctx.now + DRIFT_MS) return { refused: 'time' };
  const info: SkeyInfo = {
    sId, madeAt: madeAt as number, writer: { device: writer, nameId: cert.nameId },
    recipients: boxes.map(b => ({ device: b.device, nameId: b.nameId })), after: [...knew],
  };
  const box = mine ? boxes.find(b => b.nameId === mine.nameId && b.device === mine.device) : undefined;
  if (!mine || !box) return { info };
  let ephPub: CryptoKey;
  try {
    ephPub = await crypto.subtle.importKey('raw', ephRaw, BOX_ALG, true, []);
  } catch {
    return { refused: 'shape' };
  }
  try {
    const key = await boxKey(mine.keys.box.privateKey, ephPub, ephRaw, ['decrypt']);
    const raw = await gcmOpen(key, box.box.slice(0, IV_BYTES), boxAad(ctx.tag, cert.nameId, mine.nameId, sId, madeAt as number), box.box.slice(IV_BYTES));
    if (!raw || raw.length !== KEY_BYTES) return { refused: 'box' };
    return { info, key: { id: sId, madeAt: madeAt as number, key: raw } };
  } catch {
    return { refused: 'box' };
  }
}
