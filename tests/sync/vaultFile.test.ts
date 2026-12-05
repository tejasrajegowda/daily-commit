import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sortedJson } from '../../src/vault/aad.ts';
import type { Secret } from '../../src/vault/cipher.ts';
import { importMaster, openKeys } from '../../src/vault/keys.ts';
import type { StoredVault, StoredWrap } from '../../src/vault/stored.ts';
import { changePassphrase, unlockWithSecret, type VaultRowsIn } from '../../src/vault/vault.ts';
import { PURPOSES } from '../../src/vault/purposes.ts';
import { fileName, vaultTag } from '../../src/sync/format/names.ts';
import { BUCKETS, FileRefused, openFile, sealFile } from '../../src/sync/format/sealed.ts';
import { readCertFile, writeCertFile } from '../../src/sync/format/certFile.ts';
import {
  adoptWraps, newestVaultFile, readVaultFile, writeVaultFile, VAULT_FILE_INFO, type VaultFileHeader,
} from '../../src/sync/format/vaultFile.ts';
import { signCert, verifyCert, type Certificate, type SignedBlob } from '../../src/sync/keys/cert.ts';
import { deviceKeysHold, devicePublicJwks, makeDeviceKeys, openDeviceKeys } from '../../src/sync/keys/deviceKeys.ts';
import type { LocalIdentity } from '../../src/sync/keys/joinFlow.ts';
import { OLD_SECRET, passphraseJoin, REMOVED_DEVICE, type FolderView, type PassphraseJoined } from '../../src/sync/keys/passphraseJoin.ts';
import { DRIFT_MS } from '../../src/sync/merge/hlc.ts';
import { signRemoved, writeRemovedFile, type RemovedEntry } from '../../src/sync/format/removed.ts';
import { addSyncKey, enableSync, openSyncKeys, sealingKeys, type SyncKeys } from '../../src/sync/keys/syncKeys.ts';
import { currentS } from '../../src/sync/keys/removal.ts';
import { counterRandom, GOLDEN_CODE, GOLDEN_MADE, GOLDEN_PASSPHRASE } from '../vault/vectors.ts';
import { freshVault, goldenVault } from '../vault/helpers.ts';

// The vault file in Drive (design §3.4, §4.2, §4.3; F1, F22, R2-17; plan Task 3.4): the passphrase and
// recovery-code copies of M in its plain header, the vault row sealed under a key derived from M. A full
// device can join from the folder alone with the passphrase, certifying itself with VK; a device that sees
// a newer copy of the wraps adopts them only from a file that opens under its own M. Invented ids, names
// and passphrases only.

const T0 = GOLDEN_MADE + 86_400_000;
const DEVICE_A = 'device-canary-a';
const NAME_A = '0a'.repeat(16);
const NAME_C = '0c'.repeat(16);
const PASS: Secret = { method: 'passphrase', text: GOLDEN_PASSPHRASE };
const CODE: Secret = { method: 'recovery', text: GOLDEN_CODE };
const NEW_PASS = 'CANARY changed passphrase';
const goldenRaw = () => Uint8Array.from({ length: 32 }, (_, i) => i);
/** Adoption with nobody removed, read soon after the files were made. */
const NO_CTX = { removed: [], now: T0 + 60_000 };

/** A stand-in for the Drive folder: names to bytes, read-only to the code under test, every read counted. */
class FakeFolder implements FolderView {
  readonly files = new Map<string, Uint8Array>();
  reads = 0;
  async list(): Promise<readonly string[]> { return [...this.files.keys()].sort(); }
  async read(name: string): Promise<Uint8Array | undefined> {
    this.reads++;
    return this.files.get(name)?.slice();
  }
  snapshot(): string { return sortedJson([...this.files].map(([n, b]) => [n, Buffer.from(b).toString('hex')])); }
}

interface Home {
  readonly row: StoredVault;
  readonly wraps: readonly [StoredWrap, StoredWrap];
  readonly tag: string;
  readonly base: CryptoKey;
  readonly sync: SyncKeys;
  readonly vkPriv: CryptoKey;
  readonly certA: SignedBlob;
  readonly firstS: string;
}

async function certFor(vkPriv: CryptoKey, vaultId: string, device: string, nameId: string, wordsOn: boolean, serial = 1): Promise<SignedBlob> {
  const { keys } = await makeDeviceKeys();
  const pub = await devicePublicJwks(keys);
  const cert: Certificate = { device, nameId, signPub: pub.sign, boxPub: pub.box, wordsOn, vaultId, serial };
  return signCert(cert, vkPriv);
}

let home: Promise<Home> | undefined;
/** The golden vault with sync on and a second S version, and device A's certificate. */
function realHome(): Promise<Home> {
  home ??= (async () => {
    const { vault, wrappers: [passphrase, recovery] } = await goldenVault();
    const made = await enableSync({ vault, passphrase, recovery }, PASS, DEVICE_A, counterRandom(1000), T0);
    if (made.kind !== 'Saved') throw new Error('sync did not turn on');
    const { master, base } = await importMaster(goldenRaw());
    const firstS = made.value.keys.s?.[0]?.id ?? '';
    const row = await addSyncKey(master, made.value, counterRandom(3000), T0 + 1000);
    const sync = sealingKeys(await openSyncKeys(master, row), currentS(row.keys.s ?? [], [], []));
    if (!sync.vkPriv) throw new Error('no VK');
    return { row, wraps: [passphrase, recovery], tag: await vaultTag(row.vault_id), base, sync, vkPriv: sync.vkPriv, firstS,
      certA: await certFor(sync.vkPriv, row.vault_id, DEVICE_A, NAME_A, true) };
  })();
  return home;
}

const OTHER_PASS = 'CANARY other vault passphrase';
let other: Promise<Home> | undefined;
/** Another vault of its own (a tests build, or a vault left behind by "replace everything"). */
function otherHome(passphrase = OTHER_PASS): Promise<Home> {
  other ??= (async () => {
    const { vault, wrappers: [p, r] } = await freshVault(passphrase);
    const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));
    const made = await enableSync({ vault, passphrase: p, recovery: r }, { method: 'passphrase', text: passphrase }, 'device-canary-x', random, T0);
    if (made.kind !== 'Saved') throw new Error('sync did not turn on');
    // the raw master key is met only inside the passphrase door here: open it once more for the test's keys
    const { withRawMasterKey } = await import('../../src/vault/vault.ts');
    const opened = await withRawMasterKey({ vault: made.value, passphrase: p, recovery: r }, { method: 'passphrase', text: passphrase }, async raw => {
      const { master, base } = await importMaster(raw.slice());
      return { base, sync: sealingKeys(await openSyncKeys(master, made.value), currentS(made.value.keys.s ?? [], [], [])) };
    });
    if (opened.kind !== 'Done' || !opened.value.sync.vkPriv) throw new Error('no keys');
    const row = made.value;
    return { row, wraps: [p, r], tag: await vaultTag(row.vault_id), base: opened.value.base, sync: opened.value.sync,
      vkPriv: opened.value.sync.vkPriv, firstS: row.keys.s?.[0]?.id ?? '',
      certA: await certFor(opened.value.sync.vkPriv, row.vault_id, 'device-canary-x', '0d'.repeat(16), true) };
  })();
  return other;
}

