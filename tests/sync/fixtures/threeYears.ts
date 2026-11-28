// A synthetic three-year record, made by the real write operations day by day from a seed (design §5.1). Every
// kind of change the app makes is driven: habits made, edited, reordered, retired, brought back and moved between
// tiers; logs, clears and re-logs; plans and rest days in advance, and their take-backs; days closed and reopened,
// with their words; pages and Not yet items written, edited, trashed, brought back and wiped by the trash; reminders
// edited, made private and public, and deleted; reviews; settings; usage events; and the lock and unlock in between,
// which runs the baseline and the trash sweep. All data is invented: names are generic, words are `CANARY-TEST n`.
//
// With `preLogDays`, the record starts as one from before the change log (0.1.0, schema v1): its first days are
// written by the same operations, then every line and register is taken away, as a record upgraded from before the
// log has none, and the next unlock writes the baseline. What was deleted in those days stays a tombstone with no
// line: the first of design §5.1's exceptions.
import { openRecord, type RecordCore } from '../../../src/record/core.ts';
import { openDb, type RecordDb } from '../../../src/record/db.ts';
import type { RowCipher } from '../../../src/vault/cipher.ts';
import type { LocalDate, PlannedReason, TriValue, Weekday } from '../../../src/rules/types.ts';
import { addDays, weekdayOf } from '../../../src/rules/dates.ts';
import { isAsked, isRetired } from '../../../src/rules/state.ts';
import { LOG_BASELINE } from '../../../src/record/changes.ts';
import { openSession } from '../../../src/record/ops/session.ts';
import { createHabit, editHabit, retireHabit, returnHabit, settleHabit, swapFocus, type NewHabit } from '../../../src/record/ops/habits.ts';
import { clearObservation, logObservation, planDay } from '../../../src/record/ops/observations.ts';
import { closeDay, reopenDay, saveDayWords } from '../../../src/record/ops/days.ts';
import { restoreEntry, restoreNotYet, saveEntry, saveNotYet, trashEntry, trashNotYet } from '../../../src/record/ops/words.ts';
import { deleteCue, saveCue } from '../../../src/record/ops/cues.ts';
import { saveReview } from '../../../src/record/ops/reviews.ts';
import { setSetting } from '../../../src/record/ops/settings.ts';
import { writeUsage } from '../../../src/record/ops/usage.ts';
import { judgedNow } from '../../../src/record/ops/common.ts';
import type { HabitRecord } from '../../../src/record/model.ts';
import { firstRun } from '../../../src/record/ops/firstRun.ts';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { SETTINGS, VAULT, WRAPPERS, testClock } from '../../record/fixtures.ts';
import { soon, stubCipher } from '../../record/stubCipher.ts';
import { stubBackup } from '../../record/stubBackup.ts';
import { guarded, guardedBackup } from '../../record/txGuard.ts';

/**
 * The stand-in cipher for a long run: it answers on the next turn of the event loop, as the usual one does, but
 * without a timer, whose minimum delay (up to ~16 ms on Windows) would make thousands of writes take many minutes.
 */
export const quickCipher = (): RowCipher => guarded(stubCipher(undefined, soon));

/**
 * A fresh in-memory database for a long run. fake-indexeddb keeps every transaction it ever ran and looks through
 * all of them each time it starts one, so thousands of writes slow down without end; this one forgets each
 * transaction once it has finished, which nothing in fake-indexeddb reads again (each use skips finished ones or
 * counts them as done). And when a row is overwritten, fake-indexeddb finds its old index entries by walking every
 * entry of every index, so each overwrite costs more as the tables grow; here each index also keeps its entries by
 * row key (`indexedByRow`), so they are found directly. Storage behaves exactly as before; only the test database's
 * own bookkeeping is kept short.
 */
export async function longRunDb(name = 'daily-commit-long-run'): Promise<RecordDb> {
  const db = openDb({ name, indexedDB: new IDBFactory(), IDBKeyRange });
  await db.open();
  const raw = (db.backendDB() as unknown as { _rawDatabase: RawDatabase })._rawDatabase;
  const list = raw.transactions;
  const push = list.push.bind(list);
  list.push = (...added) => {
    for (let i = list.length - 1; i >= 0; i--) if (list[i]!._state === 'finished') list.splice(i, 1);
    return push(...added);
  };
  for (const store of raw.rawObjectStores.values()) for (const index of store.rawIndexes.values()) indexedByRow(index.records);
  return db;
}

