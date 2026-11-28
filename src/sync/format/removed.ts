import type { ChangeRow } from '../../record/rows.ts';
import { sortedJson } from '../../vault/aad.ts';
import { fromBase64url, toBase64url, utf8Bytes } from '../../vault/encoding.ts';
import { PURPOSES } from '../../vault/purposes.ts';
import type { SignedBlob } from '../keys/cert.ts';
import { sealingVersion, type SyncKeys } from '../keys/syncKeys.ts';
import { isNameId, isVaultTag } from './names.ts';
import { FileRefused, openFile, sealFile, type FileHeader, type FileRefusal } from './sealed.ts';

// The removed list (design §3.5, §3.6, §4.2): the devices a full device has removed, each with its watermarks, signed
// with the vault signing key VK and nothing else, so only a full device can add to it and every device can check it.
// A removed device's lines up to its watermarks stay valid (they reach everyone through relay segments, §3.5); its
// files are no longer read, and nothing later of it is accepted. Two full devices may each remove a device while
// apart, so the folder can hold more than one list: a reader takes the union of every list VK signed, plus its own
// copy kept on the device, which only ever grows (deleting the file in Drive changes nothing).
//
// A removed device counts by two watermarks, because a line carries no manifest sequence (Task 1.8's ruling):
// `watermark`, its last manifest sequence the remover accepted (what readManifest refuses past), and
// `lineWatermark`, the clock time (hlc t, ms) of the last of its lines the remover holds (what apply refuses past).
// When two lists name one device, every device settles it the same way: each watermark the larger (a line one
// remover accepted is never taken back; the other remover's relays bring it to everyone), the removal time the
// later.
//
// The file `dc1.<tag>.removed` is sealed under S like every file of the layout but not signed as a file (as a
// certificate file isn't, Task 3.2): its content is the list exactly as VK signed it, and that signature is what a
// reader trusts.

export interface RemovedEntry {
  /** the removed device's id */
  readonly device: string;
  /** its name id in Drive file names */
  readonly nameId: string;
  /** its last manifest sequence accepted: a manifest of it with a higher one is refused */
  readonly watermark: number;
  /** the clock time (hlc t, ms) of the last of its lines accepted: a later line of it is refused */
  readonly lineWatermark: number;
  /** when it was removed: the remover's order clock reading, [t, c] */
  readonly at: readonly [number, number];
}

export type RemovedRefusal = 'signature' | 'shape';

/** A line held on this device with what it says inside: its origin device and its clock time (hlc t, ms). */
export interface OriginLine {
  /** the line as stored, without its storing sequence */
  readonly row: ChangeRow;
  readonly device: string;
  readonly t: number;
}

/** What VK signs for a removed list is this context, length-prefixed, then the body: no other VK signature can pass as one. */
export const REMOVED_CONTEXT = PURPOSES.removed;

const SIG = Object.freeze({ name: 'ECDSA', hash: 'SHA-256' } as const);
const SIG_BYTES = 64;
const ENTRY_KEYS = ['at', 'device', 'lineWatermark', 'nameId', 'watermark'];
const MAX_DEVICE_ID = 128;

/** The exact bytes VK signs for a removed list: a 2-byte big-endian length, the context, then the body. */
export function removedSignedBytes(body: Uint8Array): Uint8Array<ArrayBuffer> {
  const context = utf8Bytes(REMOVED_CONTEXT);
  const out = new Uint8Array(2 + context.length + body.length);
  out[0] = context.length >> 8;
  out[1] = context.length & 0xff;
  out.set(context, 2);
  out.set(body, 2 + context.length);
  return out;
}

const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

/** Whether a value is exactly a removed-list entry: these fields, each of its kind. */
export function isRemovedEntry(v: unknown): v is RemovedEntry {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const keys = Object.keys(v).sort();
  if (keys.length !== ENTRY_KEYS.length || !keys.every((k, i) => k === ENTRY_KEYS[i])) return false;
  const e = v as Record<string, unknown>;
  return typeof e.device === 'string' && e.device !== '' && e.device.length <= MAX_DEVICE_ID && isNameId(e.nameId)
    && isCount(e.watermark) && isCount(e.lineWatermark)
    && Array.isArray(e.at) && e.at.length === 2 && isCount(e.at[0]) && isCount(e.at[1]);
}

