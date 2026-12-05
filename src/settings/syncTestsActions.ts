import type { AppSync } from '../app/context.ts';

// The tests panel's Drive actions (Task 6.1, Ruling P10): compiled into the tests app only, because only SyncTests.tsx
// imports this file and Settings loads that panel only in the tests build. Each runs as one job between sync's runs,
// over the way to Drive the next lock closes (AppSync.withDrive). They answer a count, 'Off' (sync isn't on, or the
// record is locked) or a Drive failure's kind: never names or contents.

/** How many files the app folder holds now (every file, of any vault). */
export async function countDriveFiles(sync: Pick<AppSync, 'withDrive'>): Promise<number | string> {
  return sync.withDrive(async drive => (await drive.list()).length);
}

/**
 * "Delete my Drive files": every file of the app folder, as a lost folder would leave it; answers how many were
 * deleted. The next unlock puts this device's own files up again (recover.ts) and returns to in step.
 */
export async function deleteDriveFiles(sync: Pick<AppSync, 'withDrive'>): Promise<number | string> {
  return sync.withDrive(async (drive, signal) => {
    let deleted = 0;
    for (const f of await drive.list()) {
      if (signal.aborted) break;
      await drive.remove(f.id);
      deleted++;
    }
    return deleted;
  });
}
