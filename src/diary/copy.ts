import type { ClipboardPort } from '../app/context.ts';

// The one-tap copy of a Back Pocket line (D-49, D-50 Q1). Nothing is copied while the record is locked. A copy is
// handed to the device's clipboard with the time after which the device clears it, if it is still the app's copy
// then; a Secret line's copy is marked sensitive, so the system and keyboards that honour the mark show no preview
// of it and keep no history of it. On the PC every copy is marked so, and goes when the app ends as well.

/** How long a copy stays on the clipboard: long enough to switch app and paste, short enough not to linger. */
export const CLEAR_AFTER_MS = 60_000;

export type CopyAnswer = 'copied' | 'locked' | 'not-copied';

export async function copyWords(o: {
  readonly unlocked: boolean;
  readonly clipboard: ClipboardPort | undefined;
  readonly text: string;
  readonly sensitive: boolean;
}): Promise<CopyAnswer> {
  if (!o.unlocked) return 'locked';
  if (!o.clipboard) return 'not-copied';
  try {
    return (await o.clipboard.copy(o.text, { sensitive: o.sensitive, clearAfterMs: CLEAR_AFTER_MS })) ? 'copied' : 'not-copied';
  } catch {
    return 'not-copied';
  }
}

/** The words after a copy; they never repeat what was copied. */
export function copyNote(answer: CopyAnswer, clears: ClipboardPort['clears'], onWindows = false): { readonly title: string; readonly text: string } {
  if (answer === 'copied' && onWindows) {
    return { title: 'Copied', text: "Windows forgets it in a minute, or when Daily Commit closes, and keeps it out of its clipboard history." };
  }
  if (answer === 'copied') {
    return {
      title: 'Copied',
      text: clears === 'always'
        ? "Android's clipboard forgets it in a minute, but your keyboard may keep its own copy."
        : "Android's clipboard forgets it in a minute, if this page is still in front then, but your keyboard may keep its own copy.",
    };
  }
  if (answer === 'locked') return { title: 'Not copied', text: 'Nothing is copied while the app is locked.' };
  return { title: 'Not copied', text: "This device didn't let the app use the clipboard." };
}
