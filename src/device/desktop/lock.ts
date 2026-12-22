import type { DevicePort } from '../../app/context.ts';
import type { Invoke } from './vault.ts';

// The PC's lock on the page's side (Task 7.4). The Windows app decides when the app was left: the window minimised or
// closed, Windows locked or asleep, five minutes without input (desktop/src-tauri/src/lockwatch.rs). It says so with an
// event on the page. The page locks and answers; a window being closed waits for that answer, and a page that gives none
// is loaded anew, which locks it. So a lock that failed is never answered.

/** The shell's two events on the page. */
export const LEAVE_EVENT = 'dc-leave', RESUME_EVENT = 'dc-resume';
/** The page's answer: the lock is through. */
export const LOCK_COMMANDS = ['lock_done'] as const;

export function desktopLock(invoke: Invoke, page: EventTarget = window): Pick<DevicePort, 'onLeave' | 'onResume'> {
  const leaving = new Set<() => void | Promise<unknown>>();
  // listened to from the start: before the app has drawn, nothing is open and the answer comes at once
  page.addEventListener(LEAVE_EVENT, () => {
    const locks = [...leaving].map(async cb => { await cb(); });
    void Promise.all(locks).then(() => invoke<void>(LOCK_COMMANDS[0])).catch(() => {});
  });
  return {
    onLeave(cb) {
      const away = () => { void cb(); };
      leaving.add(cb);
      page.addEventListener('pagehide', away);            // a reload: the words still in a field are saved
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