/** fake-indexeddb's insides that `longRunDb` reaches: an index entry's `key` is the index key, its `value` the row key. */
interface IndexEntry { readonly key: unknown; readonly value: unknown }
interface IndexStore {
  readonly records: { delete(entry: IndexEntry): void };
  put(entry: IndexEntry, noOverwrite?: boolean): IndexEntry | undefined;
  delete(key: unknown): IndexEntry[];
  deleteByValue(key: unknown): IndexEntry[];
  clear(): IndexEntry[];
}
interface RawDatabase {
  readonly transactions: { _state: string }[];
  readonly rawObjectStores: Map<string, { readonly rawIndexes: Map<string, { readonly records: IndexStore }> }>;
}

/**
 * Keeps one index's entries by row key, alongside its own tree, through every way an entry comes or goes (put, an
 * overwrite, delete by index key, clear), so removing a row's entries looks them up instead of walking the index.
 * Row keys here are strings, numbers and arrays of them, so their JSON tells them apart exactly as the database's
 * key order does.
 */
function indexedByRow(store: IndexStore): void {
  const byRow = new Map<string, Set<IndexEntry>>();
  const rowOf = (entry: IndexEntry) => JSON.stringify(entry.value);
  const forget = (entry: IndexEntry) => {
    const set = byRow.get(rowOf(entry));
    set?.delete(entry);
    if (set?.size === 0) byRow.delete(rowOf(entry));
  };
  const put = store.put.bind(store), del = store.delete.bind(store), clear = store.clear.bind(store);
  store.put = (entry, noOverwrite) => {
    const replaced = put(entry, noOverwrite);
    if (replaced) forget(replaced);
    const set = byRow.get(rowOf(entry)) ?? new Set<IndexEntry>();
    set.add(entry);
    byRow.set(rowOf(entry), set);
    return replaced;
  };
  store.delete = key => {
    const gone = del(key);
    for (const entry of gone) forget(entry);
    return gone;
  };
  store.clear = () => {
    byRow.clear();
    return clear();
  };
  store.deleteByValue = key => {
    const gone = [...(byRow.get(JSON.stringify(key)) ?? [])];
    for (const entry of gone) store.records.delete(entry);
    byRow.delete(JSON.stringify(key));
    return gone;
  };
}

/** A device: its storage, its record, and a clock the generator moves by hand. */
export interface Device {
  readonly db: RecordDb;
  readonly core: RecordCore;
  readonly clock: ReturnType<typeof testClock>;
}

/** A record through first run and open. */
async function newDevice(iso: string): Promise<Device> {
  const db = await longRunDb();
  const clock = testClock(iso);
  const core = openRecord({ db, now: clock.now });
  const result = await firstRun(core, { cipher: quickCipher(), backup: guardedBackup(stubBackup()), vault: VAULT, wrappers: WRAPPERS, settings: SETTINGS });
  if (result.kind !== 'Saved') throw new Error(`first run: ${result.kind}`);
  return { db, clock, core };
}

/**
 * The app locked, then opened again through its unlock (migrations, baseline, trash sweep). `beforeLog`: every line
 * and register is taken away first, as in a record from before the change log (schema v1 had neither), so the
 * unlock writes the baseline.
 */
async function startAgain(device: Device, beforeLog = false): Promise<void> {
  await device.core.lock();
  if (beforeLog) {
    await device.db.changes.clear();
    await device.db.registers.clear();
    await device.db.device.put({ key: LOG_BASELINE, value: '' });
  }
  await openSession(device.core, quickCipher(), guardedBackup(stubBackup()));
}

/** A small seeded generator (mulberry32): the same seed always makes the same record. */
export function seeded(seed: number) {
  let a = seed >>> 0;
  const next = (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    chance: (p: number): boolean => next() < p,
    int: (lo: number, hi: number): number => lo + Math.floor(next() * (hi - lo + 1)),
    pick: <T>(xs: readonly T[]): T | undefined => (xs.length === 0 ? undefined : xs[Math.floor(next() * xs.length)]),
  };
}

export interface ThreeYearsOptions {
  readonly days?: number;
  /** days written before the change log existed; 0 = a record made with the log from its first day */
  readonly preLogDays?: number;
  /** how often the app is locked and opened again, in days */
  readonly unlockEvery?: number;
}

/** What the generator did: saves by kind, and refusals (a refusal is the app saying no, which is fine). */
export interface Tally {
  readonly saved: Record<string, number>;
  refused: number;
}

export interface ThreeYears {
  readonly device: Device;
  readonly tally: Tally;
}

