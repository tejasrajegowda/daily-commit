import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lockMachine } from '../../src/app/lockMachine.ts';
import { appSync, type AppSync } from '../../src/app/sync.ts';
import { readSync } from '../../src/record/ops/sync.ts';
import type { Secret } from '../../src/vault/cipher.ts';
import { systemRandom } from '../../src/vault/random.ts';
import { memoryFiles } from '../record/memoryFiles.ts';
import { fakePlugin } from '../vault/fakePlugin.ts';
import { PASSPHRASE, realRecord } from './realRecord.ts';
import { FakeDrive } from '../sync/fakeDrive.ts';
import { DriveFailed } from '../../src/device/drive.ts';
import { createHabit } from '../../src/record/ops/habits.ts';

// The PC's sign-in refresh token in the app (design §9.3): the keeper exists only while the record is open; a token
// given before the master key is held waits in memory and is sealed into sync_refresh once sync is on; it opens again
// after a lock and the next unlock; a lock tells the transport to drop the tokens it holds. Invented data only.

const PASS: Secret = { method: 'passphrase', text: PASSPHRASE };
const TOKEN = 'CANARY-refresh-1';

async function app() {
  const r = await realRecord();
  const m = memoryFiles();
  const f = fakePlugin();
  const drive = Object.assign(new FakeDrive(), { released: 0, async release() { drive.released++; } });
  let sync: AppSync | undefined;
  // the PC's transport: Google hands a refresh token back at the sign-in, kept through the app's keeper
  drive.onCall = async call => {
    // a sign-in happens only when no token is kept, as the PC's transport does
    if (call === 'authorize' && (await sync?.tokens()?.read()) === undefined) await sync?.tokens()?.keep(TOKEN);
  };
  sync = appSync({ core: r.core, random: systemRandom, drive: async () => drive });
  let endBudget: () => void = () => {};
  const machine = lockMachine({
    core: r.core, plugin: f.plugin, answerMs: 60_000,
    close: { files: m.files, sleep: () => new Promise<void>(res => { endBudget = res; }), appVersion: '0.2.0-test' },
    sync,
  });
  const s = sync;
  return {
    ...r, drive, sync: s, machine,
    async lock() {
      const leaving = machine.leave();
      endBudget();
      await leaving;
      await s.settled();
    },
    async unlock() {
      await machine.resume();
      assert.deepEqual(await machine.unlock(PASS), { kind: 'Open' });
    },
  };
}

test('a token given while sync is turned on is sealed into sync_refresh once the master key is held, never as it is', async () => {
  const a = await app();
  assert.equal(await readSync(a.db, 'refresh'), undefined);
  assert.equal((await a.sync.turnOn(PASS)).kind, 'On');
  await a.sync.settled();
  const row = await readSync(a.db, 'refresh');
  assert.equal(typeof row, 'string');
  assert.equal(String(row).includes('CANARY'), false);
  assert.deepEqual(Object.keys(JSON.parse(String(row))), ['drive']);
  assert.equal(await a.sync.tokens()?.read(), TOKEN);
});

test('locked: nothing opens the sealed token and the transport is told to drop its tokens; unlocked again: it opens', async () => {
  const a = await app();
  assert.equal((await a.sync.turnOn(PASS)).kind, 'On');
  await a.sync.settled();
  await a.lock();
  assert.equal(await a.sync.tokens()?.read(), undefined, 'nothing opens it while locked');
  assert.ok(a.drive.released >= 1, 'release at the lock');
  await a.unlock();
  await a.sync.settled();
  assert.equal(await a.sync.tokens()?.read(), TOKEN);
});

test('forgetting the account here clears the sealed token', async () => {
  const a = await app();
  assert.equal((await a.sync.turnOn(PASS)).kind, 'On');
  await a.sync.settled();
  await a.sync.tokens()?.clear();
  assert.equal(await readSync(a.db, 'refresh'), undefined);
  assert.equal(await a.sync.tokens()?.read(), undefined);
});

