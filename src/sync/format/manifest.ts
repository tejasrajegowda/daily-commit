import { sortedJson } from '../../vault/aad.ts';
import { utf8Bytes } from '../../vault/encoding.ts';
import type { Certificate } from '../keys/cert.ts';
import { sealingVersion, type SyncKeys } from '../keys/syncKeys.ts';
import { READS_LINE_VERSION, READS_PAYLOAD_VERSION } from '../merge/lineV2.ts';
import { isFileNumber, isNameId, isVaultTag, vaultTag } from './names.ts';
import { FileRefused, FORMAT_V, openFile, sealFile, type FileHeader, type FileRefusal } from './sealed.ts';

// A device's manifest: the index of its files in Drive (design §3.6, §4.1, §4.2). It lists every
// segment and relay segment the device has published, each bound by the SHA-256 of its bytes, and
// the highest manifest sequence it has seen from each other device. The device signs it with its
// own signing key over the exact plain header and body (sealed.ts), and its sequence only goes up.
//
// Every device holds S, so any of them could re-seal a manifest body under a new header. Readers
// therefore trust only what the signature covers: the name id, vault tag and sequence are read from
// the signed header, never from the file name or any other copy (R2-3), and the file name must
// agree with them. The signing key comes from the certificate of the name id in the file name,
// signed with VK. The device id and certificate serial travel only inside the sealed body (a device
// id is uuid v7, whose first bits are when the install was made), and must be the certificate's.
// A sequence below the one a reader already holds is a rollback (F20); a removed device's manifest
// past its watermark is refused (§3.5).
//
// Room for later releases (Task 6.3): the body may carry one more part, `x`, a JSON object of at most
// 16 KiB as sorted JSON, signed with the rest. This app always writes `x.reads` (the file format, line
// and payload versions it reads, so a newer device can tell when every device reads a new format) and
// otherwise never reads `x`. `x` holds only what an older reader may safely ignore; anything it must
// understand bumps `f` (sealed.ts), and an older reader then stops this writer's files for an update.

export interface ManifestEntry {
  readonly n: number;
  readonly kind: 'seg' | 'relay';
  /** the Drive file id */
  readonly fileId: string;
  /** SHA-256 hex of the file bytes */
  readonly digest: string;
  /** how many change lines the file holds */
  readonly lines: number;
}

export interface Manifest {
  /** from the signed header: only goes up */
  readonly seq: number;
  /** the writer's device id */
  readonly device: string;
  /** the serial of the certificate the writer signs under */
  readonly serial: number;
  readonly entries: readonly ManifestEntry[];
  /** by name id: the highest manifest sequence seen from that device */
  readonly seen: Readonly<Record<string, number>>;
}

export type ManifestRefusal = 'signature' | 'name' | 'cert' | 'vault' | 'rollback' | 'removed' | FileRefusal;

export interface ManifestContext {
  /** this vault's tag */
  readonly tag: string;
  /** the name id the file's name carries (from parseName) */
  readonly nameIdFromFile: string;
  /** the current certificate for a name id, already checked against VK, or undefined if none is held */
  readonly certByName: (nameId: string) => Certificate | undefined;
  readonly s: SyncKeys;
  /** the highest sequence already accepted from this name id, if any */
  readonly lastSeq: number | undefined;
  /** a removed device's: its last accepted sequence; anything later is refused */
  readonly watermark?: number;
}

const ENTRY_KEYS = ['digest', 'fileId', 'kind', 'lines', 'n'];
const BODY_KEYS = ['device', 'entries', 'seen', 'serial'];
/** The ignorable part's key, and the most bytes its sorted JSON may take. */
const EXTRA = 'x';
export const MAX_EXTRA_BYTES = 16 * 1024;
/** What this app writes in `x`: the versions it reads, from the constants its readers check against, so they can't drift. */
export const READS = Object.freeze({ f: FORMAT_V, line: READS_LINE_VERSION, payload: READS_PAYLOAD_VERSION });
/** Drive file ids are URL-safe letters, digits, '-' and '_'. */
const FILE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const MAX_DEVICE_ID = 128;
const VERIFY = { name: 'ECDSA', namedCurve: 'P-256' } as const;

const exactKeys = (v: object, keys: readonly string[]): boolean => {
  const own = Object.keys(v).sort();
  return own.length === keys.length && own.every((k, i) => k === keys[i]);
};
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

function isEntry(v: unknown): v is ManifestEntry {
  if (!isObject(v) || !exactKeys(v, ENTRY_KEYS)) return false;
  return (v.kind === 'seg' || v.kind === 'relay') && isFileNumber(v.n) && typeof v.fileId === 'string' && FILE_ID.test(v.fileId)
    && typeof v.digest === 'string' && DIGEST.test(v.digest) && isCount(v.lines) && v.lines >= 1;
}

