// Simulated devices of one vault (design §5, Task 1.12): each its own fake-indexeddb record, opened with its own
// keys and its own clock, writing through the real operations, and swapping change lines through `apply` as sync
// will: each device sends the lines it made, and another takes any part of them, in any order, as often as it
// comes (a retry, a re-upload), while devices go offline for days. One device may be words-off (it keeps no words
// and writes none), one may have its clock a year ahead (RF1), and one may run an older app (0.3.0 ask A7: rules
// without the reminders table, so it holds reminder lines as waiting and writes no reminder) until it is updated.
// All data is invented: names are generic, words are `CANARY-TEST n`.
import assert from 'node:assert/strict';
import { openRecord, type RecordCore } from '../../src/record/core.ts';
import { CipherError, type RowCipher } from '../../src/vault/cipher.ts';
import type { RecordDb } from '../../src/record/db.ts';
import type { ApplyOptions } from '../../src/record/apply.ts';
import { openLine } from '../../src/record/changes.ts';
import type { ChangeRow } from '../../src/record/rows.ts';
import type { HabitRecord, Model } from '../../src/record/model.ts';
import type { LocalDate, PlannedReason, TriValue, Weekday } from '../../src/rules/types.ts';
import { addDays, weekdayOf } from '../../src/rules/dates.ts';
import { isAsked, isRetired } from '../../src/rules/state.ts';
import { firstRun } from '../../src/record/ops/firstRun.ts';
import { openSession } from '../../src/record/ops/session.ts';
import { judgedNow } from '../../src/record/ops/common.ts';
import { createHabit, editHabit, retireHabit, returnHabit, swapFocus, type NewHabit } from '../../src/record/ops/habits.ts';
import { clearObservation, logObservation, planDay } from '../../src/record/ops/observations.ts';
import { closeDay, reopenDay, saveDayWords } from '../../src/record/ops/days.ts';
import { restoreEntry, restoreNotYet, saveEntry, saveNotYet, trashEntry, trashNotYet } from '../../src/record/ops/words.ts';
import { deleteCue, saveCue } from '../../src/record/ops/cues.ts';
import { saveReview } from '../../src/record/ops/reviews.ts';
import { setSetting } from '../../src/record/ops/settings.ts';
import { writeUsage } from '../../src/record/ops/usage.ts';
import { SETTINGS, VAULT, WRAPPERS } from '../record/fixtures.ts';
import { stubBackup } from '../record/stubBackup.ts';
import { guardedBackup } from '../record/txGuard.ts';
import { longRunDb, quickCipher, seeded } from './fixtures/threeYears.ts';
import { readRows } from './fixtures/rows.ts';
import { openRegister } from '../../src/record/registers.ts';
import { ALIVE, FIRST, HABIT_DAY, REST_STATE, ruleOf, type MergeTable, type RuleKind } from '../../src/sync/merge/rules.ts';
import { waitingCount } from '../../src/record/waiting.ts';
import { NEWER_TABLE, OLDER_RULES } from './fixtures/olderRules.ts';

export type Rnd = ReturnType<typeof seeded>;

/** The one clock every device's own clock is set from: a device's is this plus its offset. */
export interface World {
  t: number;
}

/**
 * What kind of device: a full one, a words-off one (§3.3), a full one whose clock runs a year ahead (RF1), or a full
 * one running an older app (`OLDER_RULES`) until `updateApp` makes it a full one.
 */
export type DeviceKind = 'full' | 'words-off' | 'ahead' | 'older';

export const YEAR_MS = 365 * 86_400_000;

export interface SimDevice {
  readonly name: string;
  /** an older device becomes a full one when its app is updated */
  kind: DeviceKind;
  readonly db: RecordDb;
  /** an update opens the same storage with a new core */
  core: RecordCore;
  /** the device id its lines carry */
  readonly id: string;
  /** how far its clock is from the world's */
  readonly offsetMs: number;
  /** offline until this day of the run (exchanges skip it until then) */
  offlineUntil: number;
  /** its own lines, by id, as they travel (found by reading its log, by storing order) */
  readonly own: Map<string, ChangeRow>;
  /** how far its log has been read for its own lines */
  scannedSeq: number;
  /** by device name: which of its own lines that device is known to have taken (stored, or skipped as it should) */
  readonly taken: Map<string, Set<string>>;
}

export interface Sim {
  readonly world: World;
  readonly devices: SimDevice[];
  readonly rnd: Rnd;
  /** what was delivered and how it came out, summed over the run */
  readonly stats: { deliveries: number; lines: number; stored: number; skipped: number; repeats: number };
  /** saves by kind, and refusals (a refusal is the app saying no, which is fine) */
  readonly tally: { readonly saved: Record<string, number>; refused: number };
  /** the longest any device went offline, in days */
  longestOffline: number;
}

