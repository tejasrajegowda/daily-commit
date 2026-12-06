import type { SyncKeys } from '../keys/syncKeys.ts';
import { pull as pullOnce, type PullCtx, type PullResult } from './pull.ts';
import { push as pushOnce, type PushResult } from './push.ts';
import type { EngineCtx } from './state.ts';
import { statusOf, SyncNotes, type RunEnd, type SyncNote, type SyncStatus } from './status.ts';
import { lockGated } from './transport.ts';

// When sync runs (design §6.1, D-4; plan Task 5.3, P12): only while the record is unlocked.
// - On unlock: a pull, then this device's own files brought up to date (the vault file after its copies of M or its
//   row changed; every run looks, and calls Drive only when something changed), then a push.
// - After a write: a push once 5 s have passed with no other write, so a burst of taps is one segment. A run that
//   finds the last pull unfinished (offline, say) pulls first.
// - At lock: one push inside the lock's own budget (never a pull, even when the unlock's pull didn't read through: R5-7). The lock never waits for it: the session is dropped at once,
//   the push is stopped when the budget ends (or when the lock is through), and what didn't fit goes next time.
// - While locked nothing runs and nothing is held: no timer, no keys, no Drive.
// - Once a pull finds this device removed, the session ends: nothing more of it reaches Drive (R5-5); an unlock that
//   begins removed runs nothing and says so.
// - Once a pull meets a removed list this app can't read (a newer format), this session seals and sends nothing more:
//   no publish, push or tidy, now, after writes, after a network move or at lock (R6-1). The status says update the
//   app; the next unlock's pull looks again.
// - Work that changes what runs seal under or upload (turning sync on, removing a device) is queued as an exclusive job
//   between runs, with a signal a lock aborts at once (R5-2). A job may pull first (a removal does, R6 ruling C-1): the
//   session's own pull, taken as a run's is (its notes shown, a device found removed ends the session, a removed list
//   this app can't read stops its sending), and nothing sent by it.
// - D-52a: while unlocked with sync on, the phone's network changes are heard; a move to a new network (or the same one
//   joined again) runs sync again by itself, a pull then a push, once the network has settled. The first network heard
//   is the one the phone is on (the unlock's run covers it). Nothing is heard while locked: the watch starts with the
//   session and stops with it.
// Runs never overlap: each waits for the one before. A run that fails says a calm status and nothing else; the next
// unlock, write or network move tries again. The automatic ones (after writes, after a move) back off after Google's
// side failed (`server`, R4-10/11), the network inspected secure traffic (`inspected`, D-52a) or its proxy asked for a
// password (`proxy-password`; for both of these only a new network runs again at once), so no failure is ever retried in a loop; the unlock's run and the lock's push are the person's
// and never held. The notes (design §6.2) are collected afresh at every unlock, each said once.

/** How long writes must stop before their push (P12). */
export const QUIET_MS = 5000;

/** How long a new network must hold before its run, so a flap between two networks is one run. */
export const NETWORK_SETTLE_MS = 3000;

/** The waits before the next automatic run after 1, 2, 3 … failures in a row (the last one repeats). */
export const BACKOFF_MS: readonly number[] = [30_000, 60_000, 120_000, 300_000, 900_000, 1_800_000];

/** The wait after `tries` failures in a row. */
export function backoffMs(tries: number): number {
  return BACKOFF_MS[Math.min(Math.max(tries, 1), BACKOFF_MS.length) - 1] ?? BACKOFF_MS[BACKOFF_MS.length - 1]!;
}

/** Timers; setTimeout and clearTimeout unless a test moves time by hand. */
export interface Timers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

/** What one unlock syncs with: a run's context without the per-unlock notes and the abort signal. */
export type RunContext = Omit<PullCtx, 'notes' | 'signal'> & {
  /** brings this device's certificate and vault files up to date (turnOn.ts publishOwn); none on a device that publishes neither */
  readonly publish?: (ctx: EngineCtx) => Promise<RunEnd>;
  /** after a push that went through: this device's files the manifest no longer names are deleted (recover.ts tidy) */
  readonly after?: (ctx: EngineCtx) => Promise<RunEnd>;
  /**
   * the keys as the record holds them now: asked at the start of every run and after every pull, so a new S kept
   * (received, or made by a removal here) and a removal learnt are sealed under at once, never only from the next unlock
   */
  readonly refresh?: () => Promise<SyncKeys>;
};

