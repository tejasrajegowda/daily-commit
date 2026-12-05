import type { JoinMode, JoinRows, KeptBlob } from '../../record/ops/sync.ts';
import type { Result } from '../../record/results.ts';
import { VK_ALG } from '../../vault/keys.ts';
import type { StoredVault } from '../../vault/stored.ts';
import { readCertFile } from '../format/certFile.ts';
import { fileName, isVaultTag, parseName } from '../format/names.ts';
import { isRemoved, readRemovedFile } from '../format/removed.ts';
import { verifyCert, type SignedBlob } from '../keys/cert.ts';
import { wipeJoinResult, type ApproverVault, type Approver, type JoinChannel, type JoinResult, type KeysAtRest, type LocalIdentity } from '../keys/joinFlow.ts';
import type { FolderView, PassphraseJoined } from '../keys/passphraseJoin.ts';
import type { EngineCtx, SyncStore } from './state.ts';
import { blobOf, keptBlob, replaceAfterExport } from './turnOn.ts';
import type { DriveTransport } from './transport.ts';

// Joining over Drive (design §3.4, §6.3; plan Task 5.4): the join messages travel as files in the app's Drive folder,
// and what a finished join gives is kept in the record.
// - driveChannel: JoinChannel over DriveTransport. Drive names aren't unique and files are found by listing, so a put
//   updates the file of that name when there is one (a message is written by one side only, R2-18) and creates it under
//   a pre-made id otherwise; a get reads the file of that name; a remove deletes every file of that name.
// - folderView: the folder as a passphrase joiner reads it.
// - approverVault: what an approving full device holds of its vault, read from the folder: every certificate and every
//   removed list of this vault, each as VK signed it (the approver checks them again), and the seen vector.
// - localIdentity: what a device's record knows for a re-join (K8).
// - finishJoin: the join kept (record/ops/sync.ts keepJoin): the device unlock enrolled first (a full device's M, a
//   words-off device's copy, which then holds the only copy of its device keys), then the rows, and every raw key of
//   the result zero-filled whatever happens. A record of another vault is replaced only after its locked export is
//   saved (§6.3); a record of this same vault (a restore, §5.7) is kept, and its lost lines come back through the
//   merge; a re-join keeps its record, name id and cursors. A device joining after a removal only reads until its first
//   pull has read the folder's skey files (which version of S no removed device holds, currentS); then it seals.

/** The Drive folder as a channel for the join messages. */
export function driveChannel(drive: DriveTransport): JoinChannel {
  const idsOf = async (name: string): Promise<string[]> => (await drive.list()).filter(f => f.name === name).map(f => f.id).sort();
  return {
    async put(name, bytes) {
      const [id] = await idsOf(name);
      if (id !== undefined) {
        await drive.update(id, bytes);
        return;
      }
      const [made] = await drive.generateIds(1);
      if (made === undefined) throw new Error('Drive gave no id');
      if ((await drive.create(made, name, bytes)) === 'exists') await drive.update(made, bytes);
    },
    async get(name) {
      const [id] = await idsOf(name);
      return id === undefined ? undefined : drive.read(id);
    },
    async list(prefix) {
      return [...new Set((await drive.list()).map(f => f.name).filter(n => n.startsWith(prefix)))].sort();
    },
    async remove(name) {
      for (const id of await idsOf(name)) await drive.remove(id);
    },
  };
}

/** The folder as a passphrase joiner reads it: every name, and a file by name. */
export function folderView(drive: DriveTransport): FolderView {
  return {
    list: async () => (await drive.list()).map(f => f.name),
    async read(name) {
      const f = (await drive.list()).filter(x => x.name === name).sort((a, b) => (a.id < b.id ? -1 : 1))[0];
      return f === undefined ? undefined : drive.read(f.id);
    },
  };
}

/** The vaults (by tag) that have files in the folder: what a new device can ask to join. */
export async function vaultTagsIn(drive: DriveTransport): Promise<string[]> {
  const tags = new Set<string>();
  for (const f of await drive.list()) {
    const p = parseName(f.name);
    if (p !== undefined && isVaultTag(p.tag)) tags.add(p.tag);
  }
  return [...tags].sort();
}

/** What an approving full device holds of its vault, read from the folder (each blob is checked again by the approver). */
export async function approverVault(ctx: EngineCtx, row: StoredVault): Promise<ApproverVault> {
  const state = await ctx.store.state();
  if (state === undefined) throw new Error('sync is not on here');
  const certs: SignedBlob[] = [];
  const removed: SignedBlob[] = [];
  for (const f of await ctx.drive.list()) {
    const p = parseName(f.name);
    if (p === undefined || p.tag !== state.tag) continue;
    if (p.kind !== 'cert' && p.kind !== 'removed') continue;
    const bytes = await ctx.drive.read(f.id);
    if (bytes === undefined) continue;
    if (p.kind === 'cert' && p.nameId !== undefined) {
      const r = await readCertFile(bytes, { tag: state.tag, nameIdFromFile: p.nameId, s: ctx.keys, vkPub: ctx.keys.vkPub, vaultId: row.vault_id });
      if (!('refused' in r)) certs.push(r.blob);
    } else if (p.kind === 'removed') {
      const r = await readRemovedFile(bytes, { tag: state.tag, s: ctx.keys, vkPub: ctx.keys.vkPub });
      if (!('refused' in r)) removed.push(r.blob);
    }
  }
  // the lists kept here too: a removed-list file deleted from the folder never undoes a removal
  for (const k of await ctx.store.removedBlobs()) removed.push(blobOf(k));
  const seen = Object.fromEntries(Object.entries(state.peers).map(([n, p]) => [n, p.seq]));
  return { row, certs, removed, seen: { ...seen, [state.nameId]: state.seq } };
}