const START = '2026-01-05';                      // a Monday, the fixtures' Day 1

/** A device's clock: the world's plus its offset. */
const clockOf = (world: World, offsetMs: number) => () => world.t + offsetMs;

/**
 * A words-off device's stand-in cipher: the record key only, as `rowCipher({ r })` is on the device (Task 2.3), so
 * any words slot it is asked to seal or open is refused, and a write that needs words is refused with it.
 */
function recordKeyOnly(): RowCipher {
  const inner = quickCipher();
  const refuse = (slot: string) => { if (slot === 'w') throw new CipherError('no-words-key'); };
  return {
    wordsOff: true,
    seal: async (ctx, plain) => { refuse(ctx.slot); return inner.seal(ctx, plain); },
    open: async (ctx, env) => { refuse(ctx.slot); return inner.open(ctx, env); },
  };
}

async function unlockAs(d: Pick<SimDevice, 'core' | 'kind'>): Promise<void> {
  if (d.kind === 'words-off') await openSession(d.core, recordKeyOnly());
  else await openSession(d.core, quickCipher(), guardedBackup(stubBackup()));
}

/**
 * A set of devices of one vault. The first makes the vault (first run); each other joins it as design §6.3 says:
 * an empty record of the vault with its own device id, which then receives every line the first one made.
 */
export async function makeSim(kinds: readonly DeviceKind[], seed: number, opts: { readonly habits?: boolean } = {}): Promise<Sim> {
  const world: World = { t: Date.parse(`${START}T07:00:00Z`) };
  const rnd = seeded(seed);
  const devices: SimDevice[] = [];
  const sim: Sim = { world, devices, rnd, stats: { deliveries: 0, lines: 0, stored: 0, skipped: 0, repeats: 0 }, tally: { saved: {}, refused: 0 }, longestOffline: 0 };
  for (const [i, kind] of kinds.entries()) {
    const name = String.fromCharCode(65 + i);
    const db = await longRunDb(`sim-${name}`);
    const offsetMs = kind === 'ahead' ? YEAR_MS : 0;
    const core = openRecord({ db, now: clockOf(world, offsetMs), ...(kind === 'older' && { rules: OLDER_RULES }) });
    if (i === 0) {
      if (kind === 'words-off' || kind === 'older') throw new Error('the first device makes the vault, so it holds the words and today\'s rules');
      const made = await firstRun(core, { cipher: quickCipher(), backup: guardedBackup(stubBackup()), vault: VAULT, wrappers: WRAPPERS, settings: SETTINGS });
      if (made.kind !== 'Saved') throw new Error(`first run: ${made.kind}`);
    } else {
      await db.vault.put(VAULT);
      await db.wrappers.bulkPut([...WRAPPERS]);
      await db.device.put({ key: 'device_id', value: `dev-${name}-${seed}` });
      await unlockAs({ core, kind });
    }
    const id = core.session!.deviceId;
    devices.push({ name, kind, db, core, id, offsetMs, offlineUntil: 0, own: new Map(), scannedSeq: 0, taken: new Map() });
    if (i === 0 && opts.habits !== false) await seedHabits(sim);
    // joining: the new device receives the whole log of the first
    if (i > 0) await deliver(sim, devices[0]!, devices[i]!, { all: true, inOrder: true });
  }
  return sim;
}

/** Who may send what, as every device of this vault knows it: all certified, the words-off one as words-off. */
export function optionsFor(sim: Sim, from: SimDevice): ApplyOptions {
  const byId = new Map(sim.devices.map(d => [d.id, d] as const));
  return {
    originOf: id => { const d = byId.get(id); return d === undefined ? undefined : { wordsOn: d.kind !== 'words-off' }; },
    expect: { kind: 'own', device: from.id },
    originDevice: sim.devices[0]!.id,
  };
}

/** Reads the device's log stored since last time and keeps the lines it made itself. */
async function scanOwn(d: SimDevice): Promise<void> {
  const rows = await d.db.changes.where('seq').above(d.scannedSeq).toArray();
  rows.sort((x, y) => (x.seq ?? 0) - (y.seq ?? 0));
  for (const { seq, ...row } of rows) {
    d.scannedSeq = Math.max(d.scannedSeq, seq ?? 0);
    const line = await openLine(d.core.session!.cipher, row);
    if (line.device === d.id) d.own.set(row.id, row);
  }
}

/**
 * Of some of a device's own lines, those it still holds: a wipe takes words lines out of its log, and so out of what
 * it sends (its segments are written again without them, §5.6). The rest are forgotten.
 */