const vaultName = (tag: string, nameId: string) => fileName({ tag, kind: 'vault', nameId });
const certName = (tag: string, nameId: string) => fileName({ tag, kind: 'cert', nameId });

/** Device A's folder: its vault file and its certificate file, the certificate sealed under the OLDER S version. */
async function folderOfA(h: Home): Promise<FakeFolder> {
  const folder = new FakeFolder();
  folder.files.set(vaultName(h.tag, NAME_A), await writeVaultFile(h.row, h.wraps, NAME_A, h.tag, h.base, { t: T0, c: 0 }, []));
  const olderOnly: SyncKeys = { ...h.sync, current: h.firstS };
  folder.files.set(certName(h.tag, NAME_A), await writeCertFile(h.certA, NAME_A, h.tag, olderOnly));
  return folder;
}

function joined(r: Awaited<ReturnType<typeof passphraseJoin>>): PassphraseJoined {
  if (r.kind !== 'Saved') throw new Error(`not joined: ${JSON.stringify(r)}`);
  return r.value;
}

const fixedIds = (id = 'device-canary-b') => {
  const calls: string[] = [];
  return { calls, newDeviceId: () => { calls.push(id); return id; } };
};

// ---- the file ----

test('the vault file: the copies of M (what opens them) and the generation plain, the row sealed under a key from M, padded to a bucket', async () => {
  const h = await realHome();
  assert.equal(VAULT_FILE_INFO, PURPOSES.vaultFile);
  const bytes = await writeVaultFile(h.row, h.wraps, NAME_A, h.tag, h.base, { t: T0, c: 3 }, []);
  const hlen = new DataView(bytes.buffer, bytes.byteOffset).getUint32(0);
  const headerText = new TextDecoder().decode(bytes.subarray(4, 4 + hlen));
  assert.ok(BUCKETS.includes(bytes.length - 4 - hlen - 12 - 16), 'the sealed part is a bucket');
  // nothing of the row is plain: not its id, not its key wraps
  assert.ok(!headerText.includes(h.row.vault_id));
  assert.ok(!headerText.includes(h.row.keys.w.wrap.ct));
  assert.ok(!headerText.includes(h.row.keys.s?.[0]?.wrap.ct ?? '?'));
  const read = await readVaultFile(bytes);
  const opens = h.wraps.map(w => ({ method: w.method, kid: w.kid, kdf: w.kdf, iv: w.iv, ct: w.ct }));
  assert.deepEqual(read.header, { f: 1, kind: 'vault', tag: h.tag, name: NAME_A, generation: h.row.generation, wraps: opens });
  assert.equal(sortedJson(read.header), headerText);
  assert.deepEqual(await read.open(h.base), { row: h.row, wraps: h.wraps, at: { t: T0, c: 3 }, removed: [] });
});

test('the vault file is refused: a newer format, a changed header, another master key, a frame that is not one', async () => {
  const h = await realHome();
  const o = await otherHome();
  const bytes = await writeVaultFile(h.row, h.wraps, NAME_A, h.tag, h.base, { t: T0, c: 0 }, []);
  const hlen = new DataView(bytes.buffer, bytes.byteOffset).getUint32(0);
  const header = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + hlen))) as Record<string, unknown>;
  const reframe = (h2: unknown, text = sortedJson(h2)) => {
    const hb = new TextEncoder().encode(text);
    const out = new Uint8Array(4 + hb.length + bytes.length - 4 - hlen);
    new DataView(out.buffer).setUint32(0, hb.length);
    out.set(hb, 4);
    out.set(bytes.subarray(4 + hlen), 4 + hb.length);
    return out;
  };
  const refused = (reason: string) => (e: unknown) => e instanceof FileRefused && e.reason === reason;
  await assert.rejects(readVaultFile(reframe({ ...header, f: 2 })), refused('version'));
  await assert.rejects(readVaultFile(reframe(header, JSON.stringify(header, null, 1))), refused('shape'), 'not its sorted JSON');
  await assert.rejects(readVaultFile(reframe({ ...header, kind: 'cert' })), refused('shape'));
  await assert.rejects(readVaultFile(reframe({ ...header, wraps: [h.wraps[0]] })), refused('shape'), 'both copies or nothing');
  await assert.rejects(readVaultFile(reframe({ ...header, extra: 1 })), refused('shape'));
  await assert.rejects(readVaultFile(bytes.subarray(0, bytes.length - 1)), refused('size'));
  await assert.rejects(readVaultFile(reframe({ ...header, at: [T0, 0] })), refused('shape'), 'no reading in the header');
  // a header changed in a way that still reads: the seal fails at open
  const moved = await readVaultFile(reframe({ ...header, generation: (header.generation as number) + 1 }));
  await assert.rejects(moved.open(h.base), refused('seal'));
  await assert.rejects((await readVaultFile(reframe({ ...header, name: NAME_C }))).open(h.base), refused('seal'));
  // another vault's master key opens nothing
  await assert.rejects((await readVaultFile(bytes)).open(o.base), refused('seal'));
  // the writer refuses what a reader would refuse
  await assert.rejects(writeVaultFile(h.row, h.wraps, NAME_A, o.tag, h.base, { t: T0, c: 0 }, []), TypeError, 'another vault\'s tag');
  await assert.rejects(writeVaultFile(h.row, [h.wraps[1], h.wraps[0]], NAME_A, h.tag, h.base, { t: T0, c: 0 }, []), TypeError);
  await assert.rejects(writeVaultFile(h.row, o.wraps, NAME_A, h.tag, h.base, { t: T0, c: 0 }, []), TypeError, 'copies of another master key');
  await assert.rejects(writeVaultFile(h.row, h.wraps, 'not-a-name', h.tag, h.base, { t: T0, c: 0 }, []), TypeError);
  const { master } = await importMaster(goldenRaw());
  await assert.rejects(writeVaultFile(h.row, h.wraps, NAME_A, h.tag, master, { t: T0, c: 0 }, []), TypeError, 'M\'s HKDF import only');
});

