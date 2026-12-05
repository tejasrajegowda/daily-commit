import type { ChangeRow } from '../../record/rows.ts';
import { writeCertFile } from '../format/certFile.ts';
import { verifyCert } from '../keys/cert.ts';
import { blobOf } from './turnOn.ts';
import type { ManifestEntry } from '../format/manifest.ts';
import { fileName, parseName } from '../format/names.ts';
import { isRemoved, type OriginLine } from '../format/removed.ts';
import { readSegment, splitIntoSegments, writeSegment, fileDigest, type SegmentKind } from '../format/segment.ts';
import { planWipeRewrite } from '../format/wipeRewrite.ts';
import type { RunEnd } from './status.ts';
import type { EngineCtx, SyncState } from './state.ts';
import { driveErrorOf, type DriveFile } from './transport.ts';
import { fromBase64url } from '../../vault/encoding.ts';
import type { SyncKeys } from '../keys/syncKeys.ts';

// What keeps this device's files in Drive whole (design §4.2, §5.6, §8; plan Task 5.4), run beside push at every run:
//
// recover — before the push. When this device's own manifest is gone from the folder (the folder deleted, or Drive
//   lost: missing from the listing and from a read by its id, never from one listing alone), it uploads its own lines
//   again: the upload state starts afresh, but numbers keep coming from the counters
//   that never restart (R2-13), and the next manifest takes a higher sequence than any before, so a reader's cursor
//   ("applied up to n") never skips a line and no reader takes the new manifest for a rollback. Its certificate and
//   vault files, when gone, go up again under new ids. A full device also owes, kept before anything else (settleOwed
//   does it, at this run or a later one): a new S, and what only relays carried: the lines of every device removed
//   (up to each one's line watermark, wiped words left out) in new relay segments, and those devices' certificates, by
//   which every reader judges their lines (§3.6).
// settleOwed / finishOwed — the work a removal or a recovery owes Drive (record/ops/sync.ts OwedWork), done before and
//   after the push until none is left.
// rewriteWiped — before the push. Once words were wiped from the log since this device last looked (the wipe mark,
//   record/changes.ts), every own segment and relay holding words lines the log no longer holds is written again
//   without them (new numbers, new ids); the manifest that names the new files goes up with the push, and the old
//   files are deleted only after it (tidy).
// tidy — after a push that went through. Once the manifest in Drive names exactly the files kept here, every own seg
//   or relay file it doesn't name (a rewrite's old files, a try left by a crash) is deleted, a planned file's id
//   aside; and every file of a removed device but its certificate (ledger 325). A failed delete is tried again next run.

/** What these steps are handed, beyond what every run of the engine is. */
export interface KeepCtx extends EngineCtx {
  /**
   * full devices only: the lines this device holds whose origin is one of `devices`, and the refs it holds a wipe for
   * (record/ops/sync.ts originLines): what goes into relays again after a Drive loss
   */
  readonly relayLines?: (devices: ReadonlySet<string>) => Promise<{ readonly lines: readonly OriginLine[]; readonly wiped: ReadonlySet<string> }>;
  /** full devices only: after a Drive loss on a vault with removals, a new S, its skey file owed (removeDevice.ts rekeyAfterLoss) */
  readonly rekey?: () => Promise<void>;
  /** the keys as the record holds them now (lifecycle RunContext.refresh): relays are sealed under a new S made just before */
  readonly refresh?: () => Promise<SyncKeys>;
}

class Stopped extends Error {}

const live = (ctx: EngineCtx): void => {
  if (ctx.signal?.aborted === true) throw new Stopped();
};

/** Runs a step: a Drive failure or a stop becomes its RunEnd; any other fault is thrown. */
async function step(ctx: EngineCtx, job: () => Promise<void>): Promise<RunEnd> {
  try {
    await job();
    return ctx.signal?.aborted === true ? 'stopped' : 'done';
  } catch (e) {
    if (e instanceof Stopped || ctx.signal?.aborted === true) return 'stopped';
    const kind = driveErrorOf(e);
    if (kind !== undefined) return kind;
    throw e;
  }
}

const byKindThenN = (a: ManifestEntry, b: ManifestEntry): number => (a.kind === b.kind ? a.n - b.n : a.kind < b.kind ? -1 : 1);

async function save(ctx: EngineCtx, next: SyncState): Promise<SyncState> {
  live(ctx);
  await ctx.store.save(next);
  return next;
}