async function stillHeld(d: SimDevice, lines: readonly ChangeRow[]): Promise<ChangeRow[]> {
  const held = await d.db.changes.bulkGet(lines.map(l => l.id));
  return lines.filter((l, i) => {
    if (held[i] === undefined) d.own.delete(l.id);
    return held[i] !== undefined;
  });
}

/** What a device's own clock and day are: received lines must never move them (design §5.2, F7). */
function ownTime(d: SimDevice) {
  const s = d.core.session!;
  return { lastWriteMs: s.lastWriteMs, today: judgedNow(d.core, s, undefined).today, changed: s.changed };
}

export interface DeliverOptions {
  /** every line not yet there (else a random part of them) */
  readonly all?: boolean;
  /** in the order the sender stored them (else shuffled) */
  readonly inOrder?: boolean;
}

/**
 * `to` takes lines `from` made: those it doesn't hold yet (all of them, or a random part), shuffled unless asked
 * otherwise, now and then with some it already holds sent again, in one to three batches. Every batch must apply
 * whole: nothing refused, nothing stopped, and this device's own clock and day unmoved.
 */
export async function deliver(sim: Sim, from: SimDevice, to: SimDevice, opts: DeliverOptions = {}): Promise<void> {
  const { rnd } = sim;
  await scanOwn(from);
  const taken = from.taken.get(to.name) ?? new Set<string>();
  from.taken.set(to.name, taken);
  const lines = await stillHeld(from, [...from.own.values()].filter(l => !taken.has(l.id)));
  const there = await to.db.changes.bulkGet(lines.map(l => l.id));
  for (const [i, l] of lines.entries()) if (there[i] !== undefined) taken.add(l.id);
  const missing = lines.filter((_, i) => there[i] === undefined);
  let send = opts.all ? missing : missing.filter(() => rnd.chance(rnd.next() < 0.5 ? 0.5 : 0.9));
  if (!opts.all && !opts.inOrder && taken.size > 0 && rnd.chance(0.3)) {
    // some lines it took already, sent again (a retry, a re-upload)
    const ids = [...taken];
    const again = await stillHeld(from, [...new Set(Array.from({ length: rnd.int(1, 20) }, () => rnd.pick(ids)!))].flatMap(id => from.own.get(id) ?? []));
    sim.stats.repeats += again.length;
    send = [...send, ...again];
  }
  if (send.length === 0) return;
  if (!opts.inOrder) send = shuffled(send, rnd);
  const parts = opts.inOrder ? 1 : rnd.int(1, 3);
  const size = Math.ceil(send.length / parts);
  const before = ownTime(to);
  for (let i = 0; i < send.length; i += size) {
    const batch = send.slice(i, i + size);
    const r = await to.core.apply(batch, optionsFor(sim, from));
    assert.equal(r.kind, 'Saved', `${from.name} → ${to.name}: ${r.kind}`);
    if (r.kind !== 'Saved') return;
    assert.equal(r.value.kind, 'applied', `${from.name} → ${to.name}: ${JSON.stringify(r.value)}`);
    assert.equal(r.value.refused, 0, `${from.name} → ${to.name}: nothing a certified device sends is refused`);
    for (const l of batch) taken.add(l.id);
    sim.stats.deliveries++;
    sim.stats.lines += batch.length;
    sim.stats.stored += r.value.stored;
    sim.stats.skipped += r.value.skipped;
  }
  assert.deepEqual(ownTime(to), before, `${from.name} → ${to.name}: received lines moved this device's own clock or day`);
}