test('the newest vault file: the highest generation, then the larger name id, of this vault only (the reading is sealed)', async () => {
  const h = await realHome();
  const o = await otherHome();
  const head = (tag: string, name: string, generation: number): VaultFileHeader =>
    ({ f: 1, kind: 'vault', tag, name, generation, wraps: h.wraps });
  const files = [
    head(h.tag, NAME_A, 3),
    head(h.tag, NAME_C, 4),
    head(h.tag, '0e'.repeat(16), 4),
    head(o.tag, '0f'.repeat(16), 99),
  ];
  assert.equal(newestVaultFile(files, h.tag)?.name, '0e'.repeat(16));
  assert.equal(newestVaultFile(files, o.tag)?.name, '0f'.repeat(16));
  assert.equal(newestVaultFile(files.slice(0, 2), h.tag)?.name, NAME_C);
  assert.equal(newestVaultFile(files, '00'.repeat(10)), undefined);
  // the same set in any order gives the same answer
  assert.equal(newestVaultFile([...files].reverse(), h.tag)?.name, '0e'.repeat(16));
});

test('a certificate file: sealed under S, its VK signature is what counts, its name must be its own', async () => {
  const h = await realHome();
  const o = await otherHome();
  const bytes = await writeCertFile(h.certA, NAME_A, h.tag, h.sync);
  const ctx = { tag: h.tag, nameIdFromFile: NAME_A, s: h.sync, vkPub: h.sync.vkPub, vaultId: h.row.vault_id };
  const read = await readCertFile(bytes, ctx);
  assert.ok('cert' in read);
  assert.equal(read.cert.device, DEVICE_A);
  assert.deepEqual(read.blob, h.certA);
  assert.deepEqual(await readCertFile(bytes, { ...ctx, nameIdFromFile: NAME_C }), { refused: 'name' });
  assert.deepEqual(await readCertFile(bytes, { ...ctx, tag: o.tag }), { refused: 'vault' });
  // a certificate signed with another vault's VK, sealed under this S: refused
  const forged = await writeCertFile(await certFor(o.vkPriv, h.row.vault_id, 'device-canary-m', NAME_C, true), NAME_C, h.tag, h.sync);
  assert.deepEqual(await readCertFile(forged, { ...ctx, nameIdFromFile: NAME_C }), { refused: 'cert' });
  // a certificate filed under a name that isn't the one it names
  const misfiled = await writeCertFile(h.certA, NAME_C, h.tag, h.sync);
  assert.deepEqual(await readCertFile(misfiled, { ...ctx, nameIdFromFile: NAME_C }), { refused: 'name' });
  // under an S version this device doesn't hold
  assert.deepEqual(await readCertFile(bytes, { ...ctx, s: o.sync }), { refused: 'key' });
});

// ---- joining by passphrase from the folder alone (F1) ----

test('F1: a full device joins by passphrase from a folder with no other device online: W, R, every S, VK, and a certificate it made itself', async () => {
  const h = await realHome();
  const folder = await folderOfA(h);
  const ids = fixedIds();
  const r = joined(await passphraseJoin(folder, PASS, counterRandom(5000), ids));
  assert.equal(r.rejoin, false);
  assert.equal(r.vaultId, h.row.vault_id);
  assert.equal(r.origin, DEVICE_A);
  assert.equal(r.deviceId, 'device-canary-b');
  assert.match(r.nameId, /^[0-9a-f]{32}$/);
  assert.notEqual(r.nameId, NAME_A);
  assert.equal(r.wordsOn, true);
  assert.deepEqual(r.vaultRow, h.row);
  assert.deepEqual(r.wraps, h.wraps);
  assert.deepEqual(r.wrapsAt, { t: T0, c: 0 });
  assert.deepEqual(r.seen, {});
  assert.deepEqual(r.removed, []);
  // M, as it will enrol its own unlock with: it opens W and R, every S version and both halves of VK
  if (r.atRest.kind !== 'full') throw new Error('a passphrase join makes a full device');
  const opened = await openKeys(r.atRest.master.slice(), r.vaultRow);
  assert.equal(opened.kid, h.row.kid);
  const { master, base } = await importMaster(r.atRest.master.slice());
  const sync = await openSyncKeys(master, r.vaultRow);
  assert.equal(sync.s.size, 2, 'every S version');
  assert.ok(sync.vkPriv);
  // its device keys are sealed under M and are the keys its certificate names
  const device = await openDeviceKeys(r.atRest.devkeys, base);
  assert.equal(await deviceKeysHold(device), true);
  const pub = await devicePublicJwks(r.device);
  assert.deepEqual(await devicePublicJwks(device), pub);
  // its certificate: signed with the vault's VK, serial 1, words on, its own ids and keys
  const cert = await verifyCert(r.certBlob, h.sync.vkPub, h.row.vault_id);
  assert.ok(!('refused' in cert));
  assert.deepEqual(cert, { device: 'device-canary-b', nameId: r.nameId, signPub: pub.sign, boxPub: pub.box, wordsOn: true, vaultId: h.row.vault_id, serial: 1 });
  assert.deepEqual(r.cert, cert);
  // A's certificate came from the folder (sealed under the older S), checked against VK
  assert.deepEqual([...r.certs.keys()].sort(), [DEVICE_A, 'device-canary-b']);
  assert.equal(r.certBlobs.length, 2);
  for (const blob of r.certBlobs) assert.ok(!('refused' in await verifyCert(blob, r.vkPub, h.row.vault_id)));
  assert.deepEqual(ids.calls, ['device-canary-b']);
  assert.equal(r.atRest.master.length, 32);
});

test('F1: the recovery code joins the same way', async () => {
  const h = await realHome();
  const r = joined(await passphraseJoin(await folderOfA(h), CODE, counterRandom(6000), fixedIds()));
  assert.deepEqual(r.vaultRow, h.row);
  if (r.atRest.kind !== 'full') throw new Error('full');
  assert.equal((await openKeys(r.atRest.master.slice(), r.vaultRow)).kid, h.row.kid);
  assert.equal(r.cert.serial, 1);
  // written with the code mistyped as people do (lowercase, dashes): still the same code
  const loose = { method: 'recovery' as const, text: GOLDEN_CODE.toLowerCase().replaceAll(' ', '-') };
  assert.equal((await passphraseJoin(await folderOfA(h), loose, counterRandom(6100), fixedIds())).kind, 'Saved');
});

