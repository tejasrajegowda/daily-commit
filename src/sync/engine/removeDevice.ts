import type { RemovalRows } from '../../record/ops/sync.ts';
import type { Result } from '../../record/results.ts';
import type { Random } from '../../vault/random.ts';
import { readCertFile } from '../format/certFile.ts';
import { fileName, parseName } from '../format/names.ts';
import { isRemoved, readRemovedFile, type OriginLine } from '../format/removed.ts';
import type { Hlc } from '../merge/hlc.ts';
import type { Certificate, SignedBlob } from '../keys/cert.ts';
import { planRekey, planRemoval, type RemovalRefusal } from '../keys/removal.ts';
import type { SkeyInfo } from '../format/skey.ts';
import type { StoredVault } from '../../vault/stored.ts';
import { openSyncKeys, sealingKeys, type SyncKeys } from '../keys/syncKeys.ts';
import { push } from './push.ts';
import { finishOwed, uploadRelays } from './recover.ts';
import type { OwedWork } from '../../record/ops/sync.ts';
import { toBase64url } from '../../vault/encoding.ts';
import { keptBlob, type OwnCtx } from './turnOn.ts';
import type { SyncState } from './state.ts';
import { driveErrorOf, type DriveError, type DriveFile } from './transport.ts';

// Removing a device (design §3.5; plan Task 5.4): sync/keys/removal.ts plans it, this carries the plan out, in the
// order that keeps every reader whole (ledger 316 (e)):
//   1. the vault row holding S′ and the removed list kept on this device, in one write (nothing in Drive yet);
//   2. the relay segments, sealed under S′, then this device's manifest naming them (relay before delete);
//   3. the removed list, as a new file (never one updated in place: two removers each write their own), and the skey
//      file handing S′ to every device that remains;
//   4. the removed device's files deleted: its manifest, segments, relays, vault file and skey files. Its certificate
//      file stays: a relayed line is judged by its origin's certificate (§3.6).
// Removal never calls Google's revoke (ruling T0-6: revoking one device's token ended the grant of every device of
// the account): the removed device is cut off by the list and by S′, never by Google.
// Said plainly (R3-1): a words-off device removed reads nothing new; a full device keeps M and can always come back
// by passphrase as a new device. The screen says so.
// The R6 ruling (7 Dec 2026): the app pulls once first (app/sync.ts, through the lifecycle), so what the device to
// remove published is taken as far as this app can read it (C-1). Its watermark is the sequence applied whole here
// (`through`), never one only seen; when the two differ its last lines are left out, and the screen must have said so
// first (`Behind` until it has). A removed list in the folder this app can't read (a newer format) refuses the removal
// for an update (C-2): a list signed here would leave its removals out, and S′ could be boxed to a device removed there.
// "Behind" also covers a device whose newest manifest this app could not open at all (a newer format, an S not held
// yet), which moves neither sequence (C-5). A removal that ends before anything is kept here (a Drive failure, a lock)
// answers NotStarted, never Unfinished: nothing changed, and the screen says so (C-6); it is answered, never thrown.

/** Whether the run was stopped (the app locked); read each time, never narrowed. */
const stopped = (ctx: { readonly signal?: AbortSignal | undefined }): boolean => ctx.signal?.aborted === true;

/** What a removal is handed: a run of this full device, with M's AES import and the record's part. */
export interface RemoveCtx extends OwnCtx {
  /** M's AES import (the session's SyncMaster.master): S′ is wrapped under it */
  readonly master: CryptoKey;
  /** the lines this device holds whose origin is one of `devices`, and the refs it holds a wipe for (originLines) */
  readonly lines: (devices: ReadonlySet<string>) => Promise<{ readonly lines: readonly OriginLine[]; readonly wiped: ReadonlySet<string> }>;
  /** keeps the removal on this device (record/ops/sync.ts keepRemoval) */
  readonly keep: (rows: RemovalRows) => Promise<Result<void>>;
  /** a fresh reading of the order clock: the removal is stamped with it */
  readonly clock: () => Hlc;
  readonly random?: Random;
}

