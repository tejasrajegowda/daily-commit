import type { RecordCore } from '../record/core.ts';
import { SNAPSHOT_CAP_MS, type SnapshotOutcome } from '../record/backup/snapshot.ts';
import { closeSession, openSession, type CloseDeps } from '../record/ops/session.ts';
import { passphraseOpensHere, vaultRowOnly, vaultRows, type VaultRows } from '../record/ops/vault.ts';
import type { Secret } from '../vault/cipher.ts';
import { unlockWithDevice, type DeviceAuth, type DeviceUnlock } from '../vault/devices.ts';
import type { DeviceMode, PluginStatus, VaultPlugin } from '../vault/plugin.ts';
import type { WordsOffKeys } from '../vault/dataCopy.ts';
import type { OpenKeys } from '../vault/keys.ts';
import { sessionCiphers, unlockWithSecret, type Unopened } from '../vault/vault.ts';
import { answering, isSilent } from './phoneAnswer.ts';

// The lock's order, as a small machine the screens follow. It never decides that the app was left:
// the phone's own code decides that and says so. The machine keeps the order: the content blanks
// at once, a snapshot is sealed while the keys are still there, the keys go, then the file is
// written. Leaving at any moment, even halfway through an unlock, ends locked. It never trusts its
// own label: anything under way finishes first, then it reads whether the record is really open.

export type LockState =
  /**
   * `offered` is the device unlock choices; undefined while the phone hasn't answered yet. `passphrase: false` (and
   * only then present): the passphrase can't open this record (it holds no copy of M yet, or the device holds no words,
   * R5-10), so the screen offers only the device copies. `unanswered: true` (and only then present): the device didn't
   * say which copies there are, so none is offered now; it is asked again by itself.
   */
  | { readonly kind: 'Locked'; readonly offered: readonly DeviceMode[] | undefined; readonly passphrase?: false; readonly unanswered?: true }
  | { readonly kind: 'Unlocking' }
  | { readonly kind: 'Open' }
  | { readonly kind: 'Locking' };

/** What the screen may show: black, the lock screen, or the record. */
export type Screen = 'blank' | 'lock' | 'record';

export function screenOf(state: LockState): Screen {
  if (state.kind === 'Open') return 'record';
  if (state.kind === 'Unlocking') return 'lock';
  if (state.kind === 'Locked' && state.offered !== undefined) return 'lock';
  return 'blank';
}

export type UnlockOutcome =
  | { readonly kind: 'Open' }
  | Unopened
  | Exclude<DeviceUnlock, { readonly kind: 'Unlocked' }>
  /** the app was left before the unlock finished; nothing stayed open */
  | { readonly kind: 'Left' }
  /** the phone refused, or didn't answer in time: nothing opened, every way in is still there */
  | { readonly kind: 'NoAnswer' }
  /** only a locked app can be unlocked */
  | { readonly kind: 'NotLocked' };

export interface LockDeps {
  readonly core: RecordCore;
  readonly plugin: VaultPlugin;
  /** where the snapshot at lock goes, and the phone's uptime clock that caps it */
  readonly close: CloseDeps;
  /** how long the phone may take to answer a call that needs no finger (15 s) */
  readonly answerMs?: number;
  /** how long after a silence, or a refusal, it is asked again by itself which copies there are; without it, never */
  readonly askAgainMs?: number;
  /**
   * Sync (app/sync.ts): told when the record opened, with the keys the unlock made, and when it starts locking, with a
   * budget that ends with the lock's own (the snapshot's cap, or the lock being through). The lock never waits for it.
   */
  readonly sync?: {
    unlocked(keys: OpenKeys | WordsOffKeys): void;
    locking(budget: Promise<unknown>): void;
  };
}

