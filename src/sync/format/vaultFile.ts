import { sortedJson } from '../../vault/aad.ts';
import { utf8Bytes } from '../../vault/encoding.ts';
import { gcmOpen, gcmSeal, IV_BYTES, sameBytes, TAG_BYTES } from '../../vault/gcm.ts';
import { PURPOSES } from '../../vault/purposes.ts';
import { systemRandom, type Random } from '../../vault/random.ts';
import type { StoredVault, StoredWrap } from '../../vault/stored.ts';
import { compareHlc, isHlc, type Hlc } from '../merge/hlc.ts';
import { isNameId, isVaultTag, vaultTag } from './names.ts';
import { BUCKETS, FileRefused } from './sealed.ts';

// The vault file, `dc1.<tag>.<nameId>.vault` (design §3.4, §4.2, §4.3; F1, F22, R2-17): what lets a full
// device join with the passphrase or the recovery code from the folder alone. It is the one file not
// sealed under S, since a device joining this way has no S yet. It follows the backup file's pattern:
//
//   u32 BE header length | header | 12-byte IV | AES-256-GCM(K, aad = header) of plain
//   header = sorted JSON { f: 1, kind: 'vault', tag, name, generation, at: [t, c], wraps: [passphrase, recovery] }
//   plain  = u32 BE body length | sorted JSON of the vault row | zero padding to 4, 16, 64, 256 or 1024 KiB
//   K      = HKDF-SHA256 over M, empty salt, info dc/vaultfile/v1
//
// The two copies of M ride in the plain header, as in a backup: they are already protected by the slow
// passphrase stretch (the same offline-guessing exposure the backup in Google has, §3.3). The vault row,
// with W, R, every S version and VK wrapped under M, is sealed under a key only M gives, the header bound
// in. `generation` is the row's, which goes up on any change to it or to a copy of M, so a passphrase
// joiner taking the newest file never gets a stale S. `at` is the order clock's reading when these copies
// of M last changed: where this device changed them, or the reading of the file it adopted them from.
// A device replaces its file by making a new one and deleting the old (never updating it in place, so no
// old revision keeps old copies, R2-17); only full devices write or adopt one.

export const VAULT_FILE_INFO = PURPOSES.vaultFile;
export const VAULT_FILE_V = 1;
/** The longest header read. A header holds two copies of M; it is under 1.5 KiB. */
export const MAX_VAULT_HEADER = 8192;

export interface VaultFileHeader {
  readonly f: 1;
  readonly kind: 'vault';
  readonly tag: string;
  /** the writer's name id */
  readonly name: string;
  /** the vault row's generation */
  readonly generation: number;
  /** the order clock's reading [t, c] when these copies of M last changed */
  readonly at: readonly [number, number];
  /** the passphrase copy, then the recovery-code copy */
  readonly wraps: readonly StoredWrap[];
}

export interface ReadVaultFile {
  readonly header: VaultFileHeader;
  /** the vault row, opened under M's HKDF import; rejects with FileRefused: 'seal' under any other key, 'shape' for a row that isn't one or doesn't match the header */
  open(master: CryptoKey): Promise<StoredVault>;
}

const LEN_BYTES = 4;
const HEADER_KEYS = ['at', 'f', 'generation', 'kind', 'name', 'tag', 'wraps'];
const WRAP_KEYS = ['created_at', 'ct', 'generation', 'iv', 'kdf', 'kid', 'method', 'updated_at'];
const ROW_KEYS = ['created_at', 'generation', 'key', 'keys', 'kid', 'updated_at', 'vault_id'];
const ROW_OPTIONAL = ['sync_origin'];
const METHODS = ['passphrase', 'recovery'] as const;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const isText = (v: unknown): v is string => typeof v === 'string' && v !== '';
const hasKeys = (v: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): boolean =>
  required.every(k => v[k] !== undefined) && Object.keys(v).every(k => (required.includes(k) || optional.includes(k)) && v[k] !== undefined);

function isWrap(v: unknown, method: 'passphrase' | 'recovery'): v is StoredWrap {
  if (!isObject(v) || !hasKeys(v, WRAP_KEYS)) return false;
  return v.method === method && isText(v.kid) && isCount(v.generation) && (v.generation as number) >= 1 && isObject(v.kdf)
    && isText(v.iv) && isText(v.ct) && isCount(v.created_at) && isCount(v.updated_at);
}

/** Exactly a header of this format: both copies of M, of one master key, made at or before this generation. */
function isHeader(v: unknown): v is VaultFileHeader {
  if (!isObject(v) || !hasKeys(v, HEADER_KEYS)) return false;
  if (v.f !== VAULT_FILE_V || v.kind !== 'vault' || !isVaultTag(v.tag) || !isNameId(v.name)) return false;
  if (!isCount(v.generation) || v.generation < 1) return false;
  if (!Array.isArray(v.at) || v.at.length !== 2 || !isHlc({ t: v.at[0], c: v.at[1] })) return false;
  const wraps = v.wraps;
  if (!Array.isArray(wraps) || wraps.length !== METHODS.length) return false;
  if (!METHODS.every((m, i) => isWrap(wraps[i], m))) return false;
  const [p, r] = wraps as StoredWrap[];
  return p !== undefined && r !== undefined && p.kid === r.kid && p.generation <= v.generation && r.generation <= v.generation;
}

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
 * when these copies of M last changed. The file is opened back before it is returned, so one that
 * wouldn't open is never written. Throws a TypeError for anything a reader would refuse: a tag that isn't
 * this vault's, copies of M that aren't exactly the passphrase copy then the recovery copy of the row's
 * own master key, a row that isn't one. `random` gives the IV; only a test pins it.
 */
