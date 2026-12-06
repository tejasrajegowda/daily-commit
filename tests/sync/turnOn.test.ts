import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHabit } from '../../src/record/ops/habits.ts';
import { readSetup, syncStore, vaultOrigin } from '../../src/record/ops/sync.ts';
import { sealLine, type ChangeLine } from '../../src/record/changes.ts';
import { readCertFile } from '../../src/sync/format/certFile.ts';
import { readManifest } from '../../src/sync/format/manifest.ts';
import { fileName, parseName, vaultTag, type ParsedName } from '../../src/sync/format/names.ts';
import { readSegment } from '../../src/sync/format/segment.ts';
import { readVaultFile } from '../../src/sync/format/vaultFile.ts';
import { openSyncKeys, syncIsOn } from '../../src/sync/keys/syncKeys.ts';
import { JOIN_INSTEAD, replaceAfterExport, turnOn, type TurnOnResult } from '../../src/sync/engine/turnOn.ts';
import { turnOnDeps } from '../../src/app/sync.ts';
import { importMaster } from '../../src/vault/keys.ts';
import type { Secret } from '../../src/vault/cipher.ts';
import { systemRandom } from '../../src/vault/random.ts';
import { openedRecord } from '../record/helpers.ts';
import { GOLDEN_PASSPHRASE } from '../vault/vectors.ts';
import { goldenVault } from '../vault/helpers.ts';
import { FakeDrive } from './fakeDrive.ts';

// Turning sync on (design §6.3; plan Task 5.3): Google's grant first (a cancel leaves sync off with nothing made), then
// the folder is listed before anything is made: this vault's files from another device mean "join instead"; another
// vault's files are none of this one's. Then S and VK are made with the passphrase once, the device certifies itself,
// and its whole log goes up as segments, then its manifest, its certificate and its vault file. Every step resumes:
// a turn-on cut off part-way finishes on the next try and never leaves a file twice. Invented data only.

const pass: Secret = { method: 'passphrase', text: GOLDEN_PASSPHRASE };
const golden = await goldenVault();
const TAG = await vaultTag(golden.vault.vault_id);
const masterOf = async () => importMaster(Uint8Array.from({ length: 32 }, (_, i) => i));

/** A device whose record holds the golden vault (its passphrase is known) and a few invented habits. */
async function device(habits = 3) {
  const rec = await openedRecord();
  await rec.db.vault.put(golden.vault);
  await rec.db.wrappers.bulkPut([...golden.wrappers]);
  for (let i = 0; i < habits; i++) {
    rec.clock.advance(60_000);
    const r = await createHabit(rec.core, { id: `h-${i}`, name: `CANARY-TEST habit ${i}`, kind: 'tri', days: [0, 1, 2, 3, 4, 5, 6], asked: 'evening', target: {}, tier: 'focus', startedOn: '2026-01-01' });
    if (r.kind !== 'Saved') throw new Error(r.kind);
  }
  const drive = new FakeDrive();
  return { ...rec, drive, deps: turnOnDeps(rec.core, drive, systemRandom), store: syncStore(rec.core) };
}

type Dev = Awaited<ReturnType<typeof device>>;

const named = (drive: FakeDrive): (ParsedName & { id: string; bytes: Uint8Array })[] =>
  [...drive.files()].map(([id, f]) => ({ ...parseName(f.name)!, id, bytes: f.bytes }));

const ofKind = (d: Dev, kind: ParsedName['kind']) => named(d.drive).filter(f => f.kind === kind && f.tag === TAG);

/** Every own line id in the log, in storing order. */
async function logIds(d: Dev): Promise<string[]> {
  return (await d.db.changes.orderBy('seq').toArray()).map(r => r.id);
}

/** Reads the folder back as another device of the vault would: the certificate, the manifest, every segment. */
async function readBack(d: Dev) {
  const row = (await d.db.vault.get('main'))!;
  const { master, base } = await masterOf();
  const keys = { ...(await openSyncKeys(master, row)) };
  const certs = ofKind(d, 'cert');
  assert.equal(certs.length, 1, 'one certificate file');
  const c = await readCertFile(certs[0]!.bytes, { tag: TAG, nameIdFromFile: certs[0]!.nameId!, s: keys, vkPub: keys.vkPub, vaultId: row.vault_id });
  assert.ok(!('refused' in c), 'the certificate checks against VK');
  const manifests = ofKind(d, 'manifest');
  assert.equal(manifests.length, 1, 'one manifest file');
  const m = await readManifest(manifests[0]!.bytes, { tag: TAG, nameIdFromFile: manifests[0]!.nameId!, certByName: n => (n === c.cert.nameId ? c.cert : undefined), s: keys, lastSeq: undefined });
  assert.ok(!('refused' in m), 'the manifest checks');
  const lines: string[] = [];
  for (const e of m.entries) {
    const bytes = d.drive.files().get(e.fileId)?.bytes;
    assert.ok(bytes, 'every segment the manifest names is in the folder');
    const rows = await readSegment(bytes, e, keys, { tag: TAG, nameId: c.cert.nameId });
    assert.ok(!('refused' in rows), 'every segment checks');
    lines.push(...rows.map(r => r.id));
  }
  assert.equal(ofKind(d, 'seg').length, m.entries.length, 'no segment outside the manifest');
  const vaults = ofKind(d, 'vault');
  assert.equal(vaults.length, 1, 'one vault file');
  const v = await readVaultFile(vaults[0]!.bytes);
  const body = await v.open(base);
  return { row, cert: c.cert, manifest: m, lines, vault: { header: v.header, body } };
}

