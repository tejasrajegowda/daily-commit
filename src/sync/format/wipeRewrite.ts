import type { ChangeRow } from '../../record/rows.ts';
import type { Manifest, ManifestEntry } from './manifest.ts';
import { isFileNumber } from './names.ts';
import type { SegmentKind } from './segment.ts';

// The wipe rewrite (design §5.6, D-33/D-35): words deleted for good leave this device's files in
// Drive too. A wipe already takes a row's words lines out of the local log in the same write, but
// copies of them may sit in files this device published before: its own segments, and its relay
// segments, which carry removed devices' lines (Task 3.5; a removed device's own files are deleted
// at its removal, so its lines live on only in relays). A segment never changes once uploaded and is
// bound by digest to the signed manifest, so each such file is written again as a new file (a new
// number, a pre-made Drive id) without those lines, a new manifest names the new files instead of
// the old, and only once that manifest is up are the old files deleted. Until then a reader holds
// either the old manifest and the old files, or the new manifest and the new files; never a
// manifest naming a file that isn't there.
//
// `wiped` is a set of refs, and every words line (`w`) of a wiped ref goes, whatever its table: no
// table list is consulted, since a row of a table only a newer app knows can be wiped too (0.3.0
// ask A2). The ref's record lines (`r`), the wipe line among them, stay: they are what tells every
// other device the words are gone. The ref is plain in a stored line, so nothing is opened here.
//
// Pure: the engine reads its own files (readSegment), plans, seals each new file (writeSegment),
// uploads it, builds the manifest with rewrittenManifest, replaces its manifest, then deletes `drop`.

/** A file to write in place of one that held wiped words. */
export interface RewriteFile {
  readonly kind: SegmentKind;
  /** its new number: continues the device's counter for this kind */
  readonly n: number;
  /** the old file's lines but the wiped words, in their order, each exactly as it was */
  readonly rows: ChangeRow[];
  /** the Drive file id of the file it replaces */
  readonly replaces: string;
}

export interface WipeRewrite {
  /** the new files, in the order the manifest lists the files they replace */
  readonly write: readonly RewriteFile[];
  /** Drive file ids of the files to delete, only once the manifest naming the new files is up */
  readonly drop: readonly string[];
  /** the entries left as they were (their files held no wiped words), in the manifest's order */
  readonly kept: readonly ManifestEntry[];
  /** how many numbers of each kind `write` uses, from `next`: what the caller takes from its counters */
  readonly counts: Readonly<Record<SegmentKind, number>>;
  /** the manifest planned from: rewrittenManifest builds only on it */
  readonly from: Manifest;
}

/** A file the engine made from a RewriteFile: sealed, its digest taken, uploaded under a pre-made id. */
export interface MadeFile {
  readonly kind: SegmentKind;
  readonly n: number;
  readonly fileId: string;
  readonly digest: string;
  readonly lines: number;
}

const DIGEST = /^[0-9a-f]{64}$/;
const FILE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const KINDS: readonly SegmentKind[] = ['relay', 'seg'];

const byKindThenN = (a: ManifestEntry, b: ManifestEntry): number => (a.kind === b.kind ? a.n - b.n : a.kind < b.kind ? -1 : 1);

/** Whether a line is words of a wiped ref: the only lines the rewrite leaves out. */
const isWipedWords = (row: ChangeRow, wiped: ReadonlySet<string>): boolean =>
  row.w !== undefined && row.ref !== undefined && wiped.has(row.ref);

/**
 * What this device writes, keeps and drops so that none of its files in Drive holds words of a wiped
 * ref. `contents` holds every listed file's lines by Drive file id (as readSegment gave them); `next`
 * the number each counter gives next (nextFileNumber). The caller then takes `counts` numbers of each
 * kind (takeFileNumbers) and, if the first it gets isn't `next`, plans again from it.
 *
 * A file holding no wiped words is kept as it is. A file holding some is replaced by one new file of
 * its kind holding every other line, in order, or by none when the wiped words were all it held. New
 * numbers run from `next`, per kind, in the order the manifest lists the old files (a manifest read
 * back lists them by kind, then number).
 *
 * Throws a TypeError when a listed file's lines aren't given, or don't match its entry's line count (a
 * file left unread could keep wiped words), and a RangeError when a `next` isn't above every number of
 * its kind already listed, or a new number would pass the last a file name can carry: either would
 * name two files alike.
 */
