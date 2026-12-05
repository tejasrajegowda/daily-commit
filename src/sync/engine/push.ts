import type { ChangeRow } from '../../record/rows.ts';
import { writeManifest, type ManifestEntry } from '../format/manifest.ts';
import { fileName } from '../format/names.ts';
import { fileDigest, readSegment, splitIntoSegments, writeSegment } from '../format/segment.ts';
import type { EngineCtx, PendingFile, SyncState } from './state.ts';
import { driveErrorOf, type DriveError } from './transport.ts';

// Push (design §4.2, §6.1; plan Task 5.1): this device's own unsent lines go to Drive in sealed segments, then its
// manifest names them. In order, each step kept on the device as it finishes, so a push cut off anywhere resumes:
// 1. own lines stored after the upload mark, by storing number, opened to keep only this device's own (R2-5: received
//    lines never go in its own segments; they travel only in relay segments, a later task's);
// 2. cut into segments; a number for each taken from the counter that never restarts, and a Drive id for each from
//    generateIds, both kept with the planned segment before anything is created;
// 3. each segment sealed and created under its id, in order, each sealing's digest kept before its create. `created`
//    is done; `exists` means an earlier try landed (its reply lost): the file is read back, and only one whose digest
//    is a sealing this device sent, and which opens to exactly the lines planned, is taken. Only then does the upload
//    mark move past its lines;
// 4. only once every segment is created and checked, the manifest: created under a pre-made id the first time,
//    updated in place after (never a second manifest), each under a new sequence from its own counter.
// A lock aborts the run between steps: nothing new starts, and every finished step is already kept.

/** What a push came to: something sent, nothing to send, stopped by a lock, or the Drive failure that stopped it. */
export type PushResult = 'done' | 'nothing' | 'stopped' | DriveError;

/** Thrown between steps once the run is aborted. */
class Stopped extends Error {}

/** Pushes this device's unsent lines and, when its files changed, its manifest. Throws only for a fault that is no Drive answer. */
export async function push(ctx: EngineCtx): Promise<PushResult> {
  try {
    return await run(ctx);
  } catch (e) {
    if (e instanceof Stopped || ctx.signal?.aborted === true) return 'stopped';
    const kind = driveErrorOf(e);
    if (kind !== undefined) return kind;
    throw e;
  }
}

const seqOf = (row: ChangeRow | undefined): number => {
  if (row?.seq === undefined) throw new TypeError('a stored line has no storing number');
  return row.seq;
};

