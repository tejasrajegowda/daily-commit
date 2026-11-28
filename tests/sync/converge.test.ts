// Convergence (design §5.3, §5.4, Task 1.12): two, three and four simulated devices of one vault (sim.ts), each
// writing through the real operations while offline for days at a time, swap their change lines through `apply` in
// random parts, orders and repeats. After a full exchange every full device holds the same lines and rows (stamps
// included) and opens to the same record, and the words-off device to exactly the record-key part of it; no
// received line ever moves a device's own clock or day. The random runs go side by side in worker threads
// (fixtures/convergeRun.ts); the named cases below drive what a random run may not reach on its own: D-40's three
// marks, RF1's far-ahead clock, a wipe racing an edit, and a reminder's privacy seen from a words-off device. Two
// runs hold a device on an older app (0.3.0 ask A7): its rules lack the reminders table, standing in for this app
// among devices on a newer one; it keeps applying every other line, holds the reminder lines as waiting, honours
// their wipes, and after its update converges with the others. Invented data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import type { Model } from '../../src/record/model.ts';
import { restMarks } from '../../src/record/mapping.ts';
import { planKeepsRun, restDayCounts } from '../../src/record/counted.ts';
import { judgedNow } from '../../src/record/ops/common.ts';
import { editHabit } from '../../src/record/ops/habits.ts';
import { planDay } from '../../src/record/ops/observations.ts';
import { saveEntry, saveNotYet, trashEntry, trashNotYet, TRASH_MS } from '../../src/record/ops/words.ts';
import { deleteCue, saveCue } from '../../src/record/ops/cues.ts';
import { addDays } from '../../src/rules/dates.ts';
import { readRows } from './fixtures/rows.ts';
import type { ConvergeJob, ConvergeReport } from './fixtures/convergeRun.ts';
import { assertConverged, assertOlderWaits, deliver, makeSim, restart, settle, updateApp, type DeviceKind, type Sim, type SimDevice } from './sim.ts';
import { waitingCount } from '../../src/record/waiting.ts';

// ── random runs ──

const RUNS: readonly ConvergeJob[] = [
  { kinds: ['full', 'full'], seed: 101, days: 90 },
  { kinds: ['full', 'ahead'], seed: 102, days: 90 },
  { kinds: ['full', 'words-off'], seed: 103, days: 90 },
  { kinds: ['full', 'full', 'words-off'], seed: 201, days: 75 },
  { kinds: ['full', 'ahead', 'full'], seed: 202, days: 75 },
  { kinds: ['full', 'full', 'ahead', 'words-off'], seed: 301, days: 60 },
  { kinds: ['full', 'ahead', 'words-off', 'full'], seed: 302, days: 60 },
  { kinds: ['full', 'older'], seed: 401, days: 60 },
  { kinds: ['full', 'older', 'words-off'], seed: 402, days: 45 },
];

/** Runs one job in its own worker thread and gives its report. */
function inWorker(job: ConvergeJob): Promise<ConvergeReport> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./fixtures/convergeRun.ts', import.meta.url), { workerData: job });
    worker.once('message', (m: { readonly report?: ConvergeReport; readonly failed?: string }) => {
      void worker.terminate();
      if (m.report) resolve(m.report); else reject(new Error(`${job.kinds.join('+')} seed ${job.seed}: ${m.failed}`));
    });
    worker.once('error', reject);
    worker.once('exit', code => reject(new Error(`${job.kinds.join('+')} seed ${job.seed}: the worker stopped (${code}) without a report`)));
  });
}

/** Every run, all started together the first time one is asked for. */
let runs: Promise<ConvergeReport>[] | undefined;
function runsStarted(): Promise<ConvergeReport>[] {
  runs ??= RUNS.map(job => {
    const run = inWorker(job);
    run.catch(() => undefined);   // each test awaits its own; one failing never leaves another's rejection unheard
    return run;
  });
  return runs;
}

for (const [i, job] of RUNS.entries()) {
  test(`${job.kinds.length} devices (${job.kinds.join(', ')}), seed ${job.seed}, ${job.days} days: after a full exchange they hold one record`, async t => {
    const report = await runsStarted()[i]!;
    assert.ok(report.stats.repeats > 0, 'lines were sent again');
    assert.ok(report.coverage.longestOffline >= 2, 'a device was offline for days');
    if (job.kinds.includes('older')) assert.ok(report.waited > 0, 'the older device held lines as waiting before its update');
    t.diagnostic(`${report.ms} ms; ${JSON.stringify(report.stats)}; concurrent at the end: ${report.coverage.concurrent.join(', ')}; wiped ${report.coverage.wiped}; waited ${report.waited} (wiped ${report.waitedWipes})`);
  });
}

