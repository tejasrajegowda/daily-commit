import type { SyncKeys } from '../keys/syncKeys.ts';
import { pull as pullOnce, type PullCtx, type PullResult } from './pull.ts';
import { push as pushOnce, type PushResult } from './push.ts';
import type { EngineCtx } from './state.ts';
import { statusOf, SyncNotes, type RunEnd, type SyncNote, type SyncStatus } from './status.ts';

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
// - Work that changes what runs seal under or upload (turning sync on, removing a device) is queued as an exclusive job
//   between runs, with a signal a lock aborts at once (R5-2).
// Runs never overlap: each waits for the one before. A run that fails says a calm status and nothing else; the next
// unlock or write tries again. The notes (design §6.2) are collected afresh at every unlock, each said once.

/** How long writes must stop before their push (P12). */
export const QUIET_MS = 5000;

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
}

/** What sync shows: one calm status, and the notes said this unlock (none with a count). */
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
   * aborted by the next lock, at once (and is aborted already when the record locked since the last unlock).
   */
  exclusive<T>(job: (signal: AbortSignal) => Promise<T>): Promise<T>;
}

const realTimers: Timers = { set: (fn, ms) => setTimeout(fn, ms), clear: h => clearTimeout(h as ReturnType<typeof setTimeout>) };

interface Session {
  ctx: RunContext;
  readonly controller: AbortController;
  readonly notes: SyncNotes;
  authorized: boolean;
  /** whether the last pull read everything through */
  pulled: boolean;
  /** a pull found this device removed: nothing more runs in this session */
  off: boolean;
}

export function startSync(deps: LifecycleDeps): SyncHandle {
  const timers = deps.timers ?? realTimers;
  const quiet = deps.quietMs ?? QUIET_MS;
  const pull = deps.pull ?? pullOnce;
  const push = deps.push ?? pushOnce;
  let session: Session | undefined;
  /** moved on at every unlock and lock, so a begin() that ends after a lock opens nothing */
  let turn = 0;
  let timer: unknown;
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
  };

  /** Queues a run after the one under way. */
  const enqueue = (job: () => Promise<void>): Promise<void> => {
    running++;
    const next = chain.then(job).catch(() => {}).finally(() => { running--; });
    chain = next;
    return next;
  };

  const ctxOf = (s: Session): PullCtx => ({ ...s.ctx, notes: s.notes, signal: s.controller.signal });

  /** Google's token for this session, once: a failure is the status, and the next run asks again. */
  async function authorized(s: Session): Promise<boolean> {
    if (s.authorized) return true;
    const answer = await s.ctx.drive.authorize(false);
    if (answer === 'ready') {
      s.authorized = true;
      return true;
    }
    if (!s.controller.signal.aborted) show({ status: statusOf(answer) });
    return false;
  }

  /** A run for session `s`: a pull first when asked or when the last one didn't read through (never at lock), then a push. */
  async function run(s: Session, withPull: boolean, atLock = false): Promise<void> {
    const signal = s.controller.signal;
    if (signal.aborted || s.off) return;
    const refresh = async (): Promise<void> => {
      if (s.ctx.refresh === undefined) return;
      const keys = await s.ctx.refresh();
      if (!signal.aborted) s.ctx = { ...s.ctx, keys };
    };
    try {
      if (!(await authorized(s))) return;
      await refresh();
      if (signal.aborted) return;
      let status: SyncStatus | undefined;
      if (withPull || (!s.pulled && !atLock)) {
        const r = await pull(ctxOf(s));
        if (signal.aborted) return;
        if (r.status === 'off') {
          // removed on another device (or sync turned off here): the session ends, nothing more reaches Drive
          s.off = true;
          show({ status: 'off', notes: [...view.notes, ...r.notes] });
          return;
        }
        await refresh();
        if (signal.aborted) return;
        s.pulled = r.end === 'done';
        show({ notes: [...view.notes, ...r.notes] });
        if (r.end !== 'done') {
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
          show({ status: statusOf(tidied) });
          return;
        }
      }
      if (pushed === 'done' || pushed === 'nothing') {
        // what the pull said stands (update the app, catching up); a push alone after a full read is in step
        const before = status ?? view.status;
        show({ status: before === 'update-app' || before === 'catching-up' ? before : 'in-step' });
      } else {
        show({ status: statusOf(pushed) });
      }
    } catch {
      // a fault that is no Drive answer (or the record locked under the run): calm, and tried again next time
      if (!signal.aborted) show({ status: 'catching-up' });
    }
  }

  async function unlock(): Promise<void> {
      locked = false;
      stopTimer();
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
      const s: Session = { ctx, controller: new AbortController(), notes: new SyncNotes(), authorized: false, pulled: false, off: false };
      session = s;
      show({ status: 'catching-up', notes: [] });
      void enqueue(() => run(s, true));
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
      stopTimer();
      timer = timers.set(() => {
        timer = undefined;
        if (session === s) void enqueue(() => run(s, false));
      }, quiet);
    },

    async onLock(budget) {
      turn++;
      locked = true;
      stopTimer();
      for (const job of jobs) job.abort();   // turning on or a removal under way stops at its next step
      const s = session;
      session = undefined;           // nothing of the session is held from here: the next run starts only at unlock
      if (s === undefined) return;
      // one push inside the lock's budget; a run already under way is that push's place in the queue
      const lockPush = enqueue(() => run(s, false, true));
      await Promise.race([budget.then(() => {}, () => {}), lockPush]);
      s.controller.abort();
    },

    exclusive<T>(job: (signal: AbortSignal) => Promise<T>): Promise<T> {
      const controller = new AbortController();
      if (locked) controller.abort();
      jobs.add(controller);
      return new Promise<T>((resolve, reject) => {
        void enqueue(async () => {
          try {
            resolve(await job(controller.signal));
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
