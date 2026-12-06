import { sortedJson } from '../../vault/aad.ts';
import { utf8Bytes } from '../../vault/encoding.ts';
import { gcmOpen, gcmSeal, IV_BYTES, TAG_BYTES } from '../../vault/gcm.ts';
import { systemRandom, type Random } from '../../vault/random.ts';
import { isFileNumber, isNameId, isSyncKeyId, isVaultTag, type FileKind } from './names.ts';

// The one layout of every file this vault puts into Drive, except the vault file (design §4.3, plan
// ruling P5):
//
//   u32 BE header length | header | 12-byte IV | AES-256-GCM(S, aad = header) of plain
//   plain = [64-byte signature]? | u32 BE gzip length | gzip(JSON content) | zero padding
//
// The header is plain sorted JSON: the format version, the file's kind, the vault tag, the writer's
// name id, the segment number or sequence, and the id of the S version it is sealed under. It is
// the AAD, so a changed header fails the seal, and for a signed kind it is signed too, so a holder
// of S who re-seals another device's body under a new header still fails the signature (R2-3).
// The signature is ECDSA P-256 SHA-256 (P1363, 64 bytes) over header | u32 | gzip. The padding
// takes plain to the first of 4, 16, 64, 256 or 1024 KiB that holds it, so a file's size says
// little about how much was written. The gzip's OS byte is written as 255 ("unknown"), so that byte at
// least never names the writing system; the compressed bytes themselves may still differ between zlib
// builds (Node's, Chromium's), so nothing may rely on two systems making the same file (R3-11): a digest
// covers the exact bytes one writer made.
//
// The forward rule (Task 6.3): any change to a sealed kind's header, padding sizes or body keys bumps
// `f`. A reader meeting a higher `f` refuses the file as 'version' before using any key, and the engine
// stops that writer's files for an update and keeps its place (pull.ts): a newer file is never taken
// for damage and never passed over. The one exception is the manifest's `x` part (manifest.ts), which
// holds only what an older reader may safely ignore.

export type SealedKind = Exclude<FileKind, 'vault' | 'join'>;

export interface FileHeader {
  readonly f: 1;
  readonly kind: FileKind;
  readonly tag: string;
  /** the writer's name id: every kind but the removed list */
  readonly name?: string;
  /** seg and relay: the file's number */
  readonly n?: number;
  /** manifest (required), removed list and skey (optional): a sequence that only goes up */
  readonly seq?: number;
  /** the id of the S version the file is sealed under */
  readonly s: string;
}

export type FileRefusal = 'shape' | 'version' | 'key' | 'seal' | 'signature' | 'size';

/** A file that did not open, and why. Nothing of it may be used. */
export class FileRefused extends Error {
  readonly reason: FileRefusal;
  constructor(reason: FileRefusal) {
    super(`a sync file was refused: ${reason}`);
    this.name = 'FileRefused';
    this.reason = reason;
  }
}

export const FORMAT_V = 1;
/** The sizes plain is padded to, in bytes: 4, 16, 64, 256 and 1024 KiB. */
export const BUCKETS: readonly number[] = Object.freeze([4, 16, 64, 256, 1024].map(k => k * 1024));
export const SIG_BYTES = 64;
const LEN_BYTES = 4;
/** The most gzip bytes a file holds: the largest bucket less a signature and the length. */
export const MAX_CONTENT = 1024 * 1024 - SIG_BYTES - LEN_BYTES;
/** The longest header read. Every header the app writes is under 200 bytes. */
export const MAX_HEADER = 1024;
/** The most bytes a file's content may inflate to: a gzip bomb stops here, not in memory. */
export const MAX_INFLATED = 16 * 1024 * 1024;

/**
 * The kinds whose plain starts with their writer's signature. Segments and relay files are bound by
 * digest instead. A certificate file isn't signed as a file: its content is the certificate as VK
 * signed it (cert.ts), and that signature is what a reader trusts. A words-off device holds no VK,
 * yet uploads its own certificate file, and a file signature by the device's own key would need the
 * certificate to check it. The removed list is the same (Task 3.5): its content is the list as VK
 * signed it (removed.ts), one signature that also travels in join answers and is kept on the device.
 */
export const SIGNED_KINDS: ReadonlySet<SealedKind> = new Set<SealedKind>(['manifest', 'skey']);

