import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { countedDays, replayMarks, type CountEvent, type CountWrite } from '../../src/rules/counted.ts';
import type { ScheduleEntry } from '../../src/rules/types.ts';

// Counted days (D-40, rev3): worked out by replaying the marks and take-backs in (clock, device) order, with
// the one-device rule as a fold. Invented habits and dates only.

const EVERY_DAY: ScheduleEntry = { from: '2026-01-01', days: [0, 1, 2, 3, 4, 5, 6], asked: 'evening' };
const habit = (habitId: string, schedule: readonly ScheduleEntry[] = [EVERY_DAY]): CountEvent =>
  ({ kind: 'habit', habitId, periods: [{ from: '2026-01-01' }], schedule });
const write = (t: number, device: string, ...events: CountEvent[]): CountWrite => ({ at: [t, 0], device, events });
const plan = (habitId: string, date: string, inAdvance = true): CountEvent => ({ kind: 'plan', habitId, date, inAdvance });
const unplan = (habitId: string, date: string): CountEvent => ({ kind: 'unplan', habitId, date });
const rest = (date: string): CountEvent => ({ kind: 'rest', date });
const unrest = (date: string): CountEvent => ({ kind: 'unrest', date });
const days = (writes: readonly CountWrite[]) => [...countedDays(writes)].sort();

const HABITS = write(1, 'phone', habit('h-walk'), habit('h-read'));

test('the first two days marked in a month count; a third is an ordinary day; a new month starts again', () => {
  const writes = [HABITS, write(2, 'phone', rest('2026-01-10')), write(3, 'phone', plan('h-walk', '2026-01-12')),
    write(4, 'phone', rest('2026-01-20')), write(5, 'phone', rest('2026-02-03'))];
  assert.deepEqual(days(writes), ['2026-01-10', '2026-01-12', '2026-02-03']);
  const state = replayMarks(writes);
  assert.equal(state.rests.get('2026-01-20'), false);
  assert.equal(state.plans.get('h-walk|2026-01-12'), true);
});

test('the one-device counterexample: a freed slot never promotes a day saved without one; the next mark takes it', () => {
  // rest 10th, rest 20th, a plan for the 25th (none left), the 20th taken back, then rest on the 28th
  const writes = [HABITS, write(2, 'phone', rest('2026-01-10')), write(3, 'phone', rest('2026-01-20')),
    write(4, 'phone', plan('h-walk', '2026-01-25')), write(5, 'phone', unrest('2026-01-20')), write(6, 'phone', rest('2026-01-28'))];
  assert.deepEqual(days(writes), ['2026-01-10', '2026-01-28']);
  assert.equal(replayMarks(writes).plans.get('h-walk|2026-01-25'), false);
});

test('review 1 as a fold: when a day comes to count, every plan made for it in advance counts', () => {
  const writes = [HABITS, write(2, 'phone', rest('2026-01-10')), write(3, 'phone', rest('2026-01-20')),
    write(4, 'phone', plan('h-walk', '2026-01-25')), write(5, 'phone', unrest('2026-01-20')), write(6, 'phone', plan('h-read', '2026-01-25'))];
  const state = replayMarks(writes);
  assert.equal(state.plans.get('h-walk|2026-01-25'), true);
  assert.equal(state.plans.get('h-read|2026-01-25'), true);
  assert.deepEqual(days(writes), ['2026-01-10', '2026-01-25']);
});

test('a day counts while it holds one mark; taking back its last frees it', () => {
  const writes = [HABITS, write(2, 'phone', rest('2026-01-10'), plan('h-walk', '2026-01-10')), write(3, 'phone', unrest('2026-01-10'))];
  assert.deepEqual(days(writes), ['2026-01-10']);
  assert.deepEqual(days([...writes, write(4, 'phone', unplan('h-walk', '2026-01-10'))]), []);
});

test('a plan made on its own day is not a mark, and keeps no run', () => {
  const writes = [HABITS, write(2, 'phone', plan('h-walk', '2026-01-10', false))];
  assert.deepEqual(days(writes), []);
  assert.equal(replayMarks(writes).plans.get('h-walk|2026-01-10'), false);
});

test('review 2 as a fold: a plan whose habit is no longer asked that day uses none of the two, and comes back with its weekday', () => {
  const wednesdayOff: ScheduleEntry = { from: '2026-01-05', days: [0, 1, 3, 4, 5, 6], asked: 'evening' };
  const writes = [HABITS, write(2, 'phone', plan('h-walk', '2026-01-07')), write(3, 'phone', habit('h-walk', [EVERY_DAY, wednesdayOff]))];
  assert.deepEqual(days(writes), []);
  assert.deepEqual(days([...writes, write(4, 'phone', habit('h-walk', [EVERY_DAY]))]), ['2026-01-07']);
});

