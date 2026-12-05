import type { RemovalRows } from '../../record/ops/sync.ts';
import type { Result } from '../../record/results.ts';
import type { Random } from '../../vault/random.ts';
import { readCertFile } from '../format/certFile.ts';
import { fileName, parseName } from '../format/names.ts';
import { isRemoved, type OriginLine } from '../format/removed.ts';
import type { Hlc } from '../merge/hlc.ts';
import type { Certificate, SignedBlob } from '../keys/cert.ts';
import { planRekey, planRemoval, type RemovalRefusal } from '../keys/removal.ts';
import type { SkeyInfo } from '../format/skey.ts';
import type { StoredVault } from '../../vault/stored.ts';
import { openSyncKeys, sealingKeys, type SyncKeys } from '../keys/syncKeys.ts';
import { push } from './push.ts';
import { uploadRelays } from './recover.ts';
import { keptBlob, type OwnCtx } from './turnOn.ts';
import { driveErrorOf, type DriveError } from './transport.ts';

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

export type RemoveResult =
  /** done: `keys` = the keys to seal under from now on (S′) */
  | { readonly kind: 'Removed'; readonly keys: SyncKeys }
  | { readonly kind: 'Refused'; readonly reason: RemovalRefusal }
  /** the record didn't keep it (locked, changed meanwhile): nothing went to Drive */
  | { readonly kind: 'NotKept'; readonly result: Exclude<Result<void>, { kind: 'Saved' }> }
  /** kept here, but Drive stopped it part-way: `keys` as for Removed */
  | { readonly kind: 'Unfinished'; readonly reason: DriveError | 'stopped'; readonly keys: SyncKeys };

/** What a new S without a removal is handed: a run of this full device, with M's AES import and the record's part. */
export interface RekeyCtx extends OwnCtx {
  readonly master: CryptoKey;
  /** keeps the new row (record/ops/sync.ts keepRekey) */
  readonly keepRekey: (rows: { readonly vault: StoredVault; readonly from: number; readonly skey: SkeyInfo }) => Promise<Result<void>>;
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
  if (state === undefined || removed.length === 0) return;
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
  if ('refused' in rekey) return;
  const kept = await ctx.keepRekey({ vault: rekey.vaultRow, from: row.generation, skey: rekey.info });
  if (kept.kind !== 'Saved') return;
  if (ctx.signal?.aborted === true) return;
  const [id] = await ctx.drive.generateIds(1);
  if (id === undefined) throw new Error('Drive gave no id');
  await ctx.drive.create(id, rekey.skey.name, rekey.skey.bytes);
}

/** Removes the device `target` (its device id), as planned by planRemoval. Throws only for a fault that is no Drive answer. */
export async function removeDevice(ctx: RemoveCtx, target: string): Promise<RemoveResult> {
  const state = await ctx.store.state();
  if (state === undefined) throw new Error('sync is not on here');
  const { tag } = state;
  const listed = await ctx.drive.list();

  // every certificate of this vault in the folder, each checked against VK, with the blob as signed
  const certs: { readonly cert: Certificate; readonly blob: SignedBlob }[] = [];
  for (const f of listed) {
    const p = parseName(f.name);
    if (p?.kind !== 'cert' || p.tag !== tag || p.nameId === undefined) continue;
    const bytes = await ctx.drive.read(f.id);
    if (bytes === undefined) continue;
    const r = await readCertFile(bytes, { tag, nameIdFromFile: p.nameId, s: ctx.keys, vkPub: ctx.keys.vkPub, vaultId: ctx.cert.vaultId });
    if (!('refused' in r)) certs.push(r);
  }
  const removed = await ctx.store.removed();
  const { row } = await ctx.store.copies();
  const seen = Object.fromEntries(Object.entries(state.peers).map(([n, p]) => [n, p.seq]));
  const { lines, wiped } = await ctx.lines(new Set([target, ...removed.map(r => r.device)]));
  const plan = await planRemoval(target, {
    tag, row, master: ctx.master, sync: ctx.keys, me: { cert: ctx.cert, keys: ctx.me },
    certs: [ctx.cert, ...certs.map(c => c.cert)], removed, seen, lines, wiped: new Set(wiped),
    folder: listed.map(f => f.name), clock: ctx.clock(), now: ctx.now(), ...(ctx.random !== undefined ? { random: ctx.random } : {}),
  });
  if ('refused' in plan) return { kind: 'Refused', reason: plan.refused };

  // 1. kept here first, in one write
  const kept = await ctx.keep({
    vault: plan.vaultRow, from: row.generation, entries: plan.entries, removedBlob: keptBlob(plan.removed),
    removedCerts: certs.filter(c => isRemoved(plan.entries, { device: c.cert.device })).map(c => keptBlob(c.blob)),
    skey: plan.info,
  });
  if (kept.kind !== 'Saved') return { kind: 'NotKept', result: kept };
  const keys = sealingKeys(await openSyncKeys(ctx.master, plan.vaultRow), plan.sId);
  const next: OwnCtx = { ...ctx, keys };

  try {
    // 2. relays under S′, then the manifest naming them
    await uploadRelays(next, (await ctx.store.state())!, plan.relays.flat());
    const pushed = await push(next);
    if (pushed !== 'done' && pushed !== 'nothing') return { kind: 'Unfinished', reason: pushed, keys };
    // 3. the removed list as a new file, and S′'s skey file
    for (const [name, bytes] of [[fileName({ tag, kind: 'removed' }), plan.removedFile], [plan.skey.name, plan.skey.bytes]] as const) {
      if (ctx.signal?.aborted === true) return { kind: 'Unfinished', reason: 'stopped', keys };
      const [id] = await ctx.drive.generateIds(1);
      if (id === undefined) throw new Error('Drive gave no id');
      await ctx.drive.create(id, name, bytes);
    }
    // 4. the removed devices' files, but their certificates
    const doomed = new Set(plan.deletes);
    for (const f of listed) {
      if (!doomed.has(f.name)) continue;
      if (ctx.signal?.aborted === true) return { kind: 'Unfinished', reason: 'stopped', keys };
      await ctx.drive.remove(f.id);
    }
  } catch (e) {
    const kind = driveErrorOf(e);
    if (kind === undefined) throw e;
    return { kind: 'Unfinished', reason: kind, keys };
  }
  return { kind: 'Removed', keys };
}