const START = '2026-01-05';            // a Monday, the fixture's Day 1 (tests/record/fixtures.ts)
const ALL_DAYS: readonly Weekday[] = [0, 1, 2, 3, 4, 5, 6];
const REASONS: readonly PlannedReason[] = ['meeting', 'travelling', 'unwell', 'chose', 'rest'];
const TRI: readonly TriValue[] = ['did', 'did', 'did', 'partly', 'not'];

/** Writes a seed's three-year record on a new device and returns it, open. */
export async function threeYears(seed: number, opts: ThreeYearsOptions = {}): Promise<ThreeYears> {
  const days = opts.days ?? 3 * 365;
  const preLogDays = opts.preLogDays ?? 0;
  const rnd = seeded(seed);
  const device = await newDevice(`${START}T07:00:00Z`);
  const { clock, core } = device;
  const tally: Tally = { saved: {}, refused: 0 };
  let n = 0;
  const words = () => `CANARY-TEST ${++n}`;

  /** Runs one save; a refusal is counted, anything else unexpected stops the test. */
  const run = async (what: string, pending: Promise<{ readonly kind: string }>): Promise<boolean> => {
    const r = await pending;
    if (r.kind === 'Saved') { tally.saved[what] = (tally.saved[what] ?? 0) + 1; return true; }
    if (r.kind === 'Invalid' || r.kind === 'Sealed') { tally.refused++; return false; }
    throw new Error(`${what}: ${r.kind}`);
  };
  const s = () => core.session!;
  const at = (date: LocalDate, hhmm: string) => clock.set(`${date}T${hhmm}:00Z`);
  const today = () => judgedNow(core, s(), undefined).today;
  const live = (h: HabitRecord) => !isRetired(h);
  const habits = () => [...s().model.habits.values()];

  // the habits it starts with, one of each kind, each with a reminder
  let habitNo = 0;
  const newHabit = (kind: NewHabit['kind'], tier: NewHabit['tier']): NewHabit => {
    const id = `h-${++habitNo}`;
    const target = kind === 'time' ? { band: 420, part: 450 } : kind === 'min' ? { bar: 20, aim: 30 } : kind === 'count' ? { bar: 3 } : {};
    return {
      id, name: `Habit ${habitNo}`, kind, tier, target,
      days: rnd.chance(0.7) ? ALL_DAYS : ALL_DAYS.filter(() => rnd.chance(0.6)).concat([0]).filter((d, i, xs) => xs.indexOf(d) === i),
      asked: kind === 'time' || kind === 'mood' ? 'morning' : 'evening',
      ...(rnd.chance(0.8) && { cues: [{ id: `c-${habitNo}`, text: words(), times: { at: [rnd.int(360, 1200)] }, private: rnd.chance(0.3) }] }),
    };
  };
  for (const [kind, tier] of [['time', 'focus'], ['tri', 'focus'], ['min', 'focus'], ['count', 'log'], ['mood', 'log']] as const) {
    await run('habit', createHabit(core, newHabit(kind, tier)));
  }

  const valueFor = (h: HabitRecord): number | TriValue => {
    switch (h.kind) {
      case 'time': return rnd.int(380, 500);
      case 'min': return rnd.int(0, 60);
      case 'count': return rnd.int(0, 6);
      case 'mood': return rnd.int(1, 5);
      case 'tri': return rnd.pick(TRI)!;
    }
  };

  let entryNo = 0, notYetNo = 0, checkinNo = 0;
  const trashed = { entries: [] as string[], notyet: [] as string[] };

  const unlockEvery = opts.unlockEvery ?? 90;
  for (let i = 0; i < days; i++) {
    const date = addDays(START, i);
    // the app is locked and started again now and then: the baseline and the trash sweep run at its unlock
    if ((preLogDays > 0 && i === preLogDays) || (i > 0 && i % unlockEvery === 0)) {
      at(date, '06:00');
      await startAgain(device, i === preLogDays);
    }

    // ── morning ──
    at(date, '08:30');
    if (rnd.chance(0.3)) await run('intent', saveDayWords(core, { date, intent: words() }));
    for (const h of habits()) {
      if (h.schedule.at(-1)?.asked === 'morning' && isAsked(h, date) && rnd.chance(0.8)) await run('log', logObservation(core, { habitId: h.id, date, value: valueFor(h) }));
    }
    if (rnd.chance(0.05)) await run('usage', writeUsage(core, [{ type: 'opened' }]).then(ok => ({ kind: ok ? 'Saved' : 'Invalid' })));

    // ── during the day: habits, reminders, settings, words ──
    at(date, '13:00');
    if (rnd.chance(0.004) && habits().filter(live).length < 9) {
      await run('habit', createHabit(core, newHabit(rnd.pick(['tri', 'count', 'min'] as const)!, 'log')));
    }
    if (rnd.chance(0.012)) {
      const h = rnd.pick(habits().filter(live));
      if (h) {
        const which = rnd.int(0, 3);
        await run('edit habit', editHabit(core, which === 0 ? { id: h.id, name: `Habit ${h.id} ${words()}` }
          : which === 1 ? { id: h.id, days: ALL_DAYS.filter(() => rnd.chance(0.7)).concat([2]).filter((d, k, xs) => xs.indexOf(d) === k) }
            : which === 2 ? { id: h.id, sub: words() }
              : { id: h.id, target: h.kind === 'min' ? { bar: rnd.int(10, 40) } : h.kind === 'count' ? { bar: rnd.int(1, 5) } : h.target }));
      }
    }
    if (rnd.chance(0.02)) {
      // a reorder: two habits swap places
      const [x, y] = [rnd.pick(habits()), rnd.pick(habits())];
      if (x && y && x.id !== y.id) {
        await run('reorder', editHabit(core, { id: x.id, order: y.order }));
        await run('reorder', editHabit(core, { id: y.id, order: x.order }));
      }
    }
    if (rnd.chance(0.003)) { const h = rnd.pick(habits().filter(live)); if (h) await run('retire', retireHabit(core, { id: h.id })); }
    if (rnd.chance(0.004)) { const h = rnd.pick(habits().filter(x => !live(x))); if (h) await run('return', returnHabit(core, { id: h.id })); }
    if (rnd.chance(0.004)) {
      const into = rnd.pick(habits().filter(live)), out = rnd.pick(habits().filter(live));
      if (into && out && into.id !== out.id) await run('swap', swapFocus(core, { into: into.id, out: out.id }));
    }
    if (rnd.chance(0.001)) { const h = rnd.pick(habits().filter(live)); if (h) await run('settle', settleHabit(core, { id: h.id })); }
    if (rnd.chance(0.025)) {
      const c = rnd.pick([...s().model.cues.values()]);
      if (c) {
        const flip = rnd.chance(0.5);
        await run(flip ? 'cue private' : 'cue edit', saveCue(core, {
          id: c.id, habitId: c.habitId, kind: c.kind, times: flip ? c.times : { at: [rnd.int(360, 1200)] },
          text: flip ? c.text : words(), enabled: rnd.chance(0.9), private: flip ? !c.private : c.private,
        }));
      }
    }
    if (rnd.chance(0.006)) { const c = rnd.pick([...s().model.cues.values()]); if (c) await run('cue delete', deleteCue(core, { id: c.id })); }
    if (rnd.chance(0.006)) {
      await run('checkin', saveCue(core, {
        id: `k-${++checkinNo}`, habitId: null, kind: 'checkin', text: words(), times: { at: [rnd.int(600, 1100)] }, enabled: true, private: rnd.chance(0.5),
      }));
    }
    if (rnd.chance(0.006)) {
      const which = rnd.int(0, 2);
      await run('setting', which === 0 ? setSetting(core, 'wakePlan', rnd.int(330, 450))
        : which === 1 ? setSetting(core, 'lightsOutPlan', rnd.int(1290, 1410)) : setSetting(core, 'cuesOn', !s().model.settings.cuesOn));
    }
    if (rnd.chance(0.25)) await run('page', saveEntry(core, { id: `e-${++entryNo}`, body: words() }));
    if (rnd.chance(0.08)) { const e = rnd.pick([...s().model.entries.values()].filter(x => x.trashedAt === undefined)); if (e) await run('page edit', saveEntry(core, { id: e.id, body: words() })); }
    if (rnd.chance(0.04)) {
      const e = rnd.pick([...s().model.entries.values()].filter(x => x.trashedAt === undefined));
      if (e && await run('page trash', trashEntry(core, { id: e.id }))) trashed.entries.push(e.id);
    }
    if (rnd.chance(0.01)) {
      const id = rnd.pick(trashed.entries.filter(x => s().model.entries.get(x)?.trashedAt !== undefined));
      if (id) await run('page back', restoreEntry(core, { id }));
    }
    if (rnd.chance(0.03)) await run('not yet', saveNotYet(core, { id: `n-${++notYetNo}`, text: words(), ...(rnd.chance(0.5) && { why: words() }) }));
    if (rnd.chance(0.015)) {
      const x = rnd.pick([...s().model.notyet.values()].filter(v => v.trashedAt === undefined));
      if (x && await run('not yet trash', trashNotYet(core, { id: x.id }))) trashed.notyet.push(x.id);
    }
    if (rnd.chance(0.005)) {
      const id = rnd.pick(trashed.notyet.filter(x => s().model.notyet.get(x)?.trashedAt !== undefined));
      if (id) await run('not yet back', restoreNotYet(core, { id }));
    }

    // ── plans and rest days in advance, and their take-backs ──
    if (rnd.chance(0.07)) {
      const ahead = addDays(date, rnd.int(1, 12));
      const asked = habits().filter(h => isAsked(h, ahead));
      const chosen = asked.filter(() => rnd.chance(0.4)).slice(0, 2);
      if (chosen.length > 0) await run('plan', planDay(core, { date: ahead, plans: chosen.map(h => ({ habitId: h.id, reason: rnd.pick(REASONS)! })) }));
    }
    if (rnd.chance(0.035)) await run('rest day', planDay(core, { date: addDays(date, rnd.int(1, 20)), restDay: true }));
    if (rnd.chance(0.03)) {
      const t = today();
      const plan = rnd.pick([...s().model.observations.values()].filter(o => o.planned !== undefined && o.value === undefined && o.date > t));
      if (plan) await run('unplan', planDay(core, { date: plan.date, unplan: [plan.habitId] }));
    }
    if (rnd.chance(0.02)) {
      const t = today();
      const rest = rnd.pick([...s().model.days.values()].filter(d => d.restDay && d.date > t));
      if (rest) await run('rest back', planDay(core, { date: rest.date, restDay: false }));
    }
    // a plan made the same day (not in advance)
    if (rnd.chance(0.03)) {
      const h = rnd.pick(habits().filter(x => isAsked(x, date) && s().model.observations.get(`${x.id}|${date}`) === undefined));
      if (h) await run('plan today', planDay(core, { date, plans: [{ habitId: h.id, reason: rnd.pick(REASONS)! }] }));
    }

    // ── evening ──
    at(date, '21:00');
    for (const h of habits()) {
      if (h.schedule.at(-1)?.asked !== 'morning' && isAsked(h, date) && rnd.chance(0.75)) await run('log', logObservation(core, { habitId: h.id, date, value: valueFor(h) }));
    }
    if (rnd.chance(0.04)) {
      // a log taken back, sometimes logged again
      const o = rnd.pick([...s().model.observations.values()].filter(x => x.date === date && x.value !== undefined));
      if (o && await run('clear', clearObservation(core, { habitId: o.habitId, date })) && rnd.chance(0.5)) {
        const h = s().model.habits.get(o.habitId);
        if (h) await run('log', logObservation(core, { habitId: h.id, date, value: valueFor(h) }));
      }
    }
    if (rnd.chance(0.03)) {
      // yesterday, backfilled
      const y = addDays(date, -1);
      const h = rnd.pick(habits().filter(x => isAsked(x, y) && s().model.observations.get(`${x.id}|${y}`)?.value === undefined));
      if (h) await run('backfill', logObservation(core, { habitId: h.id, date: y, value: valueFor(h) }));
    }
    if (rnd.chance(0.3)) await run('remark', saveDayWords(core, { date, remark: words(), ...(rnd.chance(0.1) && { badNightNote: words() }) }));
    if (rnd.chance(0.65)) {
      at(date, '22:30');
      await run('close', closeDay(core, { date, lightsOut: rnd.int(1300, 1500) }));
      if (rnd.chance(0.06)) {
        at(date, '23:10');
        await run('reopen', reopenDay(core, { date }));
        if (rnd.chance(0.7)) await run('close', closeDay(core, { date }));
      }
    }
    // reviews: the week just ended on a Sunday night, the month just ended on its last night
    if (weekdayOf(date) === 6 && rnd.chance(0.6)) {
      const monday = addDays(date, -6);
      await run('review', saveReview(core, { period: 'week', start: monday, answers: { went: words() } }));
      if (rnd.chance(0.5)) await run('review', saveReview(core, { period: 'week', start: monday, answers: { next: words() }, close: true }));
    }
    if (addDays(date, 1).endsWith('-01') && rnd.chance(0.5)) {
      await run('review', saveReview(core, { period: 'month', start: `${date.slice(0, 7)}-01`, answers: { month: words() }, close: rnd.chance(0.5) }));
    }
  }
  return { device, tally };
}
