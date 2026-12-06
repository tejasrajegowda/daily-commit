// Writing sessions (src/rules/sessions.ts): when a sitting at the page starts and ends, and how many
// words it added, from times and counts only. All data here is invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fc from 'fast-check';
import { sessionMachine, daysOf, wordsWritten, minutesAtPage, SESSION_RULES, type Session, type SessionMachine } from '../../src/rules/sessions.ts';

const RUNS = { numRuns: 300 };
const T0 = Date.UTC(2026, 0, 5, 20, 0);          // 20:00 in London in January
const S = 1000, MIN = 60 * S;
const fresh = () => sessionMachine(SESSION_RULES);

test('the rules are three minutes of quiet and ten seconds', () => {
  assert.deepEqual(SESSION_RULES, { idleMs: 180_000, minMs: 10_000 });
});

test('a session ends at the last key before three minutes of none, not when the quiet is noticed', () => {
  const m = fresh();
  m.opened(100);
  assert.equal(m.key(T0, 101), undefined);
  assert.equal(m.key(T0 + 40 * S, 108), undefined);
  assert.equal(m.tick(T0 + 40 * S + 179 * S), undefined);
  const s = m.tick(T0 + 40 * S + 6 * 60 * MIN);               // the page left open overnight
  assert.deepEqual(s, { from: T0, to: T0 + 40 * S, wordsFrom: 100, wordsTo: 108 });
  assert.equal(m.tick(T0 + 7 * 60 * MIN), undefined);         // emitted once
});

test('a key after three minutes of quiet ends the last session and starts the next', () => {
  const m = fresh();
  m.opened(10);
  m.key(T0, 11);
  m.key(T0 + 20 * S, 15);
  const s = m.key(T0 + 20 * S + 3 * MIN, 16);
  assert.deepEqual(s, { from: T0, to: T0 + 20 * S, wordsFrom: 10, wordsTo: 15 });
  m.key(T0 + 20 * S + 3 * MIN + 30 * S, 20);
  assert.deepEqual(m.left(T0 + 20 * S + 4 * MIN, 20), { from: T0 + 20 * S + 3 * MIN, to: T0 + 20 * S + 4 * MIN, wordsFrom: 15, wordsTo: 20 });
});

test('leaving the entry ends the session at once, with the count it was left at', () => {
  const m = fresh();
  m.opened(0);
  m.key(T0, 1);
  m.key(T0 + 30 * S, 6);
  assert.deepEqual(m.left(T0 + 50 * S, 7), { from: T0, to: T0 + 50 * S, wordsFrom: 0, wordsTo: 7 });
  assert.equal(m.left(T0 + 60 * S, 7), undefined);
});

test('leaving after the quiet already ended it: the session still ends at its last key', () => {
  const m = fresh();
  m.opened(5);
  m.key(T0, 6);
  m.key(T0 + 15 * S, 9);
  assert.deepEqual(m.left(T0 + 15 * S + 10 * MIN, 9), { from: T0, to: T0 + 15 * S, wordsFrom: 5, wordsTo: 9 });
});

test('under ten seconds with no change in words emits nothing; a change in words does', () => {
  const m = fresh();
  m.opened(40);
  m.key(T0, 40);                                              // a key that moved the caret
  m.key(T0 + 5 * S, 40);
  assert.equal(m.left(T0 + 9 * S, 40), undefined);
  m.key(T0 + MIN, 41);
  assert.deepEqual(m.left(T0 + MIN + 2 * S, 41), { from: T0 + MIN, to: T0 + MIN + 2 * S, wordsFrom: 40, wordsTo: 41 });
  m.key(T0 + 2 * MIN, 41);
  assert.deepEqual(m.left(T0 + 2 * MIN + 10 * S, 41), { from: T0 + 2 * MIN, to: T0 + 2 * MIN + 10 * S, wordsFrom: 41, wordsTo: 41 });
});

test('opened with no count: the first key gives the count it starts from', () => {
  const m = fresh();
  m.key(T0, 3);
  assert.deepEqual(m.left(T0 + 20 * S, 9), { from: T0, to: T0 + 20 * S, wordsFrom: 3, wordsTo: 9 });
});

test('two entries opened one after the other give two sessions', () => {
  const m = fresh();
  m.opened(10);
  m.key(T0, 11);
  const a = m.left(T0 + 30 * S, 14);
  m.opened(200);
  m.key(T0 + 40 * S, 201);
  const b = m.left(T0 + 90 * S, 230);
  assert.deepEqual([a, b], [
    { from: T0, to: T0 + 30 * S, wordsFrom: 10, wordsTo: 14 },
    { from: T0 + 40 * S, to: T0 + 90 * S, wordsFrom: 200, wordsTo: 230 },
  ]);
});

test('a clock that steps back never makes a session end before it starts', () => {
  const m = fresh();
  m.opened(0);
  m.key(T0, 1);
  m.key(T0 - 5 * MIN, 2);
  assert.equal(m.tick(T0 - 2 * MIN), undefined);             // three minutes after the stepped-back key, but not after the last real one
  const s = m.left(T0 - 10 * MIN, 3);
  assert.deepEqual(s, { from: T0, to: T0, wordsFrom: 0, wordsTo: 3 });
});