/** Whether a value may be the ignorable part: a plain JSON object, at most MAX_EXTRA_BYTES as sorted JSON (UTF-8). */
function isExtra(v: unknown): boolean {
  return isObject(v) && utf8Bytes(sortedJson(v)).length <= MAX_EXTRA_BYTES;
}

/**
 * Whether a value is exactly a manifest body: these fields, each of its kind, no file named twice; and `x`, if there,
 * an object within its size, never read beyond that.
 */
function isBody(v: unknown): v is Omit<Manifest, 'seq'> {
  if (!isObject(v)) return false;
  if (Object.hasOwn(v, EXTRA)) {
    const { [EXTRA]: extra, ...rest } = v;
    return isExtra(extra) && isBody(rest);
  }
  if (!exactKeys(v, BODY_KEYS)) return false;
  if (typeof v.device !== 'string' || v.device === '' || v.device.length > MAX_DEVICE_ID) return false;
  if (!Number.isSafeInteger(v.serial) || (v.serial as number) < 1) return false;
  if (!Array.isArray(v.entries) || !v.entries.every(isEntry)) return false;
  const entries = v.entries as ManifestEntry[];
  if (new Set(entries.map(e => `${e.kind}.${e.n}`)).size !== entries.length) return false;
  if (new Set(entries.map(e => e.fileId)).size !== entries.length) return false;
  if (!isObject(v.seen)) return false;
  return Object.entries(v.seen).every(([name, seq]) => isNameId(name) && isCount(seq));
}

const byKindThenN = (a: ManifestEntry, b: ManifestEntry): number => (a.kind === b.kind ? a.n - b.n : a.kind < b.kind ? -1 : 1);

/**
 * The manifest as a file: its sequence in the signed plain header, the rest sealed under the
 * current S, the whole signed with the device's signing key. Entries are written in (kind, number)
 * order. Throws a TypeError for a manifest a reader would refuse as shape, or a name id or tag that
 * isn't one, and FileRefused('size') for one too large for a file.
 */
export async function writeManifest(m: Manifest, nameId: string, tag: string, s: SyncKeys, sign: CryptoKey): Promise<Uint8Array> {
  if (!isNameId(nameId) || !isVaultTag(tag) || !isCount(m.seq)) throw new TypeError('a manifest needs a name id, a vault tag and a sequence');
  const body = { device: m.device, serial: m.serial, entries: [...m.entries].sort(byKindThenN), seen: m.seen, [EXTRA]: { reads: READS } };
  if (!isBody(body)) throw new TypeError('not a manifest');
  const { id, key } = sealingVersion(s);
  const header: FileHeader = { f: 1, kind: 'manifest', tag, name: nameId, seq: m.seq, s: id };
  return sealFile(header, body, key, sign);
}

/**
 * A device's manifest, read only as far as it is trusted. In order:
 * - the certificate for the file name's name id must be held, name that name id, and belong to this
 *   vault ('cert');
 * - the file must open under a held S and carry that certificate's signature over its exact header
 *   and body (the layout's refusals, and 'signature' for a file whose header isn't a manifest's);
 * - the signed header's tag must be this vault's ('vault') and its name id the file name's ('name');
 * - the body must be exactly a manifest ('shape'), naming the certificate's device and serial ('cert');
 * - the signed sequence must not be below the one held ('rollback'), nor past a removed device's
 *   watermark ('removed').
 * Nothing in the file is used before its signature is checked.
 */
export async function readManifest(bytes: Uint8Array, ctx: ManifestContext): Promise<Manifest | { readonly refused: ManifestRefusal }> {
  const cert = ctx.certByName(ctx.nameIdFromFile);
  if (!cert || cert.nameId !== ctx.nameIdFromFile || (await vaultTag(cert.vaultId)) !== ctx.tag) return { refused: 'cert' };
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
  // an unsigned kind opens without a signature: under a manifest's name it is no manifest of its writer
  if (header.kind !== 'manifest' || header.seq === undefined) return { refused: 'signature' };
  if (header.tag !== ctx.tag) return { refused: 'vault' };
  if (header.name !== ctx.nameIdFromFile) return { refused: 'name' };
  if (!isBody(content)) return { refused: 'shape' };
  if (content.device !== cert.device || content.serial !== cert.serial) return { refused: 'cert' };
  if (ctx.lastSeq !== undefined && header.seq < ctx.lastSeq) return { refused: 'rollback' };
  if (ctx.watermark !== undefined && header.seq > ctx.watermark) return { refused: 'removed' };
  return { seq: header.seq, device: content.device, serial: content.serial, entries: content.entries, seen: content.seen };
}
