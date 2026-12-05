import { sortedJson } from '../../vault/aad.ts';
import { fromBase64url, toBase64url, utf8Bytes } from '../../vault/encoding.ts';
import { gcmOpen, gcmSeal, IV_BYTES, sameBytes, TAG_BYTES } from '../../vault/gcm.ts';
import { PURPOSES } from '../../vault/purposes.ts';
import { systemRandom, type Random } from '../../vault/random.ts';
import type { StoredVault, StoredWrap } from '../../vault/stored.ts';
import type { SignedBlob } from '../keys/cert.ts';
import { compareHlc, DRIFT_MS, isHlc, type Hlc } from '../merge/hlc.ts';
import { isNameId, isVaultTag, vaultTag } from './names.ts';
import { isRemoved, type RemovedEntry } from './removed.ts';
import { BUCKETS, FileRefused } from './sealed.ts';

// The vault file, `dc1.<tag>.<nameId>.vault` (design §3.4, §4.2, §4.3; F1, F22, R2-17): what lets a full
// device join with the passphrase or the recovery code from the folder alone. It is the one file not
// sealed under S, since a device joining this way has no S yet. It follows the backup file's pattern:
//
//   u32 BE header length | header | 12-byte IV | AES-256-GCM(K, aad = header) of plain
//   header = sorted JSON { f: 1, kind: 'vault', tag, name, generation, wraps: [passphrase, recovery] },
//            each copy only { method, kid, kdf, iv, ct }
//   plain  = u32 BE body length | sorted JSON of the body | zero padding to 4, 16, 64, 256 or 1024 KiB
//   body   = { row, wraps, at: [t, c], removed: [{ body, sig }] } (signed lists as base64url)
//   K      = HKDF-SHA256 over M, empty salt, info dc/vaultfile/v1
//
// The two copies of M ride in the plain header, as in a backup: they are already protected by the slow
// passphrase stretch (the same offline-guessing exposure the backup in Google has, §3.3). The header holds
// only what opening a copy needs (R3-7): no date, so nothing in it says when the vault was made or when the
// passphrase changed. The body, sealed under a key only M gives with the header bound in, holds the vault
// row (W, R, every S version and VK wrapped under M), the full copies with their dates, `at`, and the removed
// lists (R3-6). `generation` is the row's, which goes up on any change to it or to a copy of M, so a
// passphrase joiner taking the newest file never gets a stale S; it is the one count left plain. `at` is
// the order clock's reading when these copies of M last changed: where this device changed them, or the
// reading of the file it adopted them from. The removed lists (each VK-signed, as the folder's `removed`
// files hold them) ride inside so that deleting the folder's removed file, which any device of the Google
// account can do, never undoes a removal for a device joining by passphrase.
// A device replaces its file by making a new one and deleting the old (never updating it in place, so no
// old revision keeps old copies, R2-17); only full devices write or adopt one.

export const VAULT_FILE_INFO = PURPOSES.vaultFile;
export const VAULT_FILE_V = 1;
/** The longest header read. A header holds two copies of M; it is under 1.5 KiB. */
export const MAX_VAULT_HEADER = 8192;

/** A copy of M as the plain header carries it: only what opening it needs (unwrapMaster), no dates. */
export type HeaderWrap = Pick<StoredWrap, 'method' | 'kid' | 'kdf' | 'iv' | 'ct'>;

export interface VaultFileHeader {
  readonly f: 1;
  readonly kind: 'vault';
  readonly tag: string;
  /** the writer's name id */
  readonly name: string;
  /** the vault row's generation */
  readonly generation: number;
  /** the passphrase copy, then the recovery-code copy */
  readonly wraps: readonly HeaderWrap[];
}

/** What the sealed body holds. */
export interface VaultFileBody {
  readonly row: StoredVault;
  /** the full copies, dates included; the same copies the header carries */
  readonly wraps: readonly StoredWrap[];
  /** the order clock's reading when these copies of M last changed */
  readonly at: Hlc;
  /** the removed lists the writer held, each as VK signed it (a reader checks each against VK) */
  readonly removed: readonly SignedBlob[];
}

export interface ReadVaultFile {
  readonly header: VaultFileHeader;
  /** the body, opened under M's HKDF import; rejects with FileRefused: 'seal' under any other key, 'shape' for a body that isn't one or doesn't match the header */
  open(master: CryptoKey): Promise<VaultFileBody>;
}