test('a wrong passphrase or code is refused, and nothing is made or written', async () => {
  const h = await realHome();
  const folder = await folderOfA(h);
  const before = folder.snapshot();
  const ids = fixedIds();
  assert.deepEqual(await passphraseJoin(folder, { method: 'passphrase', text: 'CANARY not the passphrase' }, counterRandom(7000), ids), { kind: 'WrongSecret' });
  assert.deepEqual(await passphraseJoin(folder, { method: 'recovery', text: 'not a code' }, counterRandom(7100), ids), { kind: 'WrongSecret' });
  // a well-formed code of another vault
  const o = await freshVault('CANARY a third passphrase');
  assert.deepEqual(await passphraseJoin(folder, { method: 'recovery', text: o.recoveryCode }, counterRandom(7200), ids), { kind: 'WrongSecret' });
  assert.equal(folder.snapshot(), before, 'the folder is unchanged');
  assert.deepEqual(ids.calls, [], 'no device id was made');
  // an empty folder, or one with only certificate files: nothing to join
  const empty = new FakeFolder();
  const none = await passphraseJoin(empty, PASS, counterRandom(7300), ids);
  assert.equal(none.kind, 'Invalid');
});

test('a folder holding two vaults: the passphrase picks the vault it opens; another vault\'s files are never used', async () => {
  const h = await realHome();
  const o = await otherHome();
  const folder = await folderOfA(h);
  folder.files.set(vaultName(o.tag, '0d'.repeat(16)), await writeVaultFile(o.row, o.wraps, '0d'.repeat(16), o.tag, o.base, { t: T0 + 50_000, c: 0 }, []));
  folder.files.set(certName(o.tag, '0d'.repeat(16)), await writeCertFile(o.certA, '0d'.repeat(16), o.tag, o.sync));
  // names that are not ours are ignored, whatever they hold
  folder.files.set(`dc1.${h.tag}.${NAME_C}.vault.old`, new Uint8Array([1, 2, 3]));
  folder.files.set('notes.txt', new Uint8Array([4]));
  const mine = joined(await passphraseJoin(folder, PASS, counterRandom(8000), fixedIds()));
  assert.equal(mine.vaultId, h.row.vault_id);
  assert.deepEqual([...mine.certs.keys()].sort(), [DEVICE_A, 'device-canary-b']);
  const theirs = joined(await passphraseJoin(folder, { method: 'passphrase', text: OTHER_PASS }, counterRandom(8100), fixedIds()));
  assert.equal(theirs.vaultId, o.row.vault_id);
  assert.deepEqual([...theirs.certs.keys()].sort(), ['device-canary-b', 'device-canary-x']);
});

test('after a passphrase change the old one no longer joins: it opens only older copies, and says so (R3-5)', async () => {
  const h = await realHome();
  const rows: VaultRowsIn = { vault: h.row, passphrase: h.wraps[0], recovery: h.wraps[1] };
  const changed = await changePassphrase(rows, PASS, NEW_PASS, counterRandom(9000), T0 + 5000);
  if (changed.kind !== 'Done') throw new Error('no change');
  const rowA: StoredVault = { ...h.row, generation: h.row.generation + 1, updated_at: T0 + 5000 };
  const folder = await folderOfA(h);
  // device C, not yet in step, still holds the old copies under the older generation
  folder.files.set(vaultName(h.tag, NAME_C), await writeVaultFile(h.row, h.wraps, NAME_C, h.tag, h.base, { t: T0, c: 0 }, []));
  folder.files.set(vaultName(h.tag, NAME_A), await writeVaultFile(rowA, [changed.value, h.wraps[1]], NAME_A, h.tag, h.base, { t: T0 + 5000, c: 0 }, []));
  assert.deepEqual(await passphraseJoin(folder, PASS, counterRandom(9100), fixedIds()), { kind: 'Invalid', reason: OLD_SECRET });
  const r = joined(await passphraseJoin(folder, { method: 'passphrase', text: NEW_PASS }, counterRandom(9200), fixedIds()));
  assert.equal(r.vaultRow.generation, rowA.generation);
  assert.deepEqual(r.wraps, [changed.value, h.wraps[1]]);
});

test('a newest vault file whose body is damaged, or that needs a newer app, is refused as such', async () => {
  const h = await realHome();
  const folder = await folderOfA(h);
  const name = vaultName(h.tag, NAME_A);
  const good = folder.files.get(name)!;
  const broken = good.slice();
  broken[broken.length - 1]! ^= 0x01;
  folder.files.set(name, broken);
  assert.deepEqual(await passphraseJoin(folder, PASS, counterRandom(9300), fixedIds()), { kind: 'Refused', reason: 'damaged' });
  // a newer format than this app reads, and nothing else: "needs a newer app"
  const hlen = new DataView(good.buffer, good.byteOffset).getUint32(0);
  const header = JSON.parse(new TextDecoder().decode(good.subarray(4, 4 + hlen))) as Record<string, unknown>;
  const hb = new TextEncoder().encode(sortedJson({ ...header, f: 2 }));
  const newer = new Uint8Array(4 + hb.length + good.length - 4 - hlen);
  new DataView(newer.buffer).setUint32(0, hb.length);
  newer.set(hb, 4);
  newer.set(good.subarray(4 + hlen), 4 + hb.length);
  folder.files.set(name, newer);
  assert.deepEqual(await passphraseJoin(folder, PASS, counterRandom(9400), fixedIds()), { kind: 'Refused', reason: 'newer-app' });
});

test('a re-join by passphrase keeps the device id and name id and takes the next serial; a words-off device or a taken name id is refused', async () => {
  const h = await realHome();
  const folder = await folderOfA(h);
  const local: LocalIdentity = { vaultId: h.row.vault_id, deviceId: DEVICE_A, nameId: NAME_A, seen: { [NAME_C]: 4 }, generation: h.row.generation, vkPub: h.row.keys.v?.pub, wordsOn: true };
  const ids = fixedIds();
  const r = joined(await passphraseJoin(folder, PASS, counterRandom(10_000), { ...ids, local }));
  assert.equal(r.rejoin, true);
  assert.equal(r.deviceId, DEVICE_A);
  assert.equal(r.nameId, NAME_A);
  assert.equal(r.cert.serial, 2);
  assert.deepEqual(r.seen, { [NAME_C]: 4 });
  assert.deepEqual(ids.calls, [], 'no new device id');
  assert.equal(r.certs.get(DEVICE_A)?.serial, 2, 'the new certificate replaces the old');
  assert.equal(r.certBlobs.length, 1);
  // a record of the same vault id under another vault key (an insider's vault): refused
  const other = await otherHome();
  assert.equal((await passphraseJoin(folder, PASS, counterRandom(10_100), { ...ids, local: { ...local, vkPub: other.row.keys.v?.pub } })).kind, 'Invalid');
  // a vault row older than its record's
  assert.equal((await passphraseJoin(folder, PASS, counterRandom(10_200), { ...ids, local: { ...local, generation: h.row.generation + 1 } })).kind, 'Invalid');
  // a words-off device never joins by passphrase (it would bring M onto it), by its record or by its certificate
  assert.equal((await passphraseJoin(folder, PASS, counterRandom(10_300), { ...ids, local: { ...local, wordsOn: false } })).kind, 'Invalid');
  const offFolder = await folderOfA(h);
  offFolder.files.set(certName(h.tag, NAME_A), await writeCertFile(await certFor(h.vkPriv, h.row.vault_id, DEVICE_A, NAME_A, false), NAME_A, h.tag, h.sync));
  assert.equal((await passphraseJoin(offFolder, PASS, counterRandom(10_400), { ...ids, local: { ...local, wordsOn: undefined } })).kind, 'Invalid');
  // a name id another device's certificate holds
  assert.equal((await passphraseJoin(folder, PASS, counterRandom(10_500), { ...ids, local: { ...local, deviceId: 'device-canary-z' } })).kind, 'Invalid');
  // a record of another vault is no re-join: a fresh device id and name id
  const fresh = joined(await passphraseJoin(folder, PASS, counterRandom(10_600), { ...fixedIds('device-canary-n'), local: { ...local, vaultId: other.row.vault_id } }));
  assert.equal(fresh.rejoin, false);
  assert.equal(fresh.deviceId, 'device-canary-n');
  assert.notEqual(fresh.nameId, NAME_A);
});

