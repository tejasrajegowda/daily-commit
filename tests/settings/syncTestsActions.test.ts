import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lockMachine } from '../../src/app/lockMachine.ts';
import { appSync, type AppSync } from '../../src/app/sync.ts';
import { countDriveFiles, deleteDriveFiles, modelDigests, removeFromPanel } from '../../src/settings/syncTestsActions.ts';
import type { DeviceListed } from '../../src/app/context.ts';
import { REMOVE_BEHIND_WORDS, REMOVE_RESULT_WORDS } from '../../src/app/syncWords.ts';
import type { Model } from '../../src/record/model.ts';
import type { StoredLine } from '../../src/record/changes.ts';
import type { Secret } from '../../src/vault/cipher.ts';
import { systemRandom } from '../../src/vault/random.ts';
import { memoryFiles } from '../record/memoryFiles.ts';
import { fakePlugin } from '../vault/fakePlugin.ts';
import { PASSPHRASE, realRecord } from '../app/realRecord.ts';
import { FakeDrive } from '../sync/fakeDrive.ts';

// Task 6.1: the tests panel's Drive actions. "Count my Drive files" and "Delete my Drive files" run through the app's
// sync as one job between runs (never beside a run), over the way to Drive the next lock closes; while locked, or with
// sync off, they touch nothing. After a delete, the next unlock puts this device's files up again (a lost folder,
// recover.ts) and ends in step. Counts only. Invented data only.

const PASS: Secret = { method: 'passphrase', text: PASSPHRASE };

async function app() {
  const r = await realRecord();
  const m = memoryFiles();
  const f = fakePlugin();
  const drive = new FakeDrive();
  const sync: AppSync = appSync({ core: r.core, random: systemRandom, drive: async () => drive });
  let endBudget: () => void = () => {};
  const machine = lockMachine({
    core: r.core, plugin: f.plugin, answerMs: 60_000,
    close: { files: m.files, sleep: () => new Promise<void>(res => { endBudget = res; }), appVersion: '0.2.0-test' },
    sync,
  });
  return {
    ...r, drive, sync, machine,
    async lock() {
      const leaving = machine.leave();
      endBudget();
      await leaving;
      await sync.settled();
    },
    async unlock() {
      await machine.resume();
      assert.deepEqual(await machine.unlock(PASS), { kind: 'Open' });
      await sync.settled();
    },
  };
}

test('with sync off the Drive actions answer Off and make no way to Drive at all', async () => {
  const a = await app();
  assert.equal(await countDriveFiles(a.sync), 'Off');
  assert.equal(await deleteDriveFiles(a.sync), 'Off');
  assert.deepEqual(a.drive.calls, []);
});

test('count, then delete every file of the app folder; the next unlock puts them back and ends in step', async () => {
  const a = await app();
  assert.equal((await a.sync.turnOn(PASS)).kind, 'On');
  await a.sync.settled();
  assert.equal(a.sync.view().status, 'in-step');
  const before = await countDriveFiles(a.sync);
  assert.equal(typeof before, 'number');
  assert.ok((before as number) >= 3, 'the log, the manifest, the certificate and the vault file');
  assert.equal(before, a.drive.files().size);
  assert.equal(await deleteDriveFiles(a.sync), before);
  assert.equal(a.drive.files().size, 0);
  assert.equal(await countDriveFiles(a.sync), 0);
  await a.lock();
  await a.unlock();
  assert.equal(a.sync.view().status, 'in-step');
  assert.ok(a.drive.files().size >= (before as number), 'every file of this device is up again');
});

test('while locked the Drive actions answer Off and nothing reaches Drive', async () => {
  const a = await app();
  assert.equal((await a.sync.turnOn(PASS)).kind, 'On');
  await a.sync.settled();
  await a.lock();
  const calls = a.drive.calls.length;
  assert.equal(await countDriveFiles(a.sync), 'Off');
  assert.equal(await deleteDriveFiles(a.sync), 'Off');
  assert.equal(a.drive.calls.length, calls);
});