const LEN_BYTES = 4;
const HEADER_KEYS = ['f', 'generation', 'kind', 'name', 'tag', 'wraps'];
const HEADER_WRAP_KEYS = ['ct', 'iv', 'kdf', 'kid', 'method'];
const WRAP_KEYS = ['created_at', 'ct', 'generation', 'iv', 'kdf', 'kid', 'method', 'updated_at'];
const BODY_KEYS = ['at', 'removed', 'row', 'wraps'];
const ROW_KEYS = ['created_at', 'generation', 'key', 'keys', 'kid', 'updated_at', 'vault_id'];
const ROW_OPTIONAL = ['sync_origin'];
const METHODS = ['passphrase', 'recovery'] as const;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const isText = (v: unknown): v is string => typeof v === 'string' && v !== '';
const hasKeys = (v: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean =>
  required.every(k => v[k] !== undefined) && Object.keys(v).every(k => (required.includes(k) || optional.includes(k)) && v[k] !== undefined);

function isHeaderWrap(v: unknown, method: 'passphrase' | 'recovery'): v is HeaderWrap {
  if (!isObject(v) || !hasKeys(v, HEADER_WRAP_KEYS)) return false;
  return v.method === method && isText(v.kid) && isObject(v.kdf) && isText(v.iv) && isText(v.ct);
}

function isWrap(v: unknown, method: 'passphrase' | 'recovery'): v is StoredWrap {
  if (!isObject(v) || !hasKeys(v, WRAP_KEYS)) return false;
  return v.method === method && isText(v.kid) && isCount(v.generation) && (v.generation as number) >= 1 && isObject(v.kdf)
    && isText(v.iv) && isText(v.ct) && isCount(v.created_at) && isCount(v.updated_at);
}

/** Exactly a header of this format: both copies of M, of one master key. */
function isHeader(v: unknown): v is VaultFileHeader {
  if (!isObject(v) || !hasKeys(v, HEADER_KEYS)) return false;
  if (v.f !== VAULT_FILE_V || v.kind !== 'vault' || !isVaultTag(v.tag) || !isNameId(v.name)) return false;
  if (!isCount(v.generation) || v.generation < 1) return false;
  const wraps = v.wraps;
  if (!Array.isArray(wraps) || wraps.length !== METHODS.length) return false;
  if (!METHODS.every((m, i) => isHeaderWrap(wraps[i], m))) return false;
  const [p, r] = wraps as HeaderWrap[];
  return p !== undefined && r !== undefined && p.kid === r.kid;
}

/** Only what the header carries of a copy. */
const headerWrap = (w: HeaderWrap): HeaderWrap => ({ method: w.method, kid: w.kid, kdf: w.kdf, iv: w.iv, ct: w.ct });

/** Whether two copies are the same copy of M (the parts that open it). */
export const sameWrap = (a: HeaderWrap, b: HeaderWrap): boolean => sortedJson(headerWrap(a)) === sortedJson(headerWrap(b));

const blobOf = (v: unknown): SignedBlob | undefined => {
  if (!isObject(v) || !hasKeys(v, ['body', 'sig']) || !isText(v.body) || !isText(v.sig)) return undefined;
  try {
    return { body: fromBase64url(v.body), sig: fromBase64url(v.sig) };
  } catch {
    return undefined;
  }
};

function isEnvelope(v: unknown): boolean {
  return isObject(v) && hasKeys(v, ['ct', 'iv', 'k', 'v']) && typeof v.v === 'number' && isText(v.k) && isText(v.iv) && isText(v.ct);
}

const isWrapped = (v: unknown): boolean => isObject(v) && hasKeys(v, ['id', 'wrap']) && isText(v.id) && isEnvelope(v.wrap);

/** Exactly a vault row: its fields and keys, each of its kind (whether the keys open is the caller's to check under M). */
function isVaultRow(v: unknown): v is StoredVault {
  if (!isObject(v) || !hasKeys(v, ROW_KEYS, ROW_OPTIONAL)) return false;
  if (v.key !== 'main' || !isText(v.vault_id) || !isText(v.kid) || !isCount(v.generation) || v.generation < 1) return false;
  if (!isCount(v.created_at) || !isCount(v.updated_at) || (v.sync_origin !== undefined && !isText(v.sync_origin))) return false;
  const keys = v.keys;
  if (!isObject(keys) || !hasKeys(keys, ['r', 'w'], ['s', 'v']) || !isWrapped(keys.w) || !isWrapped(keys.r)) return false;
  if (keys.s !== undefined) {
    if (!Array.isArray(keys.s) || keys.s.length === 0) return false;
    if (!keys.s.every(s => isObject(s) && hasKeys(s, ['id', 'made_at', 'wrap']) && isText(s.id) && isEnvelope(s.wrap) && isCount(s.made_at))) return false;
  }
  if (keys.v !== undefined) {
    const vk = keys.v;
    if (!isObject(vk) || !hasKeys(vk, ['id', 'pub', 'wrap']) || !isText(vk.id) || !isEnvelope(vk.wrap) || !isObject(vk.pub)) return false;
  }
  return true;
}

/** Only a copy's own fields, so nothing else a stored row may carry is ever written into the header. */
const pickWrap = (w: StoredWrap): StoredWrap => ({
  method: w.method, kid: w.kid, generation: w.generation, kdf: w.kdf, iv: w.iv, ct: w.ct, created_at: w.created_at, updated_at: w.updated_at,
});

/** The key the body is sealed under: HKDF-SHA256 over M's HKDF import, empty salt, info dc/vaultfile/v1. */
function bodyKey(master: CryptoKey, uses: readonly KeyUsage[]): Promise<CryptoKey> {
  if (master.algorithm.name !== 'HKDF') throw new TypeError('the vault file is sealed under the master key\'s HKDF import');
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: utf8Bytes(VAULT_FILE_INFO) },
    master, { name: 'AES-GCM', length: 256 }, false, [...uses]);
}