test('a passphrase join reads the folder\'s removed lists against VK: a removed device never re-joins under its old id, and its certificate is kept (Task 3.5, K10)', async () => {
  const h = await realHome();
  const GONE = 'device-canary-gone', NAME_GONE = '0e'.repeat(16);
  const entry: RemovedEntry = { device: GONE, nameId: NAME_GONE, watermark: 3, lineWatermark: T0, at: [T0 + 5, 0] };
  const folder = await folderOfA(h);
  folder.files.set(certName(h.tag, NAME_GONE), await writeCertFile(await certFor(h.vkPriv, h.row.vault_id, GONE, NAME_GONE, true), NAME_GONE, h.tag, h.sync));
  const listName = fileName({ tag: h.tag, kind: 'removed' });
  folder.files.set(listName, await writeRemovedFile(await signRemoved([entry], h.vkPriv), h.tag, h.sync));
  // a new device: it gets the list, and the removed device's certificate stays among those it holds (its relayed lines are judged by it)
  const fresh = joined(await passphraseJoin(folder, PASS, counterRandom(11_000), fixedIds('device-canary-n')));
  assert.deepEqual(fresh.removedEntries, [entry]);
  assert.equal(fresh.removed.length, 1);
  assert.equal(fresh.certs.get(GONE)?.nameId, NAME_GONE);
  // the removed device itself, re-joining under its old id: refused, and nothing made
  const local: LocalIdentity = { vaultId: h.row.vault_id, deviceId: GONE, nameId: NAME_GONE, seen: {}, generation: h.row.generation, vkPub: h.row.keys.v?.pub, wordsOn: true };
  const before = folder.snapshot();
  assert.deepEqual(await passphraseJoin(folder, PASS, counterRandom(11_100), { ...fixedIds(), local }), { kind: 'Invalid', reason: REMOVED_DEVICE });
  assert.equal(folder.snapshot(), before);
  // the list gone from the folder: the list its own record kept still refuses it
  folder.files.delete(listName);
  assert.deepEqual(await passphraseJoin(folder, PASS, counterRandom(11_200), { ...fixedIds(), local: { ...local, removed: [entry] } }), { kind: 'Invalid', reason: REMOVED_DEVICE });
  // a list in the folder that VK didn't sign is left out
  const stranger = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  folder.files.set(listName, await writeRemovedFile(await signRemoved([entry], stranger.privateKey), h.tag, h.sync));
  const unlisted = joined(await passphraseJoin(folder, PASS, counterRandom(11_300), { ...fixedIds(), local }));
  assert.deepEqual(unlisted.removedEntries, []);
  assert.deepEqual(unlisted.removed, []);
  assert.equal(unlisted.deviceId, GONE);
});

// ---- adopting wraps ----

test('wraps are adopted only from a vault file that opens under this device\'s own M', async () => {
  const h = await realHome();
  const o = await otherHome();
  const held = { wraps: h.wraps, at: { t: T0, c: 0 } };
  const theirs = await writeVaultFile(o.row, o.wraps, '0d'.repeat(16), o.tag, o.base, { t: T0 + 9000, c: 0 }, []);
  assert.deepEqual(await adoptWraps(h.row, h.base, theirs, held, NO_CTX), { refused: 'not-our-master' });
  // an insider's vault under this vault's id (and so its tag), with its own master key: the body won't open under mine
  const insider: StoredVault = { ...o.row, vault_id: h.row.vault_id };
  const forged = await writeVaultFile(insider, o.wraps, '0d'.repeat(16), h.tag, o.base, { t: T0 + 9000, c: 0 }, []);
  assert.deepEqual(await adoptWraps(h.row, h.base, forged, held, NO_CTX), { refused: 'not-our-master' });
  // the same insider copying everything plain about this vault (its id, its master key's id, the copies of M
  // from a header in the folder) over a row sealed under its own master key: only the seal tells, and it fails
  const copied = await writeVaultFile({ ...o.row, vault_id: h.row.vault_id, kid: h.row.kid }, h.wraps, '0d'.repeat(16), h.tag, o.base, { t: T0 + 9000, c: 0 }, []);
  assert.deepEqual(await adoptWraps(h.row, h.base, copied, held, NO_CTX), { refused: 'not-our-master' });
  // the wraps of another master key put in front of this vault's own body: refused before anything is taken
  const mine = await writeVaultFile(h.row, h.wraps, NAME_C, h.tag, h.base, { t: T0 + 9000, c: 0 }, []);
  const hlen = new DataView(mine.buffer, mine.byteOffset).getUint32(0);
  const header = JSON.parse(new TextDecoder().decode(mine.subarray(4, 4 + hlen))) as Record<string, unknown>;
  const hb = new TextEncoder().encode(sortedJson({ ...header, wraps: o.wraps }));
  const swapped = new Uint8Array(4 + hb.length + mine.length - 4 - hlen);
  new DataView(swapped.buffer).setUint32(0, hb.length);
  swapped.set(hb, 4);
  swapped.set(mine.subarray(4 + hlen), 4 + hb.length);
  assert.deepEqual(await adoptWraps(h.row, h.base, swapped, held, NO_CTX), { refused: 'not-our-master' });
  assert.deepEqual(await adoptWraps(h.row, h.base, new Uint8Array([0, 0, 0, 9, 1]), held, NO_CTX), { refused: 'not-our-master' });
});