const SIG = { name: 'ECDSA', hash: 'SHA-256' } as const;
type Need = 'required' | 'optional' | 'absent';
const FIELDS: Readonly<Record<SealedKind, { readonly name: Need; readonly n: Need; readonly seq: Need }>> = {
  manifest: { name: 'required', n: 'absent', seq: 'required' },
  seg: { name: 'required', n: 'required', seq: 'absent' },
  relay: { name: 'required', n: 'required', seq: 'absent' },
  cert: { name: 'required', n: 'absent', seq: 'absent' },
  removed: { name: 'absent', n: 'absent', seq: 'optional' },
  skey: { name: 'required', n: 'absent', seq: 'optional' },
};
const KEYS = new Set(['f', 'kind', 'tag', 'name', 'n', 'seq', 's']);

const isSealedKind = (v: unknown): v is SealedKind => typeof v === 'string' && Object.hasOwn(FIELDS, v);

/** Whether a value is a header of the current format, exactly: every field it must have, none it mustn't. */
function isHeader(h: unknown): h is FileHeader & { readonly kind: SealedKind } {
  if (typeof h !== 'object' || h === null || Array.isArray(h)) return false;
  const r = h as Record<string, unknown>;
  if (!Object.keys(r).every(k => KEYS.has(k) && r[k] !== undefined)) return false;
  if (r.f !== FORMAT_V || !isSealedKind(r.kind) || !isVaultTag(r.tag) || !isSyncKeyId(r.s)) return false;
  const need = FIELDS[r.kind];
  const fits = (key: 'name' | 'n' | 'seq', ok: (v: unknown) => boolean) =>
    r[key] === undefined ? need[key] !== 'required' : need[key] !== 'absent' && ok(r[key]);
  return fits('name', isNameId) && fits('n', isFileNumber) && fits('seq', v => Number.isSafeInteger(v) && (v as number) >= 0);
}

/** The bucket a plain of this many bytes is padded to, or undefined if none holds it. */
export function bucketFor(length: number): number | undefined {
  return BUCKETS.find(size => size >= length);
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

async function pipe(bytes: Uint8Array, stream: CompressionStream | DecompressionStream, max: number): Promise<Uint8Array<ArrayBuffer> | 'size'> {
  // a copy, so the Blob gets bytes backed by their own ArrayBuffer
  const reader = new Blob([bytes.slice()]).stream().pipeThrough(stream).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      return 'size';
    }
    chunks.push(value);
  }
  return concat(...chunks);
}

/** The content as the layout writes it: sorted JSON, gzip, the OS byte set to 255. */
async function gzipContent(content: unknown): Promise<Uint8Array<ArrayBuffer>> {
  const json = typeof content === 'function' || content === undefined ? undefined : sortedJson(content);
  if (typeof json !== 'string') throw new TypeError('sync file content must be JSON');
  const gz = await pipe(utf8Bytes(json), new CompressionStream('gzip'), Number.MAX_SAFE_INTEGER);
  if (gz === 'size') throw new TypeError('unreachable: no limit on writing');
  gz[9] = 0xff;
  return gz;
}

/**
 * How many gzip bytes this content takes in a file: exactly what sealFile measures against
 * MAX_CONTENT. A writer splitting a batch measures with it.
 */
export async function contentLength(content: unknown): Promise<number> {
  return (await gzipContent(content)).length;
}

/**
 * A sealed file of this header and content. The content is written as sorted JSON. A signed kind
 * needs its writer's ECDSA P-256 private key and no other kind takes one. Throws a TypeError for a
 * header or content that isn't one, and FileRefused('size') for content whose gzip is over
 * MAX_CONTENT: the caller splits it. `random` gives the IV; only a test pins it.
 */
export async function sealFile(h: FileHeader, content: unknown, s: CryptoKey, signer?: CryptoKey, random: Random = systemRandom): Promise<Uint8Array<ArrayBuffer>> {
  if (!isHeader(h)) throw new TypeError('not a sync file header');
  if (SIGNED_KINDS.has(h.kind) !== (signer !== undefined)) throw new TypeError(`a ${h.kind} file is ${SIGNED_KINDS.has(h.kind) ? '' : 'not '}signed`);
  const headerBytes = utf8Bytes(sortedJson(h));
  if (headerBytes.length > MAX_HEADER) throw new TypeError('a sync file header is too long');
  const gz = await gzipContent(content);
  if (gz.length > MAX_CONTENT) throw new FileRefused('size');
  const len = u32(gz.length);
  const sig = signer ? new Uint8Array(await crypto.subtle.sign(SIG, signer, concat(headerBytes, len, gz))) : new Uint8Array(0);
  if (sig.length !== (signer ? SIG_BYTES : 0)) throw new TypeError('the signer is not an ECDSA P-256 key');
  const body = concat(sig, len, gz);
  const plain = new Uint8Array(bucketFor(body.length) ?? 0);
  plain.set(body);
  const iv = random(IV_BYTES);
  if (iv.length !== IV_BYTES) throw new TypeError('an IV is 12 bytes');
  const ct = await gcmSeal(s, iv, headerBytes, plain);
  plain.fill(0);
  body.fill(0);
  return concat(u32(headerBytes.length), headerBytes, iv, ct);
}

