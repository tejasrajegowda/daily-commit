// One random run of the convergence proof (tests/sync/converge.test.ts), in a worker thread so the runs go side by
// side: a set of simulated devices works day by day and swaps lines (../sim.ts), then a full exchange, then every
// check that they converged. A run with a device on an older app (0.3.0 ask A7) first checks what that device holds
// while its app doesn't know reminders, then updates it, checks they converged, and carries on for a while before
// the last exchange. Reports what the run met (coverage, counts, time) as plain data, or the failure as text.
// Invented data only.
import { parentPort, workerData } from 'node:worker_threads';
import { assertConverged, assertOlderWaits, coverageOf, makeSim, runDays, settle, updateApp, type Coverage, type DeviceKind, type Sim } from '../sim.ts';

/** How long a run carries on after an older device's update. */
const AFTER_UPDATE_DAYS = 15;

export interface ConvergeJob {
  readonly kinds: readonly DeviceKind[];
  readonly seed: number;
  readonly days: number;
}

export interface ConvergeReport {
  readonly coverage: Coverage;
  readonly stats: Sim['stats'];
  readonly tally: Sim['tally'];
  readonly ms: number;
  /** lines an older device held as waiting before its update (0 with no older device) */
  readonly waited: number;
  /** reminders it held as wiped then: a wipe of a row its app doesn't know, honoured */
  readonly waitedWipes: number;
}

export async function convergeRun(job: ConvergeJob): Promise<ConvergeReport> {
  const started = Date.now();
  const sim = await makeSim(job.kinds, job.seed);
  await runDays(sim, { days: job.days });
  await settle(sim);
  let waited = 0, waitedWipes = 0;
  const older = sim.devices.filter(d => d.kind === 'older');
  if (older.length > 0) {
    for (const d of older) {
      const held = await assertOlderWaits(sim, d);
      waited += held.waiting;
      waitedWipes += held.wiped;
    }
    for (const d of older) await updateApp(sim, d);
    // the update's unlock may sweep the trash (its own new wipe lines), as any unlock does: one exchange carries them
    await settle(sim);
    await assertConverged(sim);
    // the updated device then writes and takes reminders like any other
    await runDays(sim, { from: job.days, days: AFTER_UPDATE_DAYS });
    await settle(sim);
  }
  await assertConverged(sim);
  const first = sim.devices.find(d => d.kind !== 'words-off')!;
  const coverage = { ...(await coverageOf(first)), longestOffline: sim.longestOffline };
  return { coverage, stats: sim.stats, tally: sim.tally, ms: Date.now() - started, waited, waitedWipes };
}

// as a worker: run the job it was started with and post the report, or the failure as text (a long diff cut short)
if (parentPort && workerData !== null && typeof workerData === 'object' && 'kinds' in workerData) {
  const port = parentPort;
  convergeRun(workerData as ConvergeJob).then(
    report => port.postMessage({ report }),
    (e: unknown) => port.postMessage({ failed: (e instanceof Error ? e.stack ?? e.message : String(e)).slice(0, 12_000) }),
  );
}