test('together, the random runs met concurrent changes of every rule kind, wipes, reorders and reminder privacy switches', async () => {
  const reports = await Promise.all(runsStarted());
  const kinds = new Set(reports.flatMap(r => r.coverage.concurrent));
  for (const kind of ['lww', 'order', 'text', 'alive', 'habitDay', 'restState']) assert.ok(kinds.has(kind), `concurrent heads ruled '${kind}'`);
  assert.ok(reports.reduce((n, r) => n + r.coverage.wiped, 0) > 0, 'rows wiped for good');
  for (const kind of ['reorder', 'cue private', 'rest day', 'plan', 'unplan', 'rest back', 'clear', 'page trash', 'not yet trash', 'reopen']) {
    assert.ok(reports.some(r => (r.tally.saved[kind] ?? 0) > 0), `some run saved a '${kind}'`);
  }
});

// ── named cases ──

async function must(pending: Promise<{ readonly kind: string }>, what: string): Promise<void> {
  const r = await pending;
  if (r.kind !== 'Saved') throw new Error(`${what}: ${r.kind}`);
}

const todayOf = (d: SimDevice) => judgedNow(d.core, d.core.session!, undefined).today;
const modelOf = (d: SimDevice): Model => d.core.session!.model;

/** Each device sends to each other device a random part of its lines, in a random order of pairs, a few times; then a full exchange. */
async function exchange(sim: Sim, rounds = 3): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    for (const from of sim.devices) for (const to of sim.devices) if (from !== to && sim.rnd.chance(0.6)) await deliver(sim, from, to);
  }
  await settle(sim);
}

const SHAPES: readonly (readonly DeviceKind[])[] = [['full', 'full'], ['full', 'full', 'words-off'], ['full', 'full', 'full', 'words-off']];

test('D-40: a rest day on the tablet, then a plan and a rest day on the phone, all offline: the two marked first count everywhere', async () => {
  for (const [n, kinds] of SHAPES.entries()) {
    for (const seed of [1, 2, 3]) {
      const sim = await makeSim(kinds, 400 + 10 * n + seed);
      const [tablet, phone] = sim.devices as [SimDevice, SimDevice];
      sim.world.t = Date.parse('2026-01-06T09:00:00Z');
      await must(planDay(tablet.core, { date: '2026-01-20', restDay: true }), 'tablet rest day');
      sim.world.t += 3_600_000;
      await must(planDay(phone.core, { date: '2026-01-22', plans: [{ habitId: 'h-2', reason: 'travelling' }] }), 'phone plan');
      sim.world.t += 3_600_000;
      await must(planDay(phone.core, { date: '2026-01-25', restDay: true }), 'phone rest day');
      // each device, alone, counts its own marks
      assert.deepEqual(restMarks(modelOf(phone)), ['2026-01-22', '2026-01-25']);
      await exchange(sim);
      await assertConverged(sim);
      for (const d of sim.devices) {
        const m = modelOf(d);
        assert.deepEqual(restMarks(m), ['2026-01-20', '2026-01-22'], `${d.name}: the two marked first`);
        assert.equal(restDayCounts(m, m.days.get('2026-01-25')!), false, `${d.name}: the third reads as an ordinary day`);
        assert.equal(planKeepsRun(m, m.observations.get('h-2|2026-01-22')!), true, `${d.name}: the plan keeps its run`);
      }
    }
  }
});