async function run(ctx: EngineCtx): Promise<PushResult> {
  const { drive, store } = ctx;
  const live = (): void => {
    if (ctx.signal?.aborted === true) throw new Stopped();
  };
  live();
  const found = await store.state();
  if (found === undefined) return 'nothing';
  if (ctx.cert.nameId !== found.nameId) throw new TypeError('the certificate is for another name id');
  let state: SyncState = found;
  /** Keeps a step as finished: never once the run is aborted, so a lock leaves the last step kept, whole. */
  const keep = async (next: SyncState): Promise<void> => {
    live();
    await store.save(next);
    state = next;
  };
  const { tag, nameId } = state;
  let sent = false;
  /** the lines each segment planned in this run holds, so its first try needn't read them again */
  const planned = new Map<string, readonly ChangeRow[]>();

  for (;;) {
    if (state.pending.length === 0) {
      live();
      const { rows, through } = await store.ownUnsent(state.uploadedTo);
      live();
      if (rows.length === 0) {
        // only lines received from other devices since: the mark moves past them, so they are never looked at again
        if (through > state.uploadedTo) await keep({ ...state, uploadedTo: through });
        break;
      }
      const runs = await (ctx.split ?? splitIntoSegments)(rows);
      live();
      const first = await store.takeNumbers('seg', runs.length);
      live();
      const ids = await drive.generateIds(runs.length);
      if (ids.length !== runs.length) return 'refused';
      let from = state.uploadedTo;
      const pending = runs.map((lines, i): PendingFile => {
        // the last segment's range runs to the end of what was looked at: any lines after its own are received ones
        const to = i === runs.length - 1 ? through : seqOf(lines.at(-1));
        const p: PendingFile = { kind: 'seg', n: first + i, fileId: ids[i]!, from, to, tries: [] };
        planned.set(p.fileId, lines);
        from = to;
        return p;
      });
      await keep({ ...state, pending });
    }

    while (state.pending.length > 0) {
      const p = state.pending[0]!;
      const rows = planned.get(p.fileId) ?? (await store.ownUnsent(p.from)).rows.filter(r => seqOf(r) <= p.to);
      live();
      if (rows.length === 0) {
        // every line it was to hold has left the log (wiped words): a try that landed would still hold them
        if (p.tries.length > 0) await drive.remove(p.fileId);
        await keep({ ...state, pending: state.pending.slice(1), uploadedTo: p.to });
        continue;
      }
      const { bytes, digest } = await writeSegment(rows, p.kind, nameId, p.n, tag, ctx.keys);
      const tried: PendingFile = { ...p, tries: [...p.tries, { digest, lines: rows.length }] };
      await keep({ ...state, pending: [tried, ...state.pending.slice(1)] });
      const answer = await drive.create(p.fileId, fileName({ tag, kind: p.kind, nameId, n: p.n }), bytes);
      live();
      let entry: ManifestEntry = { n: p.n, kind: p.kind, fileId: p.fileId, digest, lines: rows.length };
      if (answer === 'exists') {
        const landed = await checkLanded(ctx, state, tried, rows);
        live();
        if (landed === 'foreign') {
          // not a file this device sealed: never listed. This segment and those after it go again under new numbers
          // and ids (none after it was tried yet: segments are created strictly in order)
          await keep({ ...state, pending: [] });
          return 'refused';
        }
        if (landed === 'stale') {
          // an earlier try holding lines the log no longer holds (words wiped since): deleted, the lines planned again
          await drive.remove(p.fileId);
          await keep({ ...state, pending: [] });
          break;
        }
        entry = landed;
      }
      await keep({ ...state, pending: state.pending.slice(1), entries: [...state.entries, entry], uploadedTo: p.to, listed: false });
      sent = true;
    }
    // round again: lines written meanwhile go in the same push, and lines whose plan was dropped are planned afresh
  }

  // an empty log and no manifest yet: nothing to name, unless turning sync on asks for the first manifest anyway
  if (state.listed || (state.entries.length === 0 && state.seq === 0 && ctx.announce !== true)) return sent ? 'done' : 'nothing';
  let manifestId = state.manifestId;
  if (manifestId === undefined) {
    const [id] = await drive.generateIds(1);
    if (id === undefined) return 'refused';
    manifestId = id;
    await keep({ ...state, manifestId });
  }
  live();
  const seq = await store.takeManifestSeq();
  const seen = Object.fromEntries(Object.entries(state.peers).map(([peer, p]) => [peer, p.seq]));
  const bytes = await writeManifest({ seq, device: ctx.cert.device, serial: ctx.cert.serial, entries: state.entries, seen }, nameId, tag, ctx.keys, ctx.me.sign.privateKey);
  live();
  if (state.seq === 0) {
    // the first manifest: created under its pre-made id; `exists` = an earlier try landed, so it is replaced in place
    const answer = await drive.create(manifestId, fileName({ tag, kind: 'manifest', nameId }), bytes);
    live();
    if (answer === 'exists') await drive.update(manifestId, bytes);
  } else {
    await drive.update(manifestId, bytes);
  }
  await keep({ ...state, seq, listed: true });
  return 'done';
}

/**
 * The entry for a segment whose create answered `exists`, from the file read back: 'foreign' unless its digest is one
 * of this segment's own sealings and it opens as that segment; 'stale' when it does but holds other lines than those
 * planned now (words wiped since that try).
 */
async function checkLanded(ctx: EngineCtx, state: SyncState, p: PendingFile, rows: readonly ChangeRow[]): Promise<ManifestEntry | 'foreign' | 'stale'> {
  const back = await ctx.drive.read(p.fileId);
  if (back === undefined) return 'foreign';
  const digest = await fileDigest(back);
  const ours = p.tries.find(t => t.digest === digest);
  if (ours === undefined) return 'foreign';
  const entry: ManifestEntry = { n: p.n, kind: p.kind, fileId: p.fileId, digest, lines: ours.lines };
  const lines = await readSegment(back, entry, ctx.keys, { tag: state.tag, nameId: state.nameId });
  if ('refused' in lines) return 'foreign';
  const same = lines.length === rows.length && lines.every((l, i) => l.id === rows[i]?.id);
  return same ? entry : 'stale';
}