const u32 = (n: number): Uint8Array<ArrayBuffer> => {
  const b = new Uint8Array(LEN_BYTES);
  new DataView(b.buffer).setUint32(0, n);
  return b;
};
const readU32 = (b: Uint8Array, at: number): number => new DataView(b.buffer, b.byteOffset + at, LEN_BYTES).getUint32(0);

function concat(...parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/**
 * This device's vault file. `master` is M's HKDF import (`importMaster(raw).base`); `at` is the reading
 * when these copies of M last changed; `removed` = every removed list this device holds, as VK signed
 * them. The file is opened back before it is returned, so one that wouldn't open is never written. Throws
 * a TypeError for anything a reader would refuse: a tag that isn't this vault's, copies of M that aren't
 * exactly the passphrase copy then the recovery copy of the row's own master key, made at or before its
 * generation, a row that isn't one, a list that isn't a signed blob. `random` gives the IV; only a test pins it.
 */
export async function writeVaultFile(vault: StoredVault, wraps: readonly StoredWrap[], nameId: string, tag: string, master: CryptoKey, at: Hlc,
  removed: readonly SignedBlob[], random: Random = systemRandom): Promise<Uint8Array> {
  if (!isVaultRow(vault)) throw new TypeError('not a vault row');
  if (!isHlc(at)) throw new TypeError('not a clock reading');
  if (!isVaultTag(tag) || tag !== (await vaultTag(vault.vault_id))) throw new TypeError('the tag is not this vault\'s');
  const full = wraps.map(pickWrap);
  if (full.length !== METHODS.length || !METHODS.every((m, i) => isWrap(full[i], m)) || full.some(w => w.generation > vault.generation)) {
    throw new TypeError('not the passphrase copy then the recovery copy');
  }
  const header = { f: VAULT_FILE_V, kind: 'vault', tag, name: nameId, generation: vault.generation, wraps: full.map(headerWrap) };
  if (!isHeader(header)) throw new TypeError('not a vault file header');
  if (header.wraps.some(w => w.kid !== vault.kid)) throw new TypeError('copies of another master key');
  if (!Array.isArray(removed) || !removed.every(b => b?.body instanceof Uint8Array && b.sig instanceof Uint8Array)) throw new TypeError('a removed list is a signed blob');
  const key = await bodyKey(master, ['encrypt', 'decrypt']);
  const headerBytes = utf8Bytes(sortedJson(header));
  if (headerBytes.length > MAX_VAULT_HEADER) throw new TypeError('a vault file header is too long');
  const body = { row: vault, wraps: full, at: [at.t, at.c], removed: removed.map(b => ({ body: toBase64url(b.body), sig: toBase64url(b.sig) })) };
  const json = utf8Bytes(sortedJson(body));
  const size = BUCKETS.find(b => b >= LEN_BYTES + json.length);
  if (size === undefined) throw new RangeError('a vault row too large for a file');
  const plain = new Uint8Array(size);
  plain.set(u32(json.length));
  plain.set(json, LEN_BYTES);
  const iv = random(IV_BYTES);
  if (iv.length !== IV_BYTES) throw new TypeError('an IV is 12 bytes');
  const ct = await gcmSeal(key, iv, headerBytes, plain);
  const back = await gcmOpen(key, iv, headerBytes, ct);
  const same = back !== undefined && sameBytes(back, plain);
  back?.fill(0);
  plain.fill(0);
  if (!same) throw new Error('a new vault file did not open to the same row');
  return concat(u32(headerBytes.length), headerBytes, iv, ct);
}

/**
 * A vault file's plain header, read and checked before any key is used, and a way to open its row.
 * Rejects with FileRefused: 'version' for a newer format, 'shape' for a frame or header that isn't
 * exactly this layout's, 'size' for a sealed part that isn't a bucket.
 */
export async function readVaultFile(bytes: Uint8Array): Promise<ReadVaultFile> {
  if (!(bytes instanceof Uint8Array) || bytes.length < LEN_BYTES) throw new FileRefused('shape');
  const hlen = readU32(bytes, 0);
  if (hlen === 0 || hlen > MAX_VAULT_HEADER || bytes.length < LEN_BYTES + hlen) throw new FileRefused('shape');
  const headerBytes = bytes.slice(LEN_BYTES, LEN_BYTES + hlen);
  let text: string;
  let parsed: unknown;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(headerBytes);
    parsed = JSON.parse(text);
  } catch {
    throw new FileRefused('shape');
  }
  const f = isObject(parsed) ? parsed.f : undefined;
  if (Number.isSafeInteger(f) && (f as number) > VAULT_FILE_V) throw new FileRefused('version');
  if (!isHeader(parsed) || sortedJson(parsed) !== text) throw new FileRefused('shape');
  const header = parsed;
  const sealed = bytes.length - LEN_BYTES - hlen - IV_BYTES - TAG_BYTES;
  if (!BUCKETS.includes(sealed)) throw new FileRefused('size');
  const iv = bytes.slice(LEN_BYTES + hlen, LEN_BYTES + hlen + IV_BYTES);
  const ct = bytes.slice(LEN_BYTES + hlen + IV_BYTES);
  return {
    header,
    async open(master) {
      const plain = await gcmOpen(await bodyKey(master, ['decrypt']), iv, headerBytes, ct);
      if (!plain) throw new FileRefused('seal');
      try {
        const len = readU32(plain, 0);
        const end = LEN_BYTES + len;
        if (end > plain.length || !plain.subarray(end).every(b => b === 0)) throw new FileRefused('shape');
        let body: unknown;
        let json: string;
        try {
          json = new TextDecoder('utf-8', { fatal: true }).decode(plain.subarray(LEN_BYTES, end));
          body = JSON.parse(json);
        } catch {
          throw new FileRefused('shape');
        }
        if (!isObject(body) || !hasKeys(body, BODY_KEYS) || sortedJson(body) !== json) throw new FileRefused('shape');
        const { row, wraps, at, removed } = body;
        // the row the header speaks for: its generation, its master key, its vault's tag
        if (!isVaultRow(row)) throw new FileRefused('shape');
        if (row.generation !== header.generation || header.wraps.some(w => w.kid !== row.kid)) throw new FileRefused('shape');
        if ((await vaultTag(row.vault_id)) !== header.tag) throw new FileRefused('shape');
        // the full copies are the header's, made at or before the row's generation
        if (!Array.isArray(wraps) || wraps.length !== METHODS.length || !METHODS.every((m, i) => isWrap(wraps[i], m))) throw new FileRefused('shape');
        const full = wraps as StoredWrap[];
        if (full.some((w, i) => !sameWrap(w, header.wraps[i]!) || w.generation > row.generation)) throw new FileRefused('shape');
        if (!Array.isArray(at) || at.length !== 2 || !isHlc({ t: at[0], c: at[1] })) throw new FileRefused('shape');
        if (!Array.isArray(removed)) throw new FileRefused('shape');
        const blobs = removed.map(blobOf);
        if (blobs.some(b => b === undefined)) throw new FileRefused('shape');
        return { row, wraps: full, at: { t: at[0] as number, c: at[1] as number }, removed: blobs as SignedBlob[] };
      } finally {
        plain.fill(0);
      }
    },
  };
}