test('a passphrase change on device A: device B adopts the new copies once, says so once, and opens with the new passphrase', async () => {
  const h = await realHome();
  const rows: VaultRowsIn = { vault: h.row, passphrase: h.wraps[0], recovery: h.wraps[1] };
  const changed = await changePassphrase(rows, PASS, NEW_PASS, counterRandom(11_000), T0 + 7000);
  if (changed.kind !== 'Done') throw new Error('no change');
  const rowA: StoredVault = { ...h.row, generation: h.row.generation + 1, updated_at: T0 + 7000 };
  const wrapsA = [changed.value, h.wraps[1]] as const;
  const fileA = await writeVaultFile(rowA, wrapsA, NAME_A, h.tag, h.base, { t: T0 + 7000, c: 0 }, []);

  // B: same vault, its own copy of the row, holding the old copies since its last file
  let rowB = h.row;
  let heldB = { wraps: h.wraps as readonly StoredWrap[], at: { t: T0, c: 0 } };
  const first = await adoptWraps(rowB, h.base, fileA, heldB, NO_CTX);
  assert.ok(!('refused' in first));
  assert.equal(first.changed, true, 'adopted: say so once');
  assert.deepEqual(first.wraps, wrapsA);
  assert.deepEqual(first.at, { t: T0 + 7000, c: 0 });
  assert.equal(first.generation, rowB.generation + 1, 'a new copy of M moves the generation on');
  rowB = { ...rowB, generation: first.generation };
  heldB = { wraps: first.wraps, at: first.at! };
  // the same file again: nothing to say
  const again = await adoptWraps(rowB, h.base, fileA, heldB, NO_CTX);
  assert.ok(!('refused' in again));
  assert.equal(again.changed, false);
  assert.equal(again.generation, rowB.generation);
  // B now opens with the new passphrase only
  const unlockB = (text: string) => unlockWithSecret({ vault: rowB, passphrase: heldB.wraps[0]!, recovery: heldB.wraps[1]! }, { method: 'passphrase', text });
  assert.equal((await unlockB(NEW_PASS)).kind, 'Unlocked');
  assert.deepEqual(await unlockB(GOLDEN_PASSPHRASE), { kind: 'WrongSecret' });
  // B publishes its own file with the adopted copies; A reading it changes nothing
  const fileB = await writeVaultFile(rowB, heldB.wraps, NAME_C, h.tag, h.base, heldB.at, []);
  const atA = await adoptWraps(rowA, h.base, fileB, { wraps: wrapsA, at: { t: T0 + 7000, c: 0 } }, NO_CTX);
  assert.ok(!('refused' in atA));
  assert.equal(atA.changed, false);
  // an older file (B's from before) never takes the new copies back
  const oldB = await writeVaultFile(h.row, h.wraps, NAME_C, h.tag, h.base, { t: T0, c: 0 }, []);
  const back = await adoptWraps(rowB, h.base, oldB, heldB, NO_CTX);
  assert.ok(!('refused' in back));
  assert.equal(back.changed, false);
  assert.deepEqual(back.wraps, wrapsA);
});

test('a device holding no copy of M yet (joined by approval) takes the first copies at the writer\'s generation, never one above it, with nothing to say', async () => {
  const h = await realHome();
  const rowA: StoredVault = { ...h.row, generation: h.row.generation + 2 };
  const fileA = await writeVaultFile(rowA, h.wraps, NAME_A, h.tag, h.base, { t: T0 + 5000, c: 0 }, []);
  const first = await adoptWraps(h.row, h.base, fileA, { wraps: [] }, NO_CTX);
  assert.ok(!('refused' in first));
  assert.equal(first.first, true, 'the first copies: no passphrase change to say');
  assert.equal(first.changed, true, 'kept, and its own vault file goes up');
  assert.deepEqual(first.wraps, h.wraps);
  assert.deepEqual(first.at, { t: T0 + 5000, c: 0 });
  assert.equal(first.generation, rowA.generation, 'the writer\'s generation, not one above it');
  // a row already ahead of the writer's keeps its own
  const ahead = await adoptWraps({ ...h.row, generation: rowA.generation + 3 }, h.base, fileA, { wraps: [] }, NO_CTX);
  assert.ok(!('refused' in ahead));
  assert.equal(ahead.generation, rowA.generation + 3);
});

test('two passphrase changes made apart: every device ends with the later one, whatever order the files are read in', async () => {
  const h = await realHome();
  const rows: VaultRowsIn = { vault: h.row, passphrase: h.wraps[0], recovery: h.wraps[1] };
  const a = await changePassphrase(rows, PASS, 'CANARY change on A', counterRandom(12_000), T0 + 1);
  const b = await changePassphrase(rows, PASS, 'CANARY change on B', counterRandom(12_500), T0 + 2);
  if (a.kind !== 'Done' || b.kind !== 'Done') throw new Error('no change');
  const row = { ...h.row, generation: h.row.generation + 1 };
  const heldA = { wraps: [a.value, h.wraps[1]] as const, at: { t: T0 + 100, c: 0 } };
  const heldB = { wraps: [b.value, h.wraps[1]] as const, at: { t: T0 + 200, c: 0 } };
  const fileA = await writeVaultFile(row, heldA.wraps, NAME_A, h.tag, h.base, heldA.at, []);
  const fileB = await writeVaultFile(row, heldB.wraps, NAME_C, h.tag, h.base, heldB.at, []);
  const onA = await adoptWraps(row, h.base, fileB, heldA, NO_CTX);
  const onB = await adoptWraps(row, h.base, fileA, heldB, NO_CTX);
  assert.ok(!('refused' in onA) && !('refused' in onB));
  assert.equal(onA.changed, true);
  assert.equal(onB.changed, false);
  assert.deepEqual(onA.wraps, heldB.wraps);
  assert.deepEqual(onB.wraps, heldB.wraps);
  // and the joiner, at equal generation, takes the later one too
  const folder = new FakeFolder();
  folder.files.set(vaultName(h.tag, NAME_A), fileA);
  folder.files.set(vaultName(h.tag, NAME_C), fileB);
  const joinedB = joined(await passphraseJoin(folder, { method: 'passphrase', text: 'CANARY change on B' }, counterRandom(13_000), fixedIds()));
  assert.deepEqual(joinedB.wraps, heldB.wraps);
});

test('the S versions a passphrase joiner reads open the files sealed under them', async () => {
  const h = await realHome();
  const r = joined(await passphraseJoin(await folderOfA(h), PASS, counterRandom(14_000), fixedIds()));
  if (r.atRest.kind !== 'full') throw new Error('full');
  const sync = await openSyncKeys((await importMaster(r.atRest.master.slice())).master, r.vaultRow);
  for (const id of h.sync.s.keys()) {
    const sealed = await sealFile({ f: 1, kind: 'cert', tag: h.tag, name: NAME_A, s: id }, { probe: 'CANARY-TEST' }, h.sync.s.get(id)!);
    const opened = await openFile(sealed, { s: x => sync.s.get(x) });
    assert.deepEqual(opened.content, { probe: 'CANARY-TEST' });
  }
});

