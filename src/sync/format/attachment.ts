import { sortedJson } from '../../vault/aad.ts';
import { utf8Bytes } from '../../vault/encoding.ts';
import { gcmOpen, gcmSeal, IV_BYTES, TAG_BYTES } from '../../vault/gcm.ts';
import { systemRandom, type Random } from '../../vault/random.ts';
import { isNameId, isVaultTag } from './names.ts';
import { FileRefused } from './sealed.ts';

// One piece of a photo or a clip in Drive: a new layout beside sealed.ts, not a change to it (the
// attachment lane's sketch, sync-0.2 attachments-room §5).
//
//   u32 BE header length | header | 12-byte IV | AES-256-GCM(the attachment's key, aad = header) of plain
//   plain = the piece's bytes | zero fill (the last piece only) up to the next multiple of its step
//
// The header is plain sorted JSON: the format version, the word `att`, the vault tag, the attachment
// id, the piece number and the piece count. It is the AAD, and a reader builds it from where it
// expects the piece to be, so a piece moved to another attachment, number or count does not open.
// The key is the attachment's own (a random 256-bit key held in its row, under W); the IV is fresh
// for every seal, and only a test pins it. Media is not compressed: it already is.
//
// A piece holds at most PIECE_BYTES, so every upload stays under Drive's 5 MB multipart limit with
// the create call the app already has. Every piece but the last is exactly PIECE_BYTES; the last is
// filled up to the next multiple of its type's step, so its size says little about the picture. The
// row's `bytes` says where the real content ends. Every step divides PIECE_BYTES, so a fill never
// takes a piece past it.
//
// The name, dc1.<tag>.<nameId>.att.<attId>.<k>, has six dot-parts, so a 0.2.0 reader's parseName
// refuses it and the file is ignored and never deleted by such a device.
//
// The forward rule: a change to the header, the steps or the layout bumps `f`; a reader meeting a
// higher `f` refuses the piece as 'version' before using any key.

export const ATT_FORMAT = 1;
export const PIECE_BYTES = 4 * 1024 * 1024;
/** The fill steps: a photo's and a clip's; `small` (a small picture's) is named for later and unused in 0.3.0. */
export const STEPS = Object.freeze({ small: 16 * 1024, photo: 64 * 1024, clip: 256 * 1024 } as const);
/** The most pieces one attachment has: k is written with four digits. */
export const MAX_PIECES = 9999;

export type PieceType = 'photo' | 'clip';
/** Where a piece belongs: its vault, its attachment, its number (from 1) of how many, and its attachment's type. */
export interface PiecePlace { readonly vaultTag: string; readonly attId: string; readonly k: number; readonly n: number; readonly type: PieceType }

const LEN_BYTES = 4;
const isPieceType = (v: unknown): v is PieceType => v === 'photo' || v === 'clip';
/** An attachment id: 128 random bits as 32 lowercase hex characters, never a hash of what it holds. */
export const isAttId = isNameId;
const isPieceNumber = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= MAX_PIECES;

function checkPlace(p: PiecePlace): void {
  if (!isVaultTag(p.vaultTag) || !isAttId(p.attId) || !isPieceNumber(p.k) || !isPieceNumber(p.n) || p.k > p.n || !isPieceType(p.type)) {
    throw new TypeError('not the place of an attachment piece');
  }
}

/** The header a piece at this place carries, as bytes. */
function headerOf(p: PiecePlace): Uint8Array<ArrayBuffer> {
  return utf8Bytes(sortedJson({ att: p.attId, f: ATT_FORMAT, k: p.k, kind: 'att', n: p.n, tag: p.vaultTag }));
}

/** The longest header: the most pieces. */
const MAX_HEADER = headerOf({ vaultTag: '0'.repeat(20), attId: '0'.repeat(32), k: MAX_PIECES, n: MAX_PIECES, type: 'photo' }).length;

/** The most bytes a sealed piece takes: a full piece, the frame, the longest header, the IV and the tag. */
export function maxPieceFile(): number {
  return LEN_BYTES + MAX_HEADER + IV_BYTES + PIECE_BYTES + TAG_BYTES;
}

/** The length a last piece of `length` bytes is sealed at: the next multiple of its type's step. */
export function filledLength(length: number, type: PieceType): number {
  const step = STEPS[type];
  return Math.ceil(length / step) * step;
}

const u32 = (n: number): Uint8Array<ArrayBuffer> => {
  const b = new Uint8Array(LEN_BYTES);
  new DataView(b.buffer).setUint32(0, n);
  return b;
};

