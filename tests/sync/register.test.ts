import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { DRIFT_MS, compareAt, type BaseRef, type Hlc } from '../../src/sync/merge/hlc.ts';
import { EMPTY, add, baseFor, newestHead, type Register, type Version } from '../../src/sync/merge/register.ts';

// A field's register (design §5.3, R2-10): the set of versions written to it. Its heads are the versions no
// other version names as its `base`; which one shows is decided among the heads only. So an edit that saw a
// value always replaces it, even when that value came from a device whose clock is a year ahead, and the
// result never depends on the order the versions arrived in.

const WALL = Date.UTC(2026, 0, 5, 9);
const DAY = 86_400_000;
const YEAR = 365 * DAY;

function version(line: string, device: string, at: Hlc, base: readonly BaseRef[], value: string): Version<string> {
  return { at, device, line, base, value };
}

const refOf = (v: Version<unknown>): BaseRef => [v.at.t, v.at.c, v.device];

function fold<V>(versions: readonly Version<V>[]): Register<V> {
  return versions.reduce<Register<V>>((reg, v) => add(reg, v), EMPTY);
}

const lines = (reg: Register<unknown>): string[] => reg.heads.map(h => h.line);

test('the empty register has no heads, nothing covered and no base to name', () => {
  assert.deepEqual(EMPTY.heads, []);
  assert.deepEqual(EMPTY.covered, []);
  assert.equal(newestHead(EMPTY), undefined);
  assert.deepEqual(baseFor(EMPTY), []);
});

test('a first version is the head, and a local edit names it as its base', () => {
  const a = version('line-a', 'dev-a', { t: WALL, c: 0 }, [], 'Walk');
  const reg = add(EMPTY, a);
  assert.deepEqual(lines(reg), ['line-a']);
  assert.equal(newestHead(reg), a);
  assert.deepEqual(baseFor(reg), [[WALL, 0, 'dev-a']]);
});

test('RF1: an edit naming the shown head replaces it, even when that head is 365 days ahead', () => {
  // dev-ahead's clock is a year fast; dev-b saw its value, and its own clock stays capped at wall + one day
  const ahead = version('line-ahead', 'dev-ahead', { t: WALL + YEAR, c: 0 }, [], 'Walk');
  const seenOn = add(EMPTY, ahead);
  const edit = version('line-edit', 'dev-b', { t: WALL + DRIFT_MS, c: 1 }, baseFor(seenOn), 'Read');
  assert.ok(compareAt(edit.at, edit.device, ahead.at, ahead.device) < 0, 'the edit has the lower stamp');
  for (const order of [[ahead, edit], [edit, ahead]]) {
    const reg = fold(order);
    assert.deepEqual(lines(reg), ['line-edit']);
    assert.equal(newestHead(reg)?.value, 'Read');
    assert.deepEqual(baseFor(reg), [[WALL + DRIFT_MS, 1, 'dev-b']]);
  }
});

test('two edits naming the same base are both heads; the higher (at, device) is the newest', () => {
  const a = version('line-a', 'dev-a', { t: WALL, c: 0 }, [], 'Walk');
  const b = version('line-b', 'dev-b', { t: WALL + 60_000, c: 0 }, [refOf(a)], 'Read');
  const c = version('line-c', 'dev-c', { t: WALL + 30_000, c: 0 }, [refOf(a)], 'Stretch');
  for (const order of [[a, b, c], [c, b, a], [b, a, c], [c, a, b]]) {
    const reg = fold(order);
    assert.deepEqual(lines(reg).sort(), ['line-b', 'line-c']);
    assert.equal(newestHead(reg), b);
  }
  // equal stamps: the device id decides
  const d = version('line-d', 'dev-d', { t: WALL + 60_000, c: 0 }, [refOf(a)], 'Swim');
  assert.equal(newestHead(fold([a, d, b]))?.line, 'line-d');
  assert.equal(newestHead(fold([d, b, a]))?.line, 'line-d');
});

test('an edit that saw two concurrent heads replaces both, even when its stamp is below both (one device ahead)', () => {
  // two devices with fast clocks both edit one value; a third device sees both and edits, its stamp capped at
  // wall + one day: its edit names both heads, so neither can come back over it
  const a = version('line-a', 'dev-a', { t: WALL, c: 0 }, [], 'Walk');
  const x = version('line-x', 'dev-ahead', { t: WALL + YEAR, c: 0 }, [refOf(a)], 'Read');
  const y = version('line-y', 'dev-b', { t: WALL + 200 * DAY, c: 0 }, [refOf(a)], 'Stretch');
  const seen = fold([a, x, y]);
  assert.deepEqual(baseFor(seen), [refOf(y), refOf(x)], 'every head, in head order');
  const edit = version('line-edit', 'dev-c', { t: WALL + DRIFT_MS, c: 0 }, baseFor(seen), 'Swim');
  for (const order of permutations([a, x, y, edit])) {
    const reg = fold(order);
    assert.deepEqual(lines(reg), ['line-edit'], order.map(v => v.line).join(','));
    assert.equal(newestHead(reg)?.value, 'Swim');
  }
});

test('adding the same version twice changes nothing', () => {
  const a = version('line-a', 'dev-a', { t: WALL, c: 0 }, [], 'Walk');
  const b = version('line-b', 'dev-b', { t: WALL + 1, c: 0 }, [refOf(a)], 'Read');
  const once = fold([a, b]);
  assert.equal(add(once, b), once, 'a head already held: the very same register');
  assert.deepEqual(add(once, a), once, 'a superseded version again: still not a head');
  assert.deepEqual(fold([a, a, b, b, a]), once);
});

