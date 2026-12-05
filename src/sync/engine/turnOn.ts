import type { Published, PublishedKind, SyncSetup, TurnOnRows } from '../../record/ops/sync.ts';
import type { Result } from '../../record/results.ts';
import type { Secret } from '../../vault/cipher.ts';
import type { DeviceKeys } from '../../vault/ecKeys.ts';
import { fromBase64url, toBase64url } from '../../vault/encoding.ts';
import { importMaster, type SyncMaster } from '../../vault/keys.ts';
import type { Random } from '../../vault/random.ts';
import type { StoredVault } from '../../vault/stored.ts';
import { withRawMasterKey, type Unopened, type VaultRowsIn } from '../../vault/vault.ts';
import { writeCertFile } from '../format/certFile.ts';
import { fileName, newNameId, parseName, vaultTag } from '../format/names.ts';
import { writeVaultFile } from '../format/vaultFile.ts';
import type { Hlc } from '../merge/hlc.ts';
import { signCert, verifyCert, type Certificate, type SignedBlob } from '../keys/cert.ts';
import { devicePublicJwks, makeDeviceKeys, openDeviceKeys, sealDeviceKeys } from '../keys/deviceKeys.ts';
import { currentS } from '../keys/removal.ts';
import { openSyncKeys, sealingKeys, syncIsOn, syncRowUnder, type SyncKeys } from '../keys/syncKeys.ts';
import { push } from './push.ts';
import type { EngineCtx, SyncStore } from './state.ts';
import { statusOf, type RunEnd, type SyncStatus } from './status.ts';
import { driveErrorOf, type DriveError, type DriveTransport } from './transport.ts';

// Turning sync on, the first time (design §6.3; plan Task 5.3), and what a device publishes beside its segments:
// 1. Google's grant (`authorize(true)`: the account picker and the consent screen, once). Backed out of → sync stays off
//    and nothing is made, here or in Drive;
// 2. the folder is listed BEFORE anything is made: files of this vault (its tag) from another device mean this device
//    must join instead (§3.4), and nothing is made; files of another vault are none of this one's and are left alone;
// 2b. with no file of this vault in the folder, every row no line of this device starts gets this device's baseline
//    (record/ops/sync.ts vouchBaseline): a restored record's old writer has no certificate, so its lines never travel;
// 3. the passphrase (or the recovery code) opens M once: S and VK are made (enableSync's row), the device makes its
//    name id and key pairs, seals the key pairs under M, and VK signs its certificate. All of it is kept in one write,
//    with a fresh reading of when the copies of M changed;
// 4. the whole log goes up as segments, then the manifest (push), the certificate file, and the vault file.
// Each step is kept as it finishes, so a turn-on cut off in step 4 finishes on the next try (or the next unlock's run)
// and never leaves a file twice: the certificate and vault files go up under Drive ids kept before their create.

/** The screen's words when this vault already syncs from another device. */
export const JOIN_INSTEAD = 'this vault already syncs from another device: join it instead';

/** What turning sync on is handed. */
export interface TurnOnDeps {
  readonly drive: DriveTransport;
  readonly store: SyncStore;
  /** the vault's rows as stored */
  readonly rows: () => Promise<VaultRowsIn | undefined>;
  /** the device the vault's version-1 lines carry (record/ops/sync.ts vaultOrigin) */
  readonly origin: () => Promise<string>;
  /**
   * the first turn-on's baseline for rows no line of this device starts (record/ops/sync.ts vouchBaseline): an old
   * writer's lines never travel, so this device's baseline carries their rows (design §5.7). Returns the lines written.
   */
  readonly vouch: () => Promise<Result<number>>;
  /** keeps sync turned on, in one write (record/ops/sync.ts keepTurnOn): returns when the copies of M changed */
  readonly keep: (rows: TurnOnRows) => Promise<Result<Hlc>>;
  /** this device's id: its certificate and its manifest name it, and its own lines carry it */
  readonly deviceId: string;
  readonly random: Random;
  readonly now: () => number;
  readonly signal?: AbortSignal;
  readonly split?: EngineCtx['split'];
}

