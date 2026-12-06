import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sortedJson } from '../../src/vault/aad.ts';
import type { Secret } from '../../src/vault/cipher.ts';
import { importMaster } from '../../src/vault/keys.ts';
import type { StoredVault } from '../../src/vault/stored.ts';
import type { DeviceKeys } from '../../src/vault/ecKeys.ts';
import type { ApplyOptions } from '../../src/record/apply.ts';
import type { ChangeRow } from '../../src/record/rows.ts';
import { createHabit, type NewHabit } from '../../src/record/ops/habits.ts';
import { saveEntry } from '../../src/record/ops/words.ts';
import { keepRemoved, originLines, readRemoved, syncRow } from '../../src/record/ops/sync.ts';
import type { RecordCore } from '../../src/record/core.ts';
import { certSignedBytes, signCert, verifyCert, type Certificate, type SignedBlob } from '../../src/sync/keys/cert.ts';
import { devicePublicJwks, makeDeviceKeys } from '../../src/sync/keys/deviceKeys.ts';
import { addReceivedSyncKey, enableSync, openSyncKeys, sealingKeys, type SyncKeys } from '../../src/sync/keys/syncKeys.ts';
import { writeCertFile } from '../../src/sync/format/certFile.ts';
import { DRIFT_MS } from '../../src/sync/merge/hlc.ts';
import { currentS, planRekey, planRemoval, type RemovalPlan, type RemovalState } from '../../src/sync/keys/removal.ts';
import { fileName, parseName, vaultTag } from '../../src/sync/format/names.ts';
import { FileRefused, openFile } from '../../src/sync/format/sealed.ts';
import { readVaultFile, writeVaultFile } from '../../src/sync/format/vaultFile.ts';
import type { ManifestEntry } from '../../src/sync/format/manifest.ts';
import { readManifest, writeManifest } from '../../src/sync/format/manifest.ts';
import { readSegment, segmentAuthority, writeSegment, type HeldAuthority, type SegmentKind } from '../../src/sync/format/segment.ts';
import {
  isRemoved, lineWatermarks, mergeRemoved, readRemovedFile, signRemoved, unionRemoved, verifyRemoved, writeRemovedFile,
  type OriginLine, type RemovedEntry,
} from '../../src/sync/format/removed.ts';
import { openSkey, sealSkey, type SkeyInfo } from '../../src/sync/format/skey.ts';
import { readRows } from './fixtures/rows.ts';
import { openedRecord } from '../record/helpers.ts';
import { counterRandom, GOLDEN_MADE, GOLDEN_PASSPHRASE } from '../vault/vectors.ts';
import { goldenVault } from '../vault/helpers.ts';

// Removing a device (design §3.2, §3.5, §3.6; R2-1, R2-4, R2-6, R2-7, R2-19; plan Task 3.5): a removed list signed
// with VK, each removed device with its watermarks, kept on every device and only ever added to; a new sync key S′
// boxed to every device that remains; the removed device's lines relayed before its files are deleted, so a device
// joining later still converges, while the removed device can open nothing sealed after its removal. Invented ids,
// names and data only.

const T0 = GOLDEN_MADE + 86_400_000;
const REMOVED_AT = Date.parse('2026-02-01T00:00:00Z');
const PASS: Secret = { method: 'passphrase', text: GOLDEN_PASSPHRASE };
const goldenRaw = () => Uint8Array.from({ length: 32 }, (_, i) => i);
const nameOf = (n: number): string => n.toString(16).padStart(2, '0').repeat(16);
/** Fresh random bytes: new key ids must not meet the golden vault's (a counter could). */
const anyRandom = (n: number): Uint8Array<ArrayBuffer> => crypto.getRandomValues(new Uint8Array(n));

interface Vault {
  readonly row: StoredVault;
  readonly master: CryptoKey;
  readonly sync: SyncKeys;
  readonly vkPriv: CryptoKey;
  readonly tag: string;
  readonly firstS: string;
}

let vault: Promise<Vault> | undefined;
/** The golden vault with sync on: one S version and VK. */
function realVault(): Promise<Vault> {
  vault ??= (async () => {
    const { vault: v, wrappers: [passphrase, recovery] } = await goldenVault();
    const made = await enableSync({ vault: v, passphrase, recovery }, PASS, 'device-canary-origin', counterRandom(1000), T0);
    if (made.kind !== 'Saved') throw new Error('sync did not turn on');
    const { master } = await importMaster(goldenRaw());
    // nobody is removed yet: the only version is the sealing one
    const sync = sealingKeys(await openSyncKeys(master, made.value), currentS(made.value.keys.s ?? [], [], []));
    if (!sync.vkPriv) throw new Error('no VK');
    return { row: made.value, master, sync, vkPriv: sync.vkPriv, tag: await vaultTag(made.value.vault_id), firstS: made.value.keys.s![0]!.id };
  })();
  return vault;
}

interface Member {
  readonly cert: Certificate;
  readonly blob: SignedBlob;
  readonly keys: DeviceKeys;
}

/** A device of the vault: its own keys and a certificate VK signed for it. */
async function member(v: Vault, device: string, nameId: string, wordsOn = true, serial = 1): Promise<Member> {
  const { keys } = await makeDeviceKeys();
  const pub = await devicePublicJwks(keys);
  const cert: Certificate = { device, nameId, signPub: pub.sign, boxPub: pub.box, wordsOn, vaultId: v.row.vault_id, serial };
  return { cert, blob: await signCert(cert, v.vkPriv), keys };
}

/** What a full device holds to plan a removal; everything but its own keys and certificate can be overridden. */
function stateOf(v: Vault, me: Member, certs: readonly Certificate[], more: Partial<RemovalState> = {}): RemovalState {
  return {
    tag: v.tag, row: v.row, master: v.master, sync: v.sync, me: { cert: me.cert, keys: me.keys }, certs, removed: [], seen: {},
    lines: [], wiped: new Set(), folder: [], clock: { t: REMOVED_AT, c: 0 }, now: REMOVED_AT, random: anyRandom, ...more,
  };
}

