import { test } from 'node:test';
import assert from 'node:assert/strict';
import { INSPECTED_NOTICE, PROXY_PASSWORD_WORDS, LOST_DEVICE_STEPS, NOTE_WORDS, REMOVE_BEHIND_WORDS, REMOVE_FULL_EXPLAIN, REMOVE_EXPLAIN, REMOVE_RESULT_WORDS, REMOVE_UPDATE_APP_WORDS, REMOVE_WORDS_OFF_EXPLAIN, removeResultWords, removeWords, STATUS_WORDS, SYNC_NOTICE_ID } from '../../src/app/syncWords.ts';
import { alarmId } from '../../src/app/reminders.ts';

// What sync says (design §6.2, §8): calm words, never a count, never alarm. D-52a: a network that inspects secure
// traffic. D-53: what removing a device does and does not do, and the steps after a lost or stolen device.

const all = (): string[] => [
  INSPECTED_NOTICE, REMOVE_EXPLAIN, REMOVE_FULL_EXPLAIN, REMOVE_WORDS_OFF_EXPLAIN, REMOVE_BEHIND_WORDS, REMOVE_UPDATE_APP_WORDS, ...LOST_DEVICE_STEPS,
  ...Object.values(STATUS_WORDS), ...Object.values(REMOVE_RESULT_WORDS),
  ...NOTE_WORDS.map(([, w]) => w),
];

test('D-52a: the inspecting network is said in the owner\'s words, as the status and as the one notification', () => {
  assert.equal(INSPECTED_NOTICE, 'Sync is waiting: this network inspects secure traffic. Switch to another network and it will sync by itself.');
  assert.equal(STATUS_WORDS.inspected, 'Sync is waiting: this network inspects secure traffic');
  assert.notEqual(STATUS_WORDS.inspected, STATUS_WORDS.offline, 'never shown as offline');
});

test('every word sync says is calm: no number, no count, no exclamation, no alarm words', () => {
  for (const w of all()) {
    assert.doesNotMatch(w, /\d/, w);
    assert.doesNotMatch(w, /!|error|fail|warning|danger|blocked|attack/i, w);
  }
});

