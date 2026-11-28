import type { ApplyOptions } from '../../record/apply.ts';
import type { ChangeRow } from '../../record/rows.ts';
import type { Envelope } from '../../vault/cipher.ts';
import { currentCerts, type Certificate } from '../keys/cert.ts';
import type { SyncKeys } from '../keys/syncKeys.ts';
import { isFileNumber, isNameId, isVaultTag } from './names.ts';
import { contentLength, FileRefused, MAX_CONTENT, openFile, sealFile, type FileHeader, type FileRefusal } from './sealed.ts';
import type { ManifestEntry } from './manifest.ts';

// Segments: batches of change lines in Drive (design §4.1, §4.3). A segment holds the lines exactly
// as the change log stores them (id, time, ref, and the one sealed `r` or `w` envelope), under S, so
// a words line stays sealed under W inside: a holder of S alone still can't read it. The storing
// sequence `seq` is this device's own order and never leaves it. A segment isn't signed: it is bound
// by the SHA-256 of its bytes, listed in its writer's signed manifest, and the digest is checked
// before the file is even opened. Relay segments (a full device re-publishing other devices' lines,
// §3.5) have the same body; whose lines each may hold is segmentAuthority's, below.

export type SegmentKind = 'seg' | 'relay';
export type SegmentRefusal = 'digest' | FileRefusal;

const LINE_KEYS = new Set(['id', 'at', 'ref', 'r', 'w']);
const ENVELOPE_KEYS = ['ct', 'iv', 'k', 'v'];
/** The longest line id read: ids are uuid v7 (36 characters). */
const MAX_ID = 128;
/** How full a segment is aimed at, against MAX_CONTENT, before measuring. */
const AIM = 0.97;

const hex = (bytes: Uint8Array): string => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');

/** The SHA-256 of a file's bytes as lowercase hex: what a manifest entry binds a segment by. */
export async function fileDigest(bytes: Uint8Array): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes.slice())));
}

const nonEmpty = (v: unknown, max: number): v is string => typeof v === 'string' && v !== '' && v.length <= max;

function isEnvelope(v: unknown): v is Envelope {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const keys = Object.keys(v).sort();
  if (keys.length !== ENVELOPE_KEYS.length || !keys.every((k, i) => k === ENVELOPE_KEYS[i])) return false;
  const e = v as Record<string, unknown>;
  return Number.isSafeInteger(e.v) && (e.v as number) >= 1 && nonEmpty(e.k, 64) && nonEmpty(e.iv, 64) && typeof e.ct === 'string' && e.ct !== '';
}

/**
 * Whether a value is exactly a change line as a segment carries it: an id, a time and a ref of the
 * right kinds when present, exactly one sealed slot, and nothing else (no storing sequence). A key
 * holding undefined counts as absent, as it does in JSON.
 */
function isLine(v: unknown): v is ChangeRow {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const r = v as Record<string, unknown>;
  const present = Object.keys(r).filter(k => r[k] !== undefined);
  if (!present.every(k => LINE_KEYS.has(k))) return false;
  if (!nonEmpty(r.id, MAX_ID)) return false;
  if (r.at !== undefined && !Number.isSafeInteger(r.at)) return false;
  if (r.ref !== undefined && typeof r.ref !== 'string') return false;
  const slots = (['r', 'w'] as const).filter(s => r[s] !== undefined);
  return slots.length === 1 && isEnvelope(r[slots[0] as 'r' | 'w']);
}

/** Only a line's own fields, in the shape a segment carries: never its storing sequence. */
const carried = (row: ChangeRow): ChangeRow => ({
  id: row.id,
  ...(row.at !== undefined ? { at: row.at } : {}),
  ...(row.ref !== undefined ? { ref: row.ref } : {}),
  ...(row.r !== undefined ? { r: row.r } : {}),
  ...(row.w !== undefined ? { w: row.w } : {}),
});

/** Whether every value is a line and no id is there twice. */
function isBatch(lines: readonly unknown[]): lines is readonly ChangeRow[] {
  return lines.length > 0 && lines.every(isLine) && new Set(lines.map(l => (l as ChangeRow).id)).size === lines.length;
}

