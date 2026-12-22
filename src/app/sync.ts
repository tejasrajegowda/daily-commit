import type { RecordCore } from '../record/core.ts';
import { clearSyncRow, keepJoin, keepRekey, keepRemoval, keepTurnOn, keepVaultRow, logReady, originLines, readDeviceId, readSync, readVaultRow, syncStore, vaultOrigin, vouchBaseline, writeSync } from '../record/ops/sync.ts';
import { INSPECTED_NOTICE } from './syncWords.ts';
import { heldRefresh } from './refreshKeeper.ts';
import type { RefreshTokenKeeper } from '../device/drive.ts';
import { tick } from '../sync/merge/hlc.ts';
import { Approver, cleanupJoins, type ApproverState, type JoinChannel, type MasterDoor, type Replaces } from '../sync/keys/joinFlow.ts';
import { approverVault, driveChannel, type FinishJoinDeps } from '../sync/engine/joinOverDrive.ts';
import { behindHere, rekeyAfterLoss, removeDevice, type RemoveAsk, type RemoveResult } from '../sync/engine/removeDevice.ts';
import { vaultRows } from '../record/ops/vault.ts';
import { currentCerts, verifyCert, type Certificate } from '../sync/keys/cert.ts';
import { openDeviceKeys } from '../sync/keys/deviceKeys.ts';
import { addReceivedSyncKey, openSyncKeys, syncIsOn, type SyncKeys } from '../sync/keys/syncKeys.ts';
import { startSync, type RunContext, type SyncView, type Timers } from '../sync/engine/lifecycle.ts';
import { driveErrorOf, lockGated, type DriveError, type DriveTransport } from '../sync/engine/transport.ts';
import { isRemoved } from '../sync/format/removed.ts';
import { fileName } from '../sync/format/names.ts';
import { blobOf, publishOwn, sealingFor, turnOn as turnOnWith, type OwnCtx, type TurnOnDeps, type TurnOnResult } from '../sync/engine/turnOn.ts';
import { finishOwed, recover, rewriteWiped, settleOwed, tidy, type KeepCtx } from '../sync/engine/recover.ts';
import type { RunEnd } from '../sync/engine/status.ts';
import type { EngineCtx } from '../sync/engine/state.ts';
import type { DriveFile } from '../sync/engine/transport.ts';
import type { SyncKeyVersion } from '../sync/format/skey.ts';
import type { Secret } from '../vault/cipher.ts';
import { decodeDataCopy, encodeDataCopy, openDataCopy, zeroDataCopy, type DataCopy, type WordsOffKeys } from '../vault/dataCopy.ts';
import { enrolData, type DeviceAuth } from '../vault/devices.ts';
import { fromBase64url, utf8Bytes } from '../vault/encoding.ts';
import type { VaultPlugin } from '../vault/plugin.ts';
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
  /** the phone's key store: a device without the words confirms a new sync key into its copy (R5-6); absent in a browser */
  readonly plugin?: VaultPlugin;
}

/**
 * K2 part 3: a re-join of a device whose manifest this device saw change within this long asks "is it really lost?"
 * before the yes (7 days: a device in use syncs far more often; one lost or reset a week ago is past it).
 */
export const RECENT_REJOIN_MS = 7 * 24 * 60 * 60_000;

/** The device row keeping, by name id, the last manifest sequence seen here and when it was first seen (K2 part 3). */
export const PEER_SEEN = 'peer_seen';

type PeerSeen = Record<string, { readonly seq: number; readonly at: number }>;

async function readPeerSeen(core: RecordCore): Promise<PeerSeen> {
  const v = await readSync(core.db, PEER_SEEN).catch(() => undefined);
  if (typeof v !== 'string') return {};
  try {
    const o: unknown = JSON.parse(v);
    if (typeof o !== 'object' || o === null || Array.isArray(o)) return {};
    const out: PeerSeen = {};
    for (const [k, x] of Object.entries(o)) {
      const e = x as { seq?: unknown; at?: unknown } | null;
      if (Number.isSafeInteger(e?.seq) && Number.isSafeInteger(e?.at)) out[k] = { seq: e!.seq as number, at: e!.at as number };
    }
    return out;
  } catch {
    return {};
  }
}