export interface LifecycleDeps {
  /**
   * what this unlock syncs with, or undefined while sync is off (then nothing reaches Drive), or 'removed' once this
   * device knows it was removed on another device (then nothing reaches Drive, and the note says why)
   */
  readonly begin: () => Promise<RunContext | 'removed' | undefined>;
  readonly pull?: (ctx: PullCtx) => Promise<PullResult>;
  readonly push?: (ctx: EngineCtx) => Promise<PushResult>;
  readonly timers?: Timers;
  readonly quietMs?: number;
  /** told after every run and every change of state: the screens draw the status again */
  readonly onChange?: () => void;
  /**
   * Hears the phone's network changes (D-52a), from a session's start to its end only: calls back with each network's
   * key (the first: the network it is on); returns the way to stop. None where there is no way to hear them.
   */
  readonly watchNetwork?: (onChange: (network: string) => void) => () => void;
  /** told each time a run ends because the network inspects secure traffic, with that network's key once heard (D-52a) */
  readonly onInspected?: (network: string | undefined) => void;
  /** the clock the backoff is measured on; Date.now unless a test moves time */
  readonly now?: () => number;
}

/** What sync shows: one calm status, and the notes said this unlock (none with a count). */
/**
 * How an exclusive job's pull first ended (C-1): read through; 'off' when no session syncs (sync off, locked before it
 * opened, this device found removed); 'send-nothing' when a removed list this app can't read stops this session's
 * sending (R6-1); otherwise how it stopped.
 */
export type PulledFirst = 'done' | 'off' | 'send-nothing' | Exclude<RunEnd, 'done'>;

export interface SyncView {
  readonly status: SyncStatus;
  readonly notes: readonly SyncNote[];
}

export interface SyncHandle {
  /** the record was unlocked: a pull, then a push */
  onUnlock(): Promise<void>;
  /** a write was stored: a push after 5 s of quiet */
  onWrite(): void;
  /** the record is locking: one push inside `budget`, stopped when it ends; resolves by then at the latest */
  onLock(budget: Promise<unknown>): Promise<void>;
  status(): SyncView;
  /** whether anything of an unlocked session is held (its context, its keys) */
  holding(): boolean;
  /** resolves once no run is under way */
  settled(): Promise<void>;
  /**
   * Runs `job` alone, between runs: after the run under way, and before any run asked for after it. Its signal is
   * aborted by the next lock, at once (and is aborted already when the record locked since the last unlock). The job
   * may call `pullFirst` for the session's own pull, taken as a run's pull is and closed by the same lock.
   */
  exclusive<T>(job: (signal: AbortSignal, pullFirst: () => Promise<PulledFirst>) => Promise<T>): Promise<T>;
}

const realTimers: Timers = { set: (fn, ms) => setTimeout(fn, ms), clear: h => clearTimeout(h as ReturnType<typeof setTimeout>) };

/** The ends automatic runs back off after: Google's side, and the two networks nothing reaches Google through. */
type Waited = 'server' | 'inspected' | 'proxy-password';

/** The ends a new network clears at once: they belong to the network, not to Google. */
const NETWORK_ENDS: ReadonlySet<string> = new Set<Waited>(['inspected', 'proxy-password']);

interface Session {
  ctx: RunContext;
  readonly controller: AbortController;
  readonly notes: SyncNotes;
  authorized: boolean;
  /** whether the last pull read everything through */
  pulled: boolean;
  /** a pull found this device removed: nothing more runs in this session */
  off: boolean;
  /** a pull met a removed list this app can't read: nothing more of this device is sealed or sent in this session (R6-1) */
  sendNothing: boolean;
  /** the network watch's way to stop, while it runs */
  stopWatch?: (() => void) | undefined;
  /** the key of the network the phone is on, once heard */
  network?: string | undefined;
  /** how the last finished run ended */
  lastEnd?: RunEnd | undefined;
  /** automatic runs wait until `until` after `tries` failures of `kind` in a row */
  backoff?: { readonly kind: Waited; readonly tries: number; readonly until: number } | undefined;
}