test('RF1: a device a year ahead; edits that saw its values replace them, its take-back frees its slot, and nobody\'s day moves', async () => {
  for (const [seed, kinds] of [[501, ['full', 'ahead']], [502, ['full', 'ahead', 'full']], [503, ['full', 'ahead', 'full', 'words-off']]] as const) {
    const sim = await makeSim(kinds, seed);
    const [here, ahead] = sim.devices as [SimDevice, SimDevice];
    sim.world.t = Date.parse('2026-01-06T09:00:00Z');
    const days = sim.devices.map(todayOf);
    const far = todayOf(ahead);
    assert.equal(far, addDays(todayOf(here), 365));
    const month = addDays(far, 30).slice(0, 7);
    const [d10, d20, d25] = [`${month}-10`, `${month}-20`, `${month}-25`];
    await must(editHabit(ahead.core, { id: 'h-1', name: 'Habit far' }), 'far rename');
    await must(planDay(ahead.core, { date: d10, restDay: true }), 'far rest 10');
    sim.world.t += 60_000;
    await must(planDay(ahead.core, { date: d20, restDay: true }), 'far rest 20');
    await deliver(sim, ahead, here, { all: true });
    // what saw the far-ahead values replaces them, though its order clock is capped below theirs
    sim.world.t += 60_000;
    await must(editHabit(here.core, { id: 'h-1', name: 'Habit near' }), 'near rename');
    await must(planDay(here.core, { date: d10, restDay: false }), 'take back 10');
    sim.world.t += 60_000;
    await must(planDay(here.core, { date: d25, restDay: true }), 'rest 25: the slot is free');
    assert.deepEqual(restMarks(modelOf(here)).filter(x => x.startsWith(month)), [d20, d25]);
    await exchange(sim);
    await assertConverged(sim);
    for (const d of sim.devices) {
      const m = modelOf(d);
      assert.equal(m.habits.get('h-1')?.name, 'Habit near', `${d.name}: the rename that saw it wins`);
      assert.deepEqual(restMarks(m).filter(x => x.startsWith(month)), [d20, d25], `${d.name}: the freed slot is used`);
    }
    // no device's day moved: each still judges today by its own clock
    assert.deepEqual(sim.devices.map(todayOf), days);
  }
});

test('a wipe racing an edit: the trash wipes what another device was still editing, and no words of it survive anywhere', async () => {
  for (const [seed, kinds] of [[601, ['full', 'full']], [602, ['full', 'full', 'words-off']], [603, ['full', 'full', 'full', 'words-off']]] as const) {
    const sim = await makeSim(kinds, seed, { habits: false });
    const [a, b] = sim.devices as [SimDevice, SimDevice];
    sim.world.t = Date.parse('2026-01-06T09:00:00Z');
    await must(saveEntry(a.core, { id: 'e-race', body: 'CANARY-TEST page' }), 'page');
    await must(saveNotYet(a.core, { id: 'n-race', text: 'CANARY-TEST later', why: 'CANARY-TEST why' }), 'not yet');
    await settle(sim);
    sim.world.t += 60_000;
    await must(trashEntry(a.core, { id: 'e-race' }), 'trash page');
    await must(trashNotYet(a.core, { id: 'n-race' }), 'trash not yet');
    // B, offline, keeps writing in them, before and after their 7 days are over on A
    sim.world.t += 60_000;
    await must(saveEntry(b.core, { id: 'e-race', body: 'CANARY-TEST page, edited' }), 'edit page');
    sim.world.t += TRASH_MS + 3_600_000;
    await restart(a);                                                     // the sweep wipes both
    assert.equal(modelOf(a).entries.has('e-race'), false);
    await must(saveNotYet(b.core, { id: 'n-race', text: 'CANARY-TEST later, edited' }), 'edit not yet');
    await exchange(sim);
    await assertConverged(sim);
    for (const d of sim.devices) {
      const m = modelOf(d);
      assert.equal(m.entries.has('e-race'), false, `${d.name}: the page is gone`);
      assert.equal(m.notyet.has('n-race'), false, `${d.name}: the item is gone`);
      const words = (await d.db.changes.toArray()).filter(r => (r.ref === 'entries|e-race' || r.ref === 'notyet|n-race') && r.w !== undefined);
      assert.deepEqual(words, [], `${d.name}: no words line of either is left`);
      const row = (await readRows(d.core)).get('entries|e-race');
      assert.ok(row?.deleted_at !== undefined && row.w === undefined, `${d.name}: a tombstone`);
    }
  }
});

