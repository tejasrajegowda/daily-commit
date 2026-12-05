import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DriveFailed, type DriveTransport as DeviceDrive } from '../../src/device/drive.ts';
import { openLine } from '../../src/record/changes.ts';
import type { ChangeRow } from '../../src/record/rows.ts';
import { createHabit, type NewHabit } from '../../src/record/ops/habits.ts';
import { openSession } from '../../src/record/ops/session.ts';
import { saveEntry, sweepTrash, trashEntry, TRASH_MS } from '../../src/record/ops/words.ts';
import { nextFileNumber, readSync, syncRow, syncStore, writeSync } from '../../src/record/ops/sync.ts';
import type { Certificate } from '../../src/sync/keys/cert.ts';
import { devicePublicJwks, makeDeviceKeys } from '../../src/sync/keys/deviceKeys.ts';
import type { SyncKeys } from '../../src/sync/keys/syncKeys.ts';
import { readManifest, type Manifest } from '../../src/sync/format/manifest.ts';
import { fileName, parseName, vaultTag } from '../../src/sync/format/names.ts';
import { readSegment } from '../../src/sync/format/segment.ts';
import type { DriveTransport as EngineDrive } from '../../src/sync/engine/transport.ts';
import type { EngineCtx, SyncState, SyncStore } from '../../src/sync/engine/state.ts';
import { push } from '../../src/sync/engine/push.ts';
import { openedRecord } from '../record/helpers.ts';
import { VAULT } from '../record/fixtures.ts';
import { stubCipher } from '../record/stubCipher.ts';
import { stubBackup } from '../record/stubBackup.ts';
import { guarded, guardedBackup } from '../record/txGuard.ts';
import { FakeDrive, type DriveCall } from './fakeDrive.ts';

// Push (design §4.2, §6.1; plan Task 5.1, RF2): this device's own unsent lines, in storing order, cut into sealed
// segments; each segment created under a number taken from the device's counter and a Drive id from generateIds,
// both kept before the create, so a retried create reuses them and Drive answers `exists` instead of holding a
// second copy (then the file is read back and its digest compared); only once every segment is created and checked
// is the manifest written, with a pre-made id the first time and updated in place after. Every step is kept as it
// finishes, so a push cut off anywhere (offline, a lost reply, a lock) resumes from what was kept. Lines received
// from other devices never go in this device's own segments (R2-5). Invented data only.

const TAG = await vaultTag(VAULT.vault_id);
const NAME = 'a1'.repeat(16);
const S_ID = 'AAAAAAAAAAAAAAAAAAAAAA';
const vk = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
const keys: SyncKeys = {
  s: new Map([[S_ID, await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])]]),
  current: S_ID,
  vkPub: vk.publicKey,
};
const me = (await makeDeviceKeys()).keys;
const pub = await devicePublicJwks(me);
const MANIFEST = fileName({ tag: TAG, kind: 'manifest', nameId: NAME });

// the engine's Drive is the device's Drive, exactly (P6): the same interface, declared where the engine may see it
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const sameDrive: Same<EngineDrive, DeviceDrive> = true;
void sameDrive;

const walk: NewHabit = {
  id: 'h-walk', name: 'CANARY-TEST walk', kind: 'tri', days: [0, 1, 2, 3, 4, 5, 6], asked: 'evening', target: {}, tier: 'focus', startedOn: '2026-01-01',
};

async function must(pending: Promise<{ readonly kind: string }>, what = 'write'): Promise<void> {
  const r = await pending;
  if (r.kind !== 'Saved') throw new Error(`${what}: ${r.kind}`);
}

type Device = Awaited<ReturnType<typeof openedRecord>> & { readonly cert: Certificate; readonly store: SyncStore };

/** A record with sync's name id kept, a certificate for it, and its store. */
async function device(nameId = NAME): Promise<Device> {
  const d = await openedRecord();
  await writeSync(d.db, 'name_id', nameId);
  const cert: Certificate = { device: d.core.session!.deviceId, nameId, signPub: pub.sign, boxPub: pub.box, wordsOn: true, vaultId: VAULT.vault_id, serial: 1 };
  return { ...d, cert, store: syncStore(d.core) };
}

