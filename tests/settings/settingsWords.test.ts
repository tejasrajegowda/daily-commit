import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EVENING_FROM } from '../../src/today/todayView.ts';
import {
  checkinLines, dayLines, isSamsung, MORNING_UNTIL, notVerifiedPath, notVerifiedVariant, notVerifiedWords, REMINDER_WORDS, SETTINGS_WORDS, sizeWords, SUPPORT_WORDS, whenWords, type NotVerifiedPath,
} from '../../src/settings/settingsWords.ts';
import { PAUSED_WORDS } from '../../src/app/pausedWords.ts';
import type { CueRecord, Settings } from '../../src/record/model.ts';
import type { DeviceMode } from '../../src/vault/plugin.ts';

const PATHS: readonly NotVerifiedPath[] = ['new-code', 'code-change', 'phone-lock', 'fingerprint'];
const MODES: readonly (readonly DeviceMode[])[] = [[], ['phone-lock'], ['own-code'], ['own-code', 'fingerprint'], ['fingerprint']];

const SETTINGS: Settings = { tz: 'Asia/Kolkata', boundary: 240, journeyStart: '2026-01-05', wakePlan: 390, lightsOutPlan: 1380, cuesOn: true };

/** every string Settings can show, with sample arguments for the ones made from values */
function allWords(): string[] {
  const out: string[] = [];
  const walk = (v: unknown) => {
    if (typeof v === 'string') out.push(v);
    else if (typeof v === 'function') walk((v as (a: string) => unknown)('sample'));
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(SETTINGS_WORDS);
  const space = SETTINGS_WORDS.space as (size?: string, kept?: boolean) => { readonly nm: string; readonly sub: string };
  for (const kept of [true, false, undefined] as const) {
    const line = space(kept === undefined ? undefined : '2.4 MB', kept);
    out.push(line.nm, line.sub);
  }
  walk(SUPPORT_WORDS);
  walk(PAUSED_WORDS);
  for (const l of dayLines(SETTINGS)) out.push(l.nm, l.sub);
  for (const p of PATHS) for (const m of MODES) out.push(...Object.values(notVerifiedWords(p, m)));
  for (const f of ['Secret.tsx', 'Settings.tsx']) out.push(readFileSync(join(import.meta.dirname, '..', '..', 'src', 'settings', f), 'utf8'));
  return out;
}

test('Settings has no stale lines from the design rounds, and no exclamation marks or percentages', () => {
  for (const w of allWords()) {
    for (const stale of ['Clock app', '60 seconds', 'export once a week']) assert.ok(!w.includes(stale), `stale: ${stale}`);
  }
  for (const w of allWords().slice(0, -2)) assert.ok(!/[!%]/.test(w), `"${w}"`);
});

test("Settings' morning ends where Today's does", () => {
  assert.equal(MORNING_UNTIL, EVENING_FROM);
});

test('the day lines follow the boundary', () => {
  assert.equal(dayLines(SETTINGS)[0]?.nm, 'A day ends at 04:00');
  assert.match(dayLines(SETTINGS)[0]?.sub ?? '', /a 00:30 lights out/);
  assert.equal(dayLines({ ...SETTINGS, boundary: 300 })[0]?.nm, 'A day ends at 05:00');
});

test('check-ins: only enabled ones, earliest first; a private one shows no words', () => {
  const cue = (id: string, at: number, extra: Partial<CueRecord> = {}): CueRecord =>
    ({ id, habitId: null, kind: 'checkin', text: `CANARY-TEST ${id}`, times: { at: [at] }, enabled: true, createdOn: '2026-01-05', private: false, ...extra });
  const lines = checkinLines([cue('b', 1365), cue('a', 360), cue('c', 600, { enabled: false }), cue('d', 1200, { private: true })]);
  assert.deepEqual(lines.map(l => l.nm), ['Morning · 06:00', 'Evening · 20:00', 'Evening · 22:45']);
  assert.equal(lines[1]?.sub, 'shows only "Daily Commit"');
});

test('sizes and times read plainly', () => {
  assert.equal(sizeWords(2.4 * 1024 * 1024), '2.4 MB');
  assert.equal(sizeWords(640 * 1024), '640 KB');
  const now = Date.parse('2026-09-20T08:32:00Z');               // 14:02 in Kolkata
  assert.equal(whenWords(now - 60_000, now, 'Asia/Kolkata'), 'today, 14:01');
  assert.equal(whenWords(now - 86_400_000, now, 'Asia/Kolkata'), 'Saturday 19 September, 14:02');
});

test('a way of opening the phone could not confirm: each path is named by its own Settings variant', () => {
  for (const p of PATHS) assert.equal(notVerifiedPath(notVerifiedVariant(p)), p);
  for (const v of ['notverified', 'privacy', '', 'notverified-other']) assert.equal(notVerifiedPath(v), undefined, v);
});

test("a first code not confirmed: the phone's lock, which was the way in, still opens it", () => {
  const w = notVerifiedWords('new-code', ['phone-lock']);
  assert.equal(w.title, "The code wasn't set");
  assert.equal(w.text, "The phone couldn't confirm the new code, so it wasn't kept. Nothing else was changed. Your phone's lock and your passphrase still open Daily Commit. Set it up again whenever you like.");
  assert.match(notVerifiedWords('new-code', []).text, /For now only your passphrase opens Daily Commit\./);   // after a restore no copy is left
});

test('a changed code not confirmed: the old code still works, and so does the fingerprint', () => {
  const w = notVerifiedWords('code-change', ['own-code', 'fingerprint']);
  assert.equal(w.title, "The code wasn't changed");
  assert.equal(w.text, "The phone couldn't confirm the new code, so it wasn't kept, and the old code is still the one in use. Your code, the fingerprint and your passphrase still open Daily Commit. Change it again whenever you like.");
});

test('a changed code whose copy opened to some other key: the code is off, and only the passphrase opens it', () => {
  const w = notVerifiedWords('code-change', []);
  assert.equal(w.title, 'The separate code is off');
  assert.equal(w.text, "The phone couldn't confirm the new code, so it wasn't kept, and the old code was switched off with it. For now only your passphrase opens Daily Commit. Set a code again whenever you like.");
  assert.ok(!w.text.includes("phone's lock"));
});

test('C21: a phone with no screen lock is told why its lock can\'t be chosen, and what still opens it', () => {
  assert.equal(SETTINGS_WORDS.noLock.phoneLock.sub, "This phone has no screen lock, so this can't be chosen yet. Once the phone has a PIN, pattern or password, it can.");
  assert.equal(SETTINGS_WORDS.noLock.finger.sub, 'needs a screen lock on the phone first');
  assert.equal(SETTINGS_WORDS.noLock.note, 'For now your passphrase opens Daily Commit. A code of your own can open it day to day instead.');
});

test('C11: the storage line says what the phone answered, and a no is not an alarm', () => {
  assert.match(SETTINGS_WORDS.space('2.4 MB', true).sub, /The phone agreed to keep it safe from clean-up/);
  assert.match(SETTINGS_WORDS.space('2.4 MB', false).sub, /nothing needs doing$/);
  assert.equal(SETTINGS_WORDS.space(undefined).sub, "kept in the app's own storage. Android may clear it only if the phone runs out of space, and the saved copies cover that");
});

test('Ruling 11: setting up a per-use key says Android asks twice', () => {
  assert.equal(SETTINGS_WORDS.twice, 'Android asks twice: once to set it up, once to check it.');
});

test("the phone's lock not confirmed from own-code mode: the code is still on, and says so", () => {
  const w = notVerifiedWords('phone-lock', ['own-code', 'fingerprint']);
  assert.equal(w.title, "The phone's lock wasn't set up");
  assert.equal(w.text, "The phone couldn't confirm its lock, so nothing was changed. Your code, the fingerprint and your passphrase still open Daily Commit. You can try again whenever you like.");
  assert.ok(!/code is off|lock and your passphrase still/.test(w.text));
});

test("the fingerprint not confirmed: the code still opens it, and the phone's lock is never named", () => {
  const w = notVerifiedWords('fingerprint', ['own-code']);
  assert.equal(w.title, 'Fingerprint is still off');
  assert.equal(w.text, "The phone couldn't confirm the fingerprint, so nothing was changed. Your code and your passphrase still open Daily Commit. You can try again whenever you like.");
  assert.ok(!w.text.includes("phone's lock"));
});

test('Task 0 review: the lock-screen line promises only what Android always does', () => {
  assert.equal(SETTINGS_WORDS.cuesNote, 'Two check-ins a day at most, and each one only invites you to log. Nothing is ever repeated if you ignore it. A reminder kept private shows only "Daily Commit", even on a locked phone.');
  assert.ok(!SETTINGS_WORDS.cuesNote.includes('On a locked phone a notification shows only'));
});

test('the setup\'s words are Task 0\'s, and the Samsung step is only for a Samsung', () => {
  assert.equal(REMINDER_WORDS.step(2, 3), 'Step 2 of 3 · reminders on this phone');
  assert.equal(REMINDER_WORDS.samsung.steps.length, 4);
  assert.equal(REMINDER_WORDS.lockscreen.steps.length, 3);
  assert.equal(isSamsung('samsung'), true);
  assert.equal(isSamsung(' Samsung '), true);
  assert.equal(isSamsung('Google'), false);
  assert.equal(isSamsung(undefined), false);
  const all = JSON.stringify(REMINDER_WORDS);
  assert.ok(!/[!%]/.test(all));
});

test('every note says the passphrase still opens it', () => {
  for (const p of PATHS) for (const m of MODES) assert.match(notVerifiedWords(p, m).text, /passphrase/, `${p} ${m.join(',')}`);
});

test('the PC app says when it locks and what Windows checks at start, and the phone says neither', () => {
  // the sentence as agreed, in the app and in the README
  const sentence = "On Windows, the system's web engine may check the computer's own secure-DNS server once at start; it carries nothing from the app.";
  assert.equal(SETTINGS_WORDS.engineCheck.sub, sentence);
  assert.ok(readFileSync(join(import.meta.dirname, '..', '..', 'README.md'), 'utf8').replace(/\s+/g, ' ').includes(sentence));
  assert.ok(!SETTINGS_WORDS.cant.some(l => l.sub.includes('Windows')));
  const screen = readFileSync(join(import.meta.dirname, '..', '..', 'src', 'settings', 'Settings.tsx'), 'utf8');
  assert.ok(screen.includes('const onPc = deps.device.onWindows === true;'));
  assert.ok(screen.includes('onPc ? W.locksPc : W.locks'));
  assert.ok(screen.includes('onPc ? [W.engineCheck] : []'));
  // the PC makes no copy for a code of one's own, and no backup of Android's carries its record
  assert.ok(screen.includes("{!onPc && choice('own', own, W.ownCode)}"));
  assert.ok(screen.includes('{!onPc && <Row line={W.android} />}'));
  // the lock's own rules (lockwatch.rs): five minutes, and never merely another window in front
  assert.ok(SETTINGS_WORDS.locksPc.sub.includes('five minutes') && SETTINGS_WORDS.locksPc.sub.includes("Switching to another window doesn't count"));
});