export function planWipeRewrite(manifest: Manifest, contents: ReadonlyMap<string, readonly ChangeRow[]>, wiped: ReadonlySet<string>, next: { readonly seg: number; readonly relay: number }): WipeRewrite {
  for (const kind of KINDS) {
    const from = next[kind];
    if (!Number.isSafeInteger(from) || from < 1) throw new RangeError(`the next ${kind} number is not one`);
    const highest = Math.max(0, ...manifest.entries.filter(e => e.kind === kind).map(e => e.n));
    if (from <= highest) throw new RangeError(`the next ${kind} number is already listed`);
  }
  const counts: Record<SegmentKind, number> = { seg: 0, relay: 0 };
  const write: RewriteFile[] = [];
  const drop: string[] = [];
  const kept: ManifestEntry[] = [];
  for (const entry of manifest.entries) {
    const rows = contents.get(entry.fileId);
    if (rows === undefined || rows.length !== entry.lines) throw new TypeError(`the lines of ${entry.kind} ${entry.n} are not all given`);
    if (!rows.some(row => isWipedWords(row, wiped))) {
      kept.push(entry);
      continue;
    }
    drop.push(entry.fileId);
    const left = rows.filter(row => !isWipedWords(row, wiped));
    if (left.length === 0) continue;
    const n = next[entry.kind] + counts[entry.kind];
    if (!isFileNumber(n)) throw new RangeError(`the ${entry.kind} numbers have run out`);
    counts[entry.kind]++;
    write.push({ kind: entry.kind, n, rows: left, replaces: entry.fileId });
  }
  return { write, drop, kept, counts, from: manifest };
}

/**
 * The manifest that replaces the planned-from one once every new file is up: the kept entries and one
 * entry per made file, under sequence `seq` (takeManifestSeq), the same device, serial and seen.
 * Throws a TypeError unless `made` is exactly the plan's files (one each, of its kind, number and line
 * count, a digest, a file id not already listed) and `from` is the manifest planned from, and a
 * RangeError for a sequence not above it (readers refuse a lower one, and must re-read the new list).
 */
export function rewrittenManifest(from: Manifest, plan: WipeRewrite, made: readonly MadeFile[], seq: number): Manifest {
  if (from !== plan.from) throw new TypeError('the plan was made from another manifest');
  if (!Number.isSafeInteger(seq) || seq <= from.seq) throw new RangeError('a new manifest takes a higher sequence');
  if (made.length !== plan.write.length) throw new TypeError('the made files are not the planned ones');
  const listed = new Set(from.entries.map(e => e.fileId));
  const ids = new Set<string>();
  const entries: ManifestEntry[] = [...plan.kept];
  for (const file of plan.write) {
    const matching = made.filter(m => m.kind === file.kind && m.n === file.n);
    const m = matching[0];
    if (matching.length !== 1 || m === undefined) throw new TypeError(`${file.kind} ${file.n} was not made exactly once`);
    if (m.lines !== file.rows.length) throw new TypeError(`${file.kind} ${file.n} holds another number of lines`);
    if (typeof m.digest !== 'string' || !DIGEST.test(m.digest)) throw new TypeError(`${file.kind} ${file.n} has no digest`);
    if (typeof m.fileId !== 'string' || !FILE_ID.test(m.fileId) || listed.has(m.fileId) || ids.has(m.fileId)) throw new TypeError(`${file.kind} ${file.n} needs a new file id`);
    ids.add(m.fileId);
    entries.push({ n: m.n, kind: m.kind, fileId: m.fileId, digest: m.digest, lines: m.lines });
  }
  return { seq, device: from.device, serial: from.serial, entries: entries.sort(byKindThenN), seen: from.seen };
}