/**
 * Creates relay segments holding `rows` (other devices' lines, each keeping its origin) under this device's name id:
 * numbers from the relay counter, pre-made ids, each created and then added to the state's entries; the push that
 * follows names them in the manifest. Returns the state after.
 */
export async function uploadRelays(ctx: EngineCtx, start: SyncState, rows: readonly ChangeRow[]): Promise<SyncState> {
  let state = start;
  if (rows.length === 0) return state;
  const runs = await (ctx.split ?? splitIntoSegments)(rows);
  live(ctx);
  const first = await ctx.store.takeNumbers('relay', runs.length);
  live(ctx);
  const ids = await ctx.drive.generateIds(runs.length);
  if (ids.length !== runs.length) throw new Error('Drive gave the wrong number of ids');
  for (const [i, lines] of runs.entries()) {
    const n = first + i, id = ids[i]!;
    const { bytes, digest } = await writeSegment(lines, 'relay', state.nameId, n, state.tag, ctx.keys);
    live(ctx);
    const answer = await ctx.drive.create(id, fileName({ tag: state.tag, kind: 'relay', nameId: state.nameId, n }), bytes);
    // an id made just now answers exists only when this very create landed and its reply was lost: it must be these bytes
    if (answer === 'exists') {
      const back = await ctx.drive.read(id);
      if (back === undefined || (await fileDigest(back)) !== digest) throw new Error('a relay file under a new id is not the one sent');
    }
    const entry: ManifestEntry = { n, kind: 'relay', fileId: id, digest, lines: lines.length };
    state = await save(ctx, { ...state, entries: [...state.entries, entry].sort(byKindThenN), listed: false });
  }
  return state;
}

/** After a Drive loss: this device's files put up again (see the top of this file). */
export async function recover(ctx: KeepCtx): Promise<RunEnd> {
  return step(ctx, async () => {
    live(ctx);
    let state = await ctx.store.state();
    if (state === undefined) return;
    const listed = await ctx.drive.list();
    live(ctx);
    const ids = new Set(listed.map(f => f.id));
    /** gone from Drive: not in the listing, and not there when read by its id (a listing can lag or be cut short, R5-8) */
    const gone = async (id: string): Promise<boolean> => {
      if (ids.has(id)) return false;
      live(ctx);
      const bytes = await ctx.drive.read(id);
      live(ctx);
      return bytes === undefined;
    };
    const lost = state.manifestId !== undefined && state.seq > 0 && (await gone(state.manifestId));
    if (lost) {
      // what a full device owes after it (a new S once removals are known, every removed device's lines as relays) is
      // kept first, so a run cut off from here on finishes them later (R5-4); settleOwed does them
      const removed = await ctx.store.removed();
      if (removed.length > 0 && (ctx.rekey !== undefined || ctx.relayLines !== undefined)) {
        const owed = await ctx.store.owed();
        live(ctx);
        await ctx.store.keepOwed({
          ...owed, rekey: owed.rekey || ctx.rekey !== undefined,
          relay: ctx.relayLines !== undefined ? [...new Set([...owed.relay, ...removed.map(r => r.device)])].sort() : owed.relay,
        });
      }
      // the counters keep their places: the same lines go up again under new numbers and a higher sequence
      const { manifestId: _gone, ...rest } = state;
      state = await save(ctx, { ...rest, seq: 0, listed: false, uploadedTo: 0, entries: [], pending: [] });
    }
    for (const kind of ['cert', 'vault'] as const) {
      const p = await ctx.store.published(kind);
      if (p === undefined || !p.done || !(await gone(p.id))) continue;
      live(ctx);
      const [id] = await ctx.drive.generateIds(1);
      if (id === undefined) throw new Error('Drive gave no id');
      live(ctx);
      const { old: _old, ...rest } = p;
      await ctx.store.keepPublished(kind, { ...rest, id, done: false });
    }
  });
}

/**
 * The work kept as owed, done before the push (see record/ops/sync.ts): a new S after a Drive loss (its skey file is
 * owed in the write that keeps it), then the owed devices' certificates and lines as relays, sealed under the keys held
 * now, which the push's manifest then names. Each debt is cleared only once done, so a run cut off part-way does it
 * again at the next run (a relay cut off part-way goes up whole again: a line already received is applied once).
 */