/** Why a removal is refused: planRemoval's reasons, and a removed list this app can't read in the folder (C-2). */
export type RemoveRefusal = RemovalRefusal | 'update-app';

export type RemoveResult =
  /** done: `keys` = the keys to seal under from now on (S′) */
  | { readonly kind: 'Removed'; readonly keys: SyncKeys }
  | { readonly kind: 'Refused'; readonly reason: RemoveRefusal }
  /** C-1: its last changes never reached here and the screen hasn't said so yet: nothing changed; asked again with the line */
  | { readonly kind: 'Behind' }
  /** the record didn't keep it (locked, changed meanwhile): nothing went to Drive */
  | { readonly kind: 'NotKept'; readonly result: Exclude<Result<void>, { kind: 'Saved' }> }
  /** C-6: it ended before anything was kept here (Drive failing or the app locking before the keep): nothing changed */
  | { readonly kind: 'NotStarted'; readonly reason: DriveError | 'stopped' }
  /** kept here, but Drive stopped it part-way: `keys` as for Removed */
  | { readonly kind: 'Unfinished'; readonly reason: DriveError | 'stopped'; readonly keys: SyncKeys };

/** What a new S without a removal is handed: a run of this full device, with M's AES import and the record's part. */
export interface RekeyCtx extends OwnCtx {
  readonly master: CryptoKey;
  /** keeps the new row (record/ops/sync.ts keepRekey) */
  readonly keepRekey: (rows: { readonly vault: StoredVault; readonly from: number; readonly skey: SkeyInfo; readonly owed: OwedWork }) => Promise<Result<void>>;
  readonly clock: () => Hlc;
  readonly random?: Random;
}

/**
 * After a Drive loss on a vault that has removed devices: the skey files went with the folder, so a device joining
 * afterwards could not tell which version of S no removed device holds (currentS), and could never write. This full
 * device makes a new S after every removal it knows (planRekey), keeps it in its row (the vault file it puts up again
 * carries it) and puts up the skey file that says so, boxed to every device certified in the folder now. Devices
 * already in step keep sealing under the version they hold, which stays safe. Throws a Drive failure as it comes.
 */
export async function rekeyAfterLoss(ctx: RekeyCtx): Promise<void> {
  const state = await ctx.store.state();
  const removed = await ctx.store.removed();
  const owed = await ctx.store.owed();
  /** nothing to make: the debt is cleared */
  const nothing = async (): Promise<void> => { await ctx.store.keepOwed({ ...(await ctx.store.owed()), rekey: false }); };
  if (state === undefined || removed.length === 0) return nothing();
  const { tag } = state;
  const certs: Certificate[] = [ctx.cert];
  for (const f of await ctx.drive.list()) {
    const p = parseName(f.name);
    if (p?.kind !== 'cert' || p.tag !== tag || p.nameId === undefined) continue;
    const bytes = await ctx.drive.read(f.id);
    if (bytes === undefined) continue;
    const r = await readCertFile(bytes, { tag, nameIdFromFile: p.nameId, s: ctx.keys, vkPub: ctx.keys.vkPub, vaultId: ctx.cert.vaultId });
    if (!('refused' in r)) certs.push(r.cert);
  }
  const { row } = await ctx.store.copies();
  const rekey = await planRekey({
    tag, row, master: ctx.master, sync: ctx.keys, me: { cert: ctx.cert, keys: ctx.me }, certs, removed,
    clock: ctx.clock(), now: ctx.now(), ...(ctx.random !== undefined ? { random: ctx.random } : {}),
  });
  if ('refused' in rekey) return nothing();
  if (stopped(ctx)) return;
  // the skey file's id is made first and the file kept as owed in the write that keeps S′ (R5-4): finishOwed creates it
  // after the push, and a run cut off before that creates it at a later one, under the same id
  const [id] = await ctx.drive.generateIds(1);
  if (id === undefined) throw new Error('Drive gave no id');
  if (stopped(ctx)) return;
  await ctx.keepRekey({
    vault: rekey.vaultRow, from: row.generation, skey: rekey.info,
    owed: { ...owed, rekey: false, files: [...owed.files, { id, name: rekey.skey.name, bytes: toBase64url(rekey.skey.bytes) }] },
  });
}

