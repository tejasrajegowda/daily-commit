// A long run in a worker thread, for the proofs whose seeds go side by side (replay.test.ts, converge.test.ts). How
// long such a run takes depends on what else the machine is doing, so a limit on its time fails healthy runs on a
// busy one. The limit here is on standing still: a run says it is working as it goes, and one that says nothing for
// `QUIET_MS` has stopped, and fails at once.
import { parentPort, workerData, Worker } from 'node:worker_threads';

/** How long a run may say nothing before it counts as stopped. */
export const QUIET_MS = 60_000;

/** For a test that waits on such runs: only a last resort, for one that goes round for ever and never says it is done. */
export const LONG_RUN = { timeout: 30 * 60_000 } as const;

const SAY_EVERY_MS = 1000;

type Said<Report> = { readonly working: true } | { readonly report: Report } | { readonly failed: string };

let saidAt = 0;

/** In a worker: something was done. Told to the test at most once a second; outside a worker, nothing. */
export function working(): void {
  if (!parentPort || Date.now() - saidAt < SAY_EVERY_MS) return;
  saidAt = Date.now();
  parentPort.postMessage({ working: true } satisfies Said<never>);
}

/** In a worker: runs the job it was started with and posts the report, or the failure as text (a long diff cut short). */
export function answer<Job, Report>(run: (job: Job) => Promise<Report>): void {
  const port = parentPort;
  if (!port) return;
  run(workerData as Job).then(
    report => port.postMessage({ report } satisfies Said<Report>),
    (e: unknown) => port.postMessage({ failed: (e instanceof Error ? e.stack ?? e.message : String(e)).slice(0, 12_000) } satisfies Said<Report>),
  );
}

/** Runs one job in its own worker thread and gives its report. `onWorking` hears each word of progress. */
export function inWorker<Job, Report>(file: URL, job: Job, name: string, onWorking?: () => void): Promise<Report> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(file, { workerData: job });
    let quiet: ReturnType<typeof setTimeout> | undefined;
    const end = (settle: () => void) => {
      clearTimeout(quiet);
      void worker.terminate();
      settle();
    };
    const fail = (why: string) => end(() => reject(new Error(`${name}: ${why}`)));
    const heard = () => {
      clearTimeout(quiet);
      quiet = setTimeout(() => fail(`nothing done for ${QUIET_MS / 1000} s, so it has stopped`), QUIET_MS);
    };
    heard();
    worker.on('message', (said: Said<Report>) => {
      if ('report' in said) end(() => resolve(said.report));
      else if ('failed' in said) fail(said.failed);
      else { heard(); onWorking?.(); }
    });
    worker.once('error', e => fail(e instanceof Error ? e.stack ?? e.message : String(e)));
    worker.once('exit', code => fail(`the worker stopped (${code}) without a report`));
  });
}
