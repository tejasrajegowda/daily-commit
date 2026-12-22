// The PC's lock on the page's side (Task 7.4): the Windows app decides when the app was left (minimised, closed, Windows
// locked or asleep, five minutes without input) and says so with an event; the page locks and answers once it has. The
// answer is what a closing window waits for, so it is never given for a lock that failed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { desktopLock, LEAVE_EVENT, LOCK_COMMANDS, RESUME_EVENT } from '../../src/device/desktop/lock.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const quiet = () => new Promise(r => setTimeout(r, 0));

function shell() {
  const page = new EventTarget();
  const calls: string[] = [];
  const invoke = async <T>(cmd: string): Promise<T> => { calls.push(cmd); return undefined as T; };
  const port = desktopLock(invoke, page);
  assert.deepEqual(calls.splice(0), ['lock_ready'], 'the shell is told at once that the page listens');
  return { page, calls, port, say: (name: string) => page.dispatchEvent(new Event(name)) };
}

test('the page says that it listens only once it does', () => {
  const page = new EventTarget();
  let heard = 0;
  const calls: string[] = [];
  desktopLock(async <T>(cmd: string): Promise<T> => { calls.push(cmd); if (cmd === 'lock_ready') { heard += 1; page.dispatchEvent(new Event(LEAVE_EVENT)); } return undefined as T; }, page);
  assert.equal(heard, 1);
  return quiet().then(() => assert.deepEqual(calls, ['lock_ready', 'lock_done'], 'a leave in that same moment is heard'));
});

test('the shell saying “left” locks at once, and is answered only when the lock is through', async () => {
  const s = shell();
  let through: () => void = () => {};
  let left = 0;
  s.port.onLeave(() => { left += 1; return new Promise<void>(res => { through = res; }); });
  s.say(LEAVE_EVENT);
  assert.equal(left, 1, 'in the same moment, so typed words are saved first');
  await quiet();
  assert.deepEqual(s.calls, [], 'the lock is still under way');
  through();
  await quiet();
  assert.deepEqual(s.calls, ['lock_done']);
});

test('a page with nothing to lock answers at once', async () => {
  const s = shell();
  s.say(LEAVE_EVENT);
  await quiet();
  assert.deepEqual(s.calls, ['lock_done']);
});

test('a lock that failed is never answered: the shell then loads the page anew, locked', async () => {
  for (const fail of [() => { throw new Error('x'); }, () => Promise.reject(new Error('x'))]) {
    const s = shell();
    let other = 0;
    s.port.onLeave(fail);
    s.port.onLeave(() => { other += 1; });
    s.say(LEAVE_EVENT);
    await quiet();
    assert.deepEqual(s.calls, []);
    assert.equal(other, 1, 'whoever else listens is still told');
  }
});

test('an answer the shell refuses does no harm', async () => {
  const page = new EventTarget();
  desktopLock(() => Promise.reject(new Error('gone')), page);
  page.dispatchEvent(new Event(LEAVE_EVENT));
  await quiet();                                          // an unhandled rejection would fail this file
});

test('back again: told once each time, and no more once stopped', () => {
  const s = shell();
  const seen: string[] = [];
  const stopLeave = s.port.onLeave(() => { seen.push('leave'); });
  const stopResume = s.port.onResume(() => { seen.push('resume'); });
  s.say(LEAVE_EVENT); s.say(RESUME_EVENT);
  assert.deepEqual(seen, ['leave', 'resume']);
  stopLeave(); stopResume();
  s.say(LEAVE_EVENT); s.say(RESUME_EVENT); s.say('pagehide');
  assert.deepEqual(seen, ['leave', 'resume']);
});

test('a page going away (a reload) is a leave too, and a page merely hidden is not', () => {
  const s = shell();
  let left = 0;
  s.port.onLeave(() => { left += 1; });
  s.say('visibilitychange');
  assert.equal(left, 0, 'only the shell says when the window was left');
  s.say('pagehide');
  assert.equal(left, 1);
});

test('the shell sends the events the page listens for, and has the command the page answers with', () => {
  const rust = readFileSync(join(ROOT, 'desktop/src-tauri/src/lockwatch.rs'), 'utf8');
  for (const name of [LEAVE_EVENT, RESUME_EVENT]) assert.ok(rust.includes(`new CustomEvent('${name}')`), name);
  assert.deepEqual([...LOCK_COMMANDS], ['lock_ready', 'lock_done']);
  const main = readFileSync(join(ROOT, 'desktop/src-tauri/src/main.rs'), 'utf8');
  for (const name of LOCK_COMMANDS) assert.match(main, new RegExp(`fn ${name}\\(`));
});