// ---- R3: no date in the plain header, the removed lists inside, adoption checks, the passphrase join's choice ----

/** A vault of its own, with sync on, under the passphrase given (not cached: each call is a new vault). */
async function vaultWith(passphrase: string): Promise<Home> {
  const { vault, wrappers: [p, r] } = await freshVault(passphrase);
  const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));
  const made = await enableSync({ vault, passphrase: p, recovery: r }, { method: 'passphrase', text: passphrase }, 'device-canary-y', random, T0);
  if (made.kind !== 'Saved') throw new Error('sync did not turn on');
  const { withRawMasterKey } = await import('../../src/vault/vault.ts');
  const opened = await withRawMasterKey({ vault: made.value, passphrase: p, recovery: r }, { method: 'passphrase', text: passphrase }, async raw => {
    const { master, base } = await importMaster(raw.slice());
    return { base, sync: sealingKeys(await openSyncKeys(master, made.value), currentS(made.value.keys.s ?? [], [], [])) };
  });
  if (opened.kind !== 'Done' || !opened.value.sync.vkPriv) throw new Error('no keys');
  const row = made.value;
  return { row, wraps: [p, r], tag: await vaultTag(row.vault_id), base: opened.value.base, sync: opened.value.sync,
    vkPriv: opened.value.sync.vkPriv, firstS: row.keys.s?.[0]?.id ?? '',
    certA: await certFor(opened.value.sync.vkPriv, row.vault_id, 'device-canary-y', '0b'.repeat(16), true) };
}

test('R3-7: the vault file\'s plain header holds no date: only what opening a copy of M needs, the tag, the name and the generation', async () => {
  const h = await realHome();
  const bytes = await writeVaultFile(h.row, h.wraps, NAME_A, h.tag, h.base, { t: T0 + 77, c: 5 }, []);
  const hlen = new DataView(bytes.buffer, bytes.byteOffset).getUint32(0);
  const header = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + hlen))) as Record<string, unknown>;
  assert.deepEqual(Object.keys(header).sort(), ['f', 'generation', 'kind', 'name', 'tag', 'wraps']);
  for (const w of header.wraps as Record<string, unknown>[]) assert.deepEqual(Object.keys(w).sort(), ['ct', 'iv', 'kdf', 'kid', 'method']);
  const text = new TextDecoder().decode(bytes.subarray(4, 4 + hlen));
  for (const n of [h.wraps[0].created_at, h.wraps[0].updated_at, h.wraps[1].created_at, T0 + 77]) assert.ok(!text.includes(String(n)), `no ${n} in the header`);
  // the dates and the full copies are in the sealed body, with the reading
  const body = await (await readVaultFile(bytes)).open(h.base);
  assert.deepEqual(body.row, h.row);
  assert.deepEqual(body.wraps, h.wraps);
  assert.deepEqual(body.at, { t: T0 + 77, c: 5 });
  assert.deepEqual(body.removed, []);
});

test('R3-6: the removed lists ride inside the vault file: a removed device is refused by a passphrase joiner even with the removed file deleted', async () => {
  const h = await realHome();
  const GONE = 'device-canary-gone', NAME_GONE = '0e'.repeat(16);
  const entry: RemovedEntry = { device: GONE, nameId: NAME_GONE, watermark: 3, lineWatermark: T0, at: [T0 + 5, 0] };
  const stranger = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const signed = await signRemoved([entry], h.vkPriv);
  const unsigned = await signRemoved([{ ...entry, device: 'device-canary-b', nameId: '0b'.repeat(16) }], stranger.privateKey);
  const folder = new FakeFolder();
  folder.files.set(vaultName(h.tag, NAME_A), await writeVaultFile(h.row, h.wraps, NAME_A, h.tag, h.base, { t: T0, c: 0 }, [signed, unsigned]));
  folder.files.set(certName(h.tag, NAME_A), await writeCertFile(h.certA, NAME_A, h.tag, h.sync));
  folder.files.set(certName(h.tag, NAME_GONE), await writeCertFile(await certFor(h.vkPriv, h.row.vault_id, GONE, NAME_GONE, true), NAME_GONE, h.tag, h.sync));
  // no `dc1.<tag>.removed` in the folder (deleted by anyone who can write it): the vault file still carries the list
  const fresh = joined(await passphraseJoin(folder, PASS, counterRandom(15_000), fixedIds('device-canary-n')));
  assert.deepEqual(fresh.removedEntries, [entry], 'the list VK signed, and only it');
  assert.equal(fresh.removed.length, 1);
  const local: LocalIdentity = { vaultId: h.row.vault_id, deviceId: GONE, nameId: NAME_GONE, seen: {}, generation: h.row.generation, vkPub: h.row.keys.v?.pub, wordsOn: true };
  assert.deepEqual(await passphraseJoin(folder, PASS, counterRandom(15_100), { ...fixedIds(), local }), { kind: 'Invalid', reason: REMOVED_DEVICE });
  // the writer refuses what isn't a signed list
  await assert.rejects(writeVaultFile(h.row, h.wraps, NAME_A, h.tag, h.base, { t: T0, c: 0 }, [{ body: 'x', sig: 'y' } as unknown as SignedBlob]), TypeError);
});

test('R3-4: copies of M are not taken from a removed device\'s vault file, nor from one whose reading is more than a day ahead', async () => {
  const h = await realHome();
  const rows: VaultRowsIn = { vault: h.row, passphrase: h.wraps[0], recovery: h.wraps[1] };
  const changed = await changePassphrase(rows, PASS, NEW_PASS, counterRandom(16_000), T0 + 7000);
  if (changed.kind !== 'Done') throw new Error('no change');
  const held = { wraps: h.wraps, at: { t: T0, c: 0 } };
  const now = T0 + 10_000;
  const rowC: StoredVault = { ...h.row, generation: h.row.generation + 1, updated_at: T0 + 7000 };
  const fileC = await writeVaultFile(rowC, [changed.value, h.wraps[1]], NAME_C, h.tag, h.base, { t: T0 + 7000, c: 0 }, []);
  // a removed device that still holds M writes copies under a passphrase only it knows: refused
  const gone: RemovedEntry = { device: 'device-canary-c', nameId: NAME_C, watermark: 1, lineWatermark: T0, at: [T0 + 1, 0] };
  assert.deepEqual(await adoptWraps(h.row, h.base, fileC, held, { removed: [gone], now }), { refused: 'removed' });
  const taken = await adoptWraps(h.row, h.base, fileC, held, { removed: [], now });
  assert.ok(!('refused' in taken) && taken.changed);
  // a reading far ahead would win every later comparison: not taken until this device's clock gets near it
  const ahead = await writeVaultFile(rowC, [changed.value, h.wraps[1]], NAME_C, h.tag, h.base, { t: now + DRIFT_MS + 1, c: 0 }, []);
  assert.deepEqual(await adoptWraps(h.row, h.base, ahead, held, { removed: [], now }), { refused: 'ahead' });
  const later = await adoptWraps(h.row, h.base, ahead, held, { removed: [], now: now + 2 });
  assert.ok(!('refused' in later) && later.changed);
});