export interface OpenKeys {
  /** a version of S by its id, or undefined if this device doesn't hold it */
  readonly s: (id: string) => CryptoKey | undefined;
  /** for a signed kind: the public key its writer signs with, as the header names the writer */
  readonly verifier?: (h: FileHeader) => CryptoKey | undefined;
}

export interface OpenedFile {
  readonly header: FileHeader;
  /** the header exactly as it was in the file */
  readonly headerBytes: Uint8Array;
  readonly content: unknown;
}

/**
 * A file's header and content. Rejects with FileRefused: 'version' for a newer format, 'shape' for
 * a frame, header, padding, gzip or JSON that isn't the layout, 'size' for a sealed part that isn't a
 * bucket or content that inflates past MAX_INFLATED, 'key' for an S version or writer's key this
 * device doesn't hold, 'seal' for bytes that don't open under S with this header, 'signature' for a
 * signed kind whose signature isn't its writer's over this header and content. The header is
 * checked before any key is used, and the signature before the content is inflated.
 */
export async function openFile(bytes: Uint8Array, keys: OpenKeys): Promise<OpenedFile> {
  if (bytes.length < LEN_BYTES) throw new FileRefused('shape');
  const hlen = readU32(bytes, 0);
  if (hlen === 0 || hlen > MAX_HEADER || bytes.length < LEN_BYTES + hlen) throw new FileRefused('shape');
  const headerBytes = bytes.slice(LEN_BYTES, LEN_BYTES + hlen);
  const header = parseHeader(headerBytes);
  const sealed = bytes.length - LEN_BYTES - hlen - IV_BYTES - TAG_BYTES;
  if (!BUCKETS.includes(sealed)) throw new FileRefused('size');
  const s = keys.s(header.s);
  if (!s) throw new FileRefused('key');
  const iv = bytes.slice(LEN_BYTES + hlen, LEN_BYTES + hlen + IV_BYTES);
  const plain = await gcmOpen(s, iv, headerBytes, bytes.slice(LEN_BYTES + hlen + IV_BYTES));
  if (!plain) throw new FileRefused('seal');
  try {
    const signed = SIGNED_KINDS.has(header.kind as SealedKind);
    const at = signed ? SIG_BYTES : 0;
    const len = readU32(plain, at);
    const end = at + LEN_BYTES + len;
    if (end > plain.length || len > MAX_CONTENT || !plain.subarray(end).every(b => b === 0)) throw new FileRefused('shape');
    const gz = plain.slice(at + LEN_BYTES, end);
    if (signed) {
      const verifier = keys.verifier?.(header);
      if (!verifier) throw new FileRefused('key');
      let good = false;
      try {
        good = await crypto.subtle.verify(SIG, verifier, plain.subarray(0, SIG_BYTES), concat(headerBytes, plain.subarray(at, at + LEN_BYTES), gz));
      } catch {
        good = false;
      }
      if (!good) throw new FileRefused('signature');
    }
    let json: Uint8Array | 'size';
    try {
      json = await pipe(gz, new DecompressionStream('gzip'), MAX_INFLATED);
    } catch {
      throw new FileRefused('shape');
    }
    if (json === 'size') throw new FileRefused('size');
    let content: unknown;
    try {
      content = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(json));
    } catch {
      throw new FileRefused('shape');
    }
    return { header, headerBytes, content };
  } finally {
    plain.fill(0);
  }
}

/** The header, read: exactly the canonical text of a header of this format, or a refusal. */
function parseHeader(bytes: Uint8Array): FileHeader {
  let text: string;
  let parsed: unknown;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    parsed = JSON.parse(text);
  } catch {
    throw new FileRefused('shape');
  }
  const f = typeof parsed === 'object' && parsed !== null ? (parsed as { f?: unknown }).f : undefined;
  if (Number.isSafeInteger(f) && (f as number) > FORMAT_V) throw new FileRefused('version');
  if (!isHeader(parsed) || sortedJson(parsed) !== text) throw new FileRefused('shape');
  return parsed;
}