/** An approval as the screens hold it (R5-2): dropped at the next lock, after which nothing of it runs. */
export type ApprovalState = ApproverState | { readonly kind: 'dropped' };

export interface ApprovalHandle {
  state(): ApprovalState;
  code(): string | undefined;
  /** the device the shown code re-joins, when it is one this vault certified */
  replaces(): Replaces | undefined;
  /** K2 part 3: that device's manifest changed here within RECENT_REJOIN_MS, so the yes needs `sure` */
  recent(): boolean;
  /** the request shown now (its files are left alone by the cleanup at each run) */
  shown(): string | undefined;
  step(): Promise<ApproverState | 'Off'>;
  /** the yes, with words on or off; a recent re-join without `sure` answers NeedsSure and posts nothing */
  approve(choice: { readonly wordsOn: boolean; readonly sure?: boolean }): Promise<ApproverState | 'Off' | 'NeedsSure'>;
  refuse(): Promise<ApproverState | 'Off'>;
}

/** One device of this vault, as the devices list shows it: its kind and whether it is this one or removed. */
export interface DeviceListed {
  readonly device: string;
  readonly nameId: string;
  readonly wordsOn: boolean;
  readonly serial: number;
  readonly me: boolean;
  readonly removed: boolean;
  /** C-1: a manifest of it was read here whose files were not all applied: removing it leaves its last changes out */
  readonly behind: boolean;
}

/** How confirming a new sync key into a words-off device's copy ended (R5-6). */
export type ConfirmKeyResult =
  | { readonly kind: 'Confirmed' }
  /** no new key waits */
  | { readonly kind: 'Nothing' }
  /** not unlocked, not a device without the words, or no key store here */
  | { readonly kind: 'Off' }
  /** the unlock was backed out of or refused, or the new copy didn't open back: nothing changed */
  | { readonly kind: 'NotConfirmed'; readonly why: string };