/** Only an entry's own fields, so nothing extra is ever signed or kept. */
const pick = (e: RemovedEntry): RemovedEntry => ({
  device: e.device, nameId: e.nameId, watermark: e.watermark, lineWatermark: e.lineWatermark, at: [e.at[0], e.at[1]],
});

const laterAt = (a: RemovedEntry, b: RemovedEntry): boolean => a.at[0] !== b.at[0] ? a.at[0] > b.at[0] : a.at[1] > b.at[1];

/** Two entries for one device as one: each watermark the larger, the later removal, its name id (then the larger name id). */
function settle(a: RemovedEntry, b: RemovedEntry): RemovedEntry {
  const later = laterAt(a, b) ? a : laterAt(b, a) ? b : a.nameId >= b.nameId ? a : b;
  return {
    device: a.device, nameId: later.nameId, at: [later.at[0], later.at[1]],
    watermark: Math.max(a.watermark, b.watermark), lineWatermark: Math.max(a.lineWatermark, b.lineWatermark),
  };
}

/**
 * The union of removed lists: every device any of them names, once, settled the same way whatever order the lists
 * came in, sorted by device id. Throws a TypeError for anything that isn't an entry.
 */
export function mergeRemoved(...lists: readonly (readonly RemovedEntry[])[]): RemovedEntry[] {
  const out = new Map<string, RemovedEntry>();
  for (const list of lists) {
    for (const e of list) {
      if (!isRemovedEntry(e)) throw new TypeError('not a removed-list entry');
      const held = out.get(e.device);
      out.set(e.device, held ? settle(held, pick(e)) : pick(e));
    }
  }
  return [...out.values()].sort((a, b) => (a.device < b.device ? -1 : a.device > b.device ? 1 : 0));
}

/** The body VK signs: `{ entries }`, the entries merged and sorted, as sorted JSON. */
const bodyOf = (entries: readonly RemovedEntry[]): Uint8Array<ArrayBuffer> => utf8Bytes(sortedJson({ entries: mergeRemoved(entries) }));

/** Signs a removed list with VK's private half. Rejects an entry that isn't one, and a key that can't sign. */
export async function signRemoved(entries: readonly RemovedEntry[], vkPriv: CryptoKey): Promise<SignedBlob> {
  const body = bodyOf(entries);
  const sig = new Uint8Array(await crypto.subtle.sign(SIG, vkPriv, removedSignedBytes(body)));
  return { body, sig };
}

/**
 * A removed list's entries, checked against VK's public half. The signature is checked before the body is read.
 * Refused as 'signature' if VK didn't sign exactly these bytes as a removed list, and 'shape' if the body isn't
 * exactly a list of entries in its own sorted form, one per device.
 */
export async function verifyRemoved(blob: SignedBlob, vkPub: CryptoKey): Promise<RemovedEntry[] | { readonly refused: RemovedRefusal }> {
  if (!(blob?.body instanceof Uint8Array) || !(blob.sig instanceof Uint8Array) || blob.sig.length !== SIG_BYTES) return { refused: 'signature' };
  let good = false;
  try {
    good = await crypto.subtle.verify(SIG, vkPub, new Uint8Array(blob.sig), removedSignedBytes(blob.body));
  } catch {
    good = false;
  }
  if (!good) return { refused: 'signature' };
  let text: string;
  let parsed: unknown;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(blob.body);
    parsed = JSON.parse(text);
  } catch {
    return { refused: 'shape' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed) || Object.keys(parsed).join() !== 'entries') return { refused: 'shape' };
  const entries = (parsed as { entries: unknown }).entries;
  if (!Array.isArray(entries) || !entries.every(isRemovedEntry)) return { refused: 'shape' };
  if (sortedJson({ entries: mergeRemoved(entries) }) !== text) return { refused: 'shape' };
  return mergeRemoved(entries);
}