function shuffled<T>(xs: readonly T[], rnd: Rnd): T[] {
  const out = xs.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rnd.next() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/** Every device sends every line it made to every other device, in a random order of pairs: a full exchange. */
export async function settle(sim: Sim): Promise<void> {
  const pairs = sim.devices.flatMap(from => sim.devices.filter(to => to !== from).map(to => [from, to] as const));
  for (const [from, to] of shuffled(pairs, sim.rnd)) await deliver(sim, from, to, { all: true });
}

/** A device locked and opened again, as the app does: the baseline and the trash sweep run (a words-off device keeps no words to sweep). */
export async function restart(d: SimDevice): Promise<void> {
  await d.core.lock();
  await unlockAs(d);
}

/**
 * An older device's app updated (0.3.0 ask A7): its storage opened by a new core running today's rules, unlocked as
 * the app does, so the lines it held as waiting are folded. From here it is a full device.
 */
export async function updateApp(sim: Sim, d: SimDevice): Promise<void> {
  if (d.kind !== 'older') throw new Error(`${d.name} runs today's app already`);
  await d.core.lock();
  d.core = openRecord({ db: d.db, now: clockOf(sim.world, d.offsetMs) });
  d.kind = 'full';
  await unlockAs(d);
}

/** A device locked and opened again with nothing run at the unlock: what it opens to is what it stored. */
export async function reopenOnly(d: SimDevice): Promise<Model> {
  await d.core.lock();
  if (d.kind === 'words-off') await d.core.unlock(recordKeyOnly());
  else await d.core.unlock(quickCipher(), guardedBackup(stubBackup()));
  return d.core.session!.model;
}

// ── what devices do ──

const ALL_DAYS: readonly Weekday[] = [0, 1, 2, 3, 4, 5, 6];
const REASONS: readonly PlannedReason[] = ['meeting', 'travelling', 'unwell', 'chose', 'rest'];
const TRI: readonly TriValue[] = ['did', 'did', 'did', 'partly', 'not'];

/** Runs one save on a device; a refusal is counted, anything else unexpected stops the run. */
async function run(sim: Sim, what: string, pending: Promise<{ readonly kind: string }>): Promise<boolean> {
  const r = await pending;
  if (r.kind === 'Saved') { sim.tally.saved[what] = (sim.tally.saved[what] ?? 0) + 1; return true; }
  if (r.kind === 'Invalid' || r.kind === 'Sealed') { sim.tally.refused++; return false; }
  throw new Error(`${what}: ${r.kind}`);
}

let words = 0;
const canary = () => `CANARY-TEST ${++words}`;

function valueFor(rnd: Rnd, h: HabitRecord): number | TriValue {
  switch (h.kind) {
    case 'time': return rnd.int(380, 500);
    case 'min': return rnd.int(0, 60);
    case 'count': return rnd.int(0, 6);
    case 'mood': return rnd.int(1, 5);
    case 'tri': return rnd.pick(TRI)!;
  }
}

/** The habits the first device makes before anyone joins: one of each kind, most with a reminder. */
export async function seedHabits(sim: Sim): Promise<void> {
  const d = sim.devices[0]!;
  for (const [i, [kind, tier]] of ([['time', 'focus'], ['tri', 'focus'], ['min', 'focus'], ['count', 'log'], ['mood', 'log']] as const).entries()) {
    const target = kind === 'time' ? { band: 420, part: 450 } : kind === 'min' ? { bar: 20, aim: 30 } : kind === 'count' ? { bar: 3 } : {};
    const habit: NewHabit = {
      id: `h-${i + 1}`, name: `Habit ${i + 1}`, kind, tier, target, days: ALL_DAYS, asked: kind === 'time' || kind === 'mood' ? 'morning' : 'evening',
      ...(i < 4 && { cues: [{ id: `c-${i + 1}`, text: canary(), times: { at: [420 + 60 * i] }, private: i % 2 === 1 }] }),
    };
    await run(sim, 'habit', createHabit(d.core, habit));
  }
}

/**
 * One part of a day on one device, from what that device holds now: logs and their take-backs, plans and rest
 * days and theirs, habits edited, reordered, retired and brought back, reminders edited, made private and public
 * and deleted, settings; and on a device that holds words, pages, Not yet items, a day's words and reviews. A
 * words-off device does only what its screens offer: nothing that writes or removes words (§3.6, §5.4).
 */
export async function act(sim: Sim, d: SimDevice, part: 'morning' | 'day' | 'evening'): Promise<void> {
  const { rnd } = sim;
  const core = d.core;
  const s = () => core.session!;
  const today = () => judgedNow(core, s(), undefined).today;
  const habits = () => [...s().model.habits.values()];
  const live = (h: HabitRecord) => !isRetired(h);
  const full = d.kind !== 'words-off';
  // an older app knows no reminders: it makes none and changes none
  const older = d.kind === 'older';
  const go = (what: string, p: Promise<{ readonly kind: string }>) => run(sim, what, p);
  const date = today();

  if (part === 'morning') {
    if (full && rnd.chance(0.25)) await go('intent', saveDayWords(core, { date, intent: canary() }));
    for (const h of habits()) {
      if (h.schedule.at(-1)?.asked === 'morning' && isAsked(h, date) && rnd.chance(0.5)) await go('log', logObservation(core, { habitId: h.id, date, value: valueFor(rnd, h) }));
    }
    if (rnd.chance(0.05)) await go('usage', writeUsage(core, [{ type: 'opened' }]).then(ok => ({ kind: ok ? 'Saved' : 'Invalid' })));
    return;
  }

  if (part === 'day') {
    if (rnd.chance(0.02) && habits().filter(live).length < 8) {
      const n = `${d.name}${(sim.tally.saved.habit ?? 0) + 1}`;
      const kind = rnd.pick(['tri', 'count', 'min'] as const)!;
      await go('habit', createHabit(core, {
        id: `h-${n}`, name: `Habit ${n}`, kind, tier: 'log', days: ALL_DAYS, asked: 'evening',
        target: kind === 'min' ? { bar: 10 } : kind === 'count' ? { bar: 2 } : {},
        ...(rnd.chance(0.5) && !older && { cues: [{ id: `c-${n}`, text: canary(), times: { at: [rnd.int(400, 1100)] }, private: full && rnd.chance(0.4) }] }),
      }));
    }
    if (rnd.chance(0.08)) {
      const h = rnd.pick(habits().filter(live));
      if (h) {
        const which = rnd.int(0, 2);
        await go('edit habit', editHabit(core, which === 0 ? { id: h.id, name: `Habit ${h.id} ${d.name}${rnd.int(1, 999)}` }
          : which === 1 ? { id: h.id, days: ALL_DAYS.filter(() => rnd.chance(0.7)).concat([2]).filter((x, k, xs) => xs.indexOf(x) === k) }
            : { id: h.id, target: h.kind === 'min' ? { bar: rnd.int(10, 40) } : h.kind === 'count' ? { bar: rnd.int(1, 5) } : h.target }));
      }
    }
    if (rnd.chance(0.06)) {
      // a reorder: two habits swap places
      const [x, y] = [rnd.pick(habits()), rnd.pick(habits())];
      if (x && y && x.id !== y.id) {
        await go('reorder', editHabit(core, { id: x.id, order: y.order }));
        await go('reorder', editHabit(core, { id: y.id, order: x.order }));
      }
    }
    if (rnd.chance(0.01)) { const h = rnd.pick(habits().filter(live)); if (h) await go('retire', retireHabit(core, { id: h.id })); }
    if (rnd.chance(0.02)) { const h = rnd.pick(habits().filter(x => !live(x))); if (h) await go('return', returnHabit(core, { id: h.id })); }
    if (rnd.chance(0.01)) {
      const into = rnd.pick(habits().filter(live)), out = rnd.pick(habits().filter(live));
      if (into && out && into.id !== out.id) await go('swap', swapFocus(core, { into: into.id, out: out.id }));
    }
    // reminders: a words-off device edits only public ones, and never moves one between public and private
    const cues = [...s().model.cues.values()].filter(c => (full || !c.private) && !older);
    if (rnd.chance(0.1)) {
      const c = rnd.pick(cues);
      if (c) {
        const flip = full && rnd.chance(0.5);
        await go(flip ? 'cue private' : 'cue edit', saveCue(core, {
          id: c.id, habitId: c.habitId, kind: c.kind, times: flip ? c.times : { at: [rnd.int(360, 1200)] },
          text: flip ? (c.private ? canary() : c.text) : rnd.chance(0.5) ? canary() : c.text,
          enabled: rnd.chance(0.9), private: flip ? !c.private : c.private,
        }));
      }
    }
    if (rnd.chance(0.015)) { const c = rnd.pick(cues); if (c) await go('cue delete', deleteCue(core, { id: c.id })); }
    if (rnd.chance(0.015) && !older) {
      await go('checkin', saveCue(core, {
        id: `k-${d.name}-${rnd.int(1, 1e9)}`, habitId: null, kind: 'checkin', text: canary(), times: { at: [rnd.int(600, 1100)] }, enabled: true,
        private: full && rnd.chance(0.5),
      }));
    }
    if (rnd.chance(0.04)) {
      const which = rnd.int(0, 2);
      await go('setting', which === 0 ? setSetting(core, 'wakePlan', rnd.int(330, 450))
        : which === 1 ? setSetting(core, 'lightsOutPlan', rnd.int(1290, 1410)) : setSetting(core, 'cuesOn', !s().model.settings.cuesOn));
    }
    if (full) {
      if (rnd.chance(0.2)) await go('page', saveEntry(core, { id: `e-${d.name}-${rnd.int(1, 1e9)}`, body: canary() }));
      const pages = () => [...s().model.entries.values()];
      if (rnd.chance(0.15)) { const e = rnd.pick(pages().filter(x => x.trashedAt === undefined)); if (e) await go('page edit', saveEntry(core, { id: e.id, body: canary() })); }
      if (rnd.chance(0.05)) { const e = rnd.pick(pages().filter(x => x.trashedAt === undefined)); if (e) await go('page trash', trashEntry(core, { id: e.id })); }
      if (rnd.chance(0.03)) { const e = rnd.pick(pages().filter(x => x.trashedAt !== undefined)); if (e) await go('page back', restoreEntry(core, { id: e.id })); }
      if (rnd.chance(0.06)) await go('not yet', saveNotYet(core, { id: `n-${d.name}-${rnd.int(1, 1e9)}`, text: canary(), ...(rnd.chance(0.5) && { why: canary() }) }));
      const items = () => [...s().model.notyet.values()];
      if (rnd.chance(0.06)) { const x = rnd.pick(items().filter(v => v.trashedAt === undefined)); if (x) await go('not yet edit', saveNotYet(core, { id: x.id, text: canary(), ...(x.why !== undefined && { why: x.why }) })); }
      if (rnd.chance(0.04)) { const x = rnd.pick(items().filter(v => v.trashedAt === undefined)); if (x) await go('not yet trash', trashNotYet(core, { id: x.id })); }
      if (rnd.chance(0.02)) { const x = rnd.pick(items().filter(v => v.trashedAt !== undefined)); if (x) await go('not yet back', restoreNotYet(core, { id: x.id })); }
    }
    // plans and rest days in advance, and their take-backs
    if (rnd.chance(0.12)) {
      const ahead = addDays(date, rnd.int(1, 12));
      const chosen = habits().filter(h => isAsked(h, ahead)).filter(() => rnd.chance(0.4)).slice(0, 2);
      if (chosen.length > 0) await go('plan', planDay(core, { date: ahead, plans: chosen.map(h => ({ habitId: h.id, reason: rnd.pick(REASONS)! })) }));
    }
    if (rnd.chance(0.08)) await go('rest day', planDay(core, { date: addDays(date, rnd.int(1, 20)), restDay: true }));
    if (rnd.chance(0.06)) {
      const plan = rnd.pick([...s().model.observations.values()].filter(o => o.planned !== undefined && o.value === undefined && o.date > date));
      if (plan) await go('unplan', planDay(core, { date: plan.date, unplan: [plan.habitId] }));
    }
    if (rnd.chance(0.05)) {
      const rest = rnd.pick([...s().model.days.values()].filter(x => x.restDay && x.date > date));
      if (rest) await go('rest back', planDay(core, { date: rest.date, restDay: false }));
    }
    if (rnd.chance(0.04)) {
      const h = rnd.pick(habits().filter(x => isAsked(x, date) && s().model.observations.get(`${x.id}|${date}`) === undefined));
      if (h) await go('plan today', planDay(core, { date, plans: [{ habitId: h.id, reason: rnd.pick(REASONS)! }] }));
    }
    return;
  }

  // evening
  for (const h of habits()) {
    if (h.schedule.at(-1)?.asked !== 'morning' && isAsked(h, date) && rnd.chance(0.5)) await go('log', logObservation(core, { habitId: h.id, date, value: valueFor(rnd, h) }));
  }
  if (rnd.chance(0.08)) {
    const o = rnd.pick([...s().model.observations.values()].filter(x => x.date === date && x.value !== undefined));
    if (o && await go('clear', clearObservation(core, { habitId: o.habitId, date })) && rnd.chance(0.5)) {
      const h = s().model.habits.get(o.habitId);
      if (h) await go('log', logObservation(core, { habitId: h.id, date, value: valueFor(rnd, h) }));
    }
  }
  if (rnd.chance(0.05)) {
    const y = addDays(date, -1);
    const h = rnd.pick(habits().filter(x => isAsked(x, y) && s().model.observations.get(`${x.id}|${y}`)?.value === undefined));
    if (h) await go('backfill', logObservation(core, { habitId: h.id, date: y, value: valueFor(rnd, h) }));
  }
  if (full && rnd.chance(0.25)) await go('remark', saveDayWords(core, { date, remark: canary(), ...(rnd.chance(0.1) && { badNightNote: canary() }) }));
  if (rnd.chance(0.4)) {
    await go('close', closeDay(core, { date, lightsOut: rnd.int(1300, 1500) }));
    if (rnd.chance(0.1)) {
      await go('reopen', reopenDay(core, { date }));
      if (rnd.chance(0.6)) await go('close', closeDay(core, { date }));
    }
  }
  if (full && weekdayOf(date) === 6 && rnd.chance(0.5)) {
    await go('review', saveReview(core, { period: 'week', start: addDays(date, -6), answers: { went: canary() }, ...(rnd.chance(0.3) && { close: true }) }));
  }
}

export interface RunOptions {
  readonly days: number;
  /** the day of the run to start from (0: the first); a run carried on after an update starts where the last ended */
  readonly from?: number;
  /** the chance, per online pair and part of a day, that one sends the other some of its lines */
  readonly exchange?: number;
}

const PARTS = [['morning', '08:30'], ['day', '13:00'], ['evening', '21:00']] as const;

/**
 * Runs the devices day by day: in each part of the day every device acts in a random order, and between them
 * online devices swap random parts of their lines. A device goes offline now and then for days, and is locked
 * and opened again now and then (the trash sweep wipes at its unlock).
 */
export async function runDays(sim: Sim, opts: RunOptions): Promise<void> {
  const { rnd, devices } = sim;
  const exchange = opts.exchange ?? 0.15;
  const from = opts.from ?? 0;
  for (let day = from; day < from + opts.days; day++) {
    const date: LocalDate = addDays(START, day + 1);
    sim.world.t = Date.parse(`${date}T06:00:00Z`);
    for (const d of devices) {
      if (d.offlineUntil <= day && rnd.chance(0.04)) {
        const gap = rnd.int(2, 15);
        d.offlineUntil = day + gap;
        sim.longestOffline = Math.max(sim.longestOffline, gap);
      }
      if (rnd.chance(0.04)) await restart(d);
    }
    for (const [part, hhmm] of PARTS) {
      sim.world.t = Date.parse(`${date}T${hhmm}:00Z`);
      for (const d of shuffled(devices, rnd)) {
        sim.world.t += 60_000;
        await act(sim, d, part);
        for (const from of devices) {
          for (const to of devices) {
            if (from === to || from.offlineUntil > day || to.offlineUntil > day || !rnd.chance(exchange)) continue;
            await deliver(sim, from, to);
          }
        }
      }
    }
  }
}

/** The open models compared as the record means them: the count's lines are a set, held in no meaningful order. */
export function comparable(model: Model): Model {
  return model.countLog === undefined ? model : { ...model, countLog: [...model.countLog].sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0)) };
}

