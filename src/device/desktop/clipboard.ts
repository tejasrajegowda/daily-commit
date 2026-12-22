import type { ClipboardPort } from '../../app/context.ts';
import type { Invoke } from './vault.ts';

// The PC's clipboard for Back Pocket's copy button, through the Windows app (desktop/src-tauri/src/clipboard.rs). Every
// copy is marked to stay out of Windows' clipboard history and its copy in the cloud, a Secret line's or not, since the
// words say it is forgotten; it is cleared when its time is up or when the app ends, unless something else was copied.

export const CLIPBOARD_COMMANDS = ['clipboard_copy'] as const;

export function desktopClipboard(invoke: Invoke): ClipboardPort {
  return {
    clears: 'always',
    async copy(text, o) {
      try {
        return (await invoke<unknown>(CLIPBOARD_COMMANDS[0], { text, clearAfterMs: o.clearAfterMs })) === true;
      } catch {
        return false;
      }
    },
  };
}
