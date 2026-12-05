import type { RecordCore } from '../record/core.ts';
import { keepJoin, keepRekey, keepRemoval, keepTurnOn, keepVaultRow, logReady, originLines, readDeviceId, readSync, readVaultRow, syncStore, vaultOrigin, vouchBaseline, writeSync } from '../record/ops/sync.ts';
import { INSPECTED_NOTICE } from './syncWords.ts';
import { tick } from '../sync/merge/hlc.ts';
import { Approver, type MasterDoor } from '../sync/keys/joinFlow.ts';
import { approverVault, driveChannel, type FinishJoinDeps } from '../sync/engine/joinOverDrive.ts';
import { rekeyAfterLoss, removeDevice, type RemoveResult } from '../sync/engine/removeDevice.ts';
import { vaultRows } from '../record/ops/vault.ts';
import { verifyCert, type Certificate } from '../sync/keys/cert.ts';
import { openDeviceKeys } from '../sync/keys/deviceKeys.ts';
import { addReceivedSyncKey, openSyncKeys, syncIsOn, type SyncKeys } from '../sync/keys/syncKeys.ts';
import { startSync, type RunContext, type SyncView, type Timers } from '../sync/engine/lifecycle.ts';
import { driveErrorOf, lockGated, type DriveError, type DriveTransport } from '../sync/engine/transport.ts';
import { isRemoved } from '../sync/format/removed.ts';
import { blobOf, publishOwn, sealingFor, turnOn as turnOnWith, type OwnCtx, type TurnOnDeps, type TurnOnResult } from '../sync/engine/turnOn.ts';
import { finishOwed, recover, rewriteWiped, settleOwed, tidy, type KeepCtx } from '../sync/engine/recover.ts';
import type { RunEnd } from '../sync/engine/status.ts';
import type { EngineCtx } from '../sync/engine/state.ts';
import type { SyncKeyVersion } from '../sync/format/skey.ts';
import type { Secret } from '../vault/cipher.ts';
import type { WordsOffKeys } from '../vault/dataCopy.ts';
import type { SyncMaster } from '../vault/keys.ts';
import type { Random } from '../vault/random.ts';

// Sync wired into the app (design §6.1, §6.3; plan Task 5.3): the lock machine tells it when the record opened (with
// the keys the unlock made) and when it is locking, the record store tells it after every saved write, and the
// screens read its status. It holds the master key's imports only between an unlock and the next lock, and makes the
// way to Drive only once sync is on here: with sync off nothing is made and nothing reaches the network.

/** What an unlock hands sync: a full device's imports of M (present only when the vault has sync on), or a device without the words. */
export type SessionKeys = { readonly sync?: SyncMaster | undefined } | WordsOffKeys;

/** Hears the phone's network changes (device/drive.ts NetworkWatch): each new network's key until stopped. */
export interface NetworkWatchPort {
  watch(onChange: (network: string) => void): () => void;
}

export interface AppSyncDeps {
  readonly core: RecordCore;
  /** the way to Drive, made on first use and only while sync is on here; undefined where there is none (a browser) */
  readonly drive: () => Promise<DriveTransport | undefined>;
  readonly random: Random;
  readonly timers?: Timers;
  /** the clock automatic runs back off on; Date.now unless a test moves time */
  readonly now?: () => number;
  /** told whenever the status changed or a run ended (received lines may have changed the record) */
  readonly onChange?: () => void;
  /**
   * D-52a: the phone's network watch, made on first use (a session with sync on), heard only while the record is open;
   * undefined where there is none (a browser)
   */
  readonly network?: () => Promise<NetworkWatchPort | undefined>;
  /** D-52a: one notification, shown at once (the phone's tray); none where there is no tray */
  readonly notify?: (body: string) => Promise<void>;
}

/** The device row naming the networks already told they inspect secure traffic: their digests only (D-52a). */
export const TOLD_NETWORKS = 'told_networks';
/** At most this many kept: the oldest goes first. */
export const MAX_TOLD = 32;
const NETWORK_KEY = /^[0-9a-f]{32}$/;