/**
 * What a words-off device holds of a full device's record (§3.3, §5.4): every value under the record key and none
 * under the words key, read as the app reads a row whose words slot is absent. A page keeps its date (a plain
 * field, carried by its record-key line) with an empty body and no trash time; a review its period with no answers
 * and no close time; a day no intent, remark or bad-night note; a private reminder no text; the settings no contact
 * and no bad-night note. A Not yet item lives wholly under the words key, so it holds none.
 */
export function wordsOffView(model: Model): Model {
  const strip = <T extends object>(x: T, keys: readonly string[]): T =>
    Object.fromEntries(Object.entries(x).filter(([k]) => !keys.includes(k))) as T;
  return {
    ...model,
    settings: strip(model.settings, ['contact', 'badNightNote']),
    days: new Map([...model.days].map(([k, v]) => [k, strip(v, ['intent', 'remark', 'badNightNote'])] as const)),
    entries: new Map([...model.entries].map(([k, e]) => [k, { ...strip(e, ['trashedAt']), body: '' }] as const)),
    notyet: new Map(),
    reviews: new Map([...model.reviews].map(([k, r]) => [k, { ...strip(r, ['closedAt']), answers: {} }] as const)),
    cues: new Map([...model.cues].map(([k, c]) => [k, c.private ? { ...c, text: '' } : c] as const)),
  };
}

