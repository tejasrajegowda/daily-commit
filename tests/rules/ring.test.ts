// The ring schedule (src/rules/ring.ts): the reminders, heads-ups, alarms and next-up line of the coming
// days, bundled per minute and quiet at night. All data here is invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fc from 'fast-check';
import { ringSchedule, type Ring, type RingSettings } from '../../src/rules/ring.ts';
import type { Done } from '../../src/rules/dayPage.ts';
import { dayPlan, type BlockRow, type PlanRow } from '../../src/rules/timetable.ts';
import { cueScheduleAhead, type Cue, type CueSettings, type Notice } from '../../src/rules/cues.ts';
import { addDays } from '../../src/rules/dates.ts';
import type { LocalDate } from '../../src/rules/types.ts';
import { START, walk } from './fixtures.ts';

const DAY = START, NEXT = addDays(START, 1);
const CUE: CueSettings = { cuesOn: true, wake: 360, lightsOut: 1380 };   // quiet from 23:00 to 06:00
const ALL: RingSettings = { remindersHere: true, ringsAlarms: true, nextLine: true, paused: false, max: 400, waking: new Set() };
const NOTICES: RingSettings = { ...ALL, ringsAlarms: false, nextLine: false };
const own = (key: string, start: number, end: number, more: Partial<BlockRow> = {}, date: LocalDate = DAY): BlockRow =>
  ({ key, localDate: date, start, end, kind: end > start ? 'stretch' : 'moment', title: key, ...more });
const plansOf = (rows: readonly BlockRow[]): Map<LocalDate, PlanRow[]> => {
  const days = [...new Set(rows.map(r => r.localDate!))];
  return new Map(days.map(d => [d, dayPlan([], rows, d)]));
};
interface With { settings?: RingSettings; done?: ReadonlyMap<string, Done>; cues?: readonly Notice[]; cue?: CueSettings; today?: LocalDate; now?: number }
const rings = (rows: readonly BlockRow[], o: With = {}): Ring[] =>
  ringSchedule(plansOf(rows), o.done ?? new Map(), o.cues ?? [], o.cue ?? CUE, o.settings ?? NOTICES, o.today ?? DAY, o.now ?? 300);
const brief = (list: readonly Ring[]) => list.map(r => [r.kind, r.date, r.at, r.text]);
const notice = (at: number, texts: readonly string[], date: LocalDate = DAY): Notice => ({ day: DAY, date, at, checkin: false, cueIds: ['c'], texts });

test('a reminder comes at its time before the row, a heads-up before that; a row with neither says nothing', () => {
  assert.deepEqual(brief(rings([own('study', 960, 1080, { remind: 0, headsUp: 10 }), own('walk', 1100, 1130)])), [
    ['notice', DAY, 950, '15:50 · study at 16:00'], ['notice', DAY, 960, '16:00 · study'],
  ]);
  assert.deepEqual(brief(rings([own('study', 960, 1080, { remind: 15 })])), [['notice', DAY, 945, '15:45 · study at 16:00']]);
  assert.deepEqual(rings([own('study', 960, 1080, { remind: 0 })]).map(r => r.row), ['study'], 'and says which row to open');
});

test('a by-row has one nudge, at its own time, whatever else is set on it', () => {
  assert.deepEqual(brief(rings([own('report', 900, 1080, { kind: 'by', remind: 30, headsUp: 60 })])), [['notice', DAY, 900, '15:00 · report by 18:00']]);
});

test('a private row, or one with no title, says only that there is something', () => {
  const rows = [own('a', 540, 600, { private: true, title: 'CANARY', remind: 0, headsUp: 10 })];
  assert.deepEqual(brief(rings(rows)), [['notice', DAY, 530, 'Something at 09:00'], ['notice', DAY, 540, 'Something at 09:00']]);
  const { title: _title, ...bare } = own('b', 540, 600, { remind: 0 });
  assert.deepEqual(brief(rings([bare])), [['notice', DAY, 540, 'Something at 09:00']]);
  assert.deepEqual(brief(rings([own('p', 900, 1080, { kind: 'by', private: true, title: 'CANARY' })])), [['notice', DAY, 900, 'Something by 18:00']]);
});