test('a version arriving after its successor is never taken for a head', () => {
  const a = version('line-a', 'dev-a', { t: WALL, c: 0 }, [], 'Walk');
  const b = version('line-b', 'dev-b', { t: WALL + 1, c: 0 }, [refOf(a)], 'Read');
  const c = version('line-c', 'dev-a', { t: WALL + 2, c: 0 }, [refOf(b)], 'Stretch');
  for (const order of [[c, a, b], [c, b, a], [b, c, a], [a, c, b]]) {
    const reg = fold(order);
    assert.deepEqual(lines(reg), ['line-c'], order.map(v => v.line).join(','));
    assert.deepEqual(reg.covered, [refOf(a), refOf(b)]);
  }
});

test('a base naming a version never received still covers it if it arrives later', () => {
  const lost = version('line-lost', 'dev-a', { t: WALL, c: 0 }, [], 'Walk');
  const edit = version('line-edit', 'dev-b', { t: WALL + 5, c: 0 }, [refOf(lost)], 'Read');
  const reg = add(EMPTY, edit);
  assert.deepEqual(lines(reg), ['line-edit']);
  assert.deepEqual(add(reg, lost), reg);
});

// ---- property: every arrival order gives the same register ----

const DEVICES = ['dev-a', 'dev-b', 'dev-c', 'dev-ahead'] as const;

/**
 * Random version sets: each version is a create or names an earlier version (or, now and then, one never
 * sent). No two share (at, device): a device's clock never gives one reading twice.
 */
const versionSet = fc.integer({ min: 3, max: 5 }).chain(n => fc.tuple(
  fc.uniqueArray(fc.record({
    device: fc.constantFrom(...DEVICES),
    t: fc.integer({ min: 0, max: 10 * DAY }),
    c: fc.integer({ min: 0, max: 3 }),
    base: fc.integer({ min: -2, max: n - 1 }),       // -1: a create; -2: a version never received; else an index
    also: fc.integer({ min: -1, max: n - 1 }),       // a second version it saw, when an earlier index
  }), { minLength: n, maxLength: n, selector: s => `${s.device}/${s.t}/${s.c}` }),
).map(([specs]) => {
  const out: Version<string>[] = [];
  specs.forEach((s, i) => {
    const t = WALL + s.t + (s.device === 'dev-ahead' ? YEAR : 0);
    const base: BaseRef[] = s.base === -1 ? []
      : s.base === -2 || s.base >= i ? [[WALL - DAY, i, 'dev-gone']]
        : [refOf(out[s.base]!), ...(s.also >= 0 && s.also < i && s.also !== s.base ? [refOf(out[s.also]!)] : [])];
    out.push(version(`line-${i}`, s.device, { t, c: s.c }, base, `value-${i}`));
  });
  return out;
}));

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [items.slice()];
  return items.flatMap((item, i) =>
    permutations([...items.slice(0, i), ...items.slice(i + 1)]).map(rest => [item, ...rest]));
}

const sameRef = (a: BaseRef, b: BaseRef): boolean => a[0] === b[0] && a[1] === b[1] && a[2] === b[2];

test('property: heads, newest head and base are the same for every arrival order (one device a year ahead)', () => {
  fc.assert(fc.property(versionSet, versions => {
    const first = fold(versions);
    // heads are exactly the versions no version names as its base
    const named = versions.flatMap(v => v.base);
    const expected = versions.filter(v => !named.some(b => sameRef(b, refOf(v)))).map(v => v.line).sort();
    assert.deepEqual(lines(first).slice().sort(), expected);
    for (const order of permutations(versions)) {
      const reg = fold(order);
      assert.deepEqual(reg, first, order.map(v => v.line).join(','));
      assert.equal(newestHead(reg), newestHead(first));
      assert.deepEqual(baseFor(reg), baseFor(first));
    }
  }), { numRuns: 200 });
});

test('property: repeats in the arrival change nothing', () => {
  const withRepeats = versionSet.chain(vs => fc.tuple(
    fc.constant(vs),
    fc.array(fc.integer({ min: 0, max: vs.length - 1 }), { maxLength: 8 }),
    fc.integer({ min: 0, max: 1000 }),
  ));
  fc.assert(fc.property(withRepeats, ([versions, repeats, seed]) => {
    const once = fold(versions);
    const arrival = [...versions, ...repeats.map(i => versions[i]!)];
    // a fixed shuffle from the seed, so the repeats land anywhere
    const shuffled = arrival.map((v, i) => ({ v, k: (i * 7919 + seed * 104_729) % 1_000_003 }))
      .sort((x, y) => x.k - y.k).map(x => x.v);
    assert.deepEqual(fold(shuffled), once);
  }), { numRuns: 200 });
});

test('the newest head is the highest (at, device) among the heads, and a local edit names every head', () => {
  fc.assert(fc.property(versionSet, versions => {
    const reg = fold(versions);
    const top = newestHead(reg);
    assert.ok(top !== undefined, 'a non-empty set always has a head');
    for (const h of reg.heads) assert.ok(compareAt(h.at, h.device, top.at, top.device) <= 0);
    assert.deepEqual(baseFor(reg), reg.heads.map(refOf));
  }), { numRuns: 100 });
});