function planned(p: RemovalPlan | { readonly refused: string }): RemovalPlan {
  if ('refused' in p) throw new Error(`refused: ${p.refused}`);
  return p;
}

const entryFor = (device: string, nameId: string, at: number, watermark = 1, lineWatermark = 1_000): RemovedEntry =>
  ({ device, nameId, watermark, lineWatermark, at: [at, 0] });

// ---- the removed list ----

test('a removed list signed with VK verifies; any other signature, or VK\'s certificate signature over the same body, is ignored', async () => {
  const v = await realVault();
  const entries = [entryFor('device-canary-x', nameOf(1), REMOVED_AT)];
  const blob = await signRemoved(entries, v.vkPriv);
  assert.deepEqual(await verifyRemoved(blob, v.sync.vkPub), entries);
  // a device's own key, another VK, a changed byte, and VK's signature made for a certificate
  const stranger = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const bySomeoneElse: SignedBlob = { body: blob.body, sig: new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, stranger.privateKey, new Uint8Array(blob.body))) };
  const asCert: SignedBlob = { body: blob.body, sig: new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, v.vkPriv, certSignedBytes(blob.body))) };
  const changed: SignedBlob = { body: blob.body.slice(), sig: blob.sig };
  const at = changed.body.length - 3;
  changed.body[at] = (changed.body[at] ?? 0) ^ 1;
  for (const bad of [bySomeoneElse, asCert, changed]) assert.deepEqual(await verifyRemoved(bad, v.sync.vkPub), { refused: 'signature' });
  // and VK's removed-list signature never passes as a certificate
  assert.deepEqual(await verifyCert(blob, v.sync.vkPub, v.row.vault_id), { refused: 'signature' });
  // the union skips every list VK didn't sign, never failing on one
  const forged = await signRemoved([entryFor('device-canary-a', nameOf(2), REMOVED_AT)], stranger.privateKey);
  assert.deepEqual(await unionRemoved([forged, bySomeoneElse, blob], v.sync.vkPub, []), entries);
  assert.deepEqual(await unionRemoved([forged], v.sync.vkPub, []), []);
});

test('the union holds every device any list names, settled the same way in any order: larger watermarks, the later removal', async () => {
  const v = await realVault();
  const x1 = entryFor('device-canary-x', nameOf(1), REMOVED_AT, 3, 5_000);
  const x2 = entryFor('device-canary-x', nameOf(1), REMOVED_AT + 10, 2, 9_000);
  const y = entryFor('device-canary-y', nameOf(2), REMOVED_AT + 5);
  const a = await signRemoved([x1], v.vkPriv), b = await signRemoved([y, x2], v.vkPriv);
  const want: RemovedEntry[] = [{ ...x1, watermark: 3, lineWatermark: 9_000, at: [REMOVED_AT + 10, 0] }, y];
  assert.deepEqual(await unionRemoved([a, b], v.sync.vkPub, []), want);
  assert.deepEqual(await unionRemoved([b, a], v.sync.vkPub, []), want);
  assert.deepEqual(await unionRemoved([b], v.sync.vkPub, [x1]), want);
  assert.deepEqual(mergeRemoved([y], [x2], [x1]), want);
  // the signed body is the merged, sorted list: a list naming one device twice is signed as one entry
  assert.deepEqual(await verifyRemoved(await signRemoved([x2, y, x1], v.vkPriv), v.sync.vkPub), want);
  assert.equal(isRemoved(want, { device: 'device-canary-y' }), true);
  assert.equal(isRemoved(want, { nameId: nameOf(1) }), true);
  assert.equal(isRemoved(want, { device: 'device-canary-z', nameId: nameOf(3) }), false);
  assert.deepEqual([...lineWatermarks(want)], [['device-canary-x', 9_000], ['device-canary-y', 1_000]]);
  assert.throws(() => mergeRemoved([{ ...y, extra: 1 } as unknown as RemovedEntry]), TypeError);
});

test('the removed list file: sealed under S, not signed as a file, read only when VK signed its content, for this vault', async () => {
  const v = await realVault();
  const entries = [entryFor('device-canary-x', nameOf(1), REMOVED_AT)];
  const blob = await signRemoved(entries, v.vkPriv);
  const bytes = await writeRemovedFile(blob, v.tag, v.sync);
  const read = await readRemovedFile(bytes, { tag: v.tag, s: v.sync, vkPub: v.sync.vkPub });
  assert.ok('entries' in read);
  assert.deepEqual(read.entries, entries);
  assert.deepEqual(parseName(fileName({ tag: v.tag, kind: 'removed' })), { tag: v.tag, kind: 'removed' });
  // another vault's tag in the header, a content signed by someone else, S not held
  const otherTag = await vaultTag('vault-canary-other');
  assert.deepEqual(await readRemovedFile(await writeRemovedFile(blob, otherTag, v.sync), { tag: v.tag, s: v.sync, vkPub: v.sync.vkPub }), { refused: 'vault' });
  const stranger = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const forged = await writeRemovedFile(await signRemoved(entries, stranger.privateKey), v.tag, v.sync);
  assert.deepEqual(await readRemovedFile(forged, { tag: v.tag, s: v.sync, vkPub: v.sync.vkPub }), { refused: 'signature' });
  const noS: SyncKeys = { ...v.sync, s: new Map() };
  assert.deepEqual(await readRemovedFile(bytes, { tag: v.tag, s: noS, vkPub: v.sync.vkPub }), { refused: 'key' });
});