export type TurnOnResult =
  /** on: `status` says how far the first upload went (in step, or what to finish at the next run); `held` = M's imports for the session */
  | { readonly kind: 'On'; readonly status: SyncStatus; readonly held: SyncMaster }
  /** Google's screen backed out of, or no grant: sync stays off, nothing was made */
  | { readonly kind: 'NotAuthorized'; readonly reason: DriveError }
  /** Drive failed before anything was made: sync stays off, try again */
  | { readonly kind: 'NotOn'; readonly reason: DriveError }
  /** this vault already has files in the folder from another device: join it instead; nothing was made */
  | { readonly kind: 'JoinInstead'; readonly reason: string }
  | { readonly kind: 'Invalid'; readonly reason: string }
  | { readonly kind: 'Locked' }
  | { readonly kind: 'QuotaFull' }
  | Unopened;

/** A run of the engine for this device, with what publishing its own certificate and vault file needs. */
export interface OwnCtx extends EngineCtx {
  /** this device's certificate exactly as VK signed it: what its certificate file carries */
  readonly certBlob: SignedBlob;
  /** a full device: M's HKDF import, for its vault file (a device without M publishes none) */
  readonly base?: CryptoKey;
}

/** The blob kept on the device as text, and back. */
export const keptBlob = (b: SignedBlob) => ({ body: toBase64url(b.body), sig: toBase64url(b.sig) });
export const blobOf = (k: SyncSetup['cert']): SignedBlob => ({ body: fromBase64url(k.body), sig: fromBase64url(k.sig) });

/**
 * The keys a device seals under: the version no removed device can hold (currentS), among `versions` (the row's, or a
 * words-off device's own), judged with every skey file's information kept here. When none is safe yet (a removal known,
 * the skey file that hands on the new version not read yet) the keys only read: the next pull reads that file.
 */
export async function sealingFor<K extends SyncKeys>(keys: K, versions: readonly { readonly id: string; readonly made_at: number }[], store: SyncStore): Promise<K> {
  const sId = currentS(versions, await store.skeys(), await store.removed());
  if (sId === undefined) {
    const { current: _none, ...reading } = keys;
    return reading as K;
  }
  return sealingKeys(keys, sId);
}

/** Turns sync on (see the top of this file). Throws only for a fault that is no Drive answer. */
export async function turnOn(deps: TurnOnDeps, secret: Secret): Promise<TurnOnResult> {
  const { drive, store } = deps;
  const rows = await deps.rows();
  if (rows === undefined) return { kind: 'Invalid', reason: 'no vault' };
  const tag = await vaultTag(rows.vault.vault_id);
  const auth = await drive.authorize(true);
  if (auth !== 'ready') return { kind: 'NotAuthorized', reason: auth };
  let setup = await store.setup();

  if (setup === undefined) {
    // the folder is looked at before anything is made, so a refusal leaves nothing behind, here or there
    let listed;
    try {
      listed = await drive.list();
    } catch (e) {
      const kind = driveErrorOf(e);
      if (kind === undefined) throw e;
      return { kind: 'NotOn', reason: kind };
    }
    if (listed.some(f => parseName(f.name)?.tag === tag)) return { kind: 'JoinInstead', reason: JOIN_INSTEAD };
    // no file of this vault: no device holds a certificate in it, so rows only an old writer's lines carry get this
    // device's baseline first, before anything is kept; a run cut off here does it again (writing nothing twice)
    const vouched = await deps.vouch();
    if (vouched.kind === 'Sealed') return { kind: 'Invalid', reason: 'the record is sealed' };
    if (vouched.kind !== 'Saved') return vouched;
    const origin = await deps.origin();
    const made = await withRawMasterKey(rows, secret, async raw => {
      const held = await importMaster(raw.slice());
      // a row already holding S and VK (sync was on for this vault before a restore cleared this device's sync rows)
      // keeps them; this device certifies itself anew under a new name id
      const vault = syncIsOn(rows.vault) ? rows.vault : await syncRowUnder(held.master, rows.vault, origin, deps.random, deps.now());
      const sync = await openSyncKeys(held.master, vault);
      const pair = await makeDeviceKeys();
      const pub = await devicePublicJwks(pair.keys);
      const devkeys = await sealDeviceKeys(pair.pkcs8, held.base);
      const nameId = newNameId(deps.random);
      const cert: Certificate = { device: deps.deviceId, nameId, signPub: pub.sign, boxPub: pub.box, wordsOn: true, vaultId: vault.vault_id, serial: 1 };
      const blob = await signCert(cert, sync.vkPriv!);
      return { held, vault, sync, me: pair.keys, cert, blob, devkeys, nameId };
    });
    if (made.kind !== 'Done') return made;
    const { held, vault, sync, me, cert, blob, devkeys, nameId } = made.value;
    const kept = await deps.keep({ vault, from: rows.vault.generation, nameId, devkeys, cert: keptBlob(blob) });
    if (kept.kind === 'Sealed') return { kind: 'Invalid', reason: 'the record is sealed' };
    if (kept.kind !== 'Saved') return kept;
    return finish(deps, { held, vault, sync, me, cert, blob });
  }

  // turned on here already: the passphrase opens what was kept, and the upload goes on from where it stopped
  const opened = await withRawMasterKey(rows, secret, async raw => {
    const held = await importMaster(raw.slice());
    const sync = await openSyncKeys(held.master, rows.vault);
    if (setup!.devkeys === undefined) throw new Error('this device keeps no device keys under M');
    const me = await openDeviceKeys(setup!.devkeys, held.base);
    const blob = blobOf(setup!.cert);
    const cert = await verifyCert(blob, sync.vkPub, rows.vault.vault_id);
    if ('refused' in cert) throw new Error('the certificate kept on this device does not check');
    return { held, vault: rows.vault, sync, me, cert, blob };
  });
  if (opened.kind !== 'Done') return opened;
  setup = undefined;
  return finish(deps, opened.value);
}