/** Removes a finished join's files once the new device's first manifest is in the folder, or after 24 hours. */
export async function cleanJoins(approver: Approver, drive: DriveTransport, tag: string, now: number): Promise<number> {
  const names = new Set((await drive.list()).map(f => f.name));
  return approver.cleanup(now, nameId => names.has(fileName({ tag, kind: 'manifest', nameId })));
}

/**
 * What this device's record knows of itself, for a re-join (ledger K8): its vault, device id, name id, the seen vector,
 * its row's generation, VK's public half, its own certificate's kind and the removed list. Undefined while it has no
 * name id (sync never on here, or a restore cleared it: then it joins as a new device of the same vault).
 */
export async function localIdentity(store: SyncStore, deviceId: string, row: StoredVault): Promise<LocalIdentity | undefined> {
  const [state, setup, removed] = await Promise.all([store.state(), store.setup(), store.removed()]);
  if (state === undefined) return undefined;
  const pub = row.keys.v?.pub;
  let wordsOn: boolean | undefined;
  if (setup !== undefined && pub !== undefined) {
    const vkPub = await crypto.subtle.importKey('jwk', { kty: pub.kty, crv: pub.crv, x: pub.x, y: pub.y }, VK_ALG, true, ['verify']);
    const cert = await verifyCert(blobOf(setup.cert), vkPub, row.vault_id);
    if (!('refused' in cert)) wordsOn = cert.wordsOn;
  }
  return {
    vaultId: row.vault_id, deviceId, nameId: state.nameId, generation: row.generation,
    seen: Object.fromEntries(Object.entries(state.peers).map(([n, p]) => [n, p.seq])),
    ...(pub !== undefined ? { vkPub: pub } : {}), ...(wordsOn !== undefined ? { wordsOn } : {}), removed,
  };
}

export interface FinishJoinDeps {
  readonly drive: DriveTransport;
  readonly now: () => number;
  /** the vault id of the record this device holds already, or undefined for an empty one */
  readonly heldVaultId: string | undefined;
  /** enrols this device's own unlock with what the join gave (a full device's M, a words-off device's copy) */
  readonly enrol: (atRest: KeysAtRest) => Promise<boolean>;
  /**
   * undoes `enrol` when the rows were then not kept: the device's own unlock as it was before (the previous copy on a
   * re-join, none on a new device). The phone's wiring comes with the screens; until then a stand-in or nothing.
   */
  readonly unenrol?: () => Promise<void>;
  /** keeps the join in the record (record/ops/sync.ts keepJoin) */
  readonly keep: (rows: JoinRows, mode: JoinMode) => Promise<Result<void>>;
  /** a record of another vault: its locked export, saved before it is replaced (the existing export path) */
  readonly exportLocked?: () => Promise<'Saved' | 'Cancelled' | 'NoSave' | 'Failed'>;
}

export type FinishJoinResult =
  | { readonly kind: 'Joined'; readonly mode: JoinMode }
  /** the device unlock wasn't set up: nothing was kept */
  | { readonly kind: 'NotEnrolled' }
  /** a record of another vault whose locked export wasn't saved: nothing was replaced */
  | { readonly kind: 'NotExported'; readonly outcome: 'Cancelled' | 'NoSave' | 'Failed' }
  | { readonly kind: 'NotKept'; readonly result: Exclude<Result<void>, { kind: 'Saved' }> };

/** The join kept (see the top of this file). Every raw key in `result` is zero-filled before this returns. */
export async function finishJoin(deps: FinishJoinDeps, result: JoinResult | PassphraseJoined): Promise<FinishJoinResult> {
  try {
    const mode: JoinMode = result.rejoin ? 'rejoin' : deps.heldVaultId === undefined ? 'new' : deps.heldVaultId === result.vaultId ? 'same-vault' : 'replace';
    const removedCerts: KeptBlob[] = [];
    for (const blob of result.certBlobs) {
      const c = await verifyCert(blob, result.vkPub, result.vaultId);
      if (!('refused' in c) && isRemoved(result.removedEntries, { device: c.device })) removedCerts.push(keptBlob(blob));
    }
    const rows: JoinRows = {
      vault: result.vaultRow, deviceId: result.deviceId, nameId: result.nameId, cert: keptBlob(result.certBlob),
      wordsOff: !result.wordsOn, removed: result.removedEntries, removedBlobs: result.removed.map(keptBlob), removedCerts,
      seen: result.seen,
      ...(result.atRest.kind === 'full' ? { devkeys: result.atRest.devkeys } : {}),
      ...('wraps' in result ? { wraps: result.wraps, heldAt: result.wrapsAt } : {}),
    };
    const keepIt = async (): Promise<FinishJoinResult> => {
      if (!(await deps.enrol(result.atRest))) return { kind: 'NotEnrolled' };
      // rows not kept (or a fault keeping them): the enrolment is undone, so the device unlock never holds keys whose
      // certificate the record doesn't (R5-9)
      let kept: Result<void>;
      try {
        kept = await deps.keep(rows, mode);
      } catch (e) {
        await deps.unenrol?.();
        throw e;
      }
      if (kept.kind === 'Saved') return { kind: 'Joined', mode };
      await deps.unenrol?.();
      return { kind: 'NotKept', result: kept };
    };
    if (mode !== 'replace') return await keepIt();
    if (deps.exportLocked === undefined) return { kind: 'NotExported', outcome: 'NoSave' };
    const r = await replaceAfterExport({ exportLocked: deps.exportLocked, replace: keepIt });
    return r.kind === 'Replaced' ? r.value : r;
  } finally {
    wipeJoinResult(result);
  }
}
