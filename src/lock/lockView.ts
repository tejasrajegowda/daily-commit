import type { DeviceMode } from '../app/context.ts';

// Which lock layout to draw. It comes only from the device copies that exist, never from a setting.

export type LockLayout = 'passphrase' | 'phone' | 'code';

/**
 * The passphrase when nothing is offered; the code pad when a code exists; else the phone's lock. Never from the
 * screen's width: a tablet is wide and is still the phone app (D-38), and a browser offers nothing anyway.
 */
export function lockLayout(offered: readonly DeviceMode[]): LockLayout {
  if (offered.length === 0) return 'passphrase';
  if (offered.includes('own-code')) return 'code';
  return offered.includes('phone-lock') ? 'phone' : 'passphrase';
}

/** The code pad's fingerprint key: only while the fingerprint's copy exists. */
export function fingerprintKey(offered: readonly DeviceMode[]): boolean {
  return offered.includes('fingerprint');
}

/** Past this, an unlock still under way shows "Opening…" (U3 Task 11). */
export const SLOW_MS = 2000;
export const OPENING_WORDS = { title: 'Opening…', hint: 'It can take a few seconds.' } as const;

/**
 * R5-10: a device the passphrase can't open (it holds no words, or no copy of M yet) whose own unlock is gone: it gets
 * back in by joining again from another device (design §3.3, R2-9).
 */
export const NO_PASSPHRASE_WORDS = {
  title: 'Locked',
  text: 'This device opens only with its own unlock, and none is set up here now. Join it again from another of your devices to get back in.',
} as const;

/** The same device while its own unlock can't be asked: nothing is known to be gone, so nobody is told to join again. */
export const NO_ANSWER_WORDS = {
  title: 'Locked',
  text: "Your phone's lock isn't answering, and this device opens only with it. Nothing was changed. It is asked again every few seconds.",
  again: 'Try again',
  asking: 'Asking…',
} as const;