/** Cuts lines into runs of `k`: several segments without megabytes of lines (the real cut is splitIntoSegments'). */
const runsOf = (k: number) => async (rows: readonly ChangeRow[]): Promise<ChangeRow[][]> => {
  const out: ChangeRow[][] = [];
  for (let i = 0; i < rows.length; i += k) out.push(rows.slice(i, i + k));
  return out;
};

const ctxOf = (d: Device, drive: EngineDrive, more: Partial<EngineCtx> = {}): EngineCtx =>
  ({ drive, store: d.store, keys, me, cert: d.cert, now: d.clock.now, ...more });

async function habit(d: Device, id: string): Promise<void> {
  d.clock.advance(60_000);
  await must(createHabit(d.core, { ...walk, id, name: `CANARY-TEST ${id}` }), id);
}

/** Every line this device made itself, in storing order, as a segment carries it (no storing number). */
async function ownLines(d: Device): Promise<ChangeRow[]> {
  const out: ChangeRow[] = [];
  for (const { seq: _seq, ...row } of await d.db.changes.orderBy('seq').toArray()) {
    if ((await openLine(d.core.session!.cipher, row)).device === d.cert.device) out.push(row);
  }
  return out;
}

/** The highest storing number in the log. */
const lastSeq = async (d: Device): Promise<number> => (await d.db.changes.orderBy('seq').last())?.seq ?? 0;

interface Published {
  readonly manifest: Manifest;
  readonly manifestId: string;
  readonly lines: readonly ChangeRow[];
}

/**
 * What a reader finds in the folder for this device: its one manifest, read and checked; every file it names present,
 * its digest and lines checked; their lines in (kind, number) order. Fails on anything a reader would refuse, and on a
 * segment of this device's that the manifest doesn't name (a second copy, or a file left behind).
 */
async function published(drive: FakeDrive, d: Device): Promise<Published | undefined> {
  const files = drive.files();
  const manifests = [...files].filter(([, f]) => f.name === MANIFEST);
  if (manifests.length === 0) return undefined;
  assert.equal(manifests.length, 1, 'one manifest');
  const [manifestId, file] = manifests[0]!;
  const manifest = await readManifest(file.bytes, { tag: TAG, nameIdFromFile: NAME, certByName: n => (n === NAME ? d.cert : undefined), s: keys, lastSeq: undefined });
  assert.ok(!('refused' in manifest), `manifest refused: ${'refused' in manifest ? manifest.refused : ''}`);
  const lines: ChangeRow[] = [];
  for (const entry of manifest.entries) {
    const held = files.get(entry.fileId);
    assert.ok(held, `${entry.kind} ${entry.n} is named but not in the folder`);
    assert.equal(held.name, fileName({ tag: TAG, kind: entry.kind, nameId: NAME, n: entry.n }));
    const rows = await readSegment(held.bytes, entry, keys, { tag: TAG, nameId: NAME });
    assert.ok(!('refused' in rows), `${entry.kind} ${entry.n} refused`);
    lines.push(...rows);
  }
  const named = new Set(manifest.entries.map(e => e.fileId));
  const segs = [...files].filter(([, f]) => parseName(f.name)?.kind === 'seg' || parseName(f.name)?.kind === 'relay');
  assert.deepEqual(segs.filter(([id]) => !named.has(id)).map(([, f]) => f.name), [], 'no segment outside the manifest');
  return { manifest, manifestId, lines };
}

