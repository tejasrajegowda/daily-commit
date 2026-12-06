import type { SyncNote, SyncStatus } from '../sync/engine/status.ts';
import type { RemoveResult } from '../sync/engine/removeDevice.ts';

// What sync says (design §6.2, §8): calm words, each said once, never a count and never alarm. The screens of step 6
// use these; until then the tests panel does. D-52a: a network that inspects secure traffic. D-53: what removing a
// device does and does not do, and the steps after a lost or stolen device (also in the design's help section).

/** The status line. */
export const STATUS_WORDS: Readonly<Record<SyncStatus, string>> = {
  'in-step': 'In step',
  'catching-up': 'Will catch up',
  offline: 'Will catch up when online',
  'needs-account': 'Needs the Google account again',
  'quota-full': 'Google Drive is full',
  'update-app': 'Update the app to keep syncing',
  off: 'Off',
  inspected: 'Sync is waiting: this network inspects secure traffic',
  'proxy-password': "This network's proxy needs a password, so sync is waiting. Switch network and it syncs by itself.",
};

/**
 * A network whose proxy asks for a password (Ruling 5 Dec 2026): the app never asks for or keeps proxy credentials, so
 * sync waits there and runs by itself on another network. The status alone says it (no notification).
 */
export const PROXY_PASSWORD_WORDS = STATUS_WORDS['proxy-password'];

/** D-52a: the one notification, once per network, never repeated (the owner's words). */
export const INSPECTED_NOTICE = 'Sync is waiting: this network inspects secure traffic. Switch to another network and it will sync by itself.';

/** The notification's id: no reminder can have it (a reminder's id is its day since 1970 × 1440 + its minute). */
export const SYNC_NOTICE_ID = 1;

/** The notes, by kind; a device-named note names the device by its first characters. */
export const NOTE_WORDS: readonly (readonly [SyncNote['kind'], string])[] = [
  ['refused', 'Some changes from another device were not taken.'],
  ['disputed', 'Another device has two approvals: join it again.'],
  ['waiting-for-update', 'Some changes wait for this app to be updated.'],
  ['refused-after-update', 'The update did not take some of the changes that waited.'],
  ['passphrase-changed', 'The passphrase was changed on another device: use the new one here too.'],
  ['removed-here', 'This device was removed on another device. It no longer syncs; what it already holds stays on it.'],
  ['new-key-waits', 'Another device made a new sync key. New changes wait until this device is confirmed again.'],
];

/** The words for a note. */
export function noteWords(n: SyncNote): string {
  const base = NOTE_WORDS.find(([k]) => k === n.kind)?.[1] ?? '';
  if (n.kind === 'refused') return `Some changes from device ${n.device.slice(0, 8)} were not taken.`;
  if (n.kind === 'disputed') return `Device ${n.device.slice(0, 8)} has two approvals: join it again.`;
  return base;
}

/**
 * D-53: before removing any device. Removal stops future sync for it; it can't reach into the device and erase
 * what is already there.
 */
export const REMOVE_EXPLAIN = "Removing a device stops its sync from now on: your other devices take nothing more from it. It can't erase what that device already holds.";

/** D-53: added when the device holds no words: it reads nothing new after its removal (the new sync key never reaches it). */
export const REMOVE_WORDS_OFF_EXPLAIN = 'It reads no new changes after this.';

/**
 * D-53 (design §3.5, R3-1): added when the device holds the words (a full device). It keeps the vault's own key, so
 * someone who can unlock it can still read it and could join again with the passphrase; "new master key" (after 0.2.0)
 * is what fully cuts it off.
 */
export const REMOVE_FULL_EXPLAIN = "This device can open your words, so removing it doesn't lock it out: someone who can unlock it can still read what it holds, and could join again with your passphrase. If it was lost or stolen, also follow the lost-device steps.";

/** D-53: after a device is lost or stolen (the app's help, and the design's help section). */
export const LOST_DEVICE_STEPS: readonly string[] = [
  'On another device, go to Settings › Devices and Remove the lost one.',
  'In your Google account, under Security, remove the lost device and Daily Commit\'s access from it, and change your Google password.',
  'When an update brings "new master key", run it once: every device then types the passphrase once, and the lost device is cut off for good.',
];

/**
 * C-1 (R6 ruling, 7 Dec 2026): added when the device to remove is behind here: a manifest of it was read here whose
 * files were not all applied (a file gone, a newer format, an S not held), so the removal's watermark is the sequence
 * applied whole and the lines past it are left out (design §3.5).
 */
export const REMOVE_BEHIND_WORDS = "Some of this device's last changes never reached here, so they won't be kept.";

/**
 * C-2 (R6 ruling, 7 Dec 2026): a removal refused because the folder holds a removed list in a newer format: this app
 * can't read every removal there, so it can't sign a whole list or know who must not get the new sync key.
 */
export const REMOVE_UPDATE_APP_WORDS = 'Update the app on this device before removing another one.';

/**
 * D-53: what the remove screen says before its confirm, for the device it would remove: the words for every device, then
 * those for its kind (its certificate's words on or off), then (C-1) that its last changes never reached here, when so.
 */
export function removeWords(wordsOn: boolean, behind = false): readonly string[] {
  return [REMOVE_EXPLAIN, wordsOn ? REMOVE_FULL_EXPLAIN : REMOVE_WORDS_OFF_EXPLAIN, ...(behind ? [REMOVE_BEHIND_WORDS] : [])];
}

/** R5-6: a device without the words confirms a new sync key into its own unlock (the tests panel's words until the screens). */
export const CONFIRM_KEY_WORDS = 'Confirm this device with its own unlock, so it keeps the new sync key.';

/** K2 part 3: asked before approving a re-join of a device that was active lately. */
export const SURE_LOST_WORDS = 'This device was active in the last 7 days. Is it really lost?';

/** A removal that changed nothing: the record didn't keep it, or it ended before the keep (C-6: never "Removed here"). */
const NOTHING_CHANGED = 'Nothing changed. Try again.';

/** What the remove screen says once it is done (a `Behind` answer asks again instead, with REMOVE_BEHIND_WORDS). */
export const REMOVE_RESULT_WORDS: Readonly<Record<Exclude<RemoveResult['kind'], 'Behind'> | 'Off', string>> = {
  Removed: 'Removed. It no longer syncs with your devices.',
  Unfinished: 'Removed here. The rest finishes the next time this device syncs.',
  Refused: 'That device can\'t be removed from here.',
  NotKept: NOTHING_CHANGED,
  NotStarted: NOTHING_CHANGED,
  Off: 'Sync is not on here.',
};

/** The words for how a removal ended: a refusal for an update says so (C-2); a device behind here, the line C-1 adds. */
export function removeResultWords(r: RemoveResult | { readonly kind: 'Off' }): string {
  if (r.kind === 'Behind') return REMOVE_BEHIND_WORDS;
  if (r.kind === 'Refused' && r.reason === 'update-app') return REMOVE_UPDATE_APP_WORDS;
  return REMOVE_RESULT_WORDS[r.kind];
}

/** A device that has just joined, before its first pull has brought the record: said once, calmly. */
export const FIRST_PULL_WORDS = {
  title: 'Bringing your record',
  body: 'The first time, this device takes your record from Google Drive. It opens by itself when that is done, and carries on whenever the device is online.',
} as const;