test('a session that crosses 04:00 belongs to the day it started', () => {
  const s: Session = { from: Date.UTC(2026, 0, 6, 3, 50), to: Date.UTC(2026, 0, 6, 4, 20), wordsFrom: 0, wordsTo: 300 };
  assert.equal(daysOf(s, 240, 'Europe/London'), '2026-01-05');
  assert.equal(daysOf({ ...s, from: Date.UTC(2026, 0, 6, 4, 0) }, 240, 'Europe/London'), '2026-01-06');
  assert.equal(daysOf({ ...s, from: Date.UTC(2026, 0, 5, 20, 0) }, 240, 'Asia/Tokyo'), '2026-01-06');
});

test('deleting more than was written counts 0 words written, never fewer', () => {
  assert.equal(wordsWritten([{ from: T0, to: T0 + MIN, wordsFrom: 500, wordsTo: 100 }]), 0);
  assert.equal(wordsWritten([
    { from: T0, to: T0 + MIN, wordsFrom: 500, wordsTo: 100 },
    { from: T0 + 2 * MIN, to: T0 + 3 * MIN, wordsFrom: 100, wordsTo: 160 },
    { from: T0 + 4 * MIN, to: T0 + 5 * MIN, wordsFrom: 160, wordsTo: 170 },
  ]), 70);
  assert.equal(wordsWritten([]), 0);
});

test('minutes at the page add every session, rounded once at the end', () => {
  assert.equal(minutesAtPage([]), 0);
  assert.equal(minutesAtPage([{ from: T0, to: T0 + 40 * S, wordsFrom: 0, wordsTo: 1 }, { from: T0 + MIN, to: T0 + MIN + 50 * S, wordsFrom: 1, wordsTo: 2 }]), 2);
  assert.equal(minutesAtPage([{ from: T0, to: T0 + 25 * MIN, wordsFrom: 0, wordsTo: 1 }]), 25);
});

// ---------- the machine holds no text ----------

type NoString<F> = F extends (...args: infer A) => unknown ? (string extends A[number] ? false : A[number] extends string ? false : true) : false;
const inputsHaveNoText: [NoString<SessionMachine['key']>, NoString<SessionMachine['left']>, NoString<SessionMachine['tick']>, NoString<SessionMachine['opened']>] = [true, true, true, true];
type SessionKeys = keyof Session;
const keys: Record<SessionKeys, true> = { from: true, to: true, wordsFrom: true, wordsTo: true };

test('its inputs are times and counts only, and a session holds four numbers', () => {
  assert.deepEqual(inputsHaveNoText, [true, true, true, true]);
  assert.deepEqual(Object.keys(keys).sort(), ['from', 'to', 'wordsFrom', 'wordsTo']);
  const m = fresh();
  m.opened(1);
  m.key(T0, 2);
  const s = m.left(T0 + 20 * S, 3)!;
  assert.ok(Object.values(s).every(v => typeof v === 'number'));
});

// ---------- over any run of events ----------

test('over any run of keys, ticks and leaves: sessions in order, each within its keys, never overlapping, never too short and unchanged', () => {
  const ev = fc.oneof(
    fc.record({ t: fc.constant('key' as const), gap: fc.integer({ min: 0, max: 400 * S }), words: fc.integer({ min: 0, max: 50 }) }),
    fc.record({ t: fc.constant('tick' as const), gap: fc.integer({ min: 0, max: 400 * S }) }),
    fc.record({ t: fc.constant('left' as const), gap: fc.integer({ min: 0, max: 400 * S }), words: fc.integer({ min: 0, max: 50 }) }),
  );
  fc.assert(fc.property(fc.array(ev, { maxLength: 60 }), events => {
    const m = fresh();
    let now = T0;
    const keyTimes: number[] = [];
    const out: Session[] = [];
    for (const e of events) {
      now += e.gap;
      const s = e.t === 'key' ? (keyTimes.push(now), m.key(now, e.words)) : e.t === 'tick' ? m.tick(now) : m.left(now, e.words);
      if (s) out.push(s);
    }
    const last = m.left(now + 1, 0);
    if (last) out.push(last);
    for (const [i, s] of out.entries()) {
      assert.ok(s.from <= s.to);
      assert.ok(keyTimes.includes(s.from), 'a session starts at a key');
      assert.ok(s.to - s.from >= SESSION_RULES.minMs || s.wordsTo !== s.wordsFrom);
      if (i > 0) assert.ok(out[i - 1]!.to <= s.from);
      // no gap of three minutes or more between keys inside one session
      const inside = keyTimes.filter(k => k >= s.from && k <= s.to);
      for (let j = 1; j < inside.length; j++) assert.ok(inside[j]! - inside[j - 1]! < SESSION_RULES.idleMs);
    }
  }), RUNS);
});
