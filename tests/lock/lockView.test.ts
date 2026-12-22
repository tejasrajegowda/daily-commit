import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fingerprintKey, lockLayout, NO_ANSWER_WORDS, NO_PASSPHRASE_WORDS } from '../../src/lock/lockView.ts';

test('nothing offered means the passphrase (a browser never offers anything)', () => {
  assert.equal(lockLayout([]), 'passphrase');
});

test('the phone lock, or the own-code pad when a code exists', () => {
  assert.equal(lockLayout(['phone-lock']), 'phone');
  assert.equal(lockLayout(['own-code']), 'code');
  assert.equal(lockLayout(['own-code', 'fingerprint']), 'code');
});

test('D-38: the lock never decides by the screen\'s width; a wide tablet is still the phone app', () => {
  // the tablet run, 16 Nov: a wide screen was taken for a computer, so the own code was never offered there
  const view = readFileSync('src/lock/lockView.ts', 'utf8');
  const screen = readFileSync('src/lock/LockScreen.tsx', 'utf8');
  assert.doesNotMatch(screen, /useWide|matchMedia/);
  assert.match(screen, /computer=\{!device\.deviceModes\}/, 'the computer\'s words follow the device, not the width');
  assert.match(view, /export function lockLayout\(offered: readonly DeviceMode\[\]\): LockLayout/);
});

test('the pad shows the fingerprint key only while the fingerprint copy exists', () => {
  assert.equal(fingerprintKey(['own-code']), false);
  assert.equal(fingerprintKey(['own-code', 'fingerprint']), true);
});

test('a device whose own unlock doesn\'t answer is never told to join again: nothing is known to be gone', () => {
  const screen = readFileSync('src/lock/LockScreen.tsx', 'utf8');
  assert.match(screen, /if \(layout === 'passphrase' && !passphrase\) return props\.unanswered === true \? <NoAnswerHere onAskAgain=\{props\.onAskAgain\} \/> : <NoWayHere \/>;/);
  assert.doesNotMatch(Object.values(NO_ANSWER_WORDS).join(' '), /[Jj]oin/);
  assert.match(NO_PASSPHRASE_WORDS.text, /Join it again/);
  const app = readFileSync('src/app/App.tsx', 'utf8');
  assert.match(app, /unanswered=\{unanswered\.current\} onAskAgain=\{machine\.askAgain\}/);
  assert.match(readFileSync('src/app/compose.ts', 'utf8'), /lockMachine\(\{[^\n]*askAgainMs: ASK_AGAIN_MS/, 'the app asks again by itself');
});