/** The networks already told, as kept on this device; none when nothing (or something unreadable) is kept. */
async function readTold(core: RecordCore): Promise<string[]> {
  const v = await readSync(core.db, TOLD_NETWORKS).catch(() => undefined);
  if (typeof v !== 'string') return [];
  try {
    const list: unknown = JSON.parse(v);
    return Array.isArray(list) ? list.filter((k): k is string => typeof k === 'string' && NETWORK_KEY.test(k)) : [];
  } catch {
    return [];
  }
}

export interface AppSync {
  /** the lock machine opened the record with these keys */
  unlocked(keys?: SessionKeys): void;
  /** the lock machine is locking; `budget` ends with the lock's own budget */
  locking(budget: Promise<unknown>): void;
  /** a write was saved */
  wrote(): void;
  /** turns sync on with the passphrase (or the recovery code) */
  turnOn(secret: Secret): Promise<TurnOnResult | { readonly kind: 'NoDrive' }>;
  view(): SyncView;
  subscribe(listener: () => void): () => void;
  /** resolves once no run is under way */
  settled(): Promise<void>;
  /** whether anything of an unlocked session is held */
  holding(): boolean;
  /**
   * An approving full device's side of a join (design §3.4), over the Drive folder: undefined while sync isn't on here,
   * the record is locked, or this device holds no words. `door` opens M for the one approval (the device's own unlock,
   * or the passphrase asked again).
   */
  approval(door: MasterDoor): Promise<Approver | undefined>;
  /** Removes another device (design §3.5); this device must be a full one with sync on and unlocked. */
  remove(target: string): Promise<RemoveResult | { readonly kind: 'Off' }>;
  /**
   * Runs `job` with the way to Drive as one job between runs (never beside a run), authorized without a screen and
   * closed by the next lock: 'Off' while sync isn't on here or the record is locked, a Drive failure as its kind.
   * The tests panel's Drive actions use it (count, delete); nothing in the release app calls it.
   */
  withDrive<T>(job: (drive: DriveTransport, signal: AbortSignal) => Promise<T>): Promise<T | 'Off' | DriveError>;
}

/**
 * What keeping a finished join needs from this record (design §3.4, §6.3): the record must be locked (a new device has
 * none open; a re-joining one lost its own unlock). `enrol` sets up the device's own unlock with what the join gave;
 * `exportLocked` saves a locked export of a record of another vault before it is replaced.
 */
export async function joinDeps(core: RecordCore, drive: DriveTransport, enrol: FinishJoinDeps['enrol'], exportLocked?: FinishJoinDeps['exportLocked']): Promise<FinishJoinDeps> {
  const held = await readVaultRow(core.db);
  return {
    drive, now: core.now, heldVaultId: held?.vault_id, enrol,
    keep: (rows, mode) => keepJoin(core, rows, mode),
    ...(exportLocked !== undefined ? { exportLocked } : {}),
  };
}

/** Why sync waits: the log doesn't yet hold every row (the baseline at unlock was cut off; the next unlock finishes it). */
export const NOT_READY = 'the record is still being prepared: open it again';
class NotReady extends Error {}

/** What turning sync on needs from this record. The record must be open. */
export function turnOnDeps(core: RecordCore, drive: DriveTransport, random: Random, signal?: AbortSignal): TurnOnDeps {
  const session = core.session;
  if (!session) throw new Error('the record is locked');
  return {
    drive, store: syncStore(core), random, now: core.now, deviceId: session.deviceId,
    ...(signal !== undefined ? { signal } : {}),
    rows: () => vaultRows(core),
    origin: () => vaultOrigin(core),
    vouch: () => vouchBaseline(core),
    keep: rows => keepTurnOn(core, rows),
  };
}