/** A segment's body for these lines, exactly as written: `{ lines }`, each line only its own fields. */
export function segmentContent(rows: readonly ChangeRow[]): { readonly lines: readonly ChangeRow[] } {
  return { lines: rows.map(carried) };
}

/**
 * A segment (or relay segment) of these lines, sealed under the current S, and its digest for the
 * manifest. Throws a TypeError for an empty batch, a line that isn't exactly a change line, an id
 * twice, or a name, tag or number that isn't one, and FileRefused('size') for a batch whose gzip is
 * over MAX_CONTENT: split it first with splitIntoSegments.
 */
export async function writeSegment(rows: readonly ChangeRow[], kind: SegmentKind, nameId: string, n: number, tag: string, s: SyncKeys): Promise<{ readonly bytes: Uint8Array; readonly digest: string }> {
  if (kind !== 'seg' && kind !== 'relay') throw new TypeError('a segment is seg or relay');
  if (!isNameId(nameId) || !isVaultTag(tag) || !isFileNumber(n)) throw new TypeError('a segment needs a name id, a vault tag and a number');
  const content = segmentContent(rows);
  if (!isBatch(content.lines)) throw new TypeError('a segment holds one or more change lines, each once');
  const key = s.s.get(s.current);
  if (!key) throw new TypeError('the current S version is not held');
  const header: FileHeader = { f: 1, kind, tag, name: nameId, n, s: s.current };
  const bytes = await sealFile(header, content, key);
  return { bytes, digest: await fileDigest(bytes) };
}

/**
 * A segment's lines, read against the signed manifest entry that names it and the writer that
 * signed that manifest. The digest is checked first, before the file is opened, so only the exact
 * bytes the writer signed for are ever read. Then the layout's own checks; then the header must be
 * the entry's kind and number and the writer's name id and vault tag, and the body exactly
 * `entry.lines` distinct change lines ('shape' otherwise).
 */
export async function readSegment(bytes: Uint8Array, entry: ManifestEntry, s: SyncKeys, from: { readonly tag: string; readonly nameId: string }): Promise<readonly ChangeRow[] | { readonly refused: SegmentRefusal }> {
  if ((await fileDigest(bytes)) !== entry.digest) return { refused: 'digest' };
  let opened;
  try {
    opened = await openFile(bytes, { s: id => s.s.get(id) });
  } catch (e) {
    if (e instanceof FileRefused) return { refused: e.reason };
    throw e;
  }
  const { header, content } = opened;
  if (header.kind !== entry.kind || header.n !== entry.n || header.name !== from.nameId || header.tag !== from.tag) return { refused: 'shape' };
  if (typeof content !== 'object' || content === null || Array.isArray(content) || Object.keys(content).join() !== 'lines') return { refused: 'shape' };
  const lines = (content as { lines: unknown }).lines;
  if (!Array.isArray(lines) || lines.length !== entry.lines || !isBatch(lines)) return { refused: 'shape' };
  return lines;
}

/** How many JSON bytes a line takes in a segment, with its comma: for aiming, never for the limit. */
const rawSize = (row: ChangeRow): number => new TextEncoder().encode(JSON.stringify(carried(row))).length + 1;

/**
 * The batch in order, cut into runs that each fit one segment: each run's gzip, measured exactly as
 * the file will hold it, is at most MAX_CONTENT. Each run is aimed at a little under the limit from
 * the compression the runs before it got, then measured, and cut shorter or (once) made longer
 * until it fits, so every run but the last is well filled. Rejects with a RangeError for a single
 * line too large for any segment (none the app makes comes near it).
 */
