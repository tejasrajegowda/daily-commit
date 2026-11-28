// "Rows = replay of the log" (design §5.1): a synthetic three-year record, made by the real write operations, is
// replayed line by line from an empty record through `apply`, and the rows it comes to are the rows the record
// stores, field for field, stamps included. The only rows allowed to differ are design §5.1's exceptions, each
// named below with the test that recognises it, so a difference of any other kind fails loudly. Each seed runs in a
// worker thread (fixtures/replayRun.ts), so the five run side by side; the judging is all here. Invented data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import Dexie from 'dexie';
import { SCHEMAS, SYNCED, type RecordDb } from '../../src/record/db.ts';
import { MIGRATIONS } from '../../src/record/migrations.ts';
import type { Model } from '../../src/record/model.ts';
import { addDays } from '../../src/rules/dates.ts';
import { freshDb } from '../record/helpers.ts';
import { longRunDb, seeded } from './fixtures/threeYears.ts';
import type { Difference, ReadRow, ReplayJob, ReplayReport } from './fixtures/replayRun.ts';

/**
 * Design §5.1's exceptions: what is known not to be in lines. Each is recognised by what it is, never by which row
 * it is, and a difference none of them explains fails the test. Adding to this list is a design change.
 */
const EXCEPTIONS: readonly { readonly name: string; readonly explains: (d: Difference) => boolean }[] = [
  {
    // a row deleted before the log existed has no line at all, and no baseline line (only live rows get one); it
    // is harmless, because a device joining receives the whole log and never had the row
    name: 'pre-log tombstone with no baseline line',
    explains: d => d.a?.deleted_at !== undefined && d.b === undefined && !d.logged,
  },
  {
    // a schema upgrade changes plain fields while locked, with no key to log them with; today no schema has one,
    // so this explains nothing until one is added, and then only on a table it names
    name: 'upgradeRow plain change',
    explains: d => SCHEMAS.some(s => s.upgrade?.[d.table] !== undefined) && d.a !== undefined && d.b !== undefined
      && sameExcept(d.a, d.b, ['plain']),
  },
  {
    // a payload migration rewrites a locked slot to a new shape with one `migration` line holding no values; from
    // 0.2.0 lines carry `pv` and are brought to today's shape when folded. None exists today
    name: 'payload migration',
    explains: d => MIGRATIONS.some(m => m.table === d.table) && d.a !== undefined && d.b !== undefined
      && sameExcept(d.a, d.b, MIGRATIONS.filter(m => m.table === d.table).map(m => m.slot)),
  },
];

function sameExcept(a: ReadRow, b: ReadRow, parts: readonly (keyof ReadRow)[]): boolean {
  const strip = (x: ReadRow) => Object.fromEntries(Object.entries(x).filter(([k]) => !parts.includes(k as keyof ReadRow)));
  try {
    assert.deepEqual(strip(a), strip(b));
    return true;
  } catch {
    return false;
  }
}