export function startSync(deps: LifecycleDeps): SyncHandle {
  const timers = deps.timers ?? realTimers;
  const quiet = deps.quietMs ?? QUIET_MS;
  const pull = deps.pull ?? pullOnce;
  const push = deps.push ?? pushOnce;
  const now = deps.now ?? Date.now;
  let session: Session | undefined;
  /** moved on at every unlock and lock, so a begin() that ends after a lock opens nothing */
  let turn = 0;
  let timer: unknown;
  /** the automatic run the timer will start pulls first (a network move asked for one) */
  let timerPull = false;
  let chain: Promise<void> = Promise.resolve();
  let running = 0;
  /** an unlock still working out what it syncs with: a run is about to be queued, so settled() waits for it too */
  let opening: Promise<void> = Promise.resolve();
  let view: SyncView = { status: 'off', notes: [] };
  /** locked since the last unlock: an exclusive job asked for now starts aborted */
  let locked = false;
  /** the exclusive jobs asked for and not ended: a lock aborts them at once */
  const jobs = new Set<AbortController>();

  const show = (next: Partial<SyncView>): void => {
    view = { ...view, ...next };
    try {
      deps.onChange?.();
    } catch {
      // a screen that fails to draw never stops sync
    }
  };

  const stopTimer = (): void => {
    if (timer !== undefined) timers.clear(timer);
    timer = undefined;
    timerPull = false;
  };

  /** Ends a session's network watch, if it runs. */
  const stopWatching = (s: Session): void => {
    const stop = s.stopWatch;
    s.stopWatch = undefined;
    try {
      stop?.();
    } catch {
      // a watch that fails to stop hears nothing more here anyway: the session is gone
    }
  };

  /** Queues a run after the one under way. */
  const enqueue = (job: () => Promise<void>): Promise<void> => {
    running++;
    const next = chain.then(job).catch(() => {}).finally(() => { running--; });
    chain = next;
    return next;
  };

  // every call of a run is closed by the session's signal: one under way at the lock is let go of at once, so the run
  // and the keys it holds don't wait in memory for Drive's answer (R6-5, D-4)
  const ctxOf = (s: Session): PullCtx => ({ ...s.ctx, drive: lockGated(s.ctx.drive, s.controller.signal), notes: s.notes, signal: s.controller.signal });

  /** Google's token for this session, once: a failure is the status, and the next run asks again. */
  async function authorized(s: Session, signal: AbortSignal = s.controller.signal): Promise<'ready' | RunEnd> {
    if (s.authorized) return 'ready';
    const answer = await lockGated(s.ctx.drive, signal).authorize(false);
    if (answer === 'ready') {
      s.authorized = true;
      return 'ready';
    }
    if (!signal.aborted) show({ status: statusOf(answer) });
    return answer;
  }

  /**
   * What a pull's answer means for session `s`, the same after a run's pull and a job's pull first: a device found
   * removed ends the session (R5-5); a removed list this app can't read stops its sending (R6-1). True when either did.
   */
  function stoppedBy(s: Session, r: PullResult): boolean {
    if (r.status === 'off') {
      // removed on another device (or sync turned off here): the session ends, nothing more reaches Drive
      s.off = true;
      stopTimer();
      stopWatching(s);
      show({ status: 'off', notes: [...view.notes, ...r.notes] });
      return true;
    }
    if (r.sendNothing === true) {
      // a removal this app can't read may name a device that holds the S this one seals under, or this device itself:
      // nothing of it goes up until the update (R6-1); what it holds stays here and goes up after
      s.sendNothing = true;
      stopTimer();
      stopWatching(s);
      show({ status: 'update-app', notes: [...view.notes, ...r.notes] });
      return true;
    }
    return false;
  }

  /**
   * An exclusive job's pull first (C-1): the session's own pull with its notes, closed by the job's signal and the
   * session's, both of which a lock aborts. Nothing is published, pushed or tidied by it.
   */
  async function pullFirst(job: AbortSignal): Promise<PulledFirst> {
    await opening;   // an unlock still working out what it syncs with
    const s = session;
    if (job.aborted) return 'stopped';
    if (s === undefined || s.off) return 'off';
    if (s.sendNothing) return 'send-nothing';
    const gate = new AbortController();
    const close = (): void => gate.abort();
    job.addEventListener('abort', close);
    s.controller.signal.addEventListener('abort', close);
    if (s.controller.signal.aborted) gate.abort();
    const signal = gate.signal;
    try {
      const auth = await authorized(s, signal);
      if (signal.aborted) return 'stopped';
      if (auth !== 'ready') return auth === 'done' ? 'stopped' : auth;
      const r = await pull({ ...s.ctx, drive: lockGated(s.ctx.drive, signal), notes: s.notes, signal });
      if (signal.aborted) return 'stopped';
      if (stoppedBy(s, r)) return s.off ? 'off' : 'send-nothing';
      s.pulled = r.end === 'done';
      show({ notes: [...view.notes, ...r.notes] });
      // a pull alone is never "in step" (this device's own lines may wait for a push); anything else it says stands
      if (r.end !== 'done' || r.status !== 'in-step') show({ status: r.status });
      settle(s, r.end);
      return r.end;
    } catch (e) {
      if (signal.aborted) return 'stopped';
      throw e;
    } finally {
      job.removeEventListener('abort', close);
      s.controller.signal.removeEventListener('abort', close);
    }
  }

  /**
   * What a finished run's end means for the automatic runs after it: Google's side failing or an inspecting network
   * starts or lengthens the backoff, a run that went through clears it; anything else leaves it. An inspecting network
   * is told to the app with the network it happened on (D-52a).
   */
  function settle(s: Session, end: RunEnd): void {
    s.lastEnd = end;
    if (end === 'server' || end === 'inspected' || end === 'proxy-password') {
      const tries = s.backoff?.kind === end ? s.backoff.tries + 1 : 1;
      s.backoff = { kind: end, tries, until: now() + backoffMs(tries) };
    } else if (end === 'done') {
      s.backoff = undefined;
    }
    if (end === 'inspected') {
      try {
        deps.onInspected?.(s.network);
      } catch {
        // telling the app never stops sync
      }
    }
  }

  /** A run for session `s`: a pull first when asked or when the last one didn't read through (never at lock), then a push. */
  async function run(s: Session, withPull: boolean, atLock = false): Promise<void> {
    const signal = s.controller.signal;
    if (signal.aborted || s.off || s.sendNothing) return;
    const refresh = async (): Promise<void> => {
      if (s.ctx.refresh === undefined) return;
      const keys = await s.ctx.refresh();
      if (!signal.aborted) s.ctx = { ...s.ctx, keys };
    };
    /** how this run ended, once it did: what the backoff and the inspected word go by */
    let end: RunEnd | undefined;
    try {
      const auth = await authorized(s);
      if (auth !== 'ready') {
        end = auth;
        return;
      }
      await refresh();
      if (signal.aborted) return;
      let status: SyncStatus | undefined;
      if (withPull || (!s.pulled && !atLock)) {
        const r = await pull(ctxOf(s));
        if (signal.aborted) return;
        if (stoppedBy(s, r)) {
          if (!s.off) end = r.end;
          return;
        }
        await refresh();
        if (signal.aborted) return;
        s.pulled = r.end === 'done';
        show({ notes: [...view.notes, ...r.notes] });
        if (r.end !== 'done') {
          end = r.end;
          show({ status: r.status });
          return;
        }
        status = r.status;
      }
      // this device's own certificate and vault file: Drive is called only when they changed (a passphrase changed
      // here, copies of M adopted, a new S kept), so every run can look
      if (s.ctx.publish !== undefined) {
        const published = await s.ctx.publish(ctxOf(s));
        if (signal.aborted) return;
        if (published !== 'done') {
          end = published;
          show({ status: statusOf(published) });
          return;
        }
        // a new S made there (after a Drive loss) is sealed under at once
        await refresh();
        if (signal.aborted) return;
      }
      const pushed = await push(ctxOf(s));
      if (signal.aborted) return;
      if ((pushed === 'done' || pushed === 'nothing') && s.ctx.after !== undefined) {
        const tidied = await s.ctx.after(ctxOf(s));
        if (signal.aborted) return;
        if (tidied !== 'done') {
          end = tidied;
          show({ status: statusOf(tidied) });
          return;
        }
      }
      if (pushed === 'done' || pushed === 'nothing') {
        end = 'done';
        // what the pull said stands (update the app, catching up); a push alone after a full read is in step
        const before = status ?? view.status;
        show({ status: before === 'update-app' || before === 'catching-up' ? before : 'in-step' });
      } else {
        end = pushed;
        show({ status: statusOf(pushed) });
      }
    } catch {
      // a fault that is no Drive answer (or the record locked under the run): calm, and tried again next time
      if (!signal.aborted) show({ status: 'catching-up' });
    } finally {
      if (end !== undefined && !signal.aborted) settle(s, end);
    }
  }

  /**
   * An automatic run for session `s` (after writes, after a network move) in `ms` at the earliest, and not before the
   * backoff ends. One timer: a later ask replaces it, keeping a pull either of them wanted.
   */
  function autoRun(s: Session, ms: number, withPull: boolean): void {
    const pullToo = withPull || timerPull;
    const wait = Math.max(ms, s.backoff === undefined ? 0 : s.backoff.until - now());
    stopTimer();
    timerPull = pullToo;
    timer = timers.set(() => {
      timer = undefined;
      timerPull = false;
      if (session === s) void enqueue(() => run(s, pullToo));
    }, wait);
  }

  /** The phone's network changed (D-52a): the first heard is the one it is on; each later one runs sync again by itself. */
  function networkChanged(s: Session, network: string): void {
    if (session !== s || s.off || s.sendNothing || s.controller.signal.aborted) return;
    const first = s.network === undefined;
    s.network = network;
    if (first) {
      // the unlock's run covers the network the phone is on; one that already ended inspected is told with it now
      if (s.lastEnd === 'inspected') {
        try {
          deps.onInspected?.(network);
        } catch {
          // telling the app never stops sync
        }
      }
      return;
    }
    // another network may not inspect or want a password: its run goes at once; Google's own pacing (server) still holds
    if (s.backoff !== undefined && NETWORK_ENDS.has(s.backoff.kind)) s.backoff = undefined;
    autoRun(s, NETWORK_SETTLE_MS, true);
  }

  async function unlock(): Promise<void> {
      locked = false;
      stopTimer();
      if (session !== undefined) stopWatching(session);
      session?.controller.abort();
      session = undefined;
      const mine = ++turn;
      let ctx: RunContext | 'removed' | undefined;
      try {
        ctx = await deps.begin();
      } catch {
        ctx = undefined;
        if (mine === turn) show({ status: 'catching-up', notes: [] });
        return;
      }
      if (mine !== turn) return;   // locked meanwhile: nothing of it is kept
      if (ctx === undefined) {
        show({ status: 'off', notes: [] });
        return;
      }
      if (ctx === 'removed') {
        show({ status: 'off', notes: [{ kind: 'removed-here' }] });
        return;
      }
      const s: Session = { ctx, controller: new AbortController(), notes: new SyncNotes(), authorized: false, pulled: false, off: false, sendNothing: false };
      session = s;
      show({ status: 'catching-up', notes: [] });
      void enqueue(() => run(s, true));
      // heard from now until the session ends (a lock, the next unlock, this device found removed)
      try {
        s.stopWatch = deps.watchNetwork?.(network => networkChanged(s, network));
      } catch {
        s.stopWatch = undefined;   // no watch: sync still runs on unlock and after writes
      }
  }

  return {
    onUnlock() {
      const next = unlock();
      opening = next.catch(() => {});
      return next;
    },

    onWrite() {
      const s = session;
      if (s === undefined) return;   // locked, or sync off: no timer
      autoRun(s, quiet, false);
    },

    async onLock(budget) {
      turn++;
      locked = true;
      stopTimer();
      for (const job of jobs) job.abort();   // turning on or a removal under way stops at its next step
      const s = session;
      session = undefined;           // nothing of the session is held from here: the next run starts only at unlock
      if (s === undefined) return;
      stopWatching(s);               // nothing is heard while locked
      // one push inside the lock's budget; a run already under way is that push's place in the queue
      const lockPush = enqueue(() => run(s, false, true));
      await Promise.race([budget.then(() => {}, () => {}), lockPush]);
      s.controller.abort();
    },

    exclusive<T>(job: (signal: AbortSignal, pullFirst: () => Promise<PulledFirst>) => Promise<T>): Promise<T> {
      const controller = new AbortController();
      if (locked) controller.abort();
      jobs.add(controller);
      return new Promise<T>((resolve, reject) => {
        void enqueue(async () => {
          try {
            resolve(await job(controller.signal, () => pullFirst(controller.signal)));
          } catch (e) {
            reject(e);
          } finally {
            jobs.delete(controller);
          }
        });
      });
    },

    status: () => view,
    holding: () => session !== undefined,

    async settled() {
      for (;;) {
        const seenOpening = opening;
        await seenOpening;
        const seen = chain;
        await seen;
        if (seen === chain && seenOpening === opening && running === 0) return;
      }
    },
  };
}