/**
 * By name id, the highest manifest sequence this device applied whole (R6-2): a removal's watermark is the last
 * sequence accepted, never one only seen (a manifest read whose files are not all applied here: a newer format, a
 * file not there, an S not held yet). A device never read whole is 0.
 */
export function acceptedThrough(state: Pick<SyncState, 'peers'>): Record<string, number> {
  return Object.fromEntries(Object.entries(state.peers).map(([n, p]) => [n, p.through ?? 0]));
}

/**
 * C-1: whether a manifest of `nameId` was read here whose files were not all applied (a file gone, a newer format, an S
 * not held): its lines past the sequence applied whole never reached here, and a removal now leaves them out. C-5: or
 * its manifest could not be opened here at all (a newer format, an S not held yet), read before or never.
 */
export function behindHere(state: Pick<SyncState, 'peers' | 'unread'>, nameId: string): boolean {
  if (state.unread?.[nameId] !== undefined) return true;
  const p = state.peers[nameId];
  return p !== undefined && (p.through ?? 0) < p.seq;
}

/** What a removal is told by the screen that asked for it. */
export interface RemoveAsk {
  /** the screen said that this device's last changes never reached here (REMOVE_BEHIND_WORDS): it may go on (C-1) */
  readonly behindShown?: boolean;
}