// ── after a full exchange ──

/** Every line id a device holds, sorted. */
async function lineIds(d: SimDevice): Promise<string[]> {
  return (await d.db.changes.toCollection().primaryKeys()).map(String).sort();
}

/**
 * After a full exchange: every full device holds the same lines, the same rows (stamps included) and the same open
 * model, before and after it is locked and opened again; the words-off device holds exactly the record-key lines,
 * no words anywhere, every row's record-key part as a full device holds it, and opens to the words-off view of the
 * full devices' model. Returns that model.
 */
export async function assertConverged(sim: Sim): Promise<Model> {
  const full = sim.devices.filter(d => d.kind !== 'words-off');
  const first = full[0]!;
  const model = comparable(first.core.session!.model);
  const rows = await readRows(first.core);
  const ids = await lineIds(first);
  for (const d of full.slice(1)) {
    assert.deepEqual(await lineIds(d), ids, `${d.name} holds the lines ${first.name} holds`);
    assert.deepEqual(await readRows(d.core), rows, `${d.name}'s rows are ${first.name}'s`);
    assert.deepEqual(comparable(d.core.session!.model), model, `${d.name} opens to ${first.name}'s record`);
  }
  // a reopen reads the own clock as stored: received stamps must never become it (design §5.2)
  const days = new Map(sim.devices.map(d => [d, ownTime(d)] as const));
  for (const d of full) assert.deepEqual(comparable(await reopenOnly(d)), model, `${d.name} stored what it shows`);
  for (const d of sim.devices.filter(x => x.kind === 'words-off')) {
    const rLines = (await first.db.changes.toArray()).filter(r => r.w === undefined).map(r => r.id).sort();
    assert.deepEqual(await lineIds(d), rLines, `${d.name} holds every record-key line and no words line`);
    assert.ok([...d.own.values()].every(l => l.w === undefined), `${d.name} wrote no words line`);
    for (const [ref, row] of await readRows(d.core)) {
      // no words slot in any row: its cipher holds the record key only, so even an empty one is never sealed
      assert.equal(row.w, undefined, `${d.name} holds no words slot in ${ref}`);
      const twin = rows.get(ref);
      assert.ok(twin !== undefined, `${d.name}'s ${ref} is on ${first.name} too`);
      assert.deepEqual({ plain: row.plain, r: row.r, deleted: row.deleted_at !== undefined }, { plain: twin.plain, r: twin.r, deleted: twin.deleted_at !== undefined }, `${d.name}'s ${ref} holds what ${first.name}'s does under the record key`);
    }
    assert.deepEqual(comparable(d.core.session!.model), wordsOffView(model), `${d.name} shows the record-key part of the record`);
    assert.deepEqual(comparable(await reopenOnly(d)), wordsOffView(model), `${d.name} stored what it shows`);
  }
  for (const d of sim.devices) {
    const { lastWriteMs, today } = days.get(d)!;
    assert.deepEqual({ lastWriteMs: d.core.session!.lastWriteMs, today: ownTime(d).today }, { lastWriteMs, today }, `${d.name}'s own clock and day, opened again`);
  }
  return model;
}