test('A7: a device on an older app holds a private reminder\'s lines as waiting, honours its wipe, and after its update converges with the others', async () => {
  for (const [seed, kinds] of [[801, ['full', 'older']], [802, ['full', 'older', 'words-off']]] as const) {
    const sim = await makeSim(kinds, seed, { habits: false });
    const a = sim.devices[0]!, older = sim.devices[1]!;
    sim.world.t = Date.parse('2026-01-06T09:00:00Z');
    const checkin = (id: string, text: string, priv: boolean) =>
      ({ id, habitId: null, kind: 'checkin' as const, text, times: { at: [600] }, enabled: true, private: priv });
    await must(saveCue(a.core, checkin('k-kept', 'CANARY-TEST kept', true)), 'kept check-in');
    await must(saveCue(a.core, checkin('k-gone', 'CANARY-TEST gone', true)), 'private check-in');
    await settle(sim);
    const wordsLines = async (d: SimDevice, ref: string) => (await d.db.changes.toArray()).filter(r => r.ref === ref && r.w !== undefined).length;
    assert.ok(await wordsLines(older, 'cues|k-gone') > 0, 'the older device holds its words line, waiting');
    // deleted for good on A: the wipe reaches the older device, whose app doesn't know reminders
    sim.world.t += 60_000;
    await must(deleteCue(a.core, { id: 'k-gone' }), 'delete for good');
    await settle(sim);
    assert.equal(await wordsLines(older, 'cues|k-gone'), 0, 'its words line left the older device\'s log');
    const held = await assertOlderWaits(sim, older);
    assert.equal(held.wiped, 1, 'the wipe is all it folded of the reminder');
    assert.ok(held.waiting > 0);
    await updateApp(sim, older);
    assert.equal(await waitingCount(older.db), 0);
    await settle(sim);
    await assertConverged(sim);
    assert.equal(modelOf(older).cues.get('k-kept')?.text, 'CANARY-TEST kept');
    assert.equal(modelOf(older).cues.has('k-gone'), false);
    // after the update it writes reminders like any other device
    sim.world.t += 60_000;
    await must(saveCue(older.core, checkin('k-kept', 'CANARY-TEST kept, edited', true)), 'edit after the update');
    await settle(sim);
    await assertConverged(sim);
    assert.equal(modelOf(a).cues.get('k-kept')?.text, 'CANARY-TEST kept, edited');
  }
});

test('a reminder made private and public again: a words-off device shows its text only while it is public, its own edits of it kept', async () => {
  for (const [seed, kinds] of [[701, ['full', 'words-off']], [702, ['full', 'words-off', 'full']], [703, ['full', 'full', 'words-off', 'full']]] as const) {
    const sim = await makeSim(kinds, seed, { habits: false });
    const a = sim.devices[0]!, off = sim.devices.find(d => d.kind === 'words-off')!;
    sim.world.t = Date.parse('2026-01-06T09:00:00Z');
    const checkin = (text: string, at: number, priv: boolean) =>
      ({ id: 'k-race', habitId: null, kind: 'checkin' as const, text, times: { at: [at] }, enabled: true, private: priv });
    await must(saveCue(a.core, checkin('CANARY-TEST public', 600, false)), 'check-in');
    await settle(sim);
    assert.equal(modelOf(off).cues.get('k-race')?.text, 'CANARY-TEST public');
    // concurrently: A makes it private with personal words; the words-off device moves its time and edits its public text
    sim.world.t += 60_000;
    await must(saveCue(a.core, checkin('CANARY-TEST private', 600, true)), 'make private');
    await must(saveCue(off.core, checkin('CANARY-TEST public, edited', 660, false)), 'words-off edit');
    await exchange(sim);
    await assertConverged(sim);
    for (const d of sim.devices) {
      const c = modelOf(d).cues.get('k-race')!;
      assert.equal(c.private, true, d.name);
      assert.deepEqual(c.times, { at: [660] }, `${d.name}: the words-off device's time is kept`);
      assert.equal(c.text, d.kind === 'words-off' ? '' : 'CANARY-TEST private', `${d.name}: the text shows only where the words are`);
      assert.equal((await readRows(d.core)).get('cues|k-race')?.r?.text, undefined, `${d.name}: no text under the record key while private`);
    }
    // public again, with new words: every device shows them
    sim.world.t += 60_000;
    await must(saveCue(a.core, checkin('CANARY-TEST public again', 660, false)), 'make public');
    await exchange(sim);
    await assertConverged(sim);
    for (const d of sim.devices) assert.equal(modelOf(d).cues.get('k-race')?.text, 'CANARY-TEST public again', d.name);
  }
});