const on = (r: TurnOnResult): Extract<TurnOnResult, { kind: 'On' }> => {
  if (r.kind !== 'On') throw new Error(`not on: ${JSON.stringify(r)}`);
  return r;
};

test('turn-on on an empty folder uploads the whole log, then its manifest, certificate and vault file, and ends in step', async () => {
  const d = await device();
  const before = (await d.db.vault.get('main'))!;
  const r = on(await turnOn(d.deps, pass));
  assert.equal(r.status, 'in-step');
  assert.equal(d.drive.calls[0], 'authorize');
  const back = await readBack(d);
  assert.deepEqual(back.lines, await logIds(d), 'every line of the log, once, in storing order');
  assert.equal(back.row.generation, before.generation + 1, 'S and VK made: the row one generation on');
  assert.ok(syncIsOn(back.row));
  assert.equal(back.row.sync_origin, d.core.session!.deviceId, 'a vault with no version-1 lines: this device is its origin');
  assert.equal(back.cert.device, d.core.session!.deviceId);
  assert.equal(back.cert.wordsOn, true);
  assert.equal(back.cert.serial, 1);
  assert.equal(back.manifest.device, back.cert.device);
  assert.equal(back.vault.header.generation, back.row.generation);
  assert.deepEqual(back.vault.body.row, back.row, 'the vault file carries the row as stored');
  const setup = await readSetup(d.db);
  assert.equal(setup?.nameId, back.cert.nameId);
  const state = await d.store.state();
  assert.equal(state?.listed, true);
  assert.equal(state?.pending.length, 0);
  // the held imports of M are handed back for the session: they open the row's sync keys
  await openSyncKeys(r.held.master, back.row);
  // a second turn-on finds everything published: no file is made again
  d.drive.calls.length = 0;
  assert.equal(on(await turnOn(d.deps, pass)).status, 'in-step');
  assert.ok(!d.drive.calls.includes('create') && !d.drive.calls.includes('update'), d.drive.calls.join());
});

test('turn-on where this vault already has files in the folder: refused with "join instead", nothing made here or there', async () => {
  const d = await device();
  // another device of the same vault already syncs: its certificate is in the folder
  d.drive.plant(fileName({ tag: TAG, kind: 'cert', nameId: 'ab'.repeat(16) }), new Uint8Array([1, 2, 3]));
  const before = (await d.db.vault.get('main'))!;
  const filesBefore = d.drive.files();
  const r = await turnOn(d.deps, pass);
  assert.deepEqual(r, { kind: 'JoinInstead', reason: JOIN_INSTEAD });
  assert.deepEqual(d.drive.calls, ['authorize', 'list']);
  assert.deepEqual(d.drive.files(), filesBefore);
  assert.deepEqual(await d.db.vault.get('main'), before, 'no sync keys made');
  assert.equal(await d.store.state(), undefined, 'sync stays off here');
});

test('another vault\'s files in the folder are none of this one\'s: ignored, left alone, and turn-on goes on', async () => {
  const d = await device();
  const otherTag = await vaultTag('another-vault-id-canary');
  const other = d.drive.plant(fileName({ tag: otherTag, kind: 'manifest', nameId: 'cd'.repeat(16) }), new Uint8Array([9, 9]));
  assert.equal(on(await turnOn(d.deps, pass)).status, 'in-step');
  assert.deepEqual(d.drive.files().get(other)?.bytes, new Uint8Array([9, 9]));
  await readBack(d);
});

test('6.3: a later release\'s files of this vault alone (attachment pieces, a new kind) don\'t say "join instead": turn-on goes on and leaves them', async () => {
  const d = await device();
  const future = [`dc1.${TAG}.${'ab'.repeat(16)}.att.${'e'.repeat(32)}.0001`, `dc1.${TAG}.${'ab'.repeat(16)}.att.${'e'.repeat(32)}`, `dc1.${TAG}.blobs`];
  const ids = future.map(name => d.drive.plant(name, new Uint8Array([7])));
  assert.equal(on(await turnOn(d.deps, pass)).status, 'in-step');
  for (const [i, id] of ids.entries()) assert.equal(d.drive.files().get(id)?.name, future[i]);
  await readBack(d);
});