/**
 * After a full exchange, before its update (0.3.0 ask A7): an older device holds every line a full device holds,
 * the reminder lines as waiting (one mark each) and no words line of a reminder a full device wiped; every row but a
 * reminder as the full device holds it; and opens to the full device's record without reminders. Returns how many
 * lines it holds as waiting, and how many reminders it holds as wiped (the only registers its rules make for them).
 */
export async function assertOlderWaits(sim: Sim, d: SimDevice): Promise<{ readonly waiting: number; readonly wiped: number }> {
  const first = sim.devices.find(x => x.kind === 'full' || x.kind === 'ahead')!;
  assert.deepEqual(await lineIds(d), await lineIds(first), `${d.name} holds the lines ${first.name} holds, waiting ones included`);
  const newer = (await d.db.changes.toArray()).filter(l => l.ref?.startsWith(`${NEWER_TABLE}|`)).length;
  assert.ok(newer > 0, `${d.name} met lines of the table its app doesn't know`);
  assert.equal(await waitingCount(d.db), newer, `${d.name} marks each of them as waiting, and nothing else`);
  const mine = await readRows(d.core);
  const theirs = new Map([...await readRows(first.core)].filter(([ref]) => !ref.startsWith(`${NEWER_TABLE}|`)));
  assert.deepEqual(mine, theirs, `${d.name} holds every other row as ${first.name} does, and no reminder`);
  assert.deepEqual(comparable(d.core.session!.model), { ...comparable(first.core.session!.model), cues: new Map() }, `${d.name} opens to the record without reminders`);
  let wiped = 0;
  for (const row of (await d.db.registers.toArray()).filter(r => r.ref.startsWith(`${NEWER_TABLE}|`))) {
    const halves = await openRegister(d.core.session!.cipher, row);
    assert.ok(halves.r?.wiped === true && halves.w === undefined, `${d.name} folds nothing of ${row.ref} but its wipe`);
    wiped++;
  }
  return { waiting: newer, wiped };
}