test('everything due in one minute is one notice, reminders in words included; each thing once', () => {
  const rows = [own('study', 960, 1080, { remind: 0 }), own('call', 970, 980, { remind: 10, headsUp: 10 }), own('x', 960, 961, { remind: 0, private: true, title: 'CANARY' })];
  const [one, ...rest] = rings(rows, { cues: [notice(960, ['Drink water', 'study'])] });
  assert.deepEqual([one!.text, one!.at, rest], ['16:00 · study · something at 16:00 · call at 16:10 · Drink water', 960, []]);
  assert.equal(one!.row, 'study', 'the first to begin is the one it opens');
  assert.deepEqual(brief(rings([], { cues: [notice(700, ['Drink water', ' ', 'Stretch'])] })), [['notice', DAY, 700, 'Drink water · Stretch']], 'a reminder alone keeps its own words');
  assert.deepEqual(rings([], { cues: [notice(700, ['Drink water'])] })[0], { kind: 'notice', date: DAY, at: 700, text: 'Drink water' });
});

test('a done row gives nothing more, and one added afterwards never did', () => {
  const rows = [own('a', 600, 660, { remind: 0, alarm: true }), own('b', 700, 760, { remind: 0 }), own('c', 800, 830, { remind: 0, origin: 'log' })];
  const done = new Map<string, Done>([['a', { state: 'partly', from: 'row' }]]);
  assert.deepEqual(brief(rings(rows, { done, settings: ALL })), [['next', DAY, 700, ''], ['notice', DAY, 700, '11:40 · b']]);
});

test('nothing arrives between lights-out and waking, but an alarm', () => {
  const rows = [own('flight', 330, 400, { remind: 0 }), own('early', 400, 430, { remind: 60 }), own('up', 360, 360, { remind: 0 }), own('late', 1380, 1400, { remind: 0 }), own('last', 1390, 1400, { remind: 11 }), own('bell', 300, 300, { alarm: true })];
  assert.deepEqual(brief(rings(rows, { now: 250, settings: { ...ALL, nextLine: false } })), [['alarm', DAY, 300, '05:00 · bell'], ['notice', DAY, 360, '06:00 · up'], ['notice', DAY, 1379, '22:59 · last at 23:10']]);
  assert.deepEqual(rings([own('flight', 330, 400), own('early', 340, 350)], { now: 250, settings: ALL }), [], 'nor does the next-up line change');
  assert.equal(rings(rows, { now: 250, cue: { ...CUE, lightsOut: 60 } }).some(r => r.at === 1380), true, 'lights-out after midnight');
});

test('a time after midnight is on the next date; what is gone is gone', () => {
  const late: CueSettings = { ...CUE, lightsOut: 120 };
  assert.deepEqual(brief(rings([own('out', 1470, 1470, { remind: 0, headsUp: 45 })], { cue: late })), [['notice', DAY, 1425, '23:45 · out at 00:30'], ['notice', NEXT, 30, '00:30 · out']]);
  const rows = [own('a', 600, 660, { remind: 0 }), own('b', 700, 760, { remind: 0 }), own('c', 1470, 1470, { remind: 0 })];
  assert.deepEqual(rings(rows, { cue: late, now: 600 }).map(r => r.row), ['b', 'c'], 'this very minute has gone');
  assert.deepEqual(rings(rows, { cue: late, now: 10 }).map(r => r.row), ['c'], 'at 00:10 the day is still yesterday’s');
  assert.deepEqual(rings(rows, { cue: late, now: 40 }), []);
  assert.deepEqual(rings(rows, { cue: { ...late, boundary: 300 }, now: 270 }), [], 'the boundary is the owner’s');
  assert.deepEqual(rings([own('soon', 5, 5, { remind: 10 }, NEXT)], { cue: { ...CUE, wake: 0, lightsOut: 0 } }).map(r => [r.date, r.at]), [[DAY, 1435]], 'and a reminder can fall on the date before');
});

test('an alarm rings on the ringing device only, and there it stands for the row’s own notice', () => {
  const rows = [own('up', 360, 360, { alarm: true, remind: 0, headsUp: 0 })];
  assert.deepEqual(brief(rings(rows, { settings: { ...ALL, nextLine: false } })), [['alarm', DAY, 360, '06:00 · up']]);
  assert.deepEqual(brief(rings(rows)), [['notice', DAY, 360, '06:00 · up']]);
  assert.deepEqual(rings([own('up', 420, 420, { alarm: true, headsUp: 30 })], { settings: { ...ALL, nextLine: false } }).map(r => [r.kind, r.at]), [['notice', 390], ['alarm', 420]]);
  assert.deepEqual(brief(rings([own('up', 420, 420, { alarm: true, private: true, title: 'CANARY' })], { settings: { ...ALL, nextLine: false } })), [['alarm', DAY, 420, '07:00']], 'a private one says only the time');
});