export async function splitIntoSegments(rows: readonly ChangeRow[]): Promise<ChangeRow[][]> {
  const sizes = rows.map(rawSize);
  const aim = MAX_CONTENT * AIM;
  const out: ChangeRow[][] = [];
  let ratio = 1;   // gzip bytes per JSON byte, learnt as runs are measured; 1 is the safe start
  let i = 0;
  /** The end of the run from i aimed at by this ratio: at least one line. */
  const aimEnd = (r: number): number => {
    let j = i, raw = 0;
    while (j < rows.length && (j === i || (raw + (sizes[j] ?? 0)) * r <= aim)) raw += sizes[j++] ?? 0;
    return j;
  };
  const rawOf = (j: number): number => sizes.slice(i, j).reduce((a, b) => a + b, 0);
  while (i < rows.length) {
    let j = aimEnd(ratio);
    let grown = false;
    for (;;) {
      const run = rows.slice(i, j);
      const gz = await contentLength(segmentContent(run));
      const seen = gz / rawOf(j);
      if (gz > MAX_CONTENT) {
        if (j - i === 1) throw new RangeError('a change line is too large for a segment');
        ratio = Math.max(ratio, seen) * 1.01;
        j = Math.min(j - 1, aimEnd(ratio));
        continue;
      }
      if (!grown && j < rows.length && gz < aim * 0.9) {
        grown = true;
        const longer = aimEnd(seen);
        if (longer > j) {
          ratio = seen;
          j = longer;
          continue;
        }
      }
      ratio = seen;
      break;
    }
    out.push(rows.slice(i, j));
    i = j;
  }
  return out;
}

// ---- whose lines a segment may hold (design §3.6, R2-5) ----
// Every device holds S, so any of them can write a file under its own name holding whatever lines it likes, and the
// signed manifest only proves who published it. So a device's own segments may hold only lines whose inner device is
// the writer's own (a reader refuses any other line in them), and other devices' lines travel only in relay segments,
// which only a device with words on may make (a words-off device's relay is refused whole). A relayed line is judged
// by its origin device's own current certificate, never the relayer's: a words-off origin still may not touch words,
// a removed one counts only up to its watermark, and an uncertified one not at all. The lines themselves are judged
// where they are applied (record/apply.ts); this decides what that judgement is given.

/** What a reader holds to judge a segment by. */
export interface HeldAuthority {
  /** every certificate held, already checked against VK; the highest serial per device is the one that counts */
  readonly certs: readonly Certificate[];
  /**
   * By device id, for a removed device: the clock time (`hlc` t, ms) of the last of its lines accepted; any later
   * line of it is refused (as `ApplyOptions.originOf` reads it).
   */
  readonly watermarks: ReadonlyMap<string, number>;
}

/** What a segment's lines are applied under, or why the whole segment is refused. */
export type SegmentAuthority =
  | Pick<ApplyOptions, 'expect' | 'originOf'>
  | { readonly refused: 'cert' | 'relay-words-off' | 'removed' };

/**
 * The authority a segment of this kind from this writer (the device id its signed manifest names) carries: an own
 * segment expects only the writer's lines; a relay segment, any certified origin's, each judged by its own current
 * certificate and watermark. Refused whole: a writer holding no certificate ('cert'), a relay segment whose writer's
 * current certificate is words off ('relay-words-off'), and any segment of a removed writer ('removed'): once a device
 * is removed its own files are not read at all. Every line of it a remover accepted comes through the remover's relay
 * segments (Task 3.5), and a removed device that still holds S and its signing key could otherwise sign a manifest at
 * or below its watermark listing new files, read by any reader that hadn't reached that sequence (a new joiner first).
 */
export function segmentAuthority(kind: SegmentKind, writer: string, held: HeldAuthority): SegmentAuthority {
  const current = currentCerts(held.certs);
  const author = current.get(writer);
  if (author === undefined) return { refused: 'cert' };
  if (held.watermarks.has(writer)) return { refused: 'removed' };
  if (kind === 'relay' && !author.wordsOn) return { refused: 'relay-words-off' };
  const originOf: ApplyOptions['originOf'] = device => {
    const cert = current.get(device);
    if (cert === undefined) return undefined;
    const watermark = held.watermarks.get(device);
    return watermark === undefined ? { wordsOn: cert.wordsOn } : { wordsOn: cert.wordsOn, watermark };
  };
  return { expect: kind === 'seg' ? { kind: 'own', device: writer } : { kind: 'relay' }, originOf };
}