test('Google\'s screen backed out of: sync stays off and nothing is made, in Drive or here', async () => {
  const d = await device();
  // the plugin answers a cancel (resultCode not OK) as `auth` (DriveSync.java)
  d.drive.fail({ call: 'authorize', kind: 'auth' });
  const before = (await d.db.vault.get('main'))!;
  const r = await turnOn(d.deps, pass);
  assert.deepEqual(r, { kind: 'NotAuthorized', reason: 'auth' });
  assert.deepEqual(d.drive.calls, ['authorize']);
  assert.equal(d.drive.files().size, 0);
  assert.deepEqual(await d.db.vault.get('main'), before);
  assert.equal(await readSetup(d.db), undefined);
});

test('the wrong passphrase: nothing is made, and the folder is only listed', async () => {
  const d = await device();
  const before = (await d.db.vault.get('main'))!;
  const r = await turnOn(d.deps, { method: 'passphrase', text: 'CANARY not the passphrase' });
  assert.deepEqual(r, { kind: 'WrongSecret' });
  assert.deepEqual(d.drive.calls, ['authorize', 'list']);
  assert.equal(d.drive.files().size, 0);
  assert.deepEqual(await d.db.vault.get('main'), before);
  assert.equal(await readSetup(d.db), undefined);
});

test('offline before anything is made: nothing kept, and a later try starts afresh', async () => {
  const d = await device();
  d.drive.fail({ call: 'list', kind: 'offline' });
  assert.deepEqual(await turnOn(d.deps, pass), { kind: 'NotOn', reason: 'offline' });
  assert.equal(await readSetup(d.db), undefined);
  assert.equal(on(await turnOn(d.deps, pass)).status, 'in-step');
  await readBack(d);
});

test('a turn-on cut off at every Drive call in turn resumes on the next try: in step, every line once, no file twice', async () => {
  // how many calls a whole turn-on makes, so every one of them can fail in turn, before and after (the reply lost)
  const probe = await device(3);
  on(await turnOn({ ...probe.deps, split: async rows => rows.map(r => [r]) }, pass));
  const total = probe.drive.calls.length;
  for (let at = 1; at < total; at++) {
    for (const when of ['before', 'after'] as const) {
      const d = await device(3);
      const deps = { ...d.deps, split: async (rows: readonly import('../../src/record/rows.ts').ChangeRow[]) => rows.map(r => [r]) };
      const calls: string[] = [];
      d.drive.onCall = (call, i) => {
        calls.push(call);
        if (i === at) d.drive.fail({ call, kind: 'offline', when });
      };
      const first = await turnOn(deps, pass);
      assert.ok(first.kind === 'On' || first.kind === 'NotOn', `${at} ${when}: ${JSON.stringify(first)}`);
      d.drive.onCall = undefined;
      const again = on(await turnOn(deps, pass));
      assert.equal(again.status, 'in-step', `${at} ${when}`);
      const back = await readBack(d);
      assert.deepEqual(back.lines, await logIds(d), `${at} ${when}: every line once`);
    }
  }
});

test('the vault\'s origin is the device its version-1 lines carry, never this device\'s new id after a restore', async () => {
  const d = await device(1);
  // a version-1 line from the device that made the vault, before a restore gave this one a new id
  const line: ChangeLine = { v: 1, kind: 'create', table: 'habits', ref: 'habits|h-old', changed_at: Date.UTC(2025, 11, 1), device: 'device-before-restore', field_changes: {} } as unknown as ChangeLine;
  const env = await sealLine(d.core.session!.cipher, 'line-old-v1', 'r', line);
  await d.db.changes.add({ id: 'line-old-v1', at: line.changed_at, ref: 'habits|h-old', r: env, seq: 0 });
  assert.equal(await vaultOrigin(d.core), 'device-before-restore');
  on(await turnOn(d.deps, pass));
  assert.equal((await d.db.vault.get('main'))!.sync_origin, 'device-before-restore');
});

test('a device with its own record joining a synced vault: a locked export first, and only once it is saved is the record replaced', async () => {
  const order: string[] = [];
  const done = await replaceAfterExport({
    exportLocked: async () => { order.push('export'); return 'Saved'; },
    replace: async () => { order.push('replace'); return 'replaced'; },
  });
  assert.deepEqual(order, ['export', 'replace']);
  assert.deepEqual(done, { kind: 'Replaced', value: 'replaced' });
  for (const outcome of ['Cancelled', 'NoSave', 'Failed'] as const) {
    const seen: string[] = [];
    const r = await replaceAfterExport({
      exportLocked: async () => { seen.push('export'); return outcome; },
      replace: async () => { seen.push('replace'); return 'replaced'; },
    });
    assert.deepEqual(r, { kind: 'NotExported', outcome });
    assert.deepEqual(seen, ['export'], `${outcome}: the record is never replaced without its export`);
  }
});