test('a token given while no record is open (a fresh PC joining) waits in memory, survives the unlock and is sealed then', async () => {
  const a = await app();
  assert.equal((await a.sync.turnOn(PASS)).kind, 'On');
  await a.sync.settled();
  await a.lock();
  const before = await readSync(a.db, 'refresh');
  const keeper = a.sync.tokens();
  assert.ok(keeper !== undefined, 'a sign-in before the record is open still has somewhere to keep its token');
  await keeper.keep('CANARY-refresh-2');
  assert.equal(await readSync(a.db, 'refresh'), before, 'nothing written while nothing can seal it');
  assert.equal(await keeper.read(), 'CANARY-refresh-2');
  await a.unlock();
  await a.sync.settled();
  assert.notEqual(await readSync(a.db, 'refresh'), before, 'sealed once the master key is held');
  assert.equal(await a.sync.tokens()?.read(), 'CANARY-refresh-2');
});

test('a lock drops a token still waiting in memory', async () => {
  const a = await app();
  await a.lock();
  await a.sync.tokens()?.keep('CANARY-refresh-3');
  await a.unlock();
  await a.lock();
  await a.unlock();
  await a.sync.settled();
  assert.notEqual(await a.sync.tokens()?.read(), 'CANARY-refresh-3');
});

/** The PC's transport once its tokens are dropped: every call but authorize is refused as auth. */
function needsTokens(a: Awaited<ReturnType<typeof app>>): void {
  a.drive.onCall = call => {
    if (a.drive.released > 0 && call !== 'authorize') throw new DriveFailed('auth');
  };
}

async function habit(a: Awaited<ReturnType<typeof app>>, id: string): Promise<void> {
  const r = await createHabit(a.core, { id, name: `CANARY-TEST ${id}`, kind: 'tri', days: [0, 1, 2, 3, 4, 5, 6], asked: 'evening', target: {}, tier: 'focus', startedOn: '2026-01-05' });
  assert.equal(r.kind, 'Saved');
}

const ticks = async (): Promise<void> => { for (let i = 0; i < 5; i++) await new Promise<void>(res => setImmediate(res)); };

test('the lock\'s last push still has the transport\'s tokens: they go once it ended, never before it', async () => {
  const a = await app();
  assert.equal((await a.sync.turnOn(PASS)).kind, 'On');
  await a.sync.settled();
  await habit(a, 'h-last');
  needsTokens(a);
  const before = a.drive.files().size;
  a.sync.locking(new Promise<void>(() => {}));           // the lock's budget, not ended while the push runs
  await a.sync.settled();
  assert.ok(a.drive.files().size > before, 'the last change went up');
  await ticks();
  assert.equal(a.drive.released, 1, 'then the tokens go');
});

test('the tokens go when the lock\'s budget ends, though the last push is still waiting on Drive', async () => {
  const a = await app();
  assert.equal((await a.sync.turnOn(PASS)).kind, 'On');
  await a.sync.settled();
  await habit(a, 'h-slow');
  let answer!: () => void;
  const drive = new Promise<void>(res => { answer = res; });
  a.drive.onCall = () => drive;
  let end!: () => void;
  a.sync.locking(new Promise<void>(res => { end = res; }));
  await ticks();
  assert.equal(a.drive.released, 0);
  end();
  await ticks();
  assert.equal(a.drive.released, 1);
  answer();
  await a.sync.settled();
});

test('a record opened again before the last push ended keeps the transport\'s tokens: the earlier lock never takes them', async () => {
  const a = await app();
  assert.equal((await a.sync.turnOn(PASS)).kind, 'On');
  await a.sync.settled();
  await habit(a, 'h-again');
  let answer!: () => void;
  const drive = new Promise<void>(res => { answer = res; });
  a.drive.onCall = () => drive;
  a.sync.locking(new Promise<void>(() => {}));
  await ticks();
  a.sync.unlocked({});
  answer();
  await a.sync.settled();
  await ticks();
  assert.equal(a.drive.released, 0);
});