function concat(...parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

const isAesGcm256 = (k: CryptoKey) => k.algorithm.name === 'AES-GCM' && (k.algorithm as AesKeyAlgorithm).length === 256;

/**
 * A piece sealed at its place. Every piece but the last must be exactly PIECE_BYTES; the last holds
 * 1 to PIECE_BYTES bytes and is filled to its step inside the seal. Throws a TypeError for a place,
 * key or length that a piece can't have. `random` gives the IV; the app never passes it.
 */
export async function sealPiece(key: CryptoKey, place: PiecePlace, bytes: Uint8Array, random: Random = systemRandom): Promise<Uint8Array<ArrayBuffer>> {
  checkPlace(place);
  if (!isAesGcm256(key)) throw new TypeError('an attachment key is AES-256-GCM');
  const last = place.k === place.n;
  if (last ? bytes.length < 1 || bytes.length > PIECE_BYTES : bytes.length !== PIECE_BYTES) {
    throw new TypeError(last ? 'a last piece holds 1 byte to 4 MiB' : 'every piece but the last holds exactly 4 MiB');
  }
  const plain = new Uint8Array(last ? filledLength(bytes.length, place.type) : PIECE_BYTES);
  plain.set(bytes);
  const header = headerOf(place);
  const iv = random(IV_BYTES);
  if (iv.length !== IV_BYTES) throw new TypeError('an IV is 12 bytes');
  const ct = await gcmSeal(key, iv, header, plain);
  plain.fill(0);
  return concat(u32(header.length), header, iv, ct);
}

/**
 * A piece's plain bytes, the fill included (joinPieces cuts it). Rejects with FileRefused: 'shape'
 * for a frame or header that isn't the layout, 'version' for a newer format (before the key is
 * used), 'size' for a sealed length no seal makes, 'seal' for a piece of another place or key, or
 * changed bytes.
 */
export async function openPiece(key: CryptoKey, place: PiecePlace, file: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  checkPlace(place);
  if (file.length < LEN_BYTES) throw new FileRefused('shape');
  const hlen = new DataView(file.buffer, file.byteOffset, LEN_BYTES).getUint32(0);
  if (hlen === 0 || hlen > MAX_HEADER || file.length < LEN_BYTES + hlen + IV_BYTES + TAG_BYTES) throw new FileRefused('shape');
  const headerBytes = file.slice(LEN_BYTES, LEN_BYTES + hlen);
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(headerBytes));
  } catch {
    throw new FileRefused('shape');
  }
  const f = typeof parsed === 'object' && parsed !== null ? (parsed as { f?: unknown }).f : undefined;
  if (Number.isSafeInteger(f) && (f as number) > ATT_FORMAT) throw new FileRefused('version');
  const expected = headerOf(place);
  if (headerBytes.length !== expected.length || !headerBytes.every((b, i) => b === expected[i])) throw new FileRefused('seal');
  const sealed = file.length - LEN_BYTES - hlen - IV_BYTES - TAG_BYTES;
  const step = STEPS[place.type];
  const fits = place.k === place.n ? sealed >= step && sealed <= PIECE_BYTES && sealed % step === 0 : sealed === PIECE_BYTES;
  if (!fits) throw new FileRefused('size');
  const iv = file.slice(LEN_BYTES + hlen, LEN_BYTES + hlen + IV_BYTES);
  const plain = await gcmOpen(key, iv, expected, file.slice(LEN_BYTES + hlen + IV_BYTES));
  if (!plain) throw new FileRefused('seal');
  return plain;
}

/** The attachment's bytes from its pieces' plain bytes, in order, cut at the row's `bytes`. The fill must be zeros. */
export function joinPieces(plains: readonly Uint8Array[], bytes: number): Uint8Array<ArrayBuffer> {
  if (plains.length === 0 || plains.slice(0, -1).some(p => p.length !== PIECE_BYTES)) throw new FileRefused('shape');
  const before = (plains.length - 1) * PIECE_BYTES;
  const last = plains[plains.length - 1]!;
  if (!Number.isSafeInteger(bytes) || bytes <= before || bytes > before + last.length) throw new FileRefused('shape');
  if (!last.subarray(bytes - before).every(b => b === 0)) throw new FileRefused('shape');
  return concat(...plains).slice(0, bytes);
}

/** Bytes cut into pieces of `size` (PIECE_BYTES by default): every piece full but the last. Nothing gives no piece. */
export function cut(bytes: Uint8Array, size: number = PIECE_BYTES): Uint8Array<ArrayBuffer>[] {
  if (!Number.isInteger(size) || size < 1) throw new TypeError('a piece size is a whole number of bytes');
  const out: Uint8Array<ArrayBuffer>[] = [];
  for (let at = 0; at < bytes.length; at += size) out.push(bytes.slice(at, at + size));
  return out;
}

/** A piece's name in Drive: dc1.<tag>.<nameId>.att.<attId>.<k>, k with four digits. */
export function pieceName(tag: string, nameId: string, attId: string, k: number): string {
  if (!isVaultTag(tag) || !isNameId(nameId) || !isAttId(attId) || !isPieceNumber(k)) throw new TypeError('not the parts of a piece name');
  return `dc1.${tag}.${nameId}.att.${attId}.${String(k).padStart(4, '0')}`;
}

/** The SHA-256 of each sealed piece as lowercase hex, in order: what the row's `chunks` holds. */
export async function digests(pieces: readonly Uint8Array[]): Promise<string[]> {
  return Promise.all(pieces.map(async p => {
    const d = new Uint8Array(await crypto.subtle.digest('SHA-256', p.slice()));
    return Array.from(d, b => b.toString(16).padStart(2, '0')).join('');
  }));
}