test('R3-5: a passphrase join tries the record\'s own vault first: another vault the same passphrase opens never wins a re-join', async () => {
  const h = await realHome();
  const twin = await vaultWith(GOLDEN_PASSPHRASE);
  const folder = await folderOfA(h);
  // a vault under the same passphrase, changed later (a removed full device knows the passphrase and can make one)
  folder.files.set(vaultName(twin.tag, '0d'.repeat(16)), await writeVaultFile(twin.row, twin.wraps, '0d'.repeat(16), twin.tag, twin.base, { t: T0 + 90_000, c: 0 }, []));
  folder.files.set(certName(twin.tag, '0b'.repeat(16)), await writeCertFile(twin.certA, '0b'.repeat(16), twin.tag, twin.sync));
  const local: LocalIdentity = { vaultId: h.row.vault_id, deviceId: DEVICE_A, nameId: NAME_A, seen: {}, generation: h.row.generation, vkPub: h.row.keys.v?.pub, wordsOn: true };
  const r = joined(await passphraseJoin(folder, PASS, counterRandom(17_000), { ...fixedIds(), local }));
  assert.equal(r.rejoin, true);
  assert.equal(r.vaultId, h.row.vault_id);
  // with no record, the vault whose copies changed last is joined (as before)
  const fresh = joined(await passphraseJoin(folder, PASS, counterRandom(17_100), fixedIds()));
  assert.equal(fresh.vaultId, twin.row.vault_id);
  // the record's vault had its passphrase changed; the old one still opens the twin: no join of the twin, but "changed"
  const rows: VaultRowsIn = { vault: h.row, passphrase: h.wraps[0], recovery: h.wraps[1] };
  const changed = await changePassphrase(rows, PASS, NEW_PASS, counterRandom(17_200), T0 + 5000);
  if (changed.kind !== 'Done') throw new Error('no change');
  folder.files.set(vaultName(h.tag, NAME_A), await writeVaultFile({ ...h.row, generation: h.row.generation + 1 }, [changed.value, h.wraps[1]], NAME_A, h.tag, h.base, { t: T0 + 5000, c: 0 }, []));
  folder.files.set(vaultName(h.tag, NAME_C), await writeVaultFile(h.row, h.wraps, NAME_C, h.tag, h.base, { t: T0, c: 0 }, []));
  assert.deepEqual(await passphraseJoin(folder, PASS, counterRandom(17_300), { ...fixedIds(), local }), { kind: 'Invalid', reason: OLD_SECRET });
});

test('R3-5: every S version in any file of the vault reaches the passphrase joiner, and a secret that opens only older copies says the passphrase changed', async () => {
  const h = await realHome();
  const { master } = await importMaster(goldenRaw());
  const rows: VaultRowsIn = { vault: h.row, passphrase: h.wraps[0], recovery: h.wraps[1] };
  const changed = await changePassphrase(rows, PASS, NEW_PASS, counterRandom(18_000), T0 + 5000);
  if (changed.kind !== 'Done') throw new Error('no change');
  // A made S′ (generation + 1); C, apart, changed the passphrase (generation + 2) without S′
  const rowA = await addSyncKey(master, h.row, counterRandom(18_100), T0 + 3000);
  const rowC: StoredVault = { ...h.row, generation: h.row.generation + 2, updated_at: T0 + 5000 };
  const folder = await folderOfA(h);
  folder.files.set(vaultName(h.tag, NAME_A), await writeVaultFile(rowA, h.wraps, NAME_A, h.tag, h.base, { t: T0, c: 0 }, []));
  folder.files.set(vaultName(h.tag, NAME_C), await writeVaultFile(rowC, [changed.value, h.wraps[1]], NAME_C, h.tag, h.base, { t: T0 + 5000, c: 0 }, []));
  const r = joined(await passphraseJoin(folder, { method: 'passphrase', text: NEW_PASS }, counterRandom(18_200), fixedIds()));
  assert.deepEqual((r.vaultRow.keys.s ?? []).map(s => s.id).sort(), (rowA.keys.s ?? []).map(s => s.id).sort(), 'S′ from the older file too');
  assert.equal(r.vaultRow.generation, rowC.generation);
  assert.deepEqual(r.wraps, [changed.value, h.wraps[1]]);
  if (r.atRest.kind !== 'full') throw new Error('full');
  assert.equal((await openSyncKeys((await importMaster(r.atRest.master.slice())).master, r.vaultRow)).s.size, 3);
  // the old passphrase opens A's copies, which are no longer the latest: not "wrong", and no join
  assert.deepEqual(await passphraseJoin(folder, PASS, counterRandom(18_300), fixedIds()), { kind: 'Invalid', reason: OLD_SECRET });
  // the newest file by generation may hold the older copies: the latest copies still decide
  const rowA2 = await addSyncKey(master, rowA, counterRandom(18_400), T0 + 6000);
  const rowC2: StoredVault = { ...h.row, generation: h.row.generation + 1, updated_at: T0 + 5000 };
  assert.ok(rowA2.generation > rowC2.generation);
  folder.files.set(vaultName(h.tag, NAME_A), await writeVaultFile(rowA2, h.wraps, NAME_A, h.tag, h.base, { t: T0, c: 0 }, []));
  folder.files.set(vaultName(h.tag, NAME_C), await writeVaultFile(rowC2, [changed.value, h.wraps[1]], NAME_C, h.tag, h.base, { t: T0 + 5000, c: 0 }, []));
  const r2 = joined(await passphraseJoin(folder, { method: 'passphrase', text: NEW_PASS }, counterRandom(18_500), fixedIds()));
  assert.deepEqual(r2.wraps, [changed.value, h.wraps[1]]);
  assert.equal((r2.vaultRow.keys.s ?? []).length, 4);
  assert.deepEqual(await passphraseJoin(folder, PASS, counterRandom(18_600), fixedIds()), { kind: 'Invalid', reason: OLD_SECRET });
});
