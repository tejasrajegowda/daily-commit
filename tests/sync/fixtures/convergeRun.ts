// One random run of the convergence proof (tests/sync/converge.test.ts), in a worker thread so the runs go side by
// side: a set of simulated devices works day by day and swaps lines (../sim.ts), then a full exchange, then every
// check that they converged. Reports what the run met (coverage, counts, time) as plain data, or the failure as
// text. Invented data only.
import { parentPort, workerData } from 'node:worker_threads';
import { assertConverged, coverageOf, makeSim, runDays, settle, type Coverage, type DeviceKind, type Sim } from '../sim.ts';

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
}

export async function convergeRun(job: ConvergeJob): Promise<ConvergeReport> {
  const started = Date.now();
  const sim = await makeSim(job.kinds, job.seed);
  await runDays(sim, { days: job.days });
  await settle(sim);
  await assertConverged(sim);
  const first = sim.devices.find(d => d.kind !== 'words-off')!;
  const coverage = { ...(await coverageOf(first)), longestOffline: sim.longestOffline };
  return { coverage, stats: sim.stats, tally: sim.tally, ms: Date.now() - started };
}

// as a worker: run the job it was started with and post the report, or the failure as text (a long diff cut short)
if (parentPort && workerData !== null && typeof workerData === 'object' && 'kinds' in workerData) {
  const port = parentPort;
  convergeRun(workerData as ConvergeJob).then(
    report => port.postMessage({ report }),
    (e: unknown) => port.postMessage({ failed: (e instanceof Error ? e.stack ?? e.message : String(e)).slice(0, 12_000) }),
  );
}
