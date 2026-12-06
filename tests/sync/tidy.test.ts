import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tidy } from '../../src/sync/engine/recover.ts';
import type { EngineCtx, SyncStore } from '../../src/sync/engine/state.ts';
import { fileName, parseName, type ParsedName } from '../../src/sync/format/names.ts';
import type { RemovedEntry } from '../../src/sync/format/removed.ts';
import { NOTHING_OWED, type OwedWork, type SyncState } from '../../src/record/ops/sync.ts';
import { FakeDrive } from './fakeDrive.ts';

// The tidy after a push (R3-13, R5-3/R5-4): this device's own files its manifest no longer names, and every file of a
// removed device but its certificate, are deleted. While a removal or a recovery still owes Drive anything (a new S,
// relays of removed devices' lines, the removed list's file, an skey file), no removed device's file is deleted: its
// lines may not be relayed yet, and the other devices may not know of the removal. The R5 triage found no test that
// fails when that guard is gone; this is it. Invented data only.

const TAG = 'aaaaaaaaaaaaaaaaaaaa';
const ME = '11111111111111111111111111111111';
const GONE = '22222222222222222222222222222222';
const GONE_DEVICE = 'device-removed-canary';

const removed: RemovedEntry = { device: GONE_DEVICE, nameId: GONE, watermark: 3, lineWatermark: 1 } as RemovedEntry;

function setup(owed: OwedWork) {
  const drive = new FakeDrive();
  const plant = (p: Omit<ParsedName, 'tag'>): string => drive.plant(fileName({ tag: TAG, ...p } as ParsedName), new Uint8Array([1]));
  const ownNamed = plant({ kind: 'seg', nameId: ME, n: 1 });
  const ownStale = plant({ kind: 'seg', nameId: ME, n: 2 });
  plant({ kind: 'manifest', nameId: ME });
  plant({ kind: 'seg', nameId: GONE, n: 1 });
  plant({ kind: 'manifest', nameId: GONE });
  plant({ kind: 'cert', nameId: GONE });
  const state = {
    vaultId: 'vault-canary', tag: TAG, nameId: ME, seq: 2, listed: true, uploadedTo: 9,
    entries: [{ fileId: ownNamed }], pending: [], peers: {},
  } as unknown as SyncState;
  const store = {
    state: async () => state,
    owed: async () => owed,
    removed: async () => [removed],
  } as unknown as SyncStore;
  const ctx = { drive, store, now: () => 0 } as unknown as EngineCtx;
  const left = () => [...drive.files().values()].map(f => parseName(f.name)!).map(p => `${p.nameId === ME ? 'me' : 'gone'} ${p.kind}${p.n !== undefined ? ` ${p.n}` : ''}`).sort();
  return { ctx, left, ownStale, drive };
}

test('nothing owed: a removed device\'s files go but its certificate, and so do this device\'s files no manifest names', async () => {
  const s = setup(NOTHING_OWED);
  assert.equal(await tidy(s.ctx), 'done');
  assert.deepEqual(s.left(), ['gone cert', 'me manifest', 'me seg 1']);
});

test('R5-3/R5-4: while anything is owed, no file of a removed device is deleted (this device\'s stale files still go)', async () => {
  for (const owed of [
    { ...NOTHING_OWED, relay: [GONE_DEVICE] },                                   // its lines are not relayed yet
    { ...NOTHING_OWED, rekey: true },                                            // a new S after a loss is still owed
    { ...NOTHING_OWED, files: [{ id: 'owedFileId0001', name: fileName({ tag: TAG, kind: 'removed' }), bytes: 'AQ' }] },   // the removed list isn't up yet
  ] satisfies OwedWork[]) {
    const s = setup(owed);
    assert.equal(await tidy(s.ctx), 'done');
    assert.deepEqual(s.left(), ['gone cert', 'gone manifest', 'gone seg 1', 'me manifest', 'me seg 1'], JSON.stringify(owed));
  }
});

test('6.3: a later release\'s files (attachment pieces, a new kind), this device\'s or a removed device\'s, are never deleted by the tidy', async () => {
  const s = setup(NOTHING_OWED);
  const future = [ME, GONE].flatMap(n => [`dc1.${TAG}.${n}.att.${'e'.repeat(32)}.0001`, `dc1.${TAG}.${n}.att.${'e'.repeat(32)}`]).concat(`dc1.${TAG}.blobs`);
  for (const name of future) s.drive.plant(name, new Uint8Array([7]));
  assert.equal(await tidy(s.ctx), 'done');
  const names = [...s.drive.files().values()].map(f => f.name);
  for (const name of future) assert.ok(names.includes(name), name);
  // the tidy itself still ran: a removed device's segment and this device's stale one are gone
  assert.deepEqual(names.filter(n => parseName(n) !== undefined).map(n => parseName(n)!).map(p => `${p.nameId === ME ? 'me' : 'gone'} ${p.kind}`).sort(), ['gone cert', 'me manifest', 'me seg']);
});