/** The folder holds exactly this device's own lines, each once, in storing order, named by its manifest. */
async function assertInStep(drive: FakeDrive, d: Device): Promise<Published> {
  const p = await published(drive, d);
  assert.ok(p, 'a manifest is published');
  assert.deepEqual(p.lines.map(l => l.id), (await ownLines(d)).map(l => l.id));
  assert.deepEqual(p.lines, await ownLines(d));
  const state = await d.store.state();
  assert.equal(state?.uploadedTo, await lastSeq(d));
  assert.deepEqual(state?.pending, []);
  assert.equal(p.manifest.seq, state?.seq, 'the manifest in Drive is the last one written');
  assert.deepEqual(p.manifest.entries, state?.entries);
  return p;
}

const count = (calls: readonly DriveCall[], call: DriveCall): number => calls.filter(c => c === call).length;

// ---- the fake Drive answers as Drive did ----

test('the fake Drive: names not unique, ids only from generateIds, a used id answers exists, a delete is final, listed at once', async () => {
  const drive = new FakeDrive();
  const [a, b, c] = await drive.generateIds(3);
  assert.equal(await drive.create(a!, 'dc1.same', new Uint8Array([1])), 'created');
  assert.equal(await drive.create(b!, 'dc1.same', new Uint8Array([2])), 'created');
  assert.deepEqual((await drive.list()).map(f => [f.name, f.size]), [['dc1.same', 1], ['dc1.same', 1]]);
  assert.equal(await drive.create(a!, 'dc1.other', new Uint8Array([3])), 'exists');
  assert.deepEqual(await drive.read(a!), new Uint8Array([1]));
  await assert.rejects(drive.create('notIssuedByDrive', 'dc1.x', new Uint8Array([1])), (e: unknown) => e instanceof DriveFailed && e.kind === 'refused');
  await drive.remove(a!);
  await drive.remove(a!);   // already gone: done
  assert.equal(await drive.read(a!), undefined);
  await assert.rejects(drive.update(a!, new Uint8Array([4])), (e: unknown) => e instanceof DriveFailed && e.kind === 'missing');
  assert.equal(await drive.create(a!, 'dc1.same', new Uint8Array([5])), 'exists', 'an id stays used after its delete');
  assert.equal(await drive.read(a!), undefined);
  // invisible to list for k calls only when a test chooses it
  drive.hideNewFor = 2;
  assert.equal(await drive.create(c!, 'dc1.late', new Uint8Array([6])), 'created');
  assert.equal((await drive.list()).some(f => f.name === 'dc1.late'), false);
  assert.equal((await drive.list()).some(f => f.name === 'dc1.late'), false);
  assert.equal((await drive.list()).some(f => f.name === 'dc1.late'), true);
});

test('the fake Drive\'s faults: before (nothing happens), after (it happened, the reply is lost), a full Drive, auth', async () => {
  const drive = new FakeDrive();
  const [a, b, c] = await drive.generateIds(3);
  drive.fail({ call: 'create', kind: 'offline' });
  await assert.rejects(drive.create(a!, 'dc1.a', new Uint8Array([1])), (e: unknown) => e instanceof DriveFailed && e.kind === 'offline');
  assert.equal(drive.files().size, 0);
  drive.fail({ call: 'create', kind: 'offline', when: 'after' });
  await assert.rejects(drive.create(a!, 'dc1.a', new Uint8Array([1])), (e: unknown) => e instanceof DriveFailed && e.kind === 'offline');
  assert.equal(drive.files().size, 1);
  assert.equal(await drive.create(a!, 'dc1.a', new Uint8Array([1])), 'exists');
  drive.fail({ call: 'read', kind: 'server', skip: 1 });
  assert.ok(await drive.read(a!));
  await assert.rejects(drive.read(a!), (e: unknown) => e instanceof DriveFailed && e.kind === 'server');
  drive.quotaBytes = 2;
  await assert.rejects(drive.create(b!, 'dc1.b', new Uint8Array([1, 2])), (e: unknown) => e instanceof DriveFailed && e.kind === 'quota');
  assert.equal(await drive.create(b!, 'dc1.b', new Uint8Array([1])), 'created');
  drive.fail({ call: 'authorize', kind: 'auth' });
  assert.equal(await drive.authorize(false), 'auth');
  assert.equal(await drive.authorize(false), 'ready');
  drive.fail({ call: 'create', kind: 'auth' });
  await assert.rejects(drive.create(c!, 'dc1.c', new Uint8Array([1])), (e: unknown) => e instanceof DriveFailed && e.kind === 'auth');
});