interface Opened {
  readonly held: SyncMaster;
  readonly vault: StoredVault;
  readonly sync: SyncKeys;
  readonly me: DeviceKeys;
  readonly cert: Certificate;
  readonly blob: SignedBlob;
}

/** Step 4: the whole log, the manifest, the certificate file, the vault file. */
async function finish(deps: TurnOnDeps, o: Opened): Promise<TurnOnResult> {
  const ctx: OwnCtx = {
    drive: deps.drive, store: deps.store, keys: await sealingFor(o.sync, o.vault.keys.s ?? [], deps.store), me: o.me, cert: o.cert, now: deps.now,
    certBlob: o.blob, base: o.held.base, announce: true,
    ...(deps.signal !== undefined ? { signal: deps.signal } : {}),
    ...(deps.split !== undefined ? { split: deps.split } : {}),
  };
  const end = await publishAll(ctx);
  return { kind: 'On', status: statusOf(end), held: o.held };
}

/** Everything this device publishes, in order: its lines and manifest, then its certificate file, then its vault file. */
export async function publishAll(ctx: OwnCtx): Promise<RunEnd> {
  const pushed = await push(ctx);
  if (pushed !== 'done' && pushed !== 'nothing') return pushed;
  return publishOwn(ctx);
}

/**
 * This device's certificate file and vault file, each brought up to date: the certificate file when it was never put up
 * or carries an older serial (updated in place), the vault file when the row or the copies of M changed since it went
 * up (a new file first, then the old one deleted, R2-17). Each goes up under a Drive id kept before its create, so a
 * run cut off anywhere resumes under it. Only Drive is called when something changed.
 */
export async function publishOwn(ctx: OwnCtx): Promise<RunEnd> {
  try {
    await publishCert(ctx);
    await publishVault(ctx);
    return ctx.signal?.aborted === true ? 'stopped' : 'done';
  } catch (e) {
    if (e instanceof Stopped || ctx.signal?.aborted === true) return 'stopped';
    const kind = driveErrorOf(e);
    if (kind !== undefined) return kind;
    throw e;
  }
}

class Stopped extends Error {}

const live = (ctx: OwnCtx): void => {
  if (ctx.signal?.aborted === true) throw new Stopped();
};

async function keepFile(ctx: OwnCtx, kind: PublishedKind, p: Published): Promise<void> {
  live(ctx);
  await ctx.store.keepPublished(kind, p);
}

async function newId(ctx: OwnCtx): Promise<string> {
  live(ctx);
  const [id] = await ctx.drive.generateIds(1);
  if (id === undefined) throw new Error('Drive gave no id');
  live(ctx);
  return id;
}

