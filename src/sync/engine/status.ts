import type { DriveError } from './transport.ts';

// What sync says on screen (design §6.2, §8): one small, calm status, and a few calm notes, each said once. Never a
// red warning and never a count: not of pending changes, not of refused lines, not of lines waiting for an update.
// The status is worked out from how the last run ended; the notes are collected per unlock, so each is said at most
// once while the app is open (a refused device once, the passphrase change once), and the lifecycle (Task 5.3) makes a
// new collection at every unlock.

/**
 * The status line: in step, catching up, offline, needs the Google account again, Drive full, update the app, off, or
 * waiting because this network inspects secure traffic (D-52a: it syncs by itself on another network), or waiting
 * because this network's proxy asks for a password, which the app never gives (it syncs by itself on another network).
 */
export type SyncStatus = 'in-step' | 'catching-up' | 'offline' | 'needs-account' | 'quota-full' | 'update-app' | 'off' | 'inspected' | 'proxy-password';

/** A calm note, said once. None carries a count. */
export type SyncNote =
  /** lines or files of this device were refused (it may not send them, or they did not check): said once per device per unlock */
  | { readonly kind: 'refused'; readonly device: string }
  /** two approvals of this device disagree (two VK-signed certificates at one serial): re-join it (K6) */
  | { readonly kind: 'disputed'; readonly device: string }
  /** some changes from a newer app wait for this app to be updated; sync goes on (0.3.0 ask A1) */
  | { readonly kind: 'waiting-for-update' }
  /** the update just made refused some of the changes that were waiting (ask A3) */
  | { readonly kind: 'refused-after-update' }
  /** the passphrase was changed on another device: use the new one here too (§4.2) */
  | { readonly kind: 'passphrase-changed' }
  /** this device was removed on another device: it no longer syncs (§3.5) */
  | { readonly kind: 'removed-here' }
  /**
   * another device made a new sync key (after a removal), and this device without the words can't keep it yet: what
   * is sealed under it waits until it is confirmed here (R5-6; the confirmation itself is a later step)
   */
  | { readonly kind: 'new-key-waits' };

/** What a refusal is reported about: the device whose lines or files were refused. */
export interface RefusalReport {
  readonly device: string;
}

/** The notes of one unlock: each said at most once. */
export class SyncNotes {
  private readonly told = new Set<string>();
  private said: SyncNote[] = [];

  /** Says `note` unless it was said already this unlock; true when it is said now. */
  once(note: SyncNote): boolean {
    const key = 'device' in note ? `${note.kind}|${note.device}` : note.kind;
    if (this.told.has(key)) return false;
    this.told.add(key);
    this.said.push(note);
    return true;
  }

  /** One note per refused device per unlock; true when it is said now. */
  refusedOnce(report: RefusalReport): boolean {
    return this.once({ kind: 'refused', device: report.device });
  }

  /** The notes said since the last take, in the order they were said. */
  take(): SyncNote[] {
    const out = this.said;
    this.said = [];
    return out;
  }
}

/** How a run of the engine ended: read or sent through, stopped by a lock, or the Drive failure that stopped it. */
export type RunEnd = 'done' | 'stopped' | DriveError;

/**
 * The status after a run. Needing the account and a full Drive come first (nothing moves until the person acts); then
 * a network that inspects secure traffic (nothing reaches Google on it, D-52a), or whose proxy wants a password (the
 * same: nothing goes through it); then a device running a newer app
 * (another device's lines stopped here until this app is updated, §5.5 step 5); then offline; anything else unfinished
 * (Google's side, a lock, a file not there yet, a device waited for) is catching up.
 */
export function statusOf(end: RunEnd, seen: { readonly updateApp?: boolean; readonly behind?: boolean } = {}): SyncStatus {
  if (end === 'auth') return 'needs-account';
  if (end === 'quota') return 'quota-full';
  if (end === 'inspected') return 'inspected';
  if (end === 'proxy-password') return 'proxy-password';
  if (seen.updateApp === true) return 'update-app';
  if (end === 'offline') return 'offline';
  if (end !== 'done' || seen.behind === true) return 'catching-up';
  return 'in-step';
}