test('a write that carried a plan runs the day rule; a lone take-back (a clear) does not', () => {
  // the 25th (a Sunday) counts through h-walk's plan; its Sundays leave, so the slot frees and two rest days take both;
  // h-read's plan for the 25th is saved with none left; Sundays come back, so the 25th counts again with h-read's plan not carried
  const sunOff: ScheduleEntry = { from: '2026-01-05', days: [0, 1, 2, 3, 4, 5], asked: 'evening' };
  const base = [HABITS, write(2, 'phone', plan('h-walk', '2026-01-25')), write(3, 'phone', habit('h-walk', [EVERY_DAY, sunOff])),
    write(4, 'phone', rest('2026-01-10')), write(5, 'phone', rest('2026-01-12')), write(6, 'phone', plan('h-read', '2026-01-25')),
    write(7, 'phone', habit('h-walk', [EVERY_DAY]))];
  assert.equal(replayMarks(base).plans.get('h-read|2026-01-25'), false);
  assert.deepEqual(days(base), ['2026-01-10', '2026-01-12', '2026-01-25']);    // as one device stores it: three, through a schedule edit
  const carried = write(8, 'phone', { kind: 'carried', habitId: 'h-read', date: '2026-01-25' });
  assert.equal(replayMarks([...base, carried]).plans.get('h-read|2026-01-25'), true);
  const lone = write(8, 'phone', unplan('h-walk', '2026-01-25'));
  assert.equal(replayMarks([...base, lone]).plans.get('h-read|2026-01-25'), false);
  assert.deepEqual(days([...base, lone]), ['2026-01-10', '2026-01-12']);
});

test('marks stored before the log began are taken as they were stored', () => {
  const writes = [HABITS, write(2, 'phone', { kind: 'kept-plan', habitId: 'h-walk', date: '2026-01-12', inAdvance: true, keepsRun: false },
    { kind: 'kept-rest', date: '2026-01-10' })];
  const state = replayMarks(writes);
  assert.equal(state.plans.get('h-walk|2026-01-12'), false);
  assert.equal(state.rests.get('2026-01-10'), true);
  assert.deepEqual(days(writes), ['2026-01-10']);
});

test('D-40: a rest day on the tablet, then a plan and a rest day on the phone, all offline: the two marked first count', () => {
  const writes = [HABITS, write(100, 'tablet', rest('2026-01-12')), write(200, 'phone', plan('h-walk', '2026-01-20')),
    write(300, 'phone', rest('2026-01-25'))];
  assert.deepEqual(days(writes), ['2026-01-12', '2026-01-20']);
  const state = replayMarks(writes);
  assert.equal(state.rests.get('2026-01-25'), false);              // reads as an ordinary day
  assert.equal(state.plans.get('h-walk|2026-01-20'), true);
});

test('cross-device: two devices each marking offline converge to the same counted days in any delivery order', () => {
  const dates = ['2026-01-08', '2026-01-12', '2026-01-17', '2026-01-21', '2026-01-26'];
  const mark = fc.record({
    t: fc.integer({ min: 2, max: 60 }), device: fc.constantFrom('phone', 'tablet'),
    what: fc.constantFrom('rest', 'h-walk', 'h-read'), date: fc.constantFrom(...dates), back: fc.boolean(),
  });
  // one device never makes two writes with one clock reading
  fc.assert(fc.property(fc.uniqueArray(mark, { minLength: 1, maxLength: 10, selector: m => `${m.t}|${m.device}` }), fc.infiniteStream(fc.integer()), (marks, seeds) => {
    const writes = [HABITS, ...marks.map(m => write(m.t, m.device, m.what === 'rest'
      ? (m.back ? unrest(m.date) : rest(m.date))
      : (m.back ? unplan(m.what, m.date) : plan(m.what, m.date))))];
    const expected = days(writes);
    // any delivery order: a shuffle by a random key
    const keys = writes.map(() => seeds.next().value as number);
    const shuffled = writes.map((w, i) => [keys[i], w] as const).sort((a, b) => (a[0] ?? 0) - (b[0] ?? 0)).map(([, w]) => w);
    assert.deepEqual(days(shuffled), expected);
    // at most two in every month
    assert.ok(expected.length <= 2);
    // the two marked first: the counted days are exactly the first days to receive a mark that was never taken back before
    // its slot was needed; with no take-backs that is simply the first two days marked
    if (marks.every(m => !m.back)) {
      const firstDays: string[] = [];
      for (const m of [...marks].sort((a, b) => a.t - b.t || (a.device < b.device ? -1 : a.device > b.device ? 1 : 0))) {
        if (!firstDays.includes(m.date) && firstDays.length < 2) firstDays.push(m.date);
      }
      assert.deepEqual(expected, firstDays.sort());
    }
  }), { numRuns: 300 });
});

test('the same two devices with equal clocks are ordered by device, so every device agrees', () => {
  const a = [HABITS, write(5, 'tablet', rest('2026-01-12')), write(5, 'phone', rest('2026-01-20')), write(5, 'pc', rest('2026-01-25'))];
  assert.deepEqual(days(a), ['2026-01-20', '2026-01-25']);            // 'pc' and 'phone' sort before 'tablet'
  assert.deepEqual(days([...a].reverse()), ['2026-01-20', '2026-01-25']);
});

test('a different number a month is honoured', () => {
  const writes = [HABITS, write(2, 'phone', rest('2026-01-10')), write(3, 'phone', rest('2026-01-11')), write(4, 'phone', rest('2026-01-12'))];
  assert.deepEqual([...countedDays(writes, 3)].sort(), ['2026-01-10', '2026-01-11', '2026-01-12']);
  assert.deepEqual([...countedDays(writes, 1)].sort(), ['2026-01-10']);
});