/** Differences counted by table and by what differs (which parts of the row), for a failure message. */
function summary(diffs: readonly Difference[]): string {
  const counts = new Map<string, number>();
  for (const d of diffs) {
    const parts = d.a === undefined || d.b === undefined ? (d.a === undefined ? 'only replayed' : 'only stored')
      : (['plain', 'updated_at', 'updated_by', 'deleted_at', 'r', 'w'] as const).filter(k => JSON.stringify(d.a![k]) !== JSON.stringify(d.b![k])).join('+');
    const key = `${d.table}: ${parts}${d.logged ? '' : ' (no line)'}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts].map(([k, n]) => `${k} ×${n}`).join('; ');
}

/** A model with its count's lines in one fixed order (by line id), an order the count itself never depends on. */
function byLineId(model: Model): Model {
  return model.countLog === undefined ? model : { ...model, countLog: [...model.countLog].sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0)) };
}

test('the long-run database answers every index as fake-indexeddb does, through puts, overwrites, deletes and clears', async () => {
  const fast = await longRunDb('long-run-check'), plain = freshDb();
  await plain.open();
  const rnd = seeded(7);
  const habits = ['h-a', 'h-b', 'h-c'];
  for (let step = 0; step < 1500; step++) {
    const habit = rnd.pick(habits)!, date = addDays('2026-01-01', rnd.int(0, 40));
    const roll = rnd.next(), line = `l-${rnd.int(0, 60)}`;
    for (const db of [fast, plain]) {
      if (roll < 0.6) await db.observations.put({ habit_id: habit, local_date: date, updated_at: step, updated_by: 'd' } as never);
      else if (roll < 0.9) await db.observations.delete([habit, date]);
      else if (roll < 0.995) await db.changes.put({ id: line, at: step, ref: `observations|${habit}|${date}`, seq: step } as never);
      else await db.observations.clear();
    }
  }
  const answers = async (db: RecordDb) => ({
    byHabit: await Promise.all(habits.map(h => db.observations.where('habit_id').equals(h).primaryKeys())),
    byDate: await db.observations.orderBy('local_date').primaryKeys(),
    byStamp: await db.observations.where('updated_at').between(200, 1200).primaryKeys(),
    byRef: await db.changes.where('[ref+at]').between([`observations|h-a|`, Dexie.minKey], [`observations|h-a|￿`, Dexie.maxKey]).primaryKeys(),
    bySeq: await db.changes.orderBy('seq').primaryKeys(),
  });
  const mine = await answers(fast);
  assert.deepEqual(mine, await answers(plain));
  assert.ok(mine.byDate.length > 0 && mine.bySeq.length > 0, 'the check ended with rows to ask about');
});

const SEEDS: readonly { readonly seed: number; readonly preLogDays: number }[] = [
  { seed: 1, preLogDays: 40 },
  { seed: 2, preLogDays: 0 },
  { seed: 3, preLogDays: 75 },
  { seed: 4, preLogDays: 0 },
  { seed: 5, preLogDays: 20 },
];

const DAYS = Number(process.env.REPLAY_DAYS ?? 3 * 365);

/** Runs one seed in its own worker thread and gives its report. */
function inWorker(job: ReplayJob): Promise<ReplayReport> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./fixtures/replayRun.ts', import.meta.url), { workerData: job });
    worker.once('message', (m: { readonly report?: ReplayReport; readonly failed?: string }) => {
      void worker.terminate();
      if (m.report) resolve(m.report); else reject(new Error(`seed ${job.seed}: ${m.failed}`));
    });
    worker.once('error', reject);
    worker.once('exit', code => reject(new Error(`seed ${job.seed}: the worker stopped (${code}) without a report`)));
  });
}

/** Every seed's run, all started together the first time one is asked for. */
let runs: Map<number, Promise<ReplayReport>> | undefined;
function runOf(seed: number): Promise<ReplayReport> {
  runs ??= new Map(SEEDS.map(s => {
    const run = inWorker({ seed: s.seed, preLogDays: s.preLogDays, days: DAYS });
    run.catch(() => undefined);   // each test awaits its own; one failing never leaves another's rejection unheard
    return [s.seed, run] as const;
  }));
  return runs.get(seed)!;
}

for (const { seed, preLogDays } of SEEDS) {
  test(`seed ${seed}: replaying every line from an empty record gives the stored rows${preLogDays > 0 ? `, the record starting ${preLogDays} days before the log` : ''}`, async t => {
    const report = await runOf(seed);

    // every difference is one of design §5.1's exceptions, by name
    const named = new Map<string, number>();
    const unexplained: Difference[] = [];
    for (const d of report.diffs) {
      const ex = EXCEPTIONS.find(e => e.explains(d));
      if (ex) named.set(ex.name, (named.get(ex.name) ?? 0) + 1);
      else unexplained.push(d);
    }
    assert.deepEqual(unexplained.slice(0, 3), [], `${unexplained.length} rows differ for no named reason: ${summary(unexplained)}`);

    // a record made with the log from its first day differs in nothing; one from before the log, only in its
    // tombstones from those days
    if (preLogDays === 0) assert.deepEqual([...named], []);
    else {
      assert.deepEqual([...named.keys()], ['pre-log tombstone with no baseline line']);
      assert.ok(named.get('pre-log tombstone with no baseline line')! > 0, 'the pre-log days left tombstones');
    }

    // memory follows the replay too: the open model is the stored record's (tombstones are not in it). The count's
    // lines are a set: the count sorts them itself (each row's in made order, then every write by clock), and an
    // unlock reads them table by table while received ones join as they come, so only which lines it holds counts
    assert.deepEqual(byLineId(report.models.replayed), byLineId(report.models.stored));

    // the record really was three years of everything the app writes
    for (const table of SYNCED) assert.ok((report.rowsByTable[table] ?? 0) > 0, `rows in ${table}`);
    for (const kind of ['log', 'clear', 'plan', 'unplan', 'rest day', 'reorder', 'cue private', 'cue delete', 'page trash', 'close', 'reopen', 'review', 'setting', 'intent']) {
      assert.ok((report.tally.saved[kind] ?? 0) > 0, `the generator saved at least one '${kind}'`);
    }
    const rows = Object.values(report.rowsByTable).reduce((x, y) => x + y, 0), reg = report.register;
    t.diagnostic(`rows ${rows}, lines ${report.lines}, refused saves ${report.tally.refused}, exceptions ${JSON.stringify([...named])}`);
    t.diagnostic(`largest register: ${reg.table}, ${reg.bytes} sealed bytes, ${reg.heads} heads, ${reg.covered} covered`);
    t.diagnostic(`made in ${report.madeMs} ms, replayed and compared in ${report.replayedMs} ms`);
  });
}