// ---- the store ----

test('the store: no state before sync has a name id; a state kept and read back whole; bound to the vault and the name id', async () => {
  const d = await openedRecord();
  const store: SyncStore = syncStore(d.core);
  assert.equal(await store.state(), undefined);
  await writeSync(d.db, 'name_id', NAME);
  const first = await store.state();
  assert.deepEqual(first, { vaultId: VAULT.vault_id, tag: TAG, nameId: NAME, seq: 0, listed: false, uploadedTo: 0, entries: [], pending: [], peers: {} });
  const next: SyncState = {
    ...first!, manifestId: 'fakeDriveFile000009', seq: 3, listed: true, uploadedTo: 40,
    entries: [{ n: 1, kind: 'seg', fileId: 'fakeDriveFile000001', digest: 'ab'.repeat(32), lines: 12 }],
    pending: [{ kind: 'seg', n: 2, fileId: 'fakeDriveFile000002', from: 40, to: 52, tries: [{ digest: 'cd'.repeat(32), lines: 3 }] }],
    peers: { ['b2'.repeat(16)]: { manifestId: 'fakeDriveFile000007', seq: 4, serial: 2, applied: { seg: 2, relay: 1 } } },
  };
  await store.save(next);
  assert.deepEqual(await store.state(), next);
  // a state for another name id or another vault is never kept
  await assert.rejects(store.save({ ...next, nameId: 'c3'.repeat(16) }), /name id/);
  await assert.rejects(store.save({ ...next, vaultId: 'vault-canary-other' }), /vault/);
  // a state that won't read is never taken as empty: that would upload every line again under new numbers
  await d.db.device.put(syncRow(VAULT.vault_id, 'state', '{"seq":"x"}'));
  await assert.rejects(store.state(), /won't read/);
  // one kept under another vault is not this vault's
  await d.db.device.put(syncRow('vault-canary-other', 'state', JSON.stringify({ seq: 9 })));
  assert.equal((await store.state())?.seq, 0);
  // file numbers and manifest sequences come from the counters that never restart
  assert.equal(await store.takeNumbers('seg', 3), 1);
  assert.equal(await nextFileNumber(d.db, 'seg'), 4);
  assert.equal(await store.takeManifestSeq(), 1);
  assert.equal(await store.takeManifestSeq(), 2);
});

test('the store gives only this device\'s own lines, opened to check, never another device\'s, and how far it looked', async () => {
  const a = await device(), b = await device('b2'.repeat(16));
  await habit(b, 'h-from-b');
  const fromB = (await b.db.changes.orderBy('seq').toArray()).map(({ seq: _seq, ...row }) => row);
  const got = await a.core.apply(fromB, { expect: { kind: 'own', device: b.cert.device }, originOf: () => ({ wordsOn: true }), originDevice: b.cert.device });
  assert.equal(got.kind, 'Saved');
  await habit(a, 'h-from-a');
  const { rows, through } = await a.store.ownUnsent(0);
  assert.deepEqual(rows.map(r => r.id), (await ownLines(a)).map(r => r.id));
  assert.equal(through, await lastSeq(a));
  assert.ok(rows.every(r => !fromB.some(x => x.id === r.id)));
  // after the last own line: nothing of its own, but it looked as far as the log goes
  const lastOwn = rows.at(-1)!.seq!;
  assert.deepEqual(await a.store.ownUnsent(lastOwn), { rows: [], through: lastOwn });
  await a.core.lock();
  await assert.rejects(a.store.ownUnsent(0), /locked/);
});

// ---- push ----

test('a push publishes every own line in sealed segments, then the manifest; pushes with no new line are nothing and call nothing', async () => {
  const d = await device();
  await habit(d, 'h-one');
  const drive = new FakeDrive();
  assert.equal(await push(ctxOf(d, drive)), 'done');
  const first = await assertInStep(drive, d);
  assert.equal(first.manifest.device, d.cert.device);
  assert.equal(first.manifest.serial, 1);
  assert.equal(first.manifest.seq, 1);
  const state = await d.store.state();
  assert.equal(state?.manifestId, first.manifestId);
  assert.equal(state?.seq, 1);
  assert.equal(state?.listed, true);
  assert.deepEqual(state?.entries, first.manifest.entries);
  const calls = drive.calls.length;
  assert.equal(await push(ctxOf(d, drive)), 'nothing');
  assert.equal(await push(ctxOf(d, drive)), 'nothing');
  assert.equal(drive.calls.length, calls, 'no Drive call with nothing to send');
  // a new write: one more segment holding exactly its lines, and the same manifest file updated in place
  const before = await lastSeq(d);
  await habit(d, 'h-two');
  const newIds = (await d.db.changes.where('seq').above(before).toArray()).map(r => r.id);
  assert.equal(await push(ctxOf(d, drive)), 'done');
  const second = await assertInStep(drive, d);
  assert.equal(second.manifestId, first.manifestId, 'the manifest is updated in place, never made twice');
  assert.ok(second.manifest.seq > first.manifest.seq);
  assert.equal(second.manifest.entries.length, first.manifest.entries.length + 1);
  const added = second.manifest.entries.at(-1)!;
  assert.equal(added.n, first.manifest.entries.at(-1)!.n + 1);
  assert.equal(added.lines, newIds.length);
  assert.equal(count(drive.calls.slice(calls), 'update'), 1);
  assert.equal(count(drive.calls.slice(calls), 'create'), 1);
});

test('a reply dropped after a segment was written: the retry gets exists, reads it back, and Drive holds no second copy', async () => {
  const d = await device();
  await habit(d, 'h-one');
  const drive = new FakeDrive();
  drive.fail({ call: 'create', kind: 'offline', when: 'after' });
  assert.equal(await push(ctxOf(d, drive)), 'offline');
  assert.equal(drive.files().size, 1, 'the segment landed');
  assert.equal(await published(drive, d), undefined, 'no manifest yet');
  const kept = await d.store.state();
  assert.equal(kept?.uploadedTo, 0, 'nothing marked uploaded before it is checked');
  assert.equal(kept?.pending.length, 1);
  const taken = await nextFileNumber(d.db, 'seg');
  const from = drive.calls.length;
  assert.equal(await push(ctxOf(d, drive)), 'done');
  await assertInStep(drive, d);
  assert.equal(drive.files().size, 2, 'one segment and the manifest');
  const retry = drive.calls.slice(from);
  assert.equal(retry[0], 'create');
  assert.equal(retry[1], 'read', 'an existing file is read back before it is listed');
  assert.equal(count(retry, 'generateIds'), 1, 'only the manifest\'s id is new');
  assert.equal(await nextFileNumber(d.db, 'seg'), taken, 'the retry kept its number');
});

test('offline after two of three segments: the next push uploads only the third, then the manifest', async () => {
  const d = await device();
  await habit(d, 'h-one');
  const lines = (await ownLines(d)).length;
  const k = Math.ceil(lines / 3);
  assert.equal(Math.ceil(lines / k), 3, 'three segments');
  const drive = new FakeDrive();
  drive.fail({ call: 'create', kind: 'offline', skip: 2 });
  assert.equal(await push(ctxOf(d, drive, { split: runsOf(k) })), 'offline');
  assert.equal(drive.files().size, 2);
  const kept = await d.store.state();
  assert.equal(kept?.entries.length, 2);
  assert.equal(kept?.pending.length, 1);
  assert.equal(kept?.uploadedTo, (await d.store.ownUnsent(0)).rows[2 * k - 1]!.seq, 'marked up to the last line of the second segment');
  const from = drive.calls.length;
  assert.equal(await push(ctxOf(d, drive, { split: runsOf(k) })), 'done');
  const retry = drive.calls.slice(from);
  assert.deepEqual(retry, ['create', 'generateIds', 'create'], 'the third segment, the manifest\'s id, the manifest');
  const p = await assertInStep(drive, d);
  assert.deepEqual(p.manifest.entries.map(e => e.n), [1, 2, 3]);
});

test('a full Drive: quota is returned, nothing is marked uploaded, and the push completes once there is room', async () => {
  const d = await device();
  await habit(d, 'h-one');
  const drive = new FakeDrive();
  drive.quotaBytes = 100;
  assert.equal(await push(ctxOf(d, drive)), 'quota');
  const kept = await d.store.state();
  assert.equal(kept?.uploadedTo, 0);
  assert.deepEqual(kept?.entries, []);
  assert.equal(kept?.seq, 0);
  assert.equal(drive.files().size, 0);
  drive.quotaBytes = Number.POSITIVE_INFINITY;
  assert.equal(await push(ctxOf(d, drive)), 'done');
  await assertInStep(drive, d);
});

test('an auth failure and a server failure are returned as they are, and the next push resumes', async () => {
  for (const kind of ['auth', 'server'] as const) {
    for (const call of ['generateIds', 'create', 'update'] as const) {
      const d = await device();
      await habit(d, 'h-one');
      const drive = new FakeDrive();
      if (call === 'update') {
        assert.equal(await push(ctxOf(d, drive)), 'done');
        await habit(d, 'h-two');
      }
      drive.fail({ call, kind });
      assert.equal(await push(ctxOf(d, drive)), kind, `${kind} at ${call}`);
      assert.equal(await push(ctxOf(d, drive)), 'done');
      await assertInStep(drive, d);
    }
  }
});

test('the manifest never names a segment not yet created and checked, whichever call fails and however', async () => {
  // a clean run's calls, to fail each one in turn
  const clean = await device();
  await habit(clean, 'h-one');
  await habit(clean, 'h-two');
  const k = Math.ceil((await ownLines(clean)).length / 4);
  const plain = new FakeDrive();
  assert.equal(await push(ctxOf(clean, plain, { split: runsOf(k) })), 'done');
  const calls = plain.calls.length;
  assert.ok(calls >= 7, 'four segments, an id call each way, the manifest');
  for (let at = 0; at < calls; at++) {
    for (const when of ['before', 'after'] as const) {
      const d = await device();
      await habit(d, 'h-one');
      await habit(d, 'h-two');
      const drive = new FakeDrive();
      const call = plain.calls[at]!;
      drive.fail({ call, kind: 'offline', when, skip: plain.calls.slice(0, at).filter(c => c === call).length });
      let result = await push(ctxOf(d, drive, { split: runsOf(k) }));
      for (let tries = 0; result !== 'done'; tries++) {
        assert.equal(result, 'offline', `${when} call ${at} (${call})`);
        assert.ok(tries < 3, 'it finishes');
        // after every attempt, whatever a reader finds is whole
        await assertNamedFilesWhole(drive, d);
        const kept = await d.store.state();
        assert.ok(kept !== undefined);
        if (kept.entries.length === 0) assert.equal(kept.uploadedTo, 0, 'nothing marked uploaded before a segment is checked');
        result = await push(ctxOf(d, drive, { split: runsOf(k) }));
      }
      await assertInStep(drive, d);
    }
  }
});

/** Every file the manifest (if any) names is in the folder, of its name, digest and line count. */
async function assertNamedFilesWhole(drive: FakeDrive, d: Device): Promise<void> {
  const manifest = [...drive.files()].find(([, f]) => f.name === MANIFEST);
  if (!manifest) return;
  const m = await readManifest(manifest[1].bytes, { tag: TAG, nameIdFromFile: NAME, certByName: () => d.cert, s: keys, lastSeq: undefined });
  assert.ok(!('refused' in m));
  for (const entry of m.entries) {
    const held = drive.files().get(entry.fileId);
    assert.ok(held, `the manifest names ${entry.kind} ${entry.n}, which is not in the folder`);
    const rows = await readSegment(held.bytes, entry, keys, { tag: TAG, nameId: NAME });
    assert.ok(!('refused' in rows), `${entry.kind} ${entry.n} does not check`);
  }
}

test('a lock in the middle stops the push at once and leaves the kept state whole: the next unlock resumes, nothing twice', async () => {
  const clean = await device();
  await habit(clean, 'h-one');
  const k = Math.ceil((await ownLines(clean)).length / 3);
  const plain = new FakeDrive();
  assert.equal(await push(ctxOf(clean, plain, { split: runsOf(k) })), 'done');
  for (let at = 0; at < plain.calls.length; at++) {
    const d = await device();
    await habit(d, 'h-one');
    const drive = new FakeDrive();
    const lock = new AbortController();
    drive.onCall = async (_call, index) => {
      if (index !== at) return;
      lock.abort();
      await d.core.lock();
    };
    assert.equal(await push(ctxOf(d, drive, { split: runsOf(k), signal: lock.signal })), 'stopped', `locked at call ${at}`);
    assert.equal(d.core.session, undefined);
    await assertNamedFilesWhole(drive, d);
    drive.onCall = undefined;
    await openSession(d.core, guarded(stubCipher()), guardedBackup(stubBackup()));
    assert.equal(await push(ctxOf(d, drive, { split: runsOf(k) })), 'done');
    await assertInStep(drive, d);
  }
});

test('an aborted push before it starts touches nothing', async () => {
  const d = await device();
  await habit(d, 'h-one');
  const drive = new FakeDrive();
  const lock = new AbortController();
  lock.abort();
  assert.equal(await push(ctxOf(d, drive, { signal: lock.signal })), 'stopped');
  assert.deepEqual(drive.calls, []);
  assert.equal((await d.store.state())?.uploadedTo, 0);
});

test('lines received from another device never go in this device\'s segments; the upload mark moves past them', async () => {
  const a = await device(), b = await device('b2'.repeat(16));
  await habit(b, 'h-from-b');
  const fromB = (await b.db.changes.orderBy('seq').toArray()).map(({ seq: _seq, ...row }) => row);
  const drive = new FakeDrive();
  assert.equal(await push(ctxOf(a, drive)), 'done');
  const got = await a.core.apply(fromB, { expect: { kind: 'own', device: b.cert.device }, originOf: () => ({ wordsOn: true }), originDevice: b.cert.device });
  assert.equal(got.kind, 'Saved');
  // only received lines since: nothing to send, but the mark moves past them so they are never looked at again
  const calls = drive.calls.length;
  assert.equal(await push(ctxOf(a, drive)), 'nothing');
  assert.equal(drive.calls.length, calls);
  assert.equal((await a.store.state())?.uploadedTo, await lastSeq(a));
  await habit(a, 'h-from-a');
  assert.equal(await push(ctxOf(a, drive)), 'done');
  const p = await assertInStep(drive, a);
  const ids = new Set(p.lines.map(l => l.id));
  assert.ok(fromB.every(l => !ids.has(l.id)), 'no received line in an own segment');
});

test('a file under the pre-made id that this device did not seal is never listed: refused, and the lines go again under new numbers', async () => {
  const d = await device();
  await habit(d, 'h-one');
  const drive = new FakeDrive();
  drive.fail({ call: 'create', kind: 'offline', when: 'after' });
  assert.equal(await push(ctxOf(d, drive)), 'offline');
  const [landed] = [...drive.files().keys()];
  drive.overwrite(landed!, new Uint8Array([1, 2, 3]));
  assert.equal(await push(ctxOf(d, drive)), 'refused');
  const kept = await d.store.state();
  assert.deepEqual(kept?.pending, []);
  assert.equal(kept?.uploadedTo, 0);
  // the stray file is no file of this device's to list; the next push takes a new number and id
  assert.equal(await push(ctxOf(d, drive)), 'done');
  const m =[...drive.files()].find(([, f]) => f.name === MANIFEST)!;
  const manifest = await readManifest(m[1].bytes, { tag: TAG, nameIdFromFile: NAME, certByName: () => d.cert, s: keys, lastSeq: undefined });
  assert.ok(!('refused' in manifest));
  assert.deepEqual(manifest.entries.map(e => e.n), [2]);
  assert.ok(manifest.entries.every(e => e.fileId !== landed));
  await assertNamedFilesWhole(drive, d);
});

test('words wiped while their segment waited: the file that landed with them is deleted, and the lines planned again without them', async () => {
  const d = await device();
  await must(saveEntry(d.core, { id: 'e-page', body: 'CANARY-TEST page' }), 'page');
  const wordsIds = (await d.db.changes.toArray()).filter(r => r.w !== undefined && r.ref?.endsWith('e-page')).map(r => r.id);
  assert.ok(wordsIds.length > 0);
  const drive = new FakeDrive();
  drive.fail({ call: 'create', kind: 'offline', when: 'after' });
  assert.equal(await push(ctxOf(d, drive)), 'offline');
  const [landed] = [...drive.files().keys()];
  // the page is trashed and, a week on, its words wiped for good
  await must(trashEntry(d.core, { id: 'e-page' }), 'trash');
  d.clock.advance(TRASH_MS + 60_000);
  await must(sweepTrash(d.core), 'sweep');
  assert.ok((await d.db.changes.toArray()).every(r => !wordsIds.includes(r.id)), 'the words left the log');
  assert.equal(await push(ctxOf(d, drive)), 'done');
  assert.equal(drive.files().has(landed!), false, 'the file holding the wiped words is gone');
  const p = await assertInStep(drive, d);
  assert.ok(p.lines.every(l => !wordsIds.includes(l.id)));
  assert.equal(drive.files().size, p.manifest.entries.length + 1, 'nothing else left in the folder');
});

test('a planned segment whose every line was wiped since: the try that landed is deleted, and nothing is listed for it', async () => {
  const d = await device();
  await must(saveEntry(d.core, { id: 'e-page', body: 'CANARY-TEST page' }), 'page');
  const own = await ownLines(d);
  const words = own.findIndex(r => r.w !== undefined && r.ref?.endsWith('e-page'));
  assert.ok(words >= 0);
  // one line a segment: the page's words line is a segment of its own, whose create lands with its reply lost
  const drive = new FakeDrive();
  drive.fail({ call: 'create', kind: 'offline', when: 'after', skip: words });
  assert.equal(await push(ctxOf(d, drive, { split: runsOf(1) })), 'offline');
  assert.equal(drive.files().size, words + 1);
  await must(trashEntry(d.core, { id: 'e-page' }), 'trash');
  d.clock.advance(TRASH_MS + 60_000);
  await must(sweepTrash(d.core), 'sweep');
  assert.equal(await push(ctxOf(d, drive, { split: runsOf(1) })), 'done');
  const p = await assertInStep(drive, d);
  assert.ok(p.lines.every(l => l.id !== own[words]!.id));
  assert.equal(drive.files().size, p.manifest.entries.length + 1, 'nothing else left in the folder');
});

test('the upload mark and the pending files survive a restart: a new store over the same database resumes', async () => {
  const d = await device();
  await habit(d, 'h-one');
  const drive = new FakeDrive();
  drive.fail({ call: 'create', kind: 'offline', when: 'after', skip: 1 });
  const k = Math.ceil((await ownLines(d)).length / 2);
  assert.equal(await push(ctxOf(d, drive, { split: runsOf(k) })), 'offline');
  const again = { ...d, store: syncStore(d.core) };
  assert.equal(await push(ctxOf(again, drive, { split: runsOf(k) })), 'done');
  await assertInStep(drive, again);
  assert.equal(await readSync(d.db, 'name_id'), NAME);
});
