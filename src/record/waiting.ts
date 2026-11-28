import type { RecordDb } from './db.ts';
import type { DeviceRow } from './rows.ts';

// Lines waiting for a newer app (0.3.0 ask A1; design §5.5 step 5). A line about a table this app's merge rules
// don't know is stored as it came, sealed and unapplied, and marked here, on this device only, with its origin's
// words-on state at arrival: the newer rules judge it again when they fold it (ask A3), and a words-off origin's
// line that they forbid is refused then. Every other line keeps applying. The first unlock by an app whose rules know
// the table folds the waiting lines and removes their marks (record/apply.ts `foldWaiting`). A mark exists only for a
// stored line: a wipe that takes a waiting words line out of the log takes its mark with it (record/changes.ts).
// Never synced, never in a backup; a restore marks again the lines it brings back (record/backup/restore.ts).

/** Device rows `waiting|<line id>`: the line waits; the value is its origin's words-on state when it arrived. */
export const WAITING_PREFIX = 'waiting|';

export const waitingKey = (id: string): string => `${WAITING_PREFIX}${id}`;

/** A waiting line's mark. */
export const waitingRow = (id: string, wordsOn: boolean): DeviceRow => ({ key: waitingKey(id), value: wordsOn });

/**
 * Device row: how many waiting lines the rules of an update refused when they folded them, not yet told. The sync
 * status says it once and removes the row (Task 5.2).
 */
export const REFUSED_AFTER_UPDATE = 'refused_after_update';

/** How many lines wait for a newer app: the sync status says so calmly, once, and never pauses sync for them. */
export function waitingCount(db: RecordDb): Promise<number> {
  return db.device.where('key').startsWith(WAITING_PREFIX).count();
}

/** Every waiting line's mark. */
export function waitingMarks(db: RecordDb): Promise<DeviceRow[]> {
  return db.device.where('key').startsWith(WAITING_PREFIX).toArray();
}