/** Whether `a` is newer than `b` as a whole file: the higher generation, then the larger name id (the reading is sealed, R3-7). */
function newerFile(a: VaultFileHeader, b: VaultFileHeader): boolean {
  if (a.generation !== b.generation) return a.generation > b.generation;
  return a.name > b.name;
}

/**
 * The newest file of this vault, by what the plain header shows: the highest generation (its row has every S
 * version any file of the vault holds once all devices are in step), then the larger name id, so every device
 * picks the same one. Headers of other vaults are ignored. Which copies of M are the latest is the sealed
 * reading's to say (latestCopies), once a file is opened.
 */
export function newestVaultFile(headers: readonly VaultFileHeader[], tag: string): VaultFileHeader | undefined {
  let top: VaultFileHeader | undefined;
  for (const h of headers) if (h.tag === tag && (!top || newerFile(h, top))) top = h;
  return top;
}

/** Whether copies changed at `a` are later than copies changed at `b`: the later reading, then the larger copies as sorted JSON. */
export function laterCopies(a: Pick<VaultFileBody, 'wraps' | 'at'>, b: Pick<VaultFileBody, 'wraps' | 'at'>): boolean {
  const byAt = compareHlc(a.at, b.at);
  if (byAt !== 0) return byAt > 0;
  return sortedJson(a.wraps.map(pickWrap)) > sortedJson(b.wraps.map(pickWrap));
}