/** The device row naming the networks already told they inspect secure traffic: their digests only (D-52a). */
export const TOLD_NETWORKS = 'told_networks';
/** the device row the PC's refresh tokens are sealed in, by purpose (design §9.3) */
export const REFRESH_ROW = 'refresh';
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
   * The PC's sign-in refresh token (design §9.3): where the drive transport keeps it, sealed under M into sync_refresh
   * on a full device; with nothing to seal it under (no record open yet, as when a new PC joins) it waits in memory
   * until the next unlock, and a lock drops it. undefined where there is no keeper.
   */
  tokens(): RefreshTokenKeeper | undefined;
  /** a device without the words holds a new refresh token its copy doesn't yet: confirmNewKey puts it in */
  owesToken(): boolean;
  /**
   * An approving full device's side of a join (design §3.4), over the Drive folder: undefined while sync isn't on here,
   * the record is locked, or this device holds no words. `door` opens M for the one approval (the device's own unlock,
   * or the passphrase asked again).
   */
  approval(door: MasterDoor): Promise<Approver | undefined>;
  /**
   * Removes another device (design §3.5); this device must be a full one with sync on and unlocked. It pulls first
   * (C-1); `Behind` (nothing changed) until the screen has said that device's last changes never reached here.
   */
  remove(target: string, ask?: RemoveAsk): Promise<RemoveResult | { readonly kind: 'Off' }>;
  /**
   * Runs `job` with the way to Drive as one job between runs (never beside a run), authorized without a screen and
   * closed by the next lock: 'Off' while sync isn't on here or the record is locked, a Drive failure as its kind.
   * The tests panel's Drive actions use it (count, delete); nothing in the release app calls it.
   */
  withDrive<T>(job: (drive: DriveTransport, signal: AbortSignal) => Promise<T>): Promise<T | 'Off' | DriveError>;
  /**
   * The approval as the screens hold it (R5-2): undefined where `approval` is; dropped at the next lock. A re-join of
   * a device active lately needs `sure` (K2 part 3).
   */
  approving(door: MasterDoor): Promise<ApprovalHandle | undefined>;
  /** Every device of this vault, as the devices list shows it (D-53): 'Off' unless sync is on and unlocked here. */
  devices(): Promise<readonly DeviceListed[] | 'Off' | DriveError>;
  /**
   * R5-6: a device without the words keeps a new sync key boxed to it by confirming it into its own copy: the copy is
   * opened with `auth` (its own unlock), made again with the new key added, opened back, and sync starts again with it.
   */
  confirmNewKey(auth: DeviceAuth): Promise<ConfirmKeyResult>;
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
  /** the PC's refresh token: sealed under M once M is held, in memory only until then, dropped at the lock */
  const refresh = heldRefresh({
    read: async () => { const v = await readSync(core.db, REFRESH_ROW); return typeof v === 'string' ? v : undefined; },
    write: value => writeSync(core.db, REFRESH_ROW, value),
    clear: () => clearSyncRow(core.db, REFRESH_ROW),
  });
  /** the approvals handed out since the last unlock: a lock closes their way to Drive */
  const approvals = new Set<AbortController>();
  /** the approvals the screens hold: a lock drops each (R5-2) */
  const handles = new Set<{ drop(): void; shown(): string | undefined }>();
  /** R5-6: new versions of S boxed to this words-off device this session, raw, until confirmed; zero-filled at lock */
  const pending = new Map<string, SyncKeyVersion>();
  /** R6-4: the raw copies a confirmation holds between its awaits (its copy's keys, the new keys beside them) */
  const confirming = new Set<DataCopy>();
  const dropPending = (): void => {
    for (const v of pending.values()) v.key.fill(0);
    pending.clear();
    for (const c of confirming) zeroDataCopy(c);
    confirming.clear();
  };
  let made: Promise<DriveTransport | undefined> | undefined;
  const drive = (): Promise<DriveTransport | undefined> => (made ??= deps.drive());
  /** the locks' last pushes under way: the transport keeps its tokens until each ended, or its budget did */
  let closing: Promise<unknown> = Promise.resolve();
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
    // announce: a device's first manifest goes up at its first run even with no line to name (a device that joined and
    // wrote nothing yet): the approver learns the join finished (its files go) and when the device was last active
    const common = { drive: transport, store, now: core.now, originDevice: origin, announce: true };
    /**
     * after a push that went through: when each device's manifest was seen to change (K2 part 3), the files kept as
     * owed (a removed list, an skey file), then the tidy; on a device that can approve, finished joins' files go too
     */
    const afterFor = (approves: boolean) => async (ctx: EngineCtx): Promise<RunEnd> => {
      await stampSeen(ctx);
      const owed = await finishOwed(ctx);
      if (owed !== 'done') return owed;
      const end = await tidy(ctx);
      if (end === 'done' && approves) await cleanJoinsAtRun(ctx);
      return end;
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
        publish: publishWith({ certBlob: blob }), after: afterFor(false),
        // R5-6: a new S boxed to it is held in memory until confirmed into its copy (confirmNewKey), zero-filled at lock
        keyWaits: (version: SyncKeyVersion) => {
          if (held !== keys || pending.has(version.id) || keys.s.has(version.id)) version.key.fill(0);
          else pending.set(version.id, version);
        },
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
      refresh, after: afterFor(true),
      publish: ctx => publishWith({
        certBlob: blob, base: m.base, relayLines: devices => originLines(core, devices),
        rekey: () => rekeyAfterLoss({
          ...ctx, certBlob: blob, base: m.base, master: m.master, random: deps.random,
          keepRekey: rows => keepRekey(core, rows), clock: () => tick(core.session?.hlc, core.now()),
        }),
      })(ctx),
    };
  }

  /** K2 part 3: each device whose manifest sequence changed since the last run is stamped as seen now */
  async function stampSeen(ctx: EngineCtx): Promise<void> {
    try {
      const state = await ctx.store.state();
      if (state === undefined) return;
      const seen = await readPeerSeen(core);
      let changed = false;
      for (const [nameId, p] of Object.entries(state.peers)) {
        if (seen[nameId]?.seq === p.seq) continue;
        seen[nameId] = { seq: p.seq, at: core.now() };
        changed = true;
      }
      if (changed) await writeSync(core.db, PEER_SEEN, JSON.stringify(seen));
    } catch {
      // stamped at the next run; a missing stamp only means no second confirmation is asked
    }
  }

  /**
   * At each run of a device that can approve (ledger 5.4 (d)): finished joins' files go once the new device's manifest
   * is up, or after 24 hours (cleanupJoins), the requests shown on a screen here left alone. One listing, read again
   * only when join files are there; a failure leaves them for the next run.
   */
  async function cleanJoinsAtRun(ctx: EngineCtx): Promise<void> {
    try {
      const state = await ctx.store.state();
      if (state === undefined) return;
      const listing: readonly DriveFile[] = await ctx.drive.list();
      const prefix = `dc1.${state.tag}.join.`;
      if (!listing.some(f => f.name.startsWith(prefix))) return;
      const idsOf = (name: string): string[] => listing.filter(f => f.name === name).map(f => f.id).sort();
      const channel: JoinChannel = {
        put: async () => { throw new Error('the cleanup writes nothing'); },
        get: async name => { const [id] = idsOf(name); return id === undefined ? undefined : ctx.drive.read(id); },
        list: async p => [...new Set(listing.map(f => f.name).filter(n => n.startsWith(p)))].sort(),
        remove: async name => { for (const id of idsOf(name)) await ctx.drive.remove(id); },
      };
      const names = new Set(listing.map(f => f.name));
      const skip = new Set([...handles].map(h => h.shown()).filter((j): j is string => j !== undefined));
      await cleanupJoins(channel, state.tag, core.now(), nameId => names.has(fileName({ tag: state.tag, kind: 'manifest', nameId })), skip);
    } catch {
      // left for the next run
    }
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
      dropPending();
      // a token given before the record opened (a fresh PC joining) is sealed now on a full device; a device without the
      // words reads the one its copy holds, and a new one is owed to its copy until confirmed (confirmNewKey)
      if (keys !== undefined && 'wordsOff' in keys) void refresh.keys(undefined, keys.refresh ?? new Map()).catch(() => {});
      else void refresh.keys(keys?.sync?.base).catch(() => {});
      void handle.onUnlock();
    },
    locking(budget) {
      held = undefined;
      refresh.drop();
      for (const a of approvals) a.abort();
      approvals.clear();
      for (const h of handles) h.drop();
      handles.clear();
      dropPending();
      // the transport drops the tokens it holds (the PC's Rust side; the phone's has nothing to drop) once the lock's one
      // last push ended or its budget did, never before: that push needs them. A record opened again meanwhile keeps them.
      closing = Promise.allSettled([closing, handle.onLock(budget)]);
      void closing.then(() => (held === undefined ? made?.then(t => t?.release?.()) : undefined)).catch(() => {});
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
        await refresh.keys(r.held.base).catch(() => {});   // a token given during the sign-in is sealed now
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
    tokens: () => refresh.keeper(),
    owesToken: () => refresh.owed() !== undefined,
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
    async remove(target, ask = {}) {
      const keys = held;
      if (keys === undefined || 'wordsOff' in keys || keys.sync === undefined) return { kind: 'Off' };
      const m = keys.sync;
      // between runs (no run seals under the old S once S′ is kept, no two pushes overlap), stopped by a lock (R5-2)
      const r = await handle.exclusive(async (signal, pullFirst): Promise<RemoveResult | { readonly kind: 'Off' }> => {
        // C-1: a pull first, so what that device published is taken as far as this app can read it, and "behind" means a
        // file this app truly can't read; C-2: one that meets a removed list this app can't read refuses, for an update
        const first = await pullFirst();
        if (first === 'off') return { kind: 'Off' };
        // the context after the pull: a new S it kept is the one the removal knows
        const ctx = await context();
        const setup = await syncStore(core).setup();
        if (ctx === undefined || setup === undefined || signal.aborted) return { kind: 'Off' };
        if (first === 'send-nothing') return { kind: 'Refused', reason: 'update-app' };
        // C-6: ended before anything was kept: nothing changed, and the screen says so (never "Removed here")
        if (first !== 'done') return { kind: 'NotStarted', reason: first };
        const gated = { ...ctx, drive: lockGated(ctx.drive, signal), signal };
        let auth: Awaited<ReturnType<typeof gated.drive.authorize>>;
        try {
          auth = await gated.drive.authorize(false);
        } catch (e) {
          if (signal.aborted) return { kind: 'NotStarted', reason: 'stopped' };   // the lock let go of the call
          throw e;
        }
        if (auth !== 'ready') return { kind: 'NotStarted', reason: auth };
        return removeDevice({
          ...gated, certBlob: blobOf(setup.cert), base: m.base, master: m.master, random: deps.random,
          lines: devices => originLines(core, devices),
          keep: rows => keepRemoval(core, rows),
          clock: () => tick(core.session?.hlc, core.now()),
        }, target, ask);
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
    async approving(door) {
      const ap = await api.approval(door);
      if (ap === undefined) return undefined;
      let live: Approver | undefined = ap;
      let recent = false;
      /** K2 part 3: whether the device the shown code re-joins changed its manifest here lately */
      const judge = async (): Promise<void> => {
        const st = live?.state();
        const was = st?.kind === 'code' ? st.replaces : undefined;
        if (was === undefined) {
          recent = false;
          return;
        }
        const at = (await readPeerSeen(core))[was.nameId]?.at;
        recent = at !== undefined && core.now() - at < RECENT_REJOIN_MS;
      };
      const h: ApprovalHandle & { drop(): void } = {
        drop: () => { live = undefined; recent = false; },
        state: () => live?.state() ?? { kind: 'dropped' },
        code: () => live?.code(),
        replaces: () => { const st = live?.state(); return st?.kind === 'code' ? st.replaces : undefined; },
        recent: () => recent,
        shown: () => live?.shown(),
        async step() {
          const a = live;
          if (a === undefined) return 'Off';
          const st = await a.step();
          if (live !== a) return 'Off';
          await judge();
          return st;
        },
        async approve(choice) {
          const a = live;
          if (a === undefined) return 'Off';
          if (recent && choice.sure !== true) return 'NeedsSure';
          const st = await a.approve({ wordsOn: choice.wordsOn });
          return live === a ? st : 'Off';
        },
        async refuse() {
          const a = live;
          if (a === undefined) return 'Off';
          const st = await a.refuse();
          return live === a ? st : 'Off';
        },
      };
      if (held === undefined) return undefined;   // locked while it was being made
      handles.add(h);
      return h;
    },
    async devices() {
      if (held === undefined || !core.session) return 'Off';
      return api.withDrive(async drive => {
        const ctx = await context();
        const row = await readVaultRow(core.db);
        if (ctx === undefined || row === undefined) return 'Off' as const;
        const vault = await approverVault({ ...ctx, drive }, row);
        const certs: Certificate[] = [];
        for (const blob of vault.certs) {
          const c = await verifyCert(blob, ctx.keys.vkPub, row.vault_id);
          if (!('refused' in c)) certs.push(c);
        }
        const removed = await ctx.store.removed();
        const state = await ctx.store.state();
        return [...currentCerts(certs).values()]
          .map((c): DeviceListed => ({
            device: c.device, nameId: c.nameId, wordsOn: c.wordsOn, serial: c.serial, me: c.device === ctx.cert.device,
            removed: isRemoved(removed, { device: c.device, nameId: c.nameId }),
            behind: c.device !== ctx.cert.device && state !== undefined && behindHere(state, c.nameId),
          }))
          .sort((x, y) => Number(y.me) - Number(x.me) || (x.nameId < y.nameId ? -1 : x.nameId > y.nameId ? 1 : 0));
      });
    },
    async confirmNewKey(auth) {
      const keys = held;
      const plugin = deps.plugin;
      if (keys === undefined || !('wordsOff' in keys) || !core.session || plugin === undefined) return { kind: 'Off' };
      const waiting = [...pending.values()].filter(v => !keys.s.has(v.id));
      const token = refresh.owed();
      if (waiting.length === 0 && token === undefined) return { kind: 'Nothing' };
      const back = auth.mode === 'own-code' ? await plugin.verifyCode(auth.code) : await plugin.unwrap(auth.mode);
      if (back.kind !== 'Data') return { kind: 'NotConfirmed', why: back.kind };
      const lockedSince = (): boolean => held !== keys || !core.session;
      if (lockedSince()) return { kind: 'Off' };
      // every raw copy below is where a lock zero-fills it the moment it comes (R6-4), and zero-filled here on every way
      // out, a throw included; a step after an await checks the lock before it uses one
      let copy: DataCopy | undefined;
      let next: DataCopy | undefined;
      try {
        const bytes = fromBase64url(back.payload);
        try {
          copy = decodeDataCopy(bytes);
        } catch {
          return { kind: 'NotConfirmed', why: 'damaged' };
        } finally {
          bytes.fill(0);
        }
        confirming.add(copy);
        const row = await readVaultRow(core.db);
        if (row === undefined || lockedSince()) return { kind: 'Off' };
        const had = copy;
        const added = waiting.filter(v => !had.s.some(x => x.id === v.id)).map(v => ({ id: v.id, madeAt: v.madeAt, key: v.key.slice() }));
        // an owed refresh token (design §9.3) joins the copy with the same gesture, beside the tokens it holds for other purposes
        const tokens = token === undefined ? had.refresh : [...(had.refresh ?? []).filter(r => r.purpose !== 'drive').map(r => ({ purpose: r.purpose, token: r.token.slice() })), { purpose: 'drive', token: utf8Bytes(token) }];
        next = { ...had, s: [...had.s, ...added], ...(tokens !== undefined ? { refresh: tokens } : {}) };
        confirming.add(next);
        const encoded = encodeDataCopy(next);
        let opened: WordsOffKeys;
        try {
          opened = await openDataCopy(encoded, row);
        } catch {
          return { kind: 'NotConfirmed', why: 'damaged' };
        } finally {
          encoded.fill(0);
        }
        if (lockedSince()) return { kind: 'Off' };   // locked meanwhile: the next unlock's pull hands the new key again
        // the same mode made again with the new key added, opened back and compared; it makes its payload before its
        // first await, so a lock zero-filling `next` under it changes nothing it keeps
        const r = await enrolData(plugin, auth.mode, next, auth.mode === 'own-code' ? auth.code : undefined);
        if (r.kind !== 'Enrolled') return { kind: 'NotConfirmed', why: r.kind };
        if (lockedSince()) return { kind: 'Off' };   // locked meanwhile: the copy holds it for the next unlock
        for (const v of waiting) {
          v.key.fill(0);
          pending.delete(v.id);
        }
        held = opened;
        await refresh.keys(undefined, opened.refresh ?? new Map());   // the copy holds it now: no longer owed
      } finally {
        for (const c of [copy, next]) {
          if (c === undefined) continue;
          zeroDataCopy(c);
          confirming.delete(c);
        }
      }
      await handle.onUnlock();                                       // a new session under the keys the copy holds now
      changed();
      return { kind: 'Confirmed' };
    },
  };
  // every way of locking the record (a restore, a failed unlock) locks sync with it, at once (R5-1)
  // (the lock machine's own leave told sync first, with the lock's budget: this second word then finds nothing to drop)
  core.onLock(() => api.locking(Promise.resolve()));
  return api;
}