/** Removes the device `target` (its device id), as planned by planRemoval. Throws only for a fault that is no Drive answer. */
export async function removeDevice(ctx: RemoveCtx, target: string, ask: RemoveAsk = {}): Promise<RemoveResult> {
  const state = await ctx.store.state();
  if (state === undefined) throw new Error('sync is not on here');
  const { tag } = state;
  /** a throw before the keep: a Drive failure or the lock is answered (nothing changed), anything else thrown */
  const notStarted = (e: unknown): RemoveResult => {
    if (stopped(ctx)) return { kind: 'NotStarted', reason: 'stopped' };
    const kind = driveErrorOf(e);
    if (kind === undefined) throw e;
    return { kind: 'NotStarted', reason: kind };
  };
  let listed: readonly DriveFile[];
  const certs: { readonly cert: Certificate; readonly blob: SignedBlob }[] = [];
  try {
    listed = await ctx.drive.list();
    const refused = await readFolder(ctx, tag, listed, certs);
    if (refused !== undefined) return refused;
  } catch (e) {
    return notStarted(e);
  }
  const removed = await ctx.store.removed();
  const { row } = await ctx.store.copies();
  const seen = acceptedThrough(state);
  const { lines, wiped } = await ctx.lines(new Set([target, ...removed.map(r => r.device)]));
  const plan = await planRemoval(target, {
    tag, row, master: ctx.master, sync: ctx.keys, me: { cert: ctx.cert, keys: ctx.me },
    certs: [ctx.cert, ...certs.map(c => c.cert)], removed, seen, lines, wiped: new Set(wiped),
    folder: listed.map(f => f.name), clock: ctx.clock(), now: ctx.now(), ...(ctx.random !== undefined ? { random: ctx.random } : {}),
  });
  if ('refused' in plan) return { kind: 'Refused', reason: plan.refused };
  // C-1: lines past the watermark never reached here: removed only once the screen has said so
  if (behindHere(state, plan.entry.nameId) && ask.behindShown !== true) return { kind: 'Behind' };

  // 1. kept here first, in one write, with everything it owes Drive (R5-3): every removed device's lines as relays, and
  // the removed list's file and S′'s skey file under ids made now. A removal cut off anywhere after this is finished by
  // the next runs (recover.ts settleOwed, finishOwed), and nothing of the removed device is deleted until it is.
  let ids: readonly string[];
  try {
    ids = await ctx.drive.generateIds(2);
  } catch (e) {
    return notStarted(e);   // nothing kept: as if never asked
  }
  if (ids.length !== 2) throw new Error('Drive gave the wrong number of ids');
  const before = await ctx.store.owed();
  const owed: OwedWork = {
    // S′ is made after every removal known: a new S still owed from a Drive loss is no longer needed
    rekey: false,
    relay: [...new Set([...before.relay, ...plan.entries.map(e => e.device)])].sort(),
    files: [
      ...before.files,
      { id: ids[0]!, name: fileName({ tag, kind: 'removed' }), bytes: toBase64url(plan.removedFile) },
      { id: ids[1]!, name: plan.skey.name, bytes: toBase64url(plan.skey.bytes) },
    ],
  };
  const kept = await ctx.keep({
    vault: plan.vaultRow, from: row.generation, entries: plan.entries, removedBlob: keptBlob(plan.removed),
    removedCerts: certs.filter(c => isRemoved(plan.entries, { device: c.cert.device })).map(c => keptBlob(c.blob)),
    skey: plan.info, owed,
  });
  if (kept.kind !== 'Saved') return { kind: 'NotKept', result: kept };
  const keys = sealingKeys(await openSyncKeys(ctx.master, plan.vaultRow), plan.sId);
  const next: OwnCtx = { ...ctx, keys };

  try {
    // 2. relays under S′ (every removed device's lines), then the manifest naming them
    if (stopped(ctx)) return { kind: 'Unfinished', reason: 'stopped', keys };
    await uploadRelays(next, (await ctx.store.state())!, plan.relays.flat());
    await ctx.store.keepOwed({ ...(await ctx.store.owed()), relay: [] });
    const pushed = await push(next);
    if (pushed !== 'done' && pushed !== 'nothing') return { kind: 'Unfinished', reason: pushed, keys };
    // 3. the removed list as a new file, and S′'s skey file
    const filed = await finishOwed(next);
    if (filed !== 'done') return { kind: 'Unfinished', reason: filed, keys };
    // 4. the removed devices' files, but their certificates
    const doomed = new Set(plan.deletes);
    for (const f of listed) {
      if (!doomed.has(f.name)) continue;
      if (stopped(ctx)) return { kind: 'Unfinished', reason: 'stopped', keys };
      await ctx.drive.remove(f.id);
    }
  } catch (e) {
    if (stopped(ctx)) return { kind: 'Unfinished', reason: 'stopped', keys };   // the lock let go of a call under way
    const kind = driveErrorOf(e);
    if (kind === undefined) throw e;
    return { kind: 'Unfinished', reason: kind, keys };
  }
  return { kind: 'Removed', keys };
}

/**
 * Before anything is kept: every removed list in the folder (C-2: one in a newer format may name removals this app
 * can't read, so the list signed here would leave them out and S′ could be boxed to a device removed there: refused for
 * an update), then every certificate of this vault, each checked against VK, with the blob as signed, into `certs`.
 */
async function readFolder(
  ctx: RemoveCtx, tag: string, listed: readonly DriveFile[], certs: { readonly cert: Certificate; readonly blob: SignedBlob }[],
): Promise<RemoveResult | undefined> {
  for (const f of listed) {
    const p = parseName(f.name);
    if (p?.kind !== 'removed' || p.tag !== tag) continue;
    const bytes = await ctx.drive.read(f.id);
    if (bytes === undefined) continue;
    const r = await readRemovedFile(bytes, { tag, s: ctx.keys, vkPub: ctx.keys.vkPub });
    if ('refused' in r && r.refused === 'version') return { kind: 'Refused', reason: 'update-app' };
  }
  for (const f of listed) {
    const p = parseName(f.name);
    if (p?.kind !== 'cert' || p.tag !== tag || p.nameId === undefined) continue;
    const bytes = await ctx.drive.read(f.id);
    if (bytes === undefined) continue;
    const r = await readCertFile(bytes, { tag, nameIdFromFile: p.nameId, s: ctx.keys, vkPub: ctx.keys.vkPub, vaultId: ctx.cert.vaultId });
    if (!('refused' in r)) certs.push(r);
  }
  return undefined;
}