/** The copies of M this device holds, and the reading of when they last changed (undefined: never known). */
export interface HeldWraps {
  readonly wraps: readonly StoredWrap[];
  readonly at?: Hlc;
}

export type AdoptResult =
  | {
    /** the copies to hold from now on */
    readonly wraps: readonly StoredWrap[];
    readonly at: Hlc | undefined;
    /** the vault row's generation to store: one on when the copies changed */
    readonly generation: number;
    /** the copies changed: say once "your passphrase was changed on the other device; use the new one here too" */
    readonly changed: boolean;
    /**
     * the first copies this device holds (it joined by approval, which hands no copy of M on): taken at the writer's
     * generation, never one above it, and nothing to say: the passphrase did not change, this device only learnt it
     */
    readonly first?: true;
  }
  /**
   * not-our-master: the file isn't one this device's own M opens, of its own vault and master key; version: a newer
   * app wrote it; removed: its writer (the file name's name id) is on the removed list; ahead: its reading is more
   * than DRIFT_MS ahead of this device's clock (read it again later)
   */
  | { readonly refused: 'not-our-master' | 'version' | 'removed' | 'ahead' };

/** What adoption checks a file against: every device removed (unionRemoved) and this device's wall clock, ms. */
export interface AdoptContext {
  readonly removed: readonly RemovedEntry[];
  readonly now: number;
}

/**
 * What this full device does with another device's vault file. Its copies of M are taken only from a
 * file whose row opens under this device's own M (`master`, M's HKDF import) and is this vault's, under
 * the same master key; anything else is refused. They replace the held copies when they changed later:
 * the later reading `at`, then the larger copies as sorted JSON, so two changes made apart settle the same
 * way on every device whatever order the files are read in. Copies are compared by when they changed,
 * not by the file's generation: a generation counts every change to the writer's own row (a new S
 * version too), so a device with more such changes but older copies would otherwise take a passphrase
 * change back. Refused (R3-4): a file of a removed device (it may still hold M and so make copies under a
 * passphrase only it knows), and a reading more than DRIFT_MS ahead of `ctx.now`, which would otherwise win
 * every later comparison.
 */
export async function adoptWraps(mine: StoredVault, master: CryptoKey, theirs: Uint8Array, held: HeldWraps, ctx: AdoptContext): Promise<AdoptResult> {
  let read: ReadVaultFile;
  try {
    read = await readVaultFile(theirs);
  } catch (e) {
    if (e instanceof FileRefused) return { refused: e.reason === 'version' ? 'version' : 'not-our-master' };
    throw e;
  }
  const { header } = read;
  if (header.tag !== (await vaultTag(mine.vault_id)) || header.wraps.some(w => w.kid !== mine.kid)) return { refused: 'not-our-master' };
  if (isRemoved(ctx.removed, { nameId: header.name })) return { refused: 'removed' };
  let body: VaultFileBody;
  try {
    body = await read.open(master);
  } catch (e) {
    if (e instanceof FileRefused) return { refused: 'not-our-master' };
    throw e;
  }
  const { row } = body;
  if (row.vault_id !== mine.vault_id || row.kid !== mine.kid) return { refused: 'not-our-master' };
  if (body.at.t > ctx.now + DRIFT_MS) return { refused: 'ahead' };
  const kept = { wraps: held.wraps, at: held.at, generation: mine.generation, changed: false };
  const theirText = sortedJson(body.wraps), heldText = sortedJson(held.wraps.map(pickWrap));
  if (held.wraps.length === 0) return { wraps: body.wraps, at: body.at, generation: Math.max(mine.generation, row.generation), changed: true, first: true };
  const later = held.at === undefined || laterCopies(body, { wraps: held.wraps, at: held.at });
  if (!later) return kept;
  if (theirText === heldText) return { ...kept, at: body.at };
  return { wraps: body.wraps, at: body.at, generation: mine.generation + 1, changed: true };
}