test('a by-row that rings says itself once: the alarm stands for its nudge', () => {
  const rows = [own('report', 900, 1080, { kind: 'by', alarm: true })];
  assert.deepEqual(brief(rings(rows, { settings: { ...ALL, nextLine: false } })), [['alarm', DAY, 900, '15:00 · report']]);
  assert.deepEqual(brief(rings(rows)), [['notice', DAY, 900, '15:00 · report by 18:00']], 'where nothing rings, it is a notice');
});

test('two alarms due in one minute are one, and it is the waking row’s when that is one of them', () => {
  const rows = [own('b-up', 360, 360, { alarm: true }), own('a-pill', 360, 360, { alarm: true })];
  const only = (settings: RingSettings) => rings(rows, { settings: { ...settings, nextLine: false } }).map(r => [r.row, r.text]);
  assert.deepEqual(only(ALL), [['a-pill', '06:00 · a-pill · b-up']]);
  assert.deepEqual(only({ ...ALL, waking: new Set(['b-up']) }), [['b-up', '06:00 · b-up · a-pill']]);
  assert.equal(rings(rows.map(r => ({ ...r, title: 'Up' })), { settings: { ...ALL, nextLine: false } })[0]!.text, '06:00 · Up', 'one name is said once');
});

test('at each row’s start, the line names the one after it; after the last there is none', () => {
  const rows = [own('a', 600, 660), own('b', 600, 630), own('c', 700, 760, { private: true, title: 'CANARY' }), own('d', 800, 830), own('gone', 750, 760)];
  const done = new Map<string, Done>([['gone', { state: 'did', from: 'row' }]]);
  assert.deepEqual(brief(rings(rows, { done, settings: ALL })), [
    ['next', DAY, 600, 'Next: something at 11:40'], ['next', DAY, 700, 'Next: 13:20 d'], ['next', DAY, 800, ''],
  ]);
});

test('a line that is up when the quiet hours’ first row begins is taken away, once and without a sound', () => {
  const rows = [own('a', 600, 660), own('b', 700, 760), own('c', 1400, 1410), own('d', 1420, 1430), own('e', 700, 760, {}, NEXT)];
  assert.deepEqual(brief(rings(rows, { settings: ALL })), [
    ['next', DAY, 600, 'Next: 11:40 b'], ['next', DAY, 700, 'Next: 23:20 c'], ['next', DAY, 1400, ''], ['next', NEXT, 700, ''],
  ]);
  assert.deepEqual(brief(rings(rows, { now: 1000, settings: ALL })).slice(0, 1), [['next', DAY, 1400, '']], 'also when it went up before now');
});

test('the line never looks into the next day', () => {
  assert.deepEqual(brief(rings([own('a', 600, 660), own('b', 700, 760, {}, NEXT)], { settings: ALL })), [['next', DAY, 600, ''], ['next', NEXT, 700, '']]);
});

test('the answer is the same whatever order the days and their rows are given in', () => {
  const open: CueSettings = { ...CUE, wake: 0, lightsOut: 0 };
  const rows = [own('z', 1470, 1470, { remind: 0, alarm: true }), own('y', 30, 30, { remind: 0, alarm: true }, NEXT), ...['c', 'a', 'b'].map((k, i) => own(k, 600 + 60 * i, 640 + 60 * i, { remind: 0, headsUp: 60 }))];
  const plans = plansOf(rows);
  const turned = new Map([...plans].reverse().map(([d, plan]) => [d, [...plan].reverse()] as const));
  for (const settings of [ALL, NOTICES]) {
    const run = (p: ReadonlyMap<LocalDate, readonly PlanRow[]>) => ringSchedule(p, new Map(), [], open, settings, DAY, 300);
    assert.deepEqual(run(turned), run(plans));
  }
  const list = rings(rows, { cue: open });
  assert.equal(list.at(-1)!.text, '00:30 · z · y', 'the evening’s row before the morning’s');
  assert.deepEqual(rings(rows, { cue: open, settings: ALL }).filter(r => r.at === 720).map(r => r.kind), ['next', 'notice']);
});

test('pause silences everything but alarms; a device that doesn’t remind gives no notice and no line', () => {
  const rows = [own('a', 600, 660, { remind: 0, headsUp: 5 }), own('up', 420, 420, { alarm: true })];
  const cues = [notice(700, ['Drink water'])];
  for (const quiet of [{ paused: true }, { remindersHere: false }]) assert.deepEqual(rings(rows, { cues, settings: { ...ALL, ...quiet } }).map(r => r.kind), ['alarm'], JSON.stringify(quiet));
  assert.deepEqual(rings(rows, { cues, settings: { ...ALL, paused: true, ringsAlarms: false } }), []);
});