/** Creates the file under its kept id; an `exists` is an earlier try of this device's that landed: replaced in place. */
async function put(ctx: OwnCtx, id: string, name: string, bytes: Uint8Array): Promise<void> {
  live(ctx);
  if ((await ctx.drive.create(id, name, bytes)) === 'exists') await ctx.drive.update(id, bytes);
  live(ctx);
}

async function publishCert(ctx: OwnCtx): Promise<void> {
  const state = await ctx.store.state();
  if (state === undefined) return;
  const { serial } = ctx.cert;
  const p = await ctx.store.published('cert');
  if (p?.done === true && p.serial === serial) return;
  const bytes = await writeCertFile(ctx.certBlob, state.nameId, state.tag, ctx.keys);
  if (p?.done === true) {
    // a new serial (a re-join): the same file, its bytes replaced
    live(ctx);
    await ctx.drive.update(p.id, bytes);
    await keepFile(ctx, 'cert', { id: p.id, done: true, serial });
    return;
  }
  const id = p?.id ?? (await newId(ctx));
  if (p === undefined) await keepFile(ctx, 'cert', { id, done: false, serial });
  await put(ctx, id, fileName({ tag: state.tag, kind: 'cert', nameId: state.nameId }), bytes);
  await keepFile(ctx, 'cert', { id, done: true, serial });
}

async function publishVault(ctx: OwnCtx): Promise<void> {
  if (ctx.base === undefined) return;
  const state = await ctx.store.state();
  if (state === undefined) return;
  let p = await ctx.store.published('vault');
  if (p?.done === true && p.old !== undefined) {
    // the new file is up: the one it replaced goes (one already gone is done)
    live(ctx);
    await ctx.drive.remove(p.old);
    p = { id: p.id, done: true, ...(p.generation !== undefined ? { generation: p.generation } : {}), ...(p.at !== undefined ? { at: p.at } : {}) };
    await keepFile(ctx, 'vault', p);
  }
  const { row, held } = await ctx.store.copies();
  // never known when the copies changed (joined by approval, not adopted yet): it adopts from the folder first
  if (held.at === undefined) return;
  const at: [number, number] = [held.at.t, held.at.c];
  if (p?.done === true && p.generation === row.generation && p.at?.[0] === at[0] && p.at[1] === at[1]) return;
  const pending: Published = p !== undefined && !p.done
    ? { ...p, generation: row.generation, at }
    : { id: await newId(ctx), done: false, generation: row.generation, at, ...(p !== undefined ? { old: p.id } : {}) };
  await keepFile(ctx, 'vault', pending);
  // every VK-signed removed list held goes into the vault file, so a passphrase joiner learns each removal even when
  // the removed-list files are gone from the folder (K10, R3-6)
  const removed = (await ctx.store.removedBlobs()).map(blobOf);
  const bytes = await writeVaultFile(row, held.wraps, state.nameId, state.tag, ctx.base, held.at, removed);
  await put(ctx, pending.id, fileName({ tag: state.tag, kind: 'vault', nameId: state.nameId }), bytes);
  const up: Published = { ...pending, done: true };
  await keepFile(ctx, 'vault', up);
  if (up.old !== undefined) {
    await ctx.drive.remove(up.old);
    await keepFile(ctx, 'vault', { id: up.id, done: true, generation: row.generation, at });
  }
}

/**
 * A device holding its own record that joins a synced vault (design §6.3): 0.2.0 never merges two vaults, so the
 * record is replaced by the joined one, and only once a locked export of it is saved. A cancelled or failed export
 * replaces nothing.
 */
export async function replaceAfterExport<T>(steps: {
  readonly exportLocked: () => Promise<'Saved' | 'Cancelled' | 'NoSave' | 'Failed'>;
  readonly replace: () => Promise<T>;
}): Promise<{ readonly kind: 'Replaced'; readonly value: T } | { readonly kind: 'NotExported'; readonly outcome: 'Cancelled' | 'NoSave' | 'Failed' }> {
  const outcome = await steps.exportLocked();
  if (outcome !== 'Saved') return { kind: 'NotExported', outcome };
  return { kind: 'Replaced', value: await steps.replace() };
}
