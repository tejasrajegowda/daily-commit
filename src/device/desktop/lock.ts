import type { DevicePort } from '../../app/context.ts';
import type { Invoke } from './vault.ts';

// The PC's lock on the page's side (Task 7.4). The Windows app decides when the app was left: the window minimised or
// closed, Windows locked or asleep, five minutes without input (desktop/src-tauri/src/lockwatch.rs). It says so with an
// event on the page. The page locks and answers; a window being closed waits for that answer, and a page that gives none
// is loaded anew, which locks it. So a lock that failed is never answered. Before the page listens nothing of the record
// is open and nothing is expected of it, so it says when it does.

/** The shell's two events on the page. */
export const LEAVE_EVENT = 'dc-leave', RESUME_EVENT = 'dc-resume';
/** What the page says: it listens; and its answer: the lock is through. */
export const LOCK_COMMANDS = ['lock_ready', 'lock_done'] as const;
const [READY, DONE] = LOCK_COMMANDS;

export function desktopLock(invoke: Invoke, page: EventTarget = window): Pick<DevicePort, 'onLeave' | 'onResume'> {
  const leaving = new Set<() => void | Promise<unknown>>();
  // listened to from the start: before the app has drawn, nothing is open and the answer comes at once
  page.addEventListener(LEAVE_EVENT, () => {
    const locks = [...leaving].map(async cb => { await cb(); });
    void Promise.all(locks).then(() => invoke<void>(DONE)).catch(() => {});
  });
  // a “ready” that is lost leaves the page locking all the same: only the shell's time limit is then missing
  void invoke<void>(READY).catch(() => {});
  return {
    onLeave(cb) {
      const away = () => { void cb(); };
      leaving.add(cb);
      // The page going by itself. A save takes longer than the page then has, so this is no way to leave: the shell
      // turns the browser's reload keys off (walls.rs) and menu.ts keeps its “Refresh” away. The lock is still asked for.
      page.addEventListener('pagehide', away);
      return () => {
        leaving.delete(cb);
        page.removeEventListener('pagehide', away);
      };
    },
    onResume(cb) {
      const back = () => { void cb(); };
      page.addEventListener(RESUME_EVENT, back);
      return () => page.removeEventListener(RESUME_EVENT, back);
    },
  };
}