export async function settleOwed(ctx: KeepCtx): Promise<RunEnd> {
  return step(ctx, async () => {
    live(ctx);
    let owed = await ctx.store.owed();
    if (owed.rekey) {
      if (ctx.rekey !== undefined) await ctx.rekey();
      else await ctx.store.keepOwed({ ...owed, rekey: false });
      live(ctx);
      owed = await ctx.store.owed();
      if (owed.rekey) return;   // not kept (the row changed meanwhile): again next run, relays wait for it
    }
    if (owed.relay.length === 0) return;
    if (ctx.relayLines === undefined) {
      await ctx.store.keepOwed({ ...owed, relay: [] });   // only a full device holds the lines to relay
      return;
    }
    const state = await ctx.store.state();
    if (state === undefined) return;
    const keys = ctx.refresh !== undefined ? await ctx.refresh() : ctx.keys;
    live(ctx);
    const listed = await ctx.drive.list();
    live(ctx);
    await relayRemoved({ ...ctx, keys }, state, listed, ctx.relayLines, new Set(owed.relay));
    live(ctx);
    await ctx.store.keepOwed({ ...(await ctx.store.owed()), relay: [] });
  });
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * After a push that went through: the files owed (a removed list, an skey file), created in order under the ids made
 * before they were kept, each cleared once it is there. They wait while a new S or relays are still owed, and while
 * the manifest naming the relays isn't up: a device learns a removal only once its lines are relayed (R5-3).
 */
export async function finishOwed(ctx: EngineCtx): Promise<RunEnd> {
  return step(ctx, async () => {
    live(ctx);
    const first = await ctx.store.owed();
    if (first.files.length === 0 || first.rekey || first.relay.length > 0) return;
    const state = await ctx.store.state();
    if (state === undefined || (!state.listed && state.entries.length > 0)) return;
    for (const f of first.files) {
      const bytes = fromBase64url(f.bytes);
      let id = f.id;
      for (let tries = 0; ; tries++) {
        live(ctx);
        const answer = await ctx.drive.create(id, f.name, bytes);
        if (answer === 'created') break;
        // exists: an earlier try landed (its reply lost), which must be these bytes; else (gone since, or not ours)
        // it goes up once more under a new id, kept first
        const back = await ctx.drive.read(id);
        if (back !== undefined && sameBytes(back, bytes)) break;
        if (tries > 0) throw new Error('an owed file did not go up under a new id');
        live(ctx);
        const [fresh] = await ctx.drive.generateIds(1);
        if (fresh === undefined) throw new Error('Drive gave no id');
        const now = await ctx.store.owed();
        live(ctx);
        await ctx.store.keepOwed({ ...now, files: now.files.map(x => (x.id === id ? { ...x, id: fresh } : x)) });
        id = fresh;
      }
      const now = await ctx.store.owed();
      live(ctx);
      await ctx.store.keepOwed({ ...now, files: now.files.filter(x => x.id !== id) });
    }
  });
}

/** Owed devices' certificates and lines put up again as relays: what a removal or a Drive loss left owed. */
async function relayRemoved(ctx: EngineCtx, start: SyncState, listed: readonly DriveFile[], relayLines: NonNullable<KeepCtx['relayLines']>, devices: ReadonlySet<string>): Promise<void> {
  const removed = (await ctx.store.removed()).filter(r => devices.has(r.device));
  if (removed.length === 0) return;
  const names = new Set(listed.map(f => f.name));
  for (const kept of await ctx.store.removedCerts()) {
    const blob = blobOf(kept);
    const cert = await verifyCert(blob, ctx.keys.vkPub, ctx.cert.vaultId);
    if ('refused' in cert || !isRemoved(removed, { device: cert.device })) continue;
    const name = fileName({ tag: start.tag, kind: 'cert', nameId: cert.nameId });
    if (names.has(name)) continue;
    live(ctx);
    const [id] = await ctx.drive.generateIds(1);
    if (id === undefined) throw new Error('Drive gave no id');
    live(ctx);
    await ctx.drive.create(id, name, await writeCertFile(blob, cert.nameId, start.tag, ctx.keys));
    names.add(name);
  }
  const { lines, wiped } = await relayLines(new Set(removed.map(r => r.device)));
  const watermark = new Map(removed.map(r => [r.device, r.lineWatermark] as const));
  const rows = lines.filter(l => {
    const w = watermark.get(l.device);
    const wipedWords = l.row.w !== undefined && l.row.ref !== undefined && wiped.has(l.row.ref);
    return w !== undefined && l.t <= w && !wipedWords;
  }).map(l => l.row);
  await uploadRelays(ctx, start, rows);
}

/** Own files holding words wiped since this device last looked, written again without them (see the top of this file). */
export async function rewriteWiped(ctx: EngineCtx): Promise<RunEnd> {
  return step(ctx, async () => {
    live(ctx);
    const mark = await ctx.store.wipeMark();
    if (mark <= (await ctx.store.wipeDone())) return;
    let state = await ctx.store.state();
    if (state === undefined) return;
    // every own file's lines, as Drive holds them
    const contents = new Map<string, readonly ChangeRow[]>();
    for (const e of state.entries) {
      live(ctx);
      const bytes = await ctx.drive.read(e.fileId);
      live(ctx);
      if (bytes === undefined) return;   // a file gone (a Drive loss): recover puts everything up again first
      const rows = await readSegment(bytes, e, ctx.keys, { tag: state.tag, nameId: state.nameId });
      if ('refused' in rows) throw new Error(`an own ${e.kind} file did not read: ${rows.refused}`);
      contents.set(e.fileId, rows);
    }
    const words = [...contents.values()].flat().filter(r => r.w !== undefined && r.ref !== undefined);
    const gone = await ctx.store.missing(words.map(r => r.id));
    const wiped = new Set(words.filter(r => gone.has(r.id)).map(r => r.ref!));
    if (wiped.size > 0) {
      const highest = (kind: SegmentKind): number => Math.max(0, ...state!.entries.filter(e => e.kind === kind).map(e => e.n));
      const manifest = { seq: state.seq, device: ctx.cert.device, serial: ctx.cert.serial, entries: state.entries, seen: {} };
      let plan = planWipeRewrite(manifest, contents, wiped, { seg: highest('seg') + 1, relay: highest('relay') + 1 });
      const next = { seg: highest('seg') + 1, relay: highest('relay') + 1 };
      for (const kind of ['seg', 'relay'] as const) {
        if (plan.counts[kind] > 0) {
          live(ctx);
          next[kind] = await ctx.store.takeNumbers(kind, plan.counts[kind]);
        }
      }
      plan = planWipeRewrite(manifest, contents, wiped, next);
      const made: ManifestEntry[] = [];
      if (plan.write.length > 0) {
        live(ctx);
        const ids = await ctx.drive.generateIds(plan.write.length);
        if (ids.length !== plan.write.length) throw new Error('Drive gave the wrong number of ids');
        for (const [i, f] of plan.write.entries()) {
          const { bytes, digest } = await writeSegment(f.rows, f.kind, state.nameId, f.n, state.tag, ctx.keys);
          live(ctx);
          await ctx.drive.create(ids[i]!, fileName({ tag: state.tag, kind: f.kind, nameId: state.nameId, n: f.n }), bytes);
          made.push({ n: f.n, kind: f.kind, fileId: ids[i]!, digest, lines: f.rows.length });
        }
      }
      // the old files stay in Drive until the manifest naming the new ones is up (tidy, after the push)
      state = await save(ctx, { ...state, entries: [...plan.kept, ...made].sort(byKindThenN), listed: false });
    }
    live(ctx);
    await ctx.store.keepWipeDone(mark);
  });
}

/** After a push that went through: own files the manifest no longer names, and a removed device's files, deleted. */
export async function tidy(ctx: EngineCtx): Promise<RunEnd> {
  return step(ctx, async () => {
    live(ctx);
    const state = await ctx.store.state();
    if (state === undefined || !state.listed) return;
    const listed = await ctx.drive.list();
    live(ctx);
    const named = new Set([...state.entries.map(e => e.fileId), ...state.pending.map(p => p.fileId)]);
    // a removed device's files stay while anything is owed: its lines may not be relayed yet, nor the removal told (R5-3)
    const owed = await ctx.store.owed();
    const removed = owed.rekey || owed.relay.length > 0 || owed.files.length > 0 ? [] : await ctx.store.removed();
    for (const f of listed) {
      const p = parseName(f.name);
      if (p === undefined || p.tag !== state.tag || p.nameId === undefined) continue;
      const own = p.nameId === state.nameId && (p.kind === 'seg' || p.kind === 'relay') && !named.has(f.id);
      const ofRemoved = p.nameId !== state.nameId && p.kind !== 'cert' && p.kind !== 'join' && isRemoved(removed, { nameId: p.nameId });
      if (!own && !ofRemoved) continue;
      live(ctx);
      await ctx.drive.remove(f.id);
    }
  });
}
