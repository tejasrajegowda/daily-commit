// The long runs' own limit (fixtures/inWorker.ts): a run that stands still fails, one that goes on never does,
// however long it takes. The test moves the clock by hand, so a busy machine changes nothing here either.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { inWorker, QUIET_MS } from './fixtures/inWorker.ts';
import type { InventedJob } from './fixtures/inWorkerRun.ts';

const start = (job: InventedJob, onWorking?: () => void) =>
  inWorker<InventedJob, string>(new URL('./fixtures/inWorkerRun.ts', import.meta.url), job, `run '${job}'`, onWorking);

const byHand = (t: TestContext) => t.mock.timers.enable({ apis: ['setTimeout'] });

test('a run gives its report, or fails with its own words', async () => {
  assert.equal(await start('reports'), 'the report');
  await assert.rejects(start('fails'), /run 'fails': Error: CANARY-TEST failure/);
  await assert.rejects(start('throws'), /run 'throws': Error: CANARY-TEST throw/);
  await assert.rejects(start('leaves'), /run 'leaves': the worker stopped \(3\) without a report/);
});

test('a run that never does anything fails when the quiet time is over', async t => {
  byHand(t);
  const run = start('stops');
  t.mock.timers.tick(QUIET_MS);
  await assert.rejects(run, /run 'stops': nothing done for 60 s/);
});

test('each word of progress starts the quiet time again', async t => {
  byHand(t);
  let ended = false, heard = () => {};
  const word = new Promise<void>(resolve => { heard = resolve; });
  const run = start('works, then stops', () => heard());
  run.catch(() => { ended = true; });
  t.mock.timers.tick(QUIET_MS - 1);
  await word;
  t.mock.timers.tick(QUIET_MS - 1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ended, false, 'nearly twice the quiet time has passed, with a word in between');
  t.mock.timers.tick(1);
  await assert.rejects(run, /nothing done for 60 s/);
});