export interface LockMachine {
  readonly state: LockState;
  /** the phone says the app came to the front: it is asked which device copies exist */
  resume(): Promise<void>;
  /** asks again which device copies exist, with the lock screen left as it is meanwhile */
  askAgain(): Promise<void>;
  /** opens the record with the passphrase, the recovery code or a device copy */
  unlock(how: Secret | DeviceAuth): Promise<UnlockOutcome>;
  /** the phone says the app was left or the screen went off */
  leave(): Promise<SnapshotOutcome>;
  /** first run or a restore opened or locked the record outside the machine; the state follows it */
  follow(): Promise<void>;
  /** called with every new state; returns the way to stop listening */
  listen(listener: (state: LockState) => void): () => void;
}

/** What the app waits before it asks a silent phone again. */
export const ASK_AGAIN_MS = 5_000;

export function lockMachine(deps: LockDeps): LockMachine {
  const { core } = deps;
  const plugin = answering(deps.plugin, deps.answerMs);
  let state: LockState = core.session ? { kind: 'Open' } : { kind: 'Locked', offered: undefined };
  /** moved on by every leave, so an unlock or a phone answer started before it is never applied */
  let turn = 0;
  /** whether the app is in front; the lock screen is drawn only then */
  let inFront = true;
  let unlocking: Promise<UnlockOutcome> | undefined;
  let leaving: Promise<SnapshotOutcome> | undefined;
  let again: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<(state: LockState) => void>();

  const set = (next: LockState) => {
    state = next;
    for (const listener of [...listeners]) {
      try {
        listener(next);
      } catch {
        // a screen that fails to draw never stops the lock; the screens report their own errors
      }
    }
  };

  /** Waits until no unlock and no leave is under way, including one that starts while waiting. */
  async function settled(): Promise<void> {
    for (;;) {
      const seen = [unlocking, leaving];
      if (!seen[0] && !seen[1]) return;
      await Promise.allSettled(seen);
      if (unlocking === seen[0] && leaving === seen[1]) return;
    }
  }

  /**
   * Asks the phone which device copies exist; asked once more if it refuses, then the passphrase is offered. No answer is
   * never taken for "none are here": the screen knows it, and it is asked again a little later.
   */
  async function askPhone(mine: number): Promise<void> {
    clearTimeout(again);
    let status: PluginStatus = { modes: [] };
    let unanswered = false;
    try {
      status = await plugin.status();
    } catch (e) {
      if (isSilent(e)) unanswered = true;                // a give-up is not asked again at once (C-6)
      else {
        try {
          status = await plugin.status();
        } catch {
          unanswered = true;                             // the phone didn't say twice: the passphrase opens it (U4 follow-up)
        }
      }
    }
    // a data copy says this device holds no words; the record says it too, and whether both copies of M are here
    const dataCopy = status.modes.some(m => status.flavours?.[m] === 'data');
    const passphrase = !dataCopy && await passphraseOpensHere(core).catch(() => true);
    if (mine !== turn || !inFront || state.kind !== 'Locked') return;
    set({ kind: 'Locked', offered: status.modes, ...(passphrase ? {} : { passphrase: false as const }), ...(unanswered ? { unanswered: true as const } : {}) });
    if (unanswered && deps.askAgainMs !== undefined) {
      clearTimeout(again);
      again = setTimeout(() => void askAgain(), deps.askAgainMs);
    }
  }

  async function askAgain(): Promise<void> {
    if (inFront && state.kind === 'Locked' && state.offered !== undefined) await askPhone(turn);
  }

  async function opening(how: Secret | DeviceAuth, mine: number): Promise<UnlockOutcome> {
    // a device copy needs the vault row alone (R5-10): a words-off device, or a full one joined by approval before its
    // first adoption, holds no copy of M
    const rows = 'method' in how ? await vaultRows(core) : await vaultRowOnly(core);
    if (!rows) throw new Error('nothing to unlock: first run has not finished');
    const opened = 'method' in how ? await unlockWithSecret(rows as VaultRows, how) : await unlockWithDevice(rows, plugin, how);
    if (mine !== turn) return { kind: 'Left' };          // the keys just made are never used
    if (opened.kind !== 'Unlocked') {
      set({ kind: 'Locked', offered: undefined });
      await askPhone(mine);
      return opened;
    }
    const { cipher, backup } = sessionCiphers(opened.keys);
    await openSession(core, cipher, backup);
    if (mine !== turn) return { kind: 'Left' };          // the leave waiting on this unlock closes what it opened
    set({ kind: 'Open' });
    try {
      deps.sync?.unlocked(opened.keys);                  // sync starts only now, with the record open (D-4)
    } catch {
      // sync failing to start never keeps the record from opening
    }
    return { kind: 'Open' };
  }

  async function unlock(how: Secret | DeviceAuth): Promise<UnlockOutcome> {
    if (state.kind !== 'Locked' || core.session) return { kind: 'NotLocked' };
    const mine = turn;
    set({ kind: 'Unlocking' });
    const work = (async (): Promise<UnlockOutcome> => {
      try {
        return await opening(how, mine);
      } catch (e) {
        if (mine === turn) {
          await core.lock();                             // whatever opened goes, without a snapshot
          set({ kind: 'Locked', offered: undefined });
          await askPhone(mine);
        }
        if (!('method' in how)) {
          if (mine !== turn) return { kind: 'Left' };
          return { kind: 'NoAnswer' };
        }
        throw e;
      }
    })();
    // the whole unlock, failure handling included, is what a leave or a follow waits for
    const tracked = work.finally(() => { if (unlocking === tracked) unlocking = undefined; });
    unlocking = tracked;
    return tracked;
  }

  function leave(): Promise<SnapshotOutcome> {
    if (leaving) return leaving;                         // leaving twice closes once
    turn += 1;
    inFront = false;
    // The label is never trusted: a record opened outside the machine, or an unlock still under
    // way, is closed all the same. Only a record truly locked, with nothing under way, is left as it is.
    if (state.kind === 'Locked' && !unlocking && !core.session) {
      if (state.offered !== undefined) set({ kind: 'Locked', offered: undefined });
      return Promise.resolve('unchanged');
    }
    set({ kind: 'Locking' });                            // the content blanks at once
    // sync's last push gets the lock's own budget and no more: it never holds the lock back
    let through: () => void = () => {};
    if (deps.sync) {
      try {
        deps.sync.locking(Promise.race([new Promise<void>(res => { through = res; }), deps.close.sleep(SNAPSHOT_CAP_MS)]));
      } catch {
        // nothing of sync ever stops the lock
      }
    }
    const pending = unlocking;
    // With nothing being unlocked, the lock joins the write queue now, so a save asked for after
    // this moment is refused as Locked. An unlock under way finishes first and opens nothing.
    const closing = pending
      ? pending.then(() => undefined, () => undefined).then(() => closeSession(core, deps.close))
      : closeSession(core, deps.close);
    const done = closing.finally(() => {
      through();
      leaving = undefined;
      set({ kind: 'Locked', offered: undefined });       // black until the phone is asked again
    });
    leaving = done;
    return done;
  }

  async function resume(): Promise<void> {
    inFront = true;
    const mine = turn;
    await settled();                                     // a lock still under way finishes first
    if (mine !== turn || state.kind !== 'Locked') return;
    set({ kind: 'Locked', offered: undefined });
    await askPhone(mine);
  }

  async function follow(): Promise<void> {
    const mine = turn;
    await settled();
    if (mine !== turn) return;                           // the app was left meanwhile, and the leave decided
    if (core.session) {
      set({ kind: 'Open' });
      return;
    }
    set({ kind: 'Locked', offered: undefined });
    await askPhone(mine);
  }

  return {
    get state() { return state; },
    resume,
    askAgain,
    unlock,
    leave,
    follow,
    listen(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}
