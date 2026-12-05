import type { Settings } from '../record/model.ts';
import type { LockMachine } from './lockMachine.ts';

/**
 * A record that arrived from outside the lock screen (a restore, or a join kept on the first screen) hands over to
 * the lock screen at once: the lock screen's note starts empty, the app knows there is a record now, and the lock
 * machine asks the phone which device copies exist. Without that last ask the app, still in front, would show
 * nothing until it next came to the front.
 */
export async function showNewRecord(d: {
  readonly clearNote: () => void;
  readonly knowRecord: () => void;
  readonly machine: Pick<LockMachine, 'resume'>;
}): Promise<void> {
  d.clearNote();
  d.knowRecord();
  await d.machine.resume();
}

/**
 * Whether the record holds the settings every record screen reads (the home timezone, the day boundary, the start,
 * the planned wake and lights-out, the reminders switch). A device that has just joined opens before its first pull
 * has brought them, so until then the screens wait.
 */
export function settingsReady(s: Partial<Settings>): boolean {
  return typeof s.tz === 'string' && typeof s.boundary === 'number' && typeof s.journeyStart === 'string'
    && typeof s.wakePlan === 'number' && typeof s.lightsOutPlan === 'number' && typeof s.cuesOn === 'boolean';
}