export async function writeVaultFile(vault: StoredVault, wraps: readonly StoredWrap[], nameId: string, tag: string, master: CryptoKey, at: Hlc, random: Random = systemRandom): Promise<Uint8Array> {
  if (!isVaultRow(vault)) throw new TypeError('not a vault row');
  if (!isHlc(at)) throw new TypeError('not a clock reading');
  if (!isVaultTag(tag) || tag !== (await vaultTag(vault.vault_id))) throw new TypeError('the tag is not this vault\'s');
  const header = { f: VAULT_FILE_V, kind: 'vault', tag, name: nameId, generation: vault.generation, at: [at.t, at.c], wraps: wraps.map(pickWrap) };
  if (!isHeader(header)) throw new TypeError('not a vault file header');
  if (header.wraps.some(w => w.kid !== vault.kid)) throw new TypeError('copies of another master key');
  const key = await bodyKey(master, ['encrypt', 'decrypt']);
  const headerBytes = utf8Bytes(sortedJson(header));
  if (headerBytes.length > MAX_VAULT_HEADER) throw new TypeError('a vault file header is too long');
  const json = utf8Bytes(sortedJson(vault));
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
        let row: unknown;
        let json: string;
        try {
          json = new TextDecoder('utf-8', { fatal: true }).decode(plain.subarray(LEN_BYTES, end));
          row = JSON.parse(json);
        } catch {
          throw new FileRefused('shape');
        }
        // the row the header speaks for: its generation, its master key, its vault's tag
        if (!isVaultRow(row) || sortedJson(row) !== json) throw new FileRefused('shape');
        if (row.generation !== header.generation || header.wraps.some(w => w.kid !== row.kid)) throw new FileRefused('shape');
        if ((await vaultTag(row.vault_id)) !== header.tag) throw new FileRefused('shape');
        return row;
      } finally {
        plain.fill(0);
      }
    },
  };
}

const atOf = (h: Pick<VaultFileHeader, 'at'>): Hlc => ({ t: h.at[0], c: h.at[1] });

/** Whether `a` is newer than `b` as a whole file: the higher generation, then the later reading, then the larger name id. */
function newerFile(a: VaultFileHeader, b: VaultFileHeader): boolean {
  if (a.generation !== b.generation) return a.generation > b.generation;
  const byAt = compareHlc(atOf(a), atOf(b));
  if (byAt !== 0) return byAt > 0;
  return a.name > b.name;
}

/**
 * The file a passphrase joiner takes for this vault: the highest generation (its row has every S version
 * any file of the vault holds once all devices are in step), then the later reading, then the larger
 * name id, so every device picks the same one. Headers of other vaults are ignored.
 */
export function newestVaultFile(headers: readonly VaultFileHeader[], tag: string): VaultFileHeader | undefined {
  let top: VaultFileHeader | undefined;
  for (const h of headers) if (h.tag === tag && (!top || newerFile(h, top))) top = h;
  return top;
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
  }
  /** not-our-master: the file isn't one this device's own M opens, of its own vault and master key; version: a newer app wrote it */
  | { readonly refused: 'not-our-master' | 'version' };

/**
 * What this full device does with another device's vault file. Its copies of M are taken only from a
 * file whose row opens under this device's own M (`master`, M's HKDF import) and is this vault's, under
 * the same master key; anything else is refused. They replace the held copies when they changed later:
 * the later reading `at`, then the larger copies as sorted JSON, so two changes made apart settle the same
 * way on every device whatever order the files are read in. Copies are compared by when they changed,
 * not by the file's generation: a generation counts every change to the writer's own row (a new S
 * version too), so a device with more such changes but older copies would otherwise take a passphrase
 * change back.
 */
export async function adoptWraps(mine: StoredVault, master: CryptoKey, theirs: Uint8Array, held: HeldWraps): Promise<AdoptResult> {
  let read: ReadVaultFile;
  try {
    read = await readVaultFile(theirs);
  } catch (e) {
    if (e instanceof FileRefused) return { refused: e.reason === 'version' ? 'version' : 'not-our-master' };
    throw e;
  }
  const { header } = read;
  if (header.tag !== (await vaultTag(mine.vault_id)) || header.wraps.some(w => w.kid !== mine.kid)) return { refused: 'not-our-master' };
  let row: StoredVault;
  try {
    row = await read.open(master);
  } catch (e) {
    if (e instanceof FileRefused) return { refused: 'not-our-master' };
    throw e;
  }
  if (row.vault_id !== mine.vault_id || row.kid !== mine.kid) return { refused: 'not-our-master' };
  const kept = { wraps: held.wraps, at: held.at, generation: mine.generation, changed: false };
  const theirAt = atOf(header);
  const theirText = sortedJson(header.wraps), heldText = sortedJson(held.wraps.map(pickWrap));
  const byAt = held.at === undefined ? 1 : compareHlc(theirAt, held.at);
  const later = byAt > 0 || (byAt === 0 && theirText > heldText);
  if (!later) return kept;
  if (theirText === heldText) return { ...kept, at: theirAt };
  return { wraps: header.wraps, at: theirAt, generation: mine.generation + 1, changed: true };
}