/**
 * Every device removed, as this device knows it: the union of every list VK signed (any other is ignored, never an
 * error) and the local copy (`local`, already checked when it was kept; the device row `sync_removed`).
 */
export async function unionRemoved(blobs: readonly SignedBlob[], vkPub: CryptoKey, local: readonly RemovedEntry[]): Promise<RemovedEntry[]> {
  const lists: RemovedEntry[][] = [];
  for (const blob of blobs) {
    const entries = await verifyRemoved(blob, vkPub);
    if (Array.isArray(entries)) lists.push(entries);
  }
  return mergeRemoved(local, ...lists);
}

/** Whether a device (by id) or a name id is on the list. */
export function isRemoved(entries: readonly RemovedEntry[], who: { readonly device?: string; readonly nameId?: string }): boolean {
  return entries.some(e => (who.device !== undefined && e.device === who.device) || (who.nameId !== undefined && e.nameId === who.nameId));
}

/** By device id, each removed device's line watermark: what a segment's authority judges its lines by (segment.ts). */
export function lineWatermarks(entries: readonly RemovedEntry[]): ReadonlyMap<string, number> {
  return new Map(entries.map(e => [e.device, e.lineWatermark] as const));
}

// ---- the file ----

export type RemovedFileRefusal = 'vault' | RemovedRefusal | FileRefusal;

/** The removed list as the file `dc1.<tag>.removed`: the signed bytes and the signature, each base64url, under the S version given (else the sealing one). */
export async function writeRemovedFile(blob: SignedBlob, tag: string, s: SyncKeys, sId: string = sealingVersion(s).id): Promise<Uint8Array> {
  if (!isVaultTag(tag)) throw new TypeError('a removed list file needs a vault tag');
  if (!(blob.body instanceof Uint8Array) || !(blob.sig instanceof Uint8Array)) throw new TypeError('not a signed removed list');
  const key = s.s.get(sId);
  if (!key) throw new TypeError('that S version is not held');
  const header: FileHeader = { f: 1, kind: 'removed', tag, s: sId };
  return sealFile(header, { body: toBase64url(blob.body), sig: toBase64url(blob.sig) }, key);
}

function bytesOf(v: unknown): Uint8Array<ArrayBuffer> | undefined {
  if (typeof v !== 'string') return undefined;
  try {
    return fromBase64url(v);
  } catch {
    return undefined;
  }
}

/**
 * A removed list file's entries and the signed list, checked: it opens under a held S (openFile's refusals), its
 * header is a removed list of this vault ('vault' for another tag, 'shape' for another kind), its content is exactly
 * a signed list ('shape') that VK signed ('signature').
 */
export async function readRemovedFile(bytes: Uint8Array, ctx: { readonly tag: string; readonly s: SyncKeys; readonly vkPub: CryptoKey }): Promise<{ readonly entries: RemovedEntry[]; readonly blob: SignedBlob } | { readonly refused: RemovedFileRefusal }> {
  let opened;
  try {
    opened = await openFile(bytes, { s: id => ctx.s.s.get(id) });
  } catch (e) {
    if (e instanceof FileRefused) return { refused: e.reason };
    throw e;
  }
  const { header, content } = opened;
  if (header.kind !== 'removed') return { refused: 'shape' };
  if (header.tag !== ctx.tag) return { refused: 'vault' };
  if (typeof content !== 'object' || content === null || Array.isArray(content) || Object.keys(content).sort().join() !== 'body,sig') return { refused: 'shape' };
  const body = bytesOf((content as Record<string, unknown>).body), sig = bytesOf((content as Record<string, unknown>).sig);
  if (!body || !sig) return { refused: 'shape' };
  const blob: SignedBlob = { body, sig };
  const entries = await verifyRemoved(blob, ctx.vkPub);
  return Array.isArray(entries) ? { entries, blob } : entries;
}