test('a Drive failure is answered as its calm kind, never thrown', async () => {
  const a = await app();
  assert.equal((await a.sync.turnOn(PASS)).kind, 'On');
  await a.sync.settled();
  a.drive.fail({ call: 'list', kind: 'offline' });
  assert.equal(await countDriveFiles(a.sync), 'offline');
});

test('the record digest leaves out each device’s own log of change lines: two devices with one record but different logs agree', async () => {
  const model = (countLog?: StoredLine[]): Model => ({
    settings: { tz: 'UTC', boundary: 240, journeyStart: '2026-01-05', wakePlan: 420, lightsOutPlan: 1380, cuesOn: false },
    habits: new Map(), observations: new Map(), days: new Map(), entries: new Map(), notyet: new Map(), cues: new Map(), reviews: new Map(),
    ...(countLog && { countLog }),
  });
  const line = (id: string) => ({ id } as unknown as StoredLine);
  const a = await modelDigests(model([line('l-1'), line('l-2')]));
  const b = await modelDigests(model([line('l-3')]));
  const c = await modelDigests(model());
  assert.deepEqual(a, b);
  assert.deepEqual(a, c);
  const other = await modelDigests({ ...model(), settings: { ...model().settings, boundary: 300 } });
  assert.notEqual(other.full, a.full, 'a change to the record itself still shows');
});

// ---- the panel's Remove (the R6 note, C-6): every way it ends is said, a throw included ----

const DEVICE: DeviceListed = { device: 'device-canary-b', nameId: 'b'.repeat(32), wordsOn: true, serial: 1, me: false, removed: false, behind: false };

test("the panel's remove: a throw from the removal is said, never left unhandled", async () => {
  const sync: Pick<AppSync, 'remove'> = { remove: () => Promise.reject(new Error('CANARY-TEST fault')) };
  assert.deepEqual(await removeFromPanel(sync, DEVICE), { words: 'That did not finish.', mark: 'removed:failed' });
});

test("the panel's remove: Behind asks again with the line; NotStarted and a refusal carry their reason; Removed keeps the mark the pair check reads", async () => {
  const asked: { behindShown?: boolean }[] = [];
  const answering = (r: Awaited<ReturnType<AppSync['remove']>>): Pick<AppSync, 'remove'> => ({
    remove: async (_device, ask) => { asked.push(ask ?? {}); return r; },
  });
  assert.deepEqual(await removeFromPanel(answering({ kind: 'Behind' }), DEVICE), { ask: { ...DEVICE, behind: true } });
  assert.deepEqual(asked.at(-1), { behindShown: false });
  await removeFromPanel(answering({ kind: 'Behind' }), { ...DEVICE, behind: true });
  assert.deepEqual(asked.at(-1), { behindShown: true }, 'the line was on screen');
  assert.deepEqual(await removeFromPanel(answering({ kind: 'NotStarted', reason: 'offline' }), DEVICE),
    { words: REMOVE_RESULT_WORDS.NotKept, mark: 'removed:NotStarted:offline' });
  assert.deepEqual(await removeFromPanel(answering({ kind: 'Refused', reason: 'update-app' }), DEVICE),
    { words: 'Update the app on this device before removing another one.', mark: 'removed:Refused:update-app' });
  assert.deepEqual(await removeFromPanel(answering({ kind: 'Off' }), DEVICE), { words: REMOVE_RESULT_WORDS.Off, mark: 'removed:Off' });
  assert.deepEqual(await removeFromPanel(answering({ kind: 'Removed', keys: {} as never }), DEVICE), { words: REMOVE_RESULT_WORDS.Removed, mark: 'removed:Removed' });
  assert.notEqual(REMOVE_BEHIND_WORDS, REMOVE_RESULT_WORDS.NotKept);
});