test('D-53: removing a device is said honestly: it stops future sync for that device and cannot erase what it already holds', () => {
  assert.match(REMOVE_EXPLAIN, /stops .*sync/i);
  assert.match(REMOVE_EXPLAIN, /can't erase what .*already (holds|has)/i);
  // a full device: someone who can unlock it can still read it and join again (design §3.5, R3-1)
  assert.match(REMOVE_FULL_EXPLAIN, /doesn't lock it out/);
  assert.match(REMOVE_FULL_EXPLAIN, /unlock/);
  assert.match(REMOVE_WORDS_OFF_EXPLAIN, /no new changes/);
  assert.match(REMOVE_FULL_EXPLAIN, /join again/);
  assert.match(REMOVE_FULL_EXPLAIN, /lost or stolen/);
  assert.match(REMOVE_RESULT_WORDS.Unfinished, /finishes the next time this device syncs/);
  assert.doesNotMatch(REMOVE_RESULT_WORDS.Removed, /erase|wipe|delete/i, 'never claims the device was wiped');
  for (const kind of ['Removed', 'Refused', 'NotKept', 'Unfinished', 'Off'] as const) assert.ok(REMOVE_RESULT_WORDS[kind].length > 0, kind);
});

test('C-1, C-2 (R6 ruling, 7 Dec): a device whose last changes never reached here, and a removal this app cannot judge, are said in the ruling words', () => {
  assert.equal(REMOVE_BEHIND_WORDS, "Some of this device's last changes never reached here, so they won't be kept.");
  assert.equal(REMOVE_UPDATE_APP_WORDS, 'Update the app on this device before removing another one.');
  // the remove screen adds the line only when that device is behind, after the words for its kind
  for (const wordsOn of [true, false]) {
    assert.deepEqual(removeWords(wordsOn, true), [...removeWords(wordsOn), REMOVE_BEHIND_WORDS]);
    assert.ok(!removeWords(wordsOn).includes(REMOVE_BEHIND_WORDS));
    assert.deepEqual(removeWords(wordsOn, false), removeWords(wordsOn));
  }
  // a refusal for an update says so; any other refusal keeps the plain words
  assert.equal(removeResultWords({ kind: 'Refused', reason: 'update-app' }), REMOVE_UPDATE_APP_WORDS);
  for (const reason of ['not-full', 'self', 'unknown', 'already'] as const) assert.equal(removeResultWords({ kind: 'Refused', reason }), REMOVE_RESULT_WORDS.Refused);
  assert.equal(removeResultWords({ kind: 'Behind' }), REMOVE_BEHIND_WORDS);
  assert.equal(removeResultWords({ kind: 'Off' }), REMOVE_RESULT_WORDS.Off);
  assert.equal(removeResultWords({ kind: 'NotKept', result: { kind: 'Locked' } }), REMOVE_RESULT_WORDS.NotKept);
});

test('C-6 (ruling, 7 Dec): a removal that changed nothing says so in the NotKept words, never "Removed here"', () => {
  assert.equal(REMOVE_RESULT_WORDS.NotStarted, 'Nothing changed. Try again.');
  assert.equal(REMOVE_RESULT_WORDS.NotStarted, REMOVE_RESULT_WORDS.NotKept);
  for (const reason of ['offline', 'auth', 'server', 'stopped'] as const) {
    const said = removeResultWords({ kind: 'NotStarted', reason });
    assert.equal(said, REMOVE_RESULT_WORDS.NotKept, reason);
    assert.doesNotMatch(said, /Removed/, reason);
  }
});

test('D-53: the lost-device steps, in order: remove it here, remove its Google access and change the password, then a new master key once it ships', () => {
  assert.equal(LOST_DEVICE_STEPS.length, 3);
  assert.match(LOST_DEVICE_STEPS[0] ?? '', /Settings › Devices.*Remove/);
  assert.match(LOST_DEVICE_STEPS[1] ?? '', /Google account/);
  assert.match(LOST_DEVICE_STEPS[1] ?? '', /change your Google password/);
  assert.match(LOST_DEVICE_STEPS[2] ?? '', /new master key/i);
});

test('the removed note says what removal means here, without a count', () => {
  const removed = NOTE_WORDS.find(([k]) => k === 'removed-here')?.[1] ?? '';
  assert.match(removed, /no longer syncs/);
  assert.ok(NOTE_WORDS.some(([k]) => k === 'new-key-waits'));
});

test('the sync notice has an id no reminder can have', () => {
  assert.equal(SYNC_NOTICE_ID, 1);
  for (const date of ['2000-01-01', '2026-12-05', '2099-12-31'] as const) {
    for (const at of [0, 1439]) assert.notEqual(alarmId(date as never, at as never), SYNC_NOTICE_ID);
  }
  assert.ok(alarmId('2000-01-01' as never, 0 as never) > 1440);
});

test('a proxy that asks for a password has its own calm status in the agreed words (Ruling 5 Dec): never offline, never inspected', () => {
  assert.equal(PROXY_PASSWORD_WORDS, "This network's proxy needs a password, so sync is waiting. Switch network and it syncs by itself.");
  assert.equal(STATUS_WORDS['proxy-password'], PROXY_PASSWORD_WORDS);
  assert.notEqual(STATUS_WORDS['proxy-password'], STATUS_WORDS.offline);
  assert.notEqual(STATUS_WORDS['proxy-password'], STATUS_WORDS.inspected);
});

test('the first pull of a joined device is said calmly, with no count and no alarm', async () => {
  const { FIRST_PULL_WORDS } = await import('../../src/app/syncWords.ts');
  assert.ok(FIRST_PULL_WORDS.title.length > 0 && FIRST_PULL_WORDS.body.length > 0);
  assert.doesNotMatch(`${FIRST_PULL_WORDS.title} ${FIRST_PULL_WORDS.body}`, /\d|!|error|fail/i);
});
