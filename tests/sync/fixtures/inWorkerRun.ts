// The invented runs of tests/sync/inWorker.test.ts, in a worker thread.
import { answer, working } from './inWorker.ts';

export type InventedJob = 'reports' | 'fails' | 'throws' | 'leaves' | 'stops' | 'works, then stops';

answer<InventedJob, string>(async job => {
  switch (job) {
    case 'reports': working(); return 'the report';
    case 'fails': throw new Error('CANARY-TEST failure');
    case 'throws': setImmediate(() => { throw new Error('CANARY-TEST throw'); }); break;
    case 'leaves': process.exit(3);
    case 'works, then stops': working(); break;
    case 'stops': break;
  }
  // alive, and doing nothing; it ends by itself in the end, so a broken limit fails its test and never hangs the suite
  return new Promise(() => { setTimeout(() => process.exit(0), 100_000); });
});