/** What a run came to, beyond converging: how much concurrency and how many wipes the merge met. */
export interface Coverage {
  /** the rule kinds of every register still holding concurrent heads (two or more) at the end */
  readonly concurrent: readonly string[];
  /** rows wiped for good */
  readonly wiped: number;
  /** the longest any device was offline, in days */
  readonly longestOffline: number;
}

/** The rule kind a register name merges by. */
function kindOf(table: MergeTable, name: string): RuleKind | 'first' | string | undefined {
  if (name === ALIVE) return 'alive';
  if (name === HABIT_DAY) return 'habitDay';
  if (name === REST_STATE) return 'restState';
  if (name === FIRST) return 'first';
  return ruleOf(table, name);
}

export async function coverageOf(d: SimDevice): Promise<Pick<Coverage, 'concurrent' | 'wiped'>> {
  const kinds = new Set<string>();
  let wiped = 0;
  for (const row of await d.db.registers.toArray()) {
    const halves = await openRegister(d.core.session!.cipher, row);
    const table = row.ref.slice(0, row.ref.indexOf('|')) as MergeTable;
    if (halves.r?.wiped === true) wiped++;
    for (const half of [halves.r, halves.w]) {
      for (const [name, reg] of Object.entries(half?.fields ?? {})) {
        const kind = kindOf(table, name);
        if (reg.heads.length > 1 && kind !== undefined) kinds.add(kind);
      }
    }
  }
  return { concurrent: [...kinds].sort(), wiped };
}