test('the removed list kept on the device only grows: deleting the file in the folder changes nothing here', async () => {
  const v = await realVault();
  const { db } = await openedRecord();
  assert.deepEqual(await readRemoved(db), []);
  const x = entryFor('device-canary-x', nameOf(1), REMOVED_AT, 4, 4_000);
  const y = entryFor('device-canary-y', nameOf(2), REMOVED_AT + 1);
  const folder = [await signRemoved([x], v.vkPriv)];
  await keepRemoved(db, await unionRemoved(folder, v.sync.vkPub, await readRemoved(db)));
  await keepRemoved(db, [y]);
  // an older, smaller list later: nothing is taken back, no watermark goes down
  await keepRemoved(db, [{ ...x, watermark: 1, lineWatermark: 10 }]);
  assert.deepEqual(await readRemoved(db), [x, y]);
  // the folder's list is gone: the device still knows both
  assert.deepEqual(await unionRemoved([], v.sync.vkPub, await readRemoved(db)), [x, y]);
  // a kept list that won't read is never taken as empty
  const vaultId = (await db.vault.get('main'))!.vault_id;
  await db.device.put(syncRow(vaultId, 'removed', '[{"device":"x"}]'));
  await assert.rejects(readRemoved(db), /won't read|does not read/);
  // one kept under another vault isn't this vault's
  await db.device.put(syncRow('vault-canary-other', 'removed', JSON.stringify([x])));
  assert.deepEqual(await readRemoved(db), []);
});

// ---- the skey file ----

test('S′ in an skey file: each recipient opens its own box; a device given none learns only who was; the writer must be a full device', async () => {
  const v = await realVault();
  const a = await member(v, 'device-canary-a', nameOf(0xa)), b = await member(v, 'device-canary-b', nameOf(0xb));
  const c = await member(v, 'device-canary-c', nameOf(0xc), false), r = await member(v, 'device-canary-r', nameOf(0xd));
  const raw = Uint8Array.from({ length: 32 }, (_, i) => 200 - i);
  const sPrime = { id: 'SPRIMEcanaryAAAAAAAAAA', madeAt: REMOVED_AT + 1, key: raw.slice() };
  const { name, bytes } = await sealSkey(sPrime, [c.cert, b.cert], { cert: a.cert, keys: a.keys }, { tag: v.tag, s: v.sync, sId: v.firstS }, [], counterRandom(9000));
  assert.equal(name, `dc1.${v.tag}.${nameOf(0xa)}.skey.SPRIMEcanaryAAAAAAAAAA`);
  const certs = new Map([a, b, c, r].map(m => [m.cert.nameId, m.cert] as const));
  const ctx = { tag: v.tag, nameIdFromFile: nameOf(0xa), sIdFromFile: sPrime.id, s: v.sync, certByName: (n: string) => certs.get(n), removed: [], now: REMOVED_AT };
  const info: SkeyInfo = {
    sId: sPrime.id, madeAt: REMOVED_AT + 1, writer: { device: 'device-canary-a', nameId: nameOf(0xa) },
    recipients: [{ device: 'device-canary-b', nameId: nameOf(0xb) }, { device: 'device-canary-c', nameId: nameOf(0xc) }], after: [],
  };
  for (const m of [b, c]) {
    const got = await openSkey(bytes, ctx, { device: m.cert.device, nameId: m.cert.nameId, keys: m.keys });
    assert.ok('info' in got && got.key, m.cert.device);
    assert.deepEqual(got.info, info);
    assert.deepEqual([...got.key.key], [...raw]);
    assert.equal(got.key.madeAt, REMOVED_AT + 1);
  }
  // the removed device holds the S the file is sealed under, but no box: it learns who was given S′, never S′
  const forR = await openSkey(bytes, ctx, { device: r.cert.device, nameId: r.cert.nameId, keys: r.keys });
  assert.ok('info' in forR);
  assert.equal(forR.key, undefined);
  // one device's box opened with another's key: nothing
  const swapped = await openSkey(bytes, ctx, { device: b.cert.device, nameId: b.cert.nameId, keys: c.keys });
  assert.deepEqual(swapped, { refused: 'box' });
  // under another S′ id in the name, under another writer's name, from a words-off writer
  assert.deepEqual(await openSkey(bytes, { ...ctx, sIdFromFile: 'OTHERcanaryAAAAAAAAAAA' }), { refused: 'name' });
  assert.deepEqual(await openSkey(bytes, { ...ctx, nameIdFromFile: nameOf(0xb) }), { refused: 'signature' });
  const fromWordsOff = await sealSkey({ ...sPrime, key: raw.slice() }, [b.cert], { cert: c.cert, keys: c.keys }, { tag: v.tag, s: v.sync, sId: v.firstS }, []);
  assert.deepEqual(await openSkey(fromWordsOff.bytes, { ...ctx, nameIdFromFile: nameOf(0xc) }), { refused: 'cert' });
  // the writer is never a recipient, nor anyone twice
  await assert.rejects(sealSkey({ ...sPrime, key: raw.slice() }, [a.cert], { cert: a.cert, keys: a.keys }, { tag: v.tag, s: v.sync, sId: v.firstS }, []), TypeError);
  await assert.rejects(sealSkey({ ...sPrime, key: raw.slice() }, [b.cert, b.cert], { cert: a.cert, keys: a.keys }, { tag: v.tag, s: v.sync, sId: v.firstS }, []), TypeError);
  // a device the writer knows is removed is never among the recipients, and `after` names each device once
  await assert.rejects(sealSkey({ ...sPrime, key: raw.slice() }, [b.cert], { cert: a.cert, keys: a.keys }, { tag: v.tag, s: v.sync, sId: v.firstS }, [b.cert.device]), TypeError);
  await assert.rejects(sealSkey({ ...sPrime, key: raw.slice() }, [b.cert], { cert: a.cert, keys: a.keys }, { tag: v.tag, s: v.sync, sId: v.firstS }, ['device-x', 'device-x']), TypeError);
});

// ---- the current S ----

test('the current S: the newest version no removed device can hold; none when every version is held by one', () => {
  const v1 = { id: 'S1', made_at: 100 }, v2 = { id: 'S2', made_at: 300 }, v3 = { id: 'S3', made_at: 300 };
  const info = (sId: string, madeAt: number, writer: string, after: string[], ...to: string[]): SkeyInfo => ({
    sId, madeAt, writer: { device: writer, nameId: nameOf(writer.length) }, recipients: to.map((d, i) => ({ device: d, nameId: nameOf(0x20 + i + d.length) })), after,
  });
  // nobody removed: the newest (made_at, then id)
  assert.equal(currentS([v1, v2, v3], [], []), 'S3');
  // X removed: S1 was made before (a joiner got it), S2 went to the others knowing of X's removal, S3 went to X
  const x = entryFor('device-x', nameOf(0x55), 200);
  assert.equal(currentS([v1, v2, v3], [info('S2', 300, 'device-a', ['device-x'], 'device-b'), info('S3', 300, 'device-b', [], 'device-x')], [x]), 'S2');
  // a version with no skey file read: who holds it is unknown, so it isn't safe
  assert.equal(currentS([v1, v2], [], [x]), undefined);
  // made by the removed device itself
  assert.equal(currentS([v1, v2], [info('S2', 300, 'device-x', ['device-x'], 'device-a')], [x]), undefined);
  // made by a device that didn't know of the removal, whatever its time
  assert.equal(currentS([v1, v2], [info('S2', 300, 'device-a', [], 'device-b')], [x]), undefined);
  // two removed: safe only if its maker knew of both
  const y = entryFor('device-y', nameOf(0x56), 250);
  assert.equal(currentS([v1, v2], [info('S2', 300, 'device-a', ['device-x'], 'device-b')], [x, y]), undefined);
  assert.equal(currentS([v1, v2], [info('S2', 300, 'device-a', ['device-x', 'device-y'], 'device-b')], [x, y]), 'S2');
});

// ---- R3: the sealing version, the skey file's writer and time, the causal "made after" rule ----

test('R3-2: a set of sync keys seals nothing until the sealing version is chosen; the newest version is never the default', async () => {
  const v = await realVault();
  const a = await member(v, 'device-canary-a', nameOf(0xa));
  const opened = await openSyncKeys(v.master, v.row);
  assert.equal(opened.current, undefined);
  const m = { seq: 1, device: a.cert.device, serial: 1, entries: [], seen: {} };
  await assert.rejects(writeManifest(m, a.cert.nameId, v.tag, opened, a.keys.sign.privateKey), /sealing version/);
  await assert.rejects(writeSegment(await habitRows(), 'seg', a.cert.nameId, 1, v.tag, opened), /sealing version/);
  await assert.rejects(writeCertFile(a.blob, a.cert.nameId, v.tag, opened), /sealing version/);
  // the choice is the removal rule's: undefined (no safe version) refuses, a version not held refuses
  assert.throws(() => sealingKeys(opened, undefined), /no sync key version is safe/);
  assert.throws(() => sealingKeys(opened, 'NOTHELDcanaryAAAAAAAAA'), TypeError);
  const sealing = sealingKeys(opened, currentS(v.row.keys.s ?? [], [], []));
  assert.equal(sealing.current, v.firstS);
  const bytes = await writeManifest(m, a.cert.nameId, v.tag, sealing, a.keys.sign.privateKey);
  assert.ok(bytes.length > 0);
});

test('R3-2: an skey file from a removed writer is refused, and one made more than a day ahead of this device\'s clock', async () => {
  const v = await realVault();
  const a = await member(v, 'device-canary-a', nameOf(0xa)), r = await member(v, 'device-canary-r', nameOf(0xd));
  const certs = new Map([a, r].map(m => [m.cert.nameId, m.cert] as const));
  const removed = [entryFor(r.cert.device, r.cert.nameId, REMOVED_AT)];
  const now = REMOVED_AT + 60_000;
  const seal = (writer: Member, to: Member, madeAt: number) => sealSkey({ id: 'SDOUBLEcanaryAAAAAAAAA', madeAt, key: new Uint8Array(32).fill(7) }, [to.cert],
    { cert: writer.cert, keys: writer.keys }, { tag: v.tag, s: v.sync, sId: v.firstS }, [], anyRandom);
  const ctx = (writer: Member) => ({ tag: v.tag, nameIdFromFile: writer.cert.nameId, sIdFromFile: 'SDOUBLEcanaryAAAAAAAAA', s: v.sync, certByName: (n: string) => certs.get(n), removed, now });
  // R, removed but still holding the first S, its signing key and its certificate, boxes a version to A
  const fromR = await seal(r, a, now);
  assert.deepEqual(await openSkey(fromR.bytes, ctx(r), { device: a.cert.device, nameId: a.cert.nameId, keys: a.keys }), { refused: 'removed' });
  // made far ahead: a rekey after it would run past every safe time, so it is refused until the clock gets there
  const ahead = await seal(a, r, now + DRIFT_MS + 1);
  assert.deepEqual(await openSkey(ahead.bytes, { ...ctx(a), removed: [] }), { refused: 'time' });
  assert.deepEqual(await openSkey(ahead.bytes, { ...ctx(a), removed: [], now: now + 1 }), { info: { sId: 'SDOUBLEcanaryAAAAAAAAA', madeAt: now + DRIFT_MS + 1, writer: { device: a.cert.device, nameId: a.cert.nameId }, recipients: [{ device: r.cert.device, nameId: r.cert.nameId }], after: [] } });
  const edge = await seal(a, r, now + DRIFT_MS);
  assert.ok('info' in await openSkey(edge.bytes, { ...ctx(a), removed: [] }));
});

test('R3-3: the current S is decided by the removals its maker knew (signed in the skey file), never by comparing two clocks', async () => {
  const v1 = { id: 'S1', made_at: 100 };
  const holder = (device: string) => ({ device, nameId: nameOf(device.length + 0x30) });
  const info = (sId: string, madeAt: number, writer: string, after: string[], ...to: string[]): SkeyInfo =>
    ({ sId, madeAt, writer: holder(writer), recipients: to.map(holder), after });
  const t = entryFor('device-tablet', nameOf(0x77), REMOVED_AT);
  // the PC's clock runs two hours fast: it makes S2 before the tablet joins (so the tablet gets S2 in its join answer,
  // unlisted); later the phone removes the tablet. By the clocks S2 is "made after" the removal; it isn't
  const s2 = { id: 'S2', made_at: REMOVED_AT + 7_200_000 };
  assert.equal(currentS([v1, s2], [info('S2', s2.made_at, 'device-pc', [], 'device-phone')], [t]), undefined);
  // a version made by a device that knew of the removal is safe, even when that device's clock is behind it
  const s3 = { id: 'S3', made_at: REMOVED_AT - 3_600_000 };
  assert.equal(currentS([v1, s2, s3], [info('S2', s2.made_at, 'device-pc', [], 'device-phone'), info('S3', s3.made_at, 'device-phone', ['device-tablet'], 'device-pc')], [t]), 'S3');
  // still never one the removed device made or was given, whatever its maker knew
  assert.equal(currentS([v1, s3], [info('S3', s3.made_at, 'device-phone', ['device-tablet'], 'device-tablet')], [t]), undefined);
  // through the file: a removal's skey file says which removals its writer knew
  const v = await realVault();
  const a = await member(v, 'device-canary-a', nameOf(0xa)), b = await member(v, 'device-canary-b', nameOf(0xb)), r = await member(v, 'device-canary-r', nameOf(0xd));
  const earlier = entryFor('device-canary-gone', nameOf(0xe), REMOVED_AT - 50_000);
  const plan = planned(await planRemoval(r.cert.device, stateOf(v, a, [a.cert, b.cert, r.cert], { removed: [earlier] })));
  assert.deepEqual(plan.info.after, ['device-canary-gone', r.cert.device]);
  const certByName = (n: string) => [a.cert, b.cert, r.cert].find(c => c.nameId === n);
  const read = await openSkey(plan.skey.bytes, { tag: v.tag, nameIdFromFile: a.cert.nameId, sIdFromFile: plan.sId, s: v.sync, certByName, removed: [], now: REMOVED_AT });
  assert.ok('info' in read);
  assert.deepEqual(read.info, plan.info);
});

/** Some change lines to seal, made on a throwaway record. */
async function habitRows(): Promise<ChangeRow[]> {
  return habitOn(await openedRecord(), 'h-rows');
}

// ---- removal, end to end ----

const walk: NewHabit = {
  id: 'h-walk', name: 'CANARY-TEST walk', kind: 'tri', days: [0, 1, 2, 3, 4, 5, 6], asked: 'evening', target: {}, tier: 'focus', startedOn: '2026-01-01',
};

type Device = Awaited<ReturnType<typeof openedRecord>>;
const idOf = (d: Device): string => d.core.session!.deviceId;

async function mustSave(pending: Promise<{ readonly kind: string }>, what: string): Promise<void> {
  const r = await pending;
  if (r.kind !== 'Saved') throw new Error(`${what}: ${r.kind}`);
}

async function linesAfter(core: RecordCore, after: number): Promise<ChangeRow[]> {
  const rows = (await core.db.changes.toArray()).filter(r => (r.seq ?? 0) > after).sort((x, y) => (x.seq ?? 0) - (y.seq ?? 0));
  return rows.map(({ seq: _seq, ...row }) => row);
}
const lastSeq = async (core: RecordCore): Promise<number> => (await core.db.changes.orderBy('seq').last())?.seq ?? 0;

async function habitOn(d: Device, id: string): Promise<ChangeRow[]> {
  const from = await lastSeq(d.core);
  d.clock.advance(60_000);
  await mustSave(createHabit(d.core, { ...walk, id, name: `CANARY-TEST ${id}` }), id);
  return linesAfter(d.core, from);
}

async function pageOn(d: Device, id: string): Promise<ChangeRow[]> {
  const from = await lastSeq(d.core);
  d.clock.advance(60_000);
  await mustSave(saveEntry(d.core, { id, body: 'CANARY-TEST page' }), id);
  return linesAfter(d.core, from);
}

/** A segment as it travels: written under `s`'s current version, read back by a holder of `read`. */
async function travel(rows: readonly ChangeRow[], kind: SegmentKind, nameId: string, n: number, tag: string, s: SyncKeys, read: SyncKeys = s): Promise<{ rows: readonly ChangeRow[]; bytes: Uint8Array }> {
  const { bytes, digest } = await writeSegment(rows, kind, nameId, n, tag, s);
  const entry: ManifestEntry = { n, kind, fileId: `file-${kind}-${n}`, digest, lines: rows.length };
  const out = await readSegment(bytes, entry, read, { tag, nameId });
  if ('refused' in out) throw new Error(`segment refused: ${out.refused}`);
  return { rows: out, bytes };
}

async function receive(reader: Device, rows: readonly ChangeRow[], kind: SegmentKind, writer: string, held: HeldAuthority, origin: string) {
  const authority = segmentAuthority(kind, writer, held);
  if ('refused' in authority) return authority;
  const opts: ApplyOptions = { ...authority, originDevice: origin };
  const result = await reader.core.apply(rows, opts);
  if (result.kind !== 'Saved') throw new Error(`apply: ${result.kind}`);
  return result.value;
}

/** The rows of these refs as a device reads them: plain fields, stamps and opened values. */
async function rowsOf(d: Device, refs: readonly string[]): Promise<string> {
  const all = await readRows(d.core);
  return sortedJson(refs.map(ref => [ref, all.get(ref) ?? null]));
}

test('remove a device, then a new device joins: it gets the removed device\'s lines through the relays and converges; with only S and its own keys, the removed device opens nothing sealed after (a full one still holds M: R3-1)', async () => {
  const v = await realVault();
  const A = await openedRecord(), B = await openedRecord(), R = await openedRecord(), N = await openedRecord();
  const [a, b, r] = await Promise.all([member(v, idOf(A), nameOf(0xa)), member(v, idOf(B), nameOf(0xb)), member(v, idOf(R), nameOf(0xd))]);
  const c = await member(v, 'device-canary-words-off', nameOf(0xc), false);
  const certs = [a.cert, b.cert, c.cert, r.cert];
  const origin = idOf(A);
  const before: HeldAuthority = { certs, watermarks: new Map() };

  // before the removal: each writes, and A and B take each other's and R's own segments
  const rLines = [...await habitOn(R, 'h-r1'), ...await pageOn(R, 'e-r1')];
  const aLines = await habitOn(A, 'h-a1');
  const bLines = await habitOn(B, 'h-b1');
  const rSeg = await travel(rLines, 'seg', r.cert.nameId, 1, v.tag, v.sync);
  for (const [to, rows, kind, writer] of [[A, rSeg.rows, 'seg', idOf(R)], [B, rSeg.rows, 'seg', idOf(R)], [A, bLines, 'seg', idOf(B)], [B, aLines, 'seg', idOf(A)]] as const) {
    const out = await receive(to, rows, kind, writer, before, origin);
    assert.ok('kind' in out && out.refused === 0, JSON.stringify(out));
  }

  // A removes R
  const held = await originLines(A.core, new Set([idOf(R)]));
  assert.deepEqual(held.lines.map(l => l.row.id).sort(), rLines.map(l => l.id).sort());
  const folder = [
    fileName({ tag: v.tag, kind: 'manifest', nameId: r.cert.nameId }), fileName({ tag: v.tag, kind: 'seg', nameId: r.cert.nameId, n: 1 }),
    fileName({ tag: v.tag, kind: 'cert', nameId: r.cert.nameId }), fileName({ tag: v.tag, kind: 'vault', nameId: r.cert.nameId }),
    fileName({ tag: v.tag, kind: 'skey', nameId: r.cert.nameId, sId: 'OLDcanaryAAAAAAAAAAAAA' }),
    fileName({ tag: v.tag, kind: 'manifest', nameId: a.cert.nameId }), fileName({ tag: v.tag, kind: 'seg', nameId: b.cert.nameId, n: 1 }),
    fileName({ tag: await vaultTag('vault-canary-other'), kind: 'manifest', nameId: r.cert.nameId }), 'a file of something else',
  ];
  const plan = planned(await planRemoval(idOf(R), stateOf(v, a, certs, {
    seen: { [r.cert.nameId]: 1 }, lines: held.lines, wiped: held.wiped, folder,
  })));
  assert.deepEqual(plan.entry, {
    device: idOf(R), nameId: r.cert.nameId, watermark: 1, lineWatermark: Math.max(...held.lines.map(l => l.t)), at: [REMOVED_AT, 0],
  });
  assert.deepEqual(plan.entries, [plan.entry]);
  assert.deepEqual(await verifyRemoved(plan.removed, v.sync.vkPub), [plan.entry]);
  // every line of R that A holds, words line included, in A's storing order; R's files go, its certificate stays
  assert.deepEqual(plan.relays.flat().map(l => l.id), held.lines.map(l => l.row.id));
  assert.deepEqual(plan.deletes, [folder[0], folder[1], folder[4], folder[3]].sort());
  assert.equal(plan.vaultRow.generation, v.row.generation + 1);
  assert.deepEqual(plan.info.recipients.map(x => x.device).sort(), [b.cert.device, c.cert.device].sort());

  // A seals from now on under S′; R holds only the versions it had
  const syncA = await openSyncKeys(v.master, plan.vaultRow);
  const sPrimeId = currentS(plan.vaultRow.keys.s ?? [], [plan.info], plan.entries);
  assert.equal(sPrimeId, plan.sId);
  const sealing: SyncKeys = { ...syncA, current: plan.sId };
  const syncR = v.sync;
  const relay = await travel(plan.relays[0]!, 'relay', a.cert.nameId, 1, v.tag, sealing);
  await assert.rejects(openFile(relay.bytes, { s: id => syncR.s.get(id) }), (e: unknown) => e instanceof FileRefused && e.reason === 'key');
  const manifest = await writeManifest({ seq: 2, device: idOf(A), serial: 1, entries: [], seen: {} }, a.cert.nameId, v.tag, sealing, a.keys.sign.privateKey);
  const certByName = (n: string) => certs.find(x => x.nameId === n);
  assert.deepEqual(await readManifest(manifest, { tag: v.tag, nameIdFromFile: a.cert.nameId, certByName, s: syncR, lastSeq: undefined }), { refused: 'key' });
  const forR = await openSkey(plan.skey.bytes, { tag: v.tag, nameIdFromFile: a.cert.nameId, sIdFromFile: plan.sId, s: syncR, certByName, removed: [], now: REMOVED_AT }, { device: r.cert.device, nameId: r.cert.nameId, keys: r.keys });
  assert.ok('info' in forR && forR.key === undefined);
  // the only version R holds is no longer anyone's current one
  assert.equal(currentS([{ id: v.firstS, made_at: T0 }], [], plan.entries), undefined);

  // B takes S′ from its box and keeps it beside its own versions
  const forB = await openSkey(plan.skey.bytes, { tag: v.tag, nameIdFromFile: a.cert.nameId, sIdFromFile: plan.sId, s: v.sync, certByName, removed: plan.entries, now: REMOVED_AT }, { device: b.cert.device, nameId: b.cert.nameId, keys: b.keys });
  assert.ok('info' in forB && forB.key);
  const rowB = await addReceivedSyncKey(v.master, v.row, forB.key, anyRandom, REMOVED_AT);
  assert.equal(currentS(rowB.keys.s ?? [], [forB.info], plan.entries), plan.sId);
  assert.equal((await openSyncKeys(v.master, rowB)).s.has(plan.sId), true);
  assert.equal(await addReceivedSyncKey(v.master, rowB, { ...forB.key, key: new Uint8Array(32) }, anyRandom, REMOVED_AT), rowB, 'a version held already changes nothing');

  // after its removal R writes on, and publishes under its own name: no reader that knows the removal reads it
  const late = await habitOn(R, 'h-r2');
  const after: HeldAuthority = { certs, watermarks: lineWatermarks(plan.entries) };
  const rLate = await travel(late, 'seg', r.cert.nameId, 2, v.tag, syncR);
  assert.deepEqual(segmentAuthority('seg', idOf(R), after), { refused: 'removed' });
  assert.deepEqual(segmentAuthority('relay', idOf(R), after), { refused: 'removed' });
  assert.deepEqual(await receive(B, rLate.rows, 'seg', idOf(R), after, origin), { refused: 'removed' });
  // and a late line of R slipped into a relay by a device that took it is refused past the line watermark
  const lateRelay = await receive(B, late, 'relay', idOf(A), after, origin);
  assert.ok('kind' in lateRelay && lateRelay.stored === 0 && lateRelay.refused === late.length, JSON.stringify(lateRelay));

  // a new device joins (it gets every S version, the certificates and the removed list) and reads what is left in the
  // folder: A's and B's own segments and A's relay; R's files are gone
  const syncN = syncA;
  for (const [rows, kind, writer] of [
    [(await travel(aLines, 'seg', a.cert.nameId, 1, v.tag, sealing, syncN)).rows, 'seg', idOf(A)],
    [(await travel(bLines, 'seg', b.cert.nameId, 1, v.tag, v.sync, syncN)).rows, 'seg', idOf(B)],
    [(await travel(plan.relays[0]!, 'relay', a.cert.nameId, 1, v.tag, sealing, syncN)).rows, 'relay', idOf(A)],
  ] as const) {
    const out = await receive(N, rows, kind, writer, after, origin);
    assert.ok('kind' in out && out.refused === 0 && out.stored === rows.length, JSON.stringify(out));
  }
  const refs = ['habits|h-r1', 'habits|h-a1', 'habits|h-b1', 'entries|e-r1'];
  const onA = await rowsOf(A, refs);
  assert.ok(!onA.includes('null'), 'A holds every row');
  assert.equal(await rowsOf(B, refs), onA);
  assert.equal(await rowsOf(N, refs), onA);
  assert.equal(N.core.session!.model.habits.has('h-r2'), false);
});

test('R3-1, the limit stated: a removed FULL device still holds M, so the vault file hands it S′ and VK still certifies it anew; removal keeps out only a device without M', async () => {
  const v = await realVault();
  const { wrappers: [passphrase, recovery] } = await goldenVault();
  const a = await member(v, 'device-canary-a', nameOf(0xa)), r = await member(v, 'device-canary-r', nameOf(0xd));
  const plan = planned(await planRemoval(r.cert.device, stateOf(v, a, [a.cert, r.cert])));
  // the remover publishes its vault file (the row now holds S′), as every full device does after a change
  const { base } = await importMaster(goldenRaw());
  const file = await writeVaultFile(plan.vaultRow, [passphrase, recovery], a.cert.nameId, v.tag, base, { t: REMOVED_AT, c: 0 }, [plan.removed]);
  // R kept M (a full device's unlock opens it): the file opens, and S′ with it
  const rM = await importMaster(goldenRaw());
  const body = await (await readVaultFile(file)).open(rM.base);
  const rKeys = await openSyncKeys(rM.master, body.row);
  assert.equal(rKeys.s.has(plan.sId), true, 'S′ reaches a removed full device through the vault file');
  // and VK's private half came with M: it can certify a new identity, which every check accepts
  assert.ok(rKeys.vkPriv);
  const fresh = await member(v, 'device-canary-r2', nameOf(0xe));
  const minted = await signCert(fresh.cert, rKeys.vkPriv);
  assert.ok(!('refused' in await verifyCert(minted, v.sync.vkPub, v.row.vault_id)));
  // what does hold: nothing sealed under S′ opens with only the versions R had before (no M: a words-off device)
  const relay = await writeSegment(plan.relays.flat().length > 0 ? plan.relays[0]! : await habitRows(), 'relay', a.cert.nameId, 1, v.tag, sealingKeys(rKeys, plan.sId));
  await assert.rejects(openFile(relay.bytes, { s: id => v.sync.s.get(id) }), (e: unknown) => e instanceof FileRefused && e.reason === 'key');
});

test('a removal relays no words of a wiped ref, and every removed device\'s lines up to its own line watermark', async () => {
  const v = await realVault();
  const a = await member(v, 'device-canary-a', nameOf(0xa)), r = await member(v, 'device-canary-r', nameOf(0xd));
  const earlier = entryFor('device-canary-gone', nameOf(0xe), REMOVED_AT - 50_000, 2, 500);
  const env = { v: 1, k: 'k', iv: 'iv', ct: 'ct' };
  const line = (id: string, device: string, t: number, slot: 'r' | 'w', ref = `entries|${id}`): OriginLine =>
    ({ row: { id, at: t, ref, [slot]: env } as ChangeRow, device, t });
  const lines = [
    line('l1', r.cert.device, 100, 'r', 'entries|e-wiped'),
    line('l2', r.cert.device, 110, 'w', 'entries|e-wiped'),
    line('l3', r.cert.device, 120, 'w', 'entries|e-kept'),
    line('l4', 'device-canary-gone', 400, 'r'),
    line('l5', 'device-canary-gone', 600, 'r'),
  ];
  const plan = planned(await planRemoval(r.cert.device, stateOf(v, a, [a.cert, r.cert], {
    removed: [earlier], lines, wiped: new Set(['entries|e-wiped']),
  })));
  assert.deepEqual(plan.relays.flat().map(l => l.id), ['l1', 'l3', 'l4']);
  assert.equal(plan.entry.lineWatermark, 120);
  assert.deepEqual(plan.entries.map(e => e.device), ['device-canary-gone', 'device-canary-r']);
  // nothing to relay: no relay segments, and the line watermark is 0
  const none = planned(await planRemoval(r.cert.device, stateOf(v, a, [a.cert, r.cert])));
  assert.deepEqual(none.relays, []);
  assert.equal(none.entry.lineWatermark, 0);
  assert.equal(none.entry.watermark, 0);
});

test('a removal is refused on a device that isn\'t full, of itself, of a device it holds no certificate for, and of one already removed', async () => {
  const v = await realVault();
  const a = await member(v, 'device-canary-a', nameOf(0xa)), r = await member(v, 'device-canary-r', nameOf(0xd));
  const quiet = await member(v, 'device-canary-q', nameOf(0xc), false);
  const certs = [a.cert, r.cert, quiet.cert];
  assert.deepEqual(await planRemoval(r.cert.device, stateOf(v, a, certs, { sync: { ...v.sync, vkPriv: undefined } })), { refused: 'not-full' });
  assert.deepEqual(await planRemoval(r.cert.device, stateOf(v, quiet, certs)), { refused: 'not-full' });
  assert.deepEqual(await planRemoval(a.cert.device, stateOf(v, a, certs)), { refused: 'self' });
  assert.deepEqual(await planRemoval('device-canary-unknown', stateOf(v, a, certs)), { refused: 'unknown' });
  assert.deepEqual(await planRemoval(r.cert.device, stateOf(v, a, certs, { removed: [entryFor(r.cert.device, r.cert.nameId, REMOVED_AT)] })), { refused: 'already' });
  assert.deepEqual(await planRekey(stateOf(v, quiet, certs)), { refused: 'not-full' });
});

test('two full devices each remove a device while apart: the union holds both, and the next full device online makes another S', async () => {
  const v = await realVault();
  const [a, b, c, x, y] = await Promise.all([
    member(v, 'device-canary-a', nameOf(0xa)), member(v, 'device-canary-b', nameOf(0xb)), member(v, 'device-canary-c', nameOf(0xc), false),
    member(v, 'device-canary-x', nameOf(0x1)), member(v, 'device-canary-y', nameOf(0x2)),
  ]);
  const certs = [a.cert, b.cert, c.cert, x.cert, y.cert];
  // A removes X, B removes Y, neither knowing of the other's
  const byA = planned(await planRemoval(x.cert.device, stateOf(v, a, certs, { random: anyRandom })));
  const byB = planned(await planRemoval(y.cert.device, stateOf(v, b, certs, { random: anyRandom, clock: { t: REMOVED_AT + 5, c: 0 }, now: REMOVED_AT + 5 })));
  assert.ok(byA.info.recipients.some(h => h.device === y.cert.device), 'A\'s S′ went to Y');
  assert.ok(byB.info.recipients.some(h => h.device === x.cert.device), 'B\'s S′ went to X');

  // A comes back online: it reads B's removed list and B's skey file (it was given a box)
  const union = await unionRemoved([byA.removed, byB.removed], v.sync.vkPub, []);
  assert.deepEqual(union.map(e => e.device), [x.cert.device, y.cert.device]);
  const syncA = await openSyncKeys(v.master, byA.vaultRow);
  const certByName = (n: string) => certs.find(q => q.nameId === n);
  const fromB = await openSkey(byB.skey.bytes, { tag: v.tag, nameIdFromFile: b.cert.nameId, sIdFromFile: byB.sId, s: syncA, certByName, removed: union, now: REMOVED_AT + 10 }, { device: a.cert.device, nameId: a.cert.nameId, keys: a.keys });
  assert.ok('info' in fromB && fromB.key);
  const rowA = await addReceivedSyncKey(v.master, byA.vaultRow, fromB.key, anyRandom, REMOVED_AT + 10);
  const infos = [byA.info, fromB.info];
  // every version is held by a removed device: none is current
  assert.equal(currentS(rowA.keys.s ?? [], infos, union), undefined);
  const next = await planRekey(stateOf(v, a, certs, { row: rowA, sync: await openSyncKeys(v.master, rowA), removed: union, clock: { t: REMOVED_AT + 10, c: 0 }, now: REMOVED_AT + 10, random: anyRandom }));
  assert.ok(!('refused' in next));
  assert.deepEqual(next.info.recipients.map(h => h.device).sort(), [b.cert.device, c.cert.device]);
  assert.equal(currentS(next.vaultRow.keys.s ?? [], [...infos, next.info], union), next.sId);
  // B opens it from its box too, and agrees
  const forB = await openSkey(next.skey.bytes, { tag: v.tag, nameIdFromFile: a.cert.nameId, sIdFromFile: next.sId, s: v.sync, certByName, removed: union, now: REMOVED_AT + 11 }, { device: b.cert.device, nameId: b.cert.nameId, keys: b.keys });
  assert.ok('info' in forB && forB.key);
  const rowB = await addReceivedSyncKey(v.master, byB.vaultRow, forB.key, anyRandom, REMOVED_AT + 11);
  assert.equal(currentS(rowB.keys.s ?? [], [byA.info, byB.info, forB.info], union), next.sId);
  // neither removed device was given it
  for (const gone of [x, y]) {
    const got = await openSkey(next.skey.bytes, { tag: v.tag, nameIdFromFile: a.cert.nameId, sIdFromFile: next.sId, s: v.sync, certByName, removed: [], now: REMOVED_AT + 11 }, { device: gone.cert.device, nameId: gone.cert.nameId, keys: gone.keys });
    assert.ok('info' in got && got.key === undefined);
  }
});

test('6.3: a removal never names a later release\'s files of the removed device (attachment pieces, a new kind) among its deletes', async () => {
  const v = await realVault();
  const a = await member(v, 'device-canary-a', nameOf(0xa)), r = await member(v, 'device-canary-r', nameOf(0xd));
  const future = [`dc1.${v.tag}.${r.cert.nameId}.att.${'e'.repeat(32)}.0001`, `dc1.${v.tag}.${r.cert.nameId}.att.${'e'.repeat(32)}`, `dc1.${v.tag}.blobs`];
  const seg = fileName({ tag: v.tag, kind: 'seg', nameId: r.cert.nameId, n: 1 });
  const plan = planned(await planRemoval(r.cert.device, stateOf(v, a, [a.cert, r.cert], { folder: [...future, seg] })));
  assert.deepEqual(plan.deletes, [seg], 'its own files go; nothing it can\'t name');
});