test('hourly reminders and twelve rows a day for a week: never more than allowed, no alarm lost, and the line never starved', () => {
  const week = Array.from({ length: 7 }, (_, i) => addDays(DAY, i));
  const cue: Cue = { id: 'w', habitId: 'walk', kind: 'cue', text: 'Drink water', times: { every: 15, from: 360, to: 1365 }, enabled: true, createdOn: DAY };
  const cues = cueScheduleAhead(DAY, 7, [cue], [walk], new Map(), CUE);
  const rows = week.flatMap(d => [own(`up-${d}`, 360, 360, { alarm: true }, d), ...Array.from({ length: 12 }, (_, i) => own(`r${i}-${d}`, 424 + i * 70, 440 + i * 70, { remind: 3, headsUp: 12 }, d))]);
  const all = rings(rows, { cues, now: 300, settings: { ...ALL, max: 10_000 } }), capped = rings(rows, { cues, now: 300, settings: ALL });
  assert.ok(all.length > 400);
  assert.equal(capped.length, 400);
  assert.equal(capped.filter(r => r.kind === 'alarm').length, 7);
  const nexts = (list: readonly Ring[]) => list.filter(r => r.kind === 'next'), notices = (list: readonly Ring[]) => list.filter(r => r.kind === 'notice');
  assert.deepEqual(nexts(capped), nexts(all).slice(0, 2));
  assert.deepEqual(notices(capped), notices(all).slice(0, 391), 'the nearest ones');
  const tight = rings(rows, { cues, now: 300, settings: { ...ALL, max: 9 } });
  assert.deepEqual([tight.length, tight.filter(r => r.kind === 'alarm').length, nexts(tight).length], [9, 7, 2]);
  assert.equal(rings(rows, { cues, now: 300, settings: { ...ALL, max: 5 } }).filter(r => r.kind === 'alarm').length, 5);
  const roomy = rings(rows, { settings: ALL });
  assert.equal(nexts(roomy).length, 7 * 13, 'with room for all, all are there');
});

test('on any plan: in order, one of a kind a minute, still to come, quiet at night, and never a question or a count', () => {
  const anyRow = fc.record({
    day: fc.integer({ min: 0, max: 3 }), start: fc.integer({ min: 0, max: 1600 }), length: fc.constantFrom(0, 15, 60), title: fc.constantFrom('study', 'walk', 'call', undefined),
    remind: fc.option(fc.integer({ min: 0, max: 90 }), { nil: undefined }), headsUp: fc.option(fc.integer({ min: 0, max: 90 }), { nil: undefined }),
    alarm: fc.boolean(), isPrivate: fc.boolean(), by: fc.boolean(),
  });
  fc.assert(fc.property(fc.array(anyRow, { maxLength: 12 }), fc.integer({ min: 0, max: 1439 }), fc.boolean(), (list, now, nextLine) => {
    const rows = list.map((r, i): BlockRow => ({
      key: `k${String(i).padStart(2, '0')}`, localDate: addDays(DAY, r.day), start: r.start, end: r.start + r.length, kind: r.length === 0 ? 'moment' : r.by ? 'by' : 'stretch',
      title: r.isPrivate ? 'CANARY' : r.title, private: r.isPrivate, alarm: r.alarm, remind: r.remind, headsUp: r.headsUp,
    } as BlockRow));
    const out = rings(rows, { now, settings: { ...ALL, nextLine, max: 20 }, cues: [notice(800, ['Drink water'])] });
    assert.ok(out.length <= 20);
    const abs = (r: Ring) => `${r.date} ${String(r.at).padStart(4, '0')}`;
    assert.deepEqual(out.map(abs), out.map(abs).sort());
    assert.equal(new Set(out.map(r => `${abs(r)} ${r.kind}`)).size, out.length);
    const from = now < 240 ? `${NEXT} ${String(now).padStart(4, '0')}` : `${DAY} ${String(now).padStart(4, '0')}`;
    for (const r of out) {
      assert.ok(abs(r) > from && r.at >= 0 && r.at < 1440);
      assert.ok(!/\?| of |%|CANARY|undefined/.test(r.text), r.text);
      if (r.kind !== 'alarm' && r.text !== '') assert.ok(r.at >= CUE.wake && r.at < CUE.lightsOut);   // taking a silent line away makes no sound
      if (r.kind !== 'next') assert.notEqual(r.text, '');
    }
  }), { numRuns: 1000 });
});
