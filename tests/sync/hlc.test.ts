import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { DRIFT_MS, compareAt, compareHlc, receive, tick, type Hlc } from '../../src/sync/merge/hlc.ts';

// The order clock (design §5.2): a hybrid logical clock that never goes backwards, whatever the
// wall clock does, and that one device with a clock far ahead can't drag past wall time + one day.

const WALL = Date.UTC(2026, 0, 5, 9);
const DAY = 86_400_000;

test('a first tick is the wall time; the next ones climb even when the wall clock goes back', () => {
  const first = tick(undefined, WALL);
  assert.deepEqual(first, { t: WALL, c: 0 });
  const second = tick(first, WALL - 60_000);                  // clock set back a minute
  assert.deepEqual(second, { t: WALL, c: 1 });
  const third = tick(second, WALL - DAY);                     // and a whole day
  assert.deepEqual(third, { t: WALL, c: 2 });
  assert.deepEqual(tick(third, WALL + 5), { t: WALL + 5, c: 0 });
  assert.ok(compareHlc(second, first) > 0 && compareHlc(third, second) > 0);
});

test('a stamp seen from another device moves the clock past it, when it is not far ahead', () => {
  const last = tick(undefined, WALL);
  const seen: Hlc = { t: WALL + 3_600_000, c: 4 };            // an hour ahead
  const after = receive(last, seen, WALL);
  assert.ok(compareHlc(after, seen) > 0 && compareHlc(after, last) > 0);
  assert.ok(compareHlc(tick(after, WALL), seen) > 0);         // a later local line orders after it
});

test('a stamp 10 days ahead is applied, not adopted: the clock stops at wall time + one day', () => {
  const last = tick(undefined, WALL);
  const seen: Hlc = { t: WALL + 10 * DAY, c: 0 };
  const after = receive(last, seen, WALL);
  assert.ok(after.t <= WALL + DRIFT_MS);
  assert.ok(compareHlc(after, last) > 0);
  const next = tick(after, WALL);
  assert.ok(next.t < seen.t, 'a later local line stays below the far-ahead stamp');
  assert.ok(compareHlc(next, after) > 0);
  assert.equal(DRIFT_MS, DAY);
});

test('a stamp from a device with no clock state yet, and one exactly one day ahead', () => {
  assert.ok(compareHlc(receive(undefined, { t: WALL - 5, c: 7 }, WALL), { t: WALL, c: 0 }) >= 0);
  const edge = receive(undefined, { t: WALL + DRIFT_MS, c: 2 }, WALL);
  assert.deepEqual(edge, { t: WALL + DRIFT_MS, c: 3 });       // within the guard: adopted
});

test('order is t, then c, then the device id as text', () => {
  const a: Hlc = { t: 10, c: 0 }, b: Hlc = { t: 10, c: 1 }, c: Hlc = { t: 11, c: 0 };
  assert.ok(compareAt(a, 'dev-b', b, 'dev-a') < 0);
  assert.ok(compareAt(c, 'dev-a', b, 'dev-z') > 0);
  assert.ok(compareAt(a, 'dev-a', a, 'dev-b') < 0);           // a tie goes to the device id
  assert.ok(compareAt(a, 'dev-b', a, 'dev-a') > 0);
  assert.equal(compareAt(a, 'dev-a', { t: 10, c: 0 }, 'dev-a'), 0);
});

test('property: any run of ticks and receives never goes backwards, and each step moves forward', () => {
  const step = fc.oneof(
    fc.record({ kind: fc.constant('tick' as const), wall: fc.integer({ min: 0, max: 400 * DAY }) }),
    fc.record({
      kind: fc.constant('receive' as const), wall: fc.integer({ min: 0, max: 400 * DAY }),
      seenT: fc.integer({ min: 0, max: 800 * DAY }), seenC: fc.integer({ min: 0, max: 50 }),
    }),
  );
  fc.assert(fc.property(fc.array(step, { minLength: 1, maxLength: 40 }), steps => {
    let last: Hlc | undefined;
    for (const s of steps) {
      const next = s.kind === 'tick' ? tick(last, s.wall) : receive(last, { t: s.seenT, c: s.seenC }, s.wall);
      if (last) assert.ok(compareHlc(next, last) > 0, `${JSON.stringify(last)} -> ${JSON.stringify(next)}`);
      assert.ok(Number.isSafeInteger(next.t) && Number.isSafeInteger(next.c) && next.c >= 0);
      // the guard: a receive never takes the clock past wall + one day, unless it was there already
      if (s.kind === 'receive') assert.ok(next.t <= Math.max(s.wall + DRIFT_MS, last?.t ?? -Infinity));
      last = next;
    }
  }));
});