export function appSync(deps: AppSyncDeps): AppSync {
  const { core } = deps;
  let held: SessionKeys | undefined;
  /** the approvals handed out since the last unlock: a lock closes their way to Drive */
  const approvals = new Set<AbortController>();
  let made: Promise<DriveTransport | undefined> | undefined;
  const drive = (): Promise<DriveTransport | undefined> => (made ??= deps.drive());
  const listeners = new Set<() => void>();
  const changed = (): void => {
    for (const l of [...listeners]) {
      try {
        l();
      } catch {
        // a screen that fails to draw never stops the others hearing
      }
    }
    deps.onChange?.();
  };

  /**
   * What this unlock syncs with, or undefined while sync is off here, or 'removed' once this device knows it was
   * removed (R5-5: then nothing of it reaches Drive again). Nothing reaches Drive before sync is on.
   */
  async function begin(): Promise<RunContext | 'removed' | undefined> {
    const session = core.session;
    const keys = held;
    if (!session || keys === undefined) return undefined;
    const store = syncStore(core);
    const setup = await store.setup();
    if (setup === undefined) return undefined;
    const known = await store.removed();
    const here = (await readDeviceId(core.db)) ?? session.deviceId;
    if (isRemoved(known, { nameId: setup.nameId }) || isRemoved(known, { device: here })) return 'removed';
    // the log must hold every row before anything goes up or comes in (ledger N2/N3): waited for, calmly
    if (!(await logReady(core))) throw new NotReady();
    // the vault row alone: a device joined by approval holds no copy of M until it adopts them, and a words-off one never
    const row = await readVaultRow(core.db);
    if (!row || !syncIsOn(row)) return undefined;
    const rows = { vault: row };
    const origin = rows.vault.sync_origin;
    if (origin === undefined) throw new Error('a vault with sync on names no origin');
    const transport = await drive();
    if (transport === undefined) return undefined;
    const blob = blobOf(setup.cert);
    const certOf = async (vkPub: CryptoKey): Promise<Certificate> => {
      const c = await verifyCert(blob, vkPub, rows.vault.vault_id);
      if ('refused' in c) throw new Error('the certificate kept on this device does not check');
      return c;
    };
    const common = { drive: transport, store, now: core.now, originDevice: origin };
    /** after a push that went through: the files kept as owed (a removed list, an skey file), then the tidy */
    const after = async (ctx: EngineCtx): Promise<RunEnd> => {
      const owed = await finishOwed(ctx);
      return owed === 'done' ? tidy(ctx) : owed;
    };
    /**
     * what every run does beside pull and push: recover after a Drive loss, the work kept as owed (a new S, relays: a
     * removal or a recovery cut off part-way, R5-3/R5-4), rewrite after a wipe, then its own files
     */
    const publishWith = (own: Omit<OwnCtx & KeepCtx, keyof EngineCtx>) => async (ctx: EngineCtx): Promise<RunEnd> => {
      const full: OwnCtx & KeepCtx = { ...ctx, ...own };
      for (const stepOf of [recover, settleOwed, rewriteWiped]) {
        const end = await stepOf(full);
        if (end !== 'done') return end;
      }
      return publishOwn(full);
    };
    if ('wordsOff' in keys) {
      // a device without the words: S and VK's public half from its copy, no vault file of its own, and no relays
      const read: SyncKeys = { s: keys.s, vkPub: keys.vkPub };
      return {
        ...common, keys: await sealingFor(read, keys.versions, store), me: keys.device, cert: await certOf(keys.vkPub),
        refresh: () => sealingFor(read, keys.versions, store),
        publish: publishWith({ certBlob: blob }), after,
      };
    }
    const m = keys.sync;
    if (m === undefined) return undefined;   // opened before sync was on, and not turned on in this session
    const sync = await openSyncKeys(m.master, rows.vault);
    if (setup.devkeys === undefined) throw new Error('this device keeps no device keys under M');
    const me = await openDeviceKeys(setup.devkeys, m.base);
    /** a version of S another full device boxed to this one: wrapped under M into the vault row, kept, and in use at once */
    const receiveKey = async (version: SyncKeyVersion): Promise<SyncKeys> => {
      const now = await readVaultRow(core.db);
      if (!now) throw new Error('no vault');
      const next = await addReceivedSyncKey(m.master, now, version, deps.random, core.now());
      if (next !== now) {
        const kept = await keepVaultRow(core, next, now.generation);
        if (kept.kind !== 'Saved') throw new Error(`the new sync key was not kept: ${kept.kind}`);
      }
      return sealingFor(await openSyncKeys(m.master, next), next.keys.s ?? [], store);
    };
    /** the keys as the record holds them now: a new S kept (received, or made by a removal here) is sealed under at once */
    const refresh = async (): Promise<SyncKeys> => {
      const now = await readVaultRow(core.db);
      if (!now) throw new Error('no vault');
      return sealingFor(await openSyncKeys(m.master, now), now.keys.s ?? [], store);
    };
    return {
      ...common, keys: await sealingFor(sync, rows.vault.keys.s ?? [], store), me, cert: await certOf(sync.vkPub), master: m.base, receiveKey,
      refresh, after,
      publish: ctx => publishWith({
        certBlob: blob, base: m.base, relayLines: devices => originLines(core, devices),
        rekey: () => rekeyAfterLoss({
          ...ctx, certBlob: blob, base: m.base, master: m.master, random: deps.random,
          keepRekey: rows => keepRekey(core, rows), clock: () => tick(core.session?.hlc, core.now()),
        }),
      })(ctx),
    };
  }

  /** D-52a: the network watch, made once, on the first session with sync on; a stop asked before it is made stops it at once */
  let madeWatch: Promise<NetworkWatchPort | undefined> | undefined;
  const watchNetwork = deps.network === undefined ? undefined : (onChange: (network: string) => void): (() => void) => {
    let stop: (() => void) | undefined;
    let ended = false;
    void (madeWatch ??= deps.network!()).then(w => {
      if (!ended && w !== undefined) stop = w.watch(onChange);
    }).catch(() => {});
    return () => {
      ended = true;
      stop?.();
      stop = undefined;
    };
  };

  /**
   * D-52a: a run ended because this network inspects secure traffic. The notification is shown once per network, ever:
   * the network's digest is kept on this device first (never exported, never in a backup), so it is never said twice.
   * With no network heard yet there is nothing to tell it by: the status alone says it.
   */
  let telling: Promise<void> = Promise.resolve();
  const onInspected = (network: string | undefined): void => {
    if (network === undefined || !NETWORK_KEY.test(network)) return;
    telling = telling.then(async () => {
      const told = await readTold(core);
      if (told.includes(network)) return;
      await writeSync(core.db, TOLD_NETWORKS, JSON.stringify([...told, network].slice(-MAX_TOLD)));
      await deps.notify?.(INSPECTED_NOTICE);
    }).catch(() => {});
  };

  const handle = startSync({
    begin, onChange: changed, onInspected,
    ...(deps.timers !== undefined ? { timers: deps.timers } : {}),
    ...(deps.now !== undefined ? { now: deps.now } : {}),
    ...(watchNetwork !== undefined ? { watchNetwork } : {}),
  });

  /** this unlock's context for work outside the runs (an approval, a removal): undefined unless sync is on and running */
  const context = async (): Promise<RunContext | undefined> => {
    const ctx = await begin();
    return ctx === 'removed' ? undefined : ctx;
  };

  const api: AppSync = {
    unlocked(keys) {
      held = keys === undefined ? undefined : 'wordsOff' in keys ? keys : { sync: keys.sync };
      void handle.onUnlock();
    },
    locking(budget) {
      held = undefined;
      for (const a of approvals) a.abort();
      approvals.clear();
      void handle.onLock(budget);
    },
    wrote: () => handle.onWrite(),
    async turnOn(secret) {
      if (!core.session) return { kind: 'Locked' };
      if (!(await logReady(core))) return { kind: 'Invalid', reason: NOT_READY };
      const transport = await drive();
      if (transport === undefined) return { kind: 'NoDrive' };
      // between runs, and stopped by a lock: nothing of it reaches Drive after the lock (R5-2)
      let lockedSince = false;
      const r = await handle.exclusive(async (signal): Promise<TurnOnResult> => {
        try {
          if (!core.session || signal.aborted) return { kind: 'Locked' };
          return await turnOnWith(turnOnDeps(core, lockGated(transport, signal), deps.random, signal), secret);
        } finally {
          lockedSince = signal.aborted;
        }
      });
      // on, and still unlocked: it syncs from now on; a lock meanwhile leaves the rest to the next unlock
      if (r.kind === 'On' && core.session && !lockedSince) {
        held = { sync: r.held };
        await handle.onUnlock();             // syncs from now on, as after an unlock
      }
      changed();
      return r;
    },
    view: () => handle.status(),
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async settled() {
      await handle.settled();
      await telling;
    },
    holding: () => handle.holding(),
    async approval(door) {
      const keys = held;
      if (keys === undefined || 'wordsOff' in keys || keys.sync === undefined) return undefined;
      // its way to Drive closes at the next lock: an approval spans several screens, never a lock (R5-2)
      const gate = new AbortController();
      approvals.add(gate);
      const ctx = await context();
      const state = await syncStore(core).state();
      const row = await readVaultRow(core.db);
      if (ctx === undefined || state === undefined || row === undefined || gate.signal.aborted) return undefined;
      const gated = { ...ctx, drive: lockGated(ctx.drive, gate.signal), signal: gate.signal };
      if ((await gated.drive.authorize(false)) !== 'ready') return undefined;
      return new Approver({ channel: driveChannel(gated.drive), clock: core.now, random: deps.random, nameId: state.nameId, vault: await approverVault(gated, row), openMaster: door });
    },
    async remove(target) {
      const keys = held;
      if (keys === undefined || 'wordsOff' in keys || keys.sync === undefined) return { kind: 'Off' };
      const m = keys.sync;
      // between runs (no run seals under the old S once S′ is kept, no two pushes overlap), stopped by a lock (R5-2)
      const r = await handle.exclusive(async (signal): Promise<RemoveResult | { readonly kind: 'Off' }> => {
        const ctx = await context();
        const setup = await syncStore(core).setup();
        if (ctx === undefined || setup === undefined || signal.aborted) return { kind: 'Off' };
        const gated = { ...ctx, drive: lockGated(ctx.drive, signal), signal };
        const auth = await gated.drive.authorize(false);
        if (auth !== 'ready') return { kind: 'Unfinished', reason: auth, keys: ctx.keys };
        return removeDevice({
          ...gated, certBlob: blobOf(setup.cert), base: m.base, master: m.master, random: deps.random,
          lines: devices => originLines(core, devices),
          keep: rows => keepRemoval(core, rows),
          clock: () => tick(core.session?.hlc, core.now()),
        }, target);
      });
      changed();
      return r;
    },
    async withDrive(job) {
      if (held === undefined || !core.session) return 'Off';
      return handle.exclusive(async signal => {
        const ctx = await context();
        if (ctx === undefined || signal.aborted) return 'Off' as const;
        const gated = lockGated(ctx.drive, signal);
        try {
          const auth = await gated.authorize(false);
          if (auth !== 'ready') return auth;
          return await job(gated, signal);
        } catch (e) {
          if (signal.aborted) return 'Off' as const;   // the record locked under the job: nothing more reached Drive
          const kind = driveErrorOf(e);
          if (kind !== undefined) return kind;
          throw e;
        }
      });
    },
  };
  // every way of locking the record (a restore, a failed unlock) locks sync with it, at once (R5-1)
  // (the lock machine's own leave told sync first, with the lock's budget: this second word then finds nothing to drop)
  core.onLock(() => api.locking(Promise.resolve()));
  return api;
}
