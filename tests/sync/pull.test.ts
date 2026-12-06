import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DriveFailed } from '../../src/device/drive.ts';
import { openLine, sealLine, type ChangeLine } from '../../src/record/changes.ts';
import type { ChangeRow } from '../../src/record/rows.ts';
import { createHabit, type NewHabit } from '../../src/record/ops/habits.ts';
import { openSession } from '../../src/record/ops/session.ts';
import { saveEntry, sweepTrash, trashEntry, TRASH_MS } from '../../src/record/ops/words.ts';
import { readRemoved, syncStore, writeSync } from '../../src/record/ops/sync.ts';
import { REFUSED_AFTER_UPDATE } from '../../src/record/waiting.ts';
import { signCert, type Certificate } from '../../src/sync/keys/cert.ts';
import { devicePublicJwks, makeDeviceKeys } from '../../src/sync/keys/deviceKeys.ts';
import { enableSync, type SyncKeys } from '../../src/sync/keys/syncKeys.ts';
import type { DeviceKeys } from '../../src/vault/ecKeys.ts';
import { importMaster } from '../../src/vault/keys.ts';
import type { Secret } from '../../src/vault/cipher.ts';
import { changePassphrase, unlockWithSecret } from '../../src/vault/vault.ts';
import { writeCertFile } from '../../src/sync/format/certFile.ts';
import { writeManifest, type ManifestEntry } from '../../src/sync/format/manifest.ts';
import { fileName, vaultTag } from '../../src/sync/format/names.ts';
import { signRemoved, writeRemovedFile, type RemovedEntry } from '../../src/sync/format/removed.ts';
import { fileDigest, writeSegment, type SegmentKind } from '../../src/sync/format/segment.ts';
import { sortedJson } from '../../src/vault/aad.ts';
import { sealSkey } from '../../src/sync/format/skey.ts';
import { writeVaultFile } from '../../src/sync/format/vaultFile.ts';
import type { EngineCtx, SyncStore } from '../../src/sync/engine/state.ts';
import { push } from '../../src/sync/engine/push.ts';
import { pull, type PullCtx, type PullResult } from '../../src/sync/engine/pull.ts';
import { acceptedThrough, behindHere } from '../../src/sync/engine/removeDevice.ts';
import { statusOf, SyncNotes } from '../../src/sync/engine/status.ts';
import { openedRecord } from '../record/helpers.ts';
import { VAULT } from '../record/fixtures.ts';
import { stubCipher } from '../record/stubCipher.ts';
import { stubBackup } from '../record/stubBackup.ts';
import { guarded, guardedBackup } from '../record/txGuard.ts';
import { counterRandom, GOLDEN_MADE, GOLDEN_PASSPHRASE } from '../vault/vectors.ts';
import { goldenVault } from '../vault/helpers.ts';
import { FakeDrive } from './fakeDrive.ts';

// Pull (design §3.6, §4.2, §5.5, §6.2; plan Task 5.2, RF2, RF4, RF5): every file is checked before anything in it is
// used: certificates against VK, removed lists against VK, a peer's manifest by its signature, its sequence (never
// lower than one already read) and its writer's certificate, each segment by the digest its signed manifest gives.
// Lines are applied once, in order, with the cursor moved only past what was applied; another device's lines that this
// app can't read stop that device only, with "update the app"; refusals and the other notes are said once, calmly,
// with no counts. Invented data only.

const TAG = await vaultTag(VAULT.vault_id);
const NAME_A = 'a1'.repeat(16);
const NAME_B = 'b2'.repeat(16);
const NAME_C = 'c3'.repeat(16);
const S_ID = 'AAAAAAAAAAAAAAAAAAAAAA';
const S2_ID = 'BBBBBBBBBBBBBBBBBBBBBB';
const vk = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
const keys: SyncKeys = {
  s: new Map([[S_ID, await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])]]),
  current: S_ID,
  vkPub: vk.publicKey,
};

const walk: NewHabit = {
  id: 'h-walk', name: 'CANARY-TEST walk', kind: 'tri', days: [0, 1, 2, 3, 4, 5, 6], asked: 'evening', target: {}, tier: 'focus', startedOn: '2026-01-01',
};

async function must(pending: Promise<{ readonly kind: string }>, what = 'write'): Promise<void> {
  const r = await pending;
  if (r.kind !== 'Saved') throw new Error(`${what}: ${r.kind}`);
}

type Rec = Awaited<ReturnType<typeof openedRecord>>;

/** A device of the vault: its record, its name id in Drive, its keys and its VK-signed certificate. */
interface Dev extends Rec {
  readonly id: string;
  readonly nameId: string;
  readonly me: DeviceKeys;
  readonly cert: Certificate;
  readonly store: SyncStore;
}

async function certFor(id: string, nameId: string, me: DeviceKeys, wordsOn: boolean, serial: number): Promise<Certificate> {
  const pub = await devicePublicJwks(me);
  return { device: id, nameId, signPub: pub.sign, boxPub: pub.box, wordsOn, vaultId: VAULT.vault_id, serial };
}

async function dev(nameId: string, opts: { readonly wordsOn?: boolean; readonly rec?: Rec } = {}): Promise<Dev> {
  const d = opts.rec ?? (await openedRecord());
  await writeSync(d.db, 'name_id', nameId);
  const me = (await makeDeviceKeys()).keys;
  const id = d.core.session!.deviceId;
  return { ...d, id, nameId, me, cert: await certFor(id, nameId, me, opts.wordsOn ?? true, 1), store: syncStore(d.core) };
}

async function habit(d: Rec, id: string): Promise<void> {
  d.clock.advance(60_000);
  await must(createHabit(d.core, { ...walk, id, name: `CANARY-TEST ${id}` }), id);
}

const lastSeq = async (d: Rec): Promise<number> => (await d.db.changes.orderBy('seq').last())?.seq ?? 0;

/** The device's own lines stored after `after`, in storing order, as a segment carries them. */
async function ownAfter(d: Dev, after = 0): Promise<ChangeRow[]> {
  const out: ChangeRow[] = [];
  for (const { seq, ...row } of await d.db.changes.orderBy('seq').toArray()) {
    if ((seq ?? 0) <= after) continue;
    if ((await openLine(d.core.session!.cipher, row)).device === d.id) out.push(row);
  }
  return out;
}

/** The lines of one new habit of `d`'s, made now. */
async function habitLines(d: Dev, id: string): Promise<ChangeRow[]> {
  const before = await lastSeq(d);
  await habit(d, id);
  return ownAfter(d, before);
}

const has = (d: Rec, id: string): boolean => d.core.session!.model.habits.has(id);

/** Plants a device's certificate file, as its turning sync on (or a re-join) would. */
async function plantCert(drive: FakeDrive, cert: Certificate, s: SyncKeys = keys): Promise<string> {
  return drive.plant(fileName({ tag: TAG, kind: 'cert', nameId: cert.nameId }), await writeCertFile(await signCert(cert, vk.privateKey), cert.nameId, TAG, s));
}

type HeaderEdit = (h: Record<string, unknown>) => Record<string, unknown>;
/** A header a newer app writes: the same file, a higher format version. */
const newer: HeaderEdit = h => ({ ...h, f: 2 });

/** What any holder of S can do (and a newer app does): the same sealed plain, sealed again under another header. */
async function reseal(file: Uint8Array, s: SyncKeys, edit: HeaderEdit): Promise<Uint8Array> {
  const hlen = new DataView(file.buffer, file.byteOffset).getUint32(0);
  const header = file.slice(4, 4 + hlen);
  const parsed = JSON.parse(new TextDecoder().decode(header)) as Record<string, unknown>;
  const key = s.s.get(parsed.s as string)!;
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: file.slice(4 + hlen, 16 + hlen), additionalData: header }, key, file.slice(16 + hlen)));
  const edited = new TextEncoder().encode(sortedJson(edit(parsed)));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: edited }, key, plain));
  const out = new Uint8Array(4 + edited.length + 12 + ct.length);
  new DataView(out.buffer).setUint32(0, edited.length);
  out.set(edited, 4);
  out.set(iv, 4 + edited.length);
  out.set(ct, 16 + edited.length);
  return out;
}

/** Another device publishing straight into the folder, file by file, as its push would (or as a test needs it not to). */
class Writer {
  entries: ManifestEntry[] = [];
  seq = 0;
  manifestId?: string;
  private readonly next = { seg: 0, relay: 0 };
  readonly drive: FakeDrive;
  d: Pick<Dev, 'nameId' | 'me' | 'cert'>;
  readonly s: SyncKeys;
  constructor(drive: FakeDrive, d: Pick<Dev, 'nameId' | 'me' | 'cert'>, s: SyncKeys = keys) {
    this.drive = drive;
    this.d = d;
    this.s = s;
  }

  /** The next segment of this kind; `edit` re-seals it under another header (a newer app's file), its digest the new bytes'. */
  async seg(rows: readonly ChangeRow[], kind: SegmentKind = 'seg', edit?: HeaderEdit): Promise<ManifestEntry> {
    const n = ++this.next[kind];
    const written = await writeSegment(rows, kind, this.d.nameId, n, TAG, this.s);
    const bytes = edit === undefined ? written.bytes : await reseal(written.bytes, this.s, edit);
    const digest = edit === undefined ? written.digest : await fileDigest(bytes);
    const fileId = this.drive.plant(fileName({ tag: TAG, kind, nameId: this.d.nameId, n }), bytes);
    const entry: ManifestEntry = { n, kind, fileId, digest, lines: rows.length };
    this.entries.push(entry);
    return entry;
  }

  manifestBytes(seq: number, entries: readonly ManifestEntry[] = this.entries): Promise<Uint8Array> {
    return writeManifest({ seq, device: this.d.cert.device, serial: this.d.cert.serial, entries, seen: {} }, this.d.nameId, TAG, this.s, this.d.me.sign.privateKey);
  }

  get manifestName(): string {
    return fileName({ tag: TAG, kind: 'manifest', nameId: this.d.nameId });
  }

  /** The next manifest, created the first time and updated in place after. */
  async publish(): Promise<void> {
    const bytes = await this.manifestBytes(++this.seq);
    if (this.manifestId === undefined) this.manifestId = this.drive.plant(this.manifestName, bytes);
    else this.drive.overwrite(this.manifestId, bytes);
  }
}

/** A fake Drive that also notes which file ids were read, and can lose the connection at the read of one id. */
class Watched extends FakeDrive {
  readonly reads: string[] = [];
  offlineAt?: string;
  override async read(id: string): Promise<Uint8Array | undefined> {
    this.reads.push(id);
    if (id === this.offlineAt) {
      this.offlineAt = undefined;
      throw new DriveFailed('offline');
    }
    return super.read(id);
  }
}

const ctxOf = (b: Dev, drive: FakeDrive, notes: SyncNotes, origin: string, more: Partial<PullCtx> = {}): PullCtx =>
  ({ drive, store: b.store, keys, me: b.me, cert: b.cert, now: b.clock.now, originDevice: origin, notes, ...more });

const pushCtx = (a: Dev, drive: FakeDrive): EngineCtx => ({ drive, store: a.store, keys, me: a.me, cert: a.cert, now: a.clock.now });

async function pulled(ctx: PullCtx): Promise<PullResult> {
  return pull(ctx);
}

// ---- the status ----

test('the status is calm and says no counts: account and full Drive first, then update the app, offline, catching up, in step', () => {
  assert.equal(statusOf('done'), 'in-step');
  assert.equal(statusOf('done', { behind: true }), 'catching-up');
  assert.equal(statusOf('done', { updateApp: true }), 'update-app');
  assert.equal(statusOf('offline'), 'offline');
  assert.equal(statusOf('offline', { updateApp: true }), 'update-app');
  assert.equal(statusOf('auth', { updateApp: true }), 'needs-account');
  assert.equal(statusOf('quota'), 'quota-full');
  assert.equal(statusOf('server'), 'catching-up');
  assert.equal(statusOf('stopped'), 'catching-up');
  const notes = new SyncNotes();
  assert.equal(notes.refusedOnce({ device: 'dev-x' }), true);
  assert.equal(notes.refusedOnce({ device: 'dev-x' }), false, 'one note per refused device per unlock');
  assert.equal(notes.refusedOnce({ device: 'dev-y' }), true);
  assert.equal(notes.once({ kind: 'passphrase-changed' }), true);
  assert.equal(notes.once({ kind: 'passphrase-changed' }), false);
  assert.deepEqual(notes.take(), [{ kind: 'refused', device: 'dev-x' }, { kind: 'refused', device: 'dev-y' }, { kind: 'passphrase-changed' }]);
  assert.deepEqual(notes.take(), []);
});

// ---- pull ----

test('a pull applies another device\'s pushed lines once; the next pull reads only its certificate and manifest; a new segment is read alone', async () => {
  const drive = new Watched();
  const a = await dev(NAME_A), b = await dev(NAME_B);
  await habit(a, 'h-a1');
  await plantCert(drive, a.cert);
  assert.equal(await push(pushCtx(a, drive)), 'done');
  const notes = new SyncNotes();
  const ctx = ctxOf(b, drive, notes, a.id);
  const first = await pulled(ctx);
  assert.deepEqual(first, { end: 'done', status: 'in-step', notes: [], vaultChanged: false });
  assert.ok(has(b, 'h-a1'));
  const stateA = await a.store.state();
  const peer = (await b.store.state())!.peers[NAME_A];
  assert.deepEqual(peer, { manifestId: stateA!.manifestId, seq: stateA!.seq, serial: 1, applied: { seg: stateA!.entries.length, relay: 0 }, through: stateA!.seq });
  assert.equal((await b.store.state())!.listed, false, 'a peer\'s new sequence goes into this device\'s next manifest (seen)');

  drive.reads.length = 0;
  assert.equal((await pulled(ctx)).status, 'in-step');
  assert.equal(drive.reads.length, 2, 'nothing new: its certificate and its manifest only');

  await habit(a, 'h-a2');
  assert.equal(await push(pushCtx(a, drive)), 'done');
  drive.reads.length = 0;
  assert.equal((await pulled(ctx)).status, 'in-step');
  assert.ok(has(b, 'h-a2'));
  const newest = (await a.store.state())!.entries.at(-1)!;
  assert.deepEqual(drive.reads.filter(id => (stateA!.entries.some(e => e.fileId === id))), [], 'segments already applied are not read again');
  assert.ok(drive.reads.includes(newest.fileId));
  // what B received never goes back up in its own segments
  assert.equal(await push(pushCtx(b, drive)), 'done');
  const own = await b.store.state();
  assert.ok(own!.entries.length > 0);
  assert.equal(own!.listed, true);
  // a peer's next manifest: B's own manifest must say it has seen it, so it is no longer listed as it stands
  await habit(a, 'h-a3');
  assert.equal(await push(pushCtx(a, drive)), 'done');
  await pulled(ctx);
  assert.equal((await b.store.state())!.listed, false);
  assert.equal(await push(pushCtx(b, drive)), 'done');
  assert.equal((await b.store.state())!.listed, true);
  // nothing new from A: B's manifest stays as it is
  await pulled(ctx);
  assert.equal((await b.store.state())!.listed, true);
});

test('a segment its manifest names but Drive no longer holds (rewritten since): waited for, the cursor kept, its replacement read', async () => {
  const drive = new FakeDrive();
  const a = await dev(NAME_A), b = await dev(NAME_B);
  await plantCert(drive, a.cert);
  const w = new Writer(drive, a);
  const lines = await habitLines(a, 'h-moved');
  const old = await w.seg(lines);
  await w.publish();
  await drive.remove(old.fileId);
  const ctx = ctxOf(b, drive, new SyncNotes(), a.id);
  const r = await pulled(ctx);
  assert.equal(r.status, 'catching-up');
  assert.deepEqual(r.notes, [], 'not a fault: the writer\'s newer manifest comes');
  assert.deepEqual((await b.store.state())!.peers[NAME_A]?.applied, { seg: 0, relay: 0 });
  w.entries = [];
  await w.seg(lines);
  await w.publish();
  assert.equal((await pulled(ctx)).status, 'in-step');
  assert.ok(has(b, 'h-moved'));
});

test('RF2: a manifest listed late is picked up on the next pull', async () => {
  const drive = new FakeDrive();
  const a = await dev(NAME_A), b = await dev(NAME_B);
  await habit(a, 'h-late');
  await plantCert(drive, a.cert);
  drive.hideNewFor = 1;
  assert.equal(await push(pushCtx(a, drive)), 'done');
  drive.hideNewFor = 0;
  const ctx = ctxOf(b, drive, new SyncNotes(), a.id);
  assert.equal((await pulled(ctx)).end, 'done');
  assert.equal(has(b, 'h-late'), false, 'not listed yet: nothing to read');
  assert.equal((await pulled(ctx)).status, 'in-step');
  assert.ok(has(b, 'h-late'), 'listed now: read and applied');
});

test('duplicate-named manifests: the highest validly signed sequence is read, and its id kept', async () => {
  const drive = new FakeDrive();
  const a = await dev(NAME_A), b = await dev(NAME_B);
  await plantCert(drive, a.cert);
  const w = new Writer(drive, a);
  const s1 = await w.seg(await habitLines(a, 'h-one'));
  const s2 = await w.seg(await habitLines(a, 'h-two'));
  drive.plant(w.manifestName, await w.manifestBytes(2, [s1]));
  const top = drive.plant(w.manifestName, await w.manifestBytes(3, [s1, s2]));
  // one signed by a key that isn't A's, with a higher sequence, and one that is no manifest at all
  const stranger = new Writer(drive, { ...a, me: (await makeDeviceKeys()).keys });
  drive.plant(w.manifestName, await stranger.manifestBytes(9, [s1, s2]));
  drive.plant(w.manifestName, new Uint8Array([1, 2, 3]));
  const r = await pulled(ctxOf(b, drive, new SyncNotes(), a.id));
  assert.equal(r.status, 'in-step');
  assert.deepEqual(r.notes, [], 'a valid manifest was found: the others are ignored');
  assert.ok(has(b, 'h-one') && has(b, 'h-two'));
  const peer = (await b.store.state())!.peers[NAME_A];
  assert.equal(peer?.manifestId, top);
  assert.equal(peer?.seq, 3);
});

test('F20: a re-uploaded older manifest is refused (rollback): nothing in it is applied, and it is said once', async () => {
  const drive = new FakeDrive();
  const a = await dev(NAME_A), b = await dev(NAME_B);
  await plantCert(drive, a.cert);
  const w = new Writer(drive, a);
  const s1 = await w.seg(await habitLines(a, 'h-first'));
  const s2 = await w.seg(await habitLines(a, 'h-second'));
  const older = await w.manifestBytes(1, [s1, s2]);   // signed by A once, then replaced
  const id = drive.plant(w.manifestName, await w.manifestBytes(2, [s1]));
  const notes = new SyncNotes();
  const ctx = ctxOf(b, drive, notes, a.id);
  assert.equal((await pulled(ctx)).status, 'in-step');
  assert.ok(has(b, 'h-first'));

  drive.overwrite(id, older);
  const r = await pulled(ctx);
  assert.deepEqual(r.notes, [{ kind: 'refused', device: a.id }]);
  assert.equal(has(b, 'h-second'), false, 'nothing of a rolled-back manifest is applied');
  assert.equal((await b.store.state())!.peers[NAME_A]?.seq, 2);
  // the same file re-uploaded under a new id (the stored one gone): found by name, refused again, not said twice
  await drive.remove(id);
  drive.plant(w.manifestName, older);
  const again = await pulled(ctx);
  assert.deepEqual(again.notes, []);
  assert.equal(has(b, 'h-second'), false);
});

test('RF4: a line from a newer app stops that device only: what came before it is kept, the others go on, the status says update the app', async () => {
  const drive = new FakeDrive();
  const a = await dev(NAME_A), b = await dev(NAME_B), c = await dev(NAME_C);
  await plantCert(drive, a.cert);
  await plantCert(drive, c.cert);
  const wa = new Writer(drive, a), wc = new Writer(drive, c);
  const before = await habitLines(a, 'h-before');
  const after = await habitLines(a, 'h-after');
  const at = a.clock.now() + 1;
  const newer: ChangeLine = {
    v: 3 as never, kind: 'update', ref: 'habits|h-before', table: 'habits', field_changes: { name: { new: 'CANARY-TEST newer' } }, first_logged_at: at,
    changed_at: at, device: a.id, hlc: [at, 0], pv: 1, base: {},
  };
  const v3: ChangeRow = { id: 'line-v3-test', at, ref: 'habits|h-before', r: await sealLine(stubCipher(), 'line-v3-test', 'r', newer) };
  await wa.seg([...before, v3, ...after]);
  await wa.publish();
  await wc.seg(await habitLines(c, 'h-other'));
  await wc.publish();
  const ctx = ctxOf(b, drive, new SyncNotes(), a.id);
  const r = await pulled(ctx);
  assert.equal(r.status, 'update-app');
  assert.ok(has(b, 'h-before'), 'what came before the newer line is kept');
  assert.equal(has(b, 'h-after'), false, 'nothing after it is applied');
  assert.ok(has(b, 'h-other'), 'another device\'s lines go on');
  const peers = (await b.store.state())!.peers;
  assert.deepEqual(peers[NAME_A]?.applied, { seg: 0, relay: 0 }, 'the cursor stays before the segment that stopped');
  assert.deepEqual(peers[NAME_C]?.applied, { seg: 1, relay: 0 });
  // the next pull stops there again, and keeps what it kept
  const again = await pulled(ctx);
  assert.equal(again.status, 'update-app');
  assert.ok(has(b, 'h-before'));
});

test('RF2: offline in the middle of a pull: the cursor covers only what was applied, and the next pull reads only the rest', async () => {
  const drive = new Watched();
  const a = await dev(NAME_A), b = await dev(NAME_B);
  await plantCert(drive, a.cert);
  const w = new Writer(drive, a);
  await w.seg(await habitLines(a, 'h-1'));
  await w.seg(await habitLines(a, 'h-2'));
  const s3 = await w.seg(await habitLines(a, 'h-3'));
  await w.publish();
  drive.offlineAt = s3.fileId;
  const ctx = ctxOf(b, drive, new SyncNotes(), a.id);
  const r = await pulled(ctx);
  assert.equal(r.end, 'offline');
  assert.equal(r.status, 'offline');
  assert.ok(has(b, 'h-1') && has(b, 'h-2'));
  assert.equal(has(b, 'h-3'), false);
  assert.deepEqual((await b.store.state())!.peers[NAME_A]?.applied, { seg: 2, relay: 0 });
  drive.reads.length = 0;
  assert.equal((await pulled(ctx)).status, 'in-step');
  assert.ok(has(b, 'h-3'));
  assert.deepEqual(drive.reads.filter(id => w.entries.slice(0, 2).some(e => e.fileId === id)), [], 'what was applied is not read again');
});

test('a lock in the middle of a pull: it stops at once, keeps every step it finished, and the next unlock goes on from there', async () => {
  const drive = new FakeDrive();
  const a = await dev(NAME_A), b = await dev(NAME_B);
  await plantCert(drive, a.cert);
  const w = new Writer(drive, a);
  await w.seg(await habitLines(a, 'h-1'));
  const s2 = await w.seg(await habitLines(a, 'h-2'));
  await w.publish();
  const abort = new AbortController();
  let reads = 0;
  drive.onCall = async call => {
    if (call === 'read' && ++reads === 4) {   // certificate, manifest, the first segment (applied); at the second, a lock
      abort.abort();
      await b.core.lock();
    }
  };
  const r = await pull(ctxOf(b, drive, new SyncNotes(), a.id, { signal: abort.signal }));
  assert.equal(r.end, 'stopped');
  drive.onCall = undefined;
  await openSession(b.core, guarded(stubCipher()), guardedBackup(stubBackup()));
  assert.deepEqual((await b.store.state())!.peers[NAME_A]?.applied, { seg: 1, relay: 0 });
  assert.ok(has(b, 'h-1'));
  assert.equal(has(b, 'h-2'), false);
  assert.equal((await pulled(ctxOf(b, drive, new SyncNotes(), a.id))).status, 'in-step');
  assert.ok(has(b, 'h-2'));
  void s2;
});

test('RF5: a words-off device\'s wipe of a page is refused and said once; its other lines apply', async () => {
  const drive = new FakeDrive();
  const a = await dev(NAME_A, { wordsOn: false }), b = await dev(NAME_B);
  await plantCert(drive, a.cert);
  const w = new Writer(drive, a);
  const mark = await lastSeq(a);
  await habit(a, 'h-fine');
  a.clock.advance(60_000);
  await must(saveEntry(a.core, { id: 'e-page', body: 'CANARY-TEST page' }), 'page');
  await must(trashEntry(a.core, { id: 'e-page' }), 'trash');
  a.clock.advance(TRASH_MS + 60_000);
  await must(sweepTrash(a.core), 'sweep');
  await w.seg(await ownAfter(a, mark));
  await w.publish();
  const notes = new SyncNotes();
  const ctx = ctxOf(b, drive, notes, a.id);
  const r = await pulled(ctx);
  assert.deepEqual(r.notes, [{ kind: 'refused', device: a.id }]);
  assert.equal(r.status, 'in-step');
  assert.ok(has(b, 'h-fine'), 'a words-off device may still send a habit');
  assert.equal(b.core.session!.model.entries.has('e-page'), false);
  assert.deepEqual((await b.store.state())!.peers[NAME_A]?.applied, { seg: 1, relay: 0 }, 'refused lines are passed, not waited on');
  // another wipe from it in the same unlock: not said again
  const mark2 = await lastSeq(a);
  await must(saveEntry(a.core, { id: 'e-two', body: 'CANARY-TEST two' }), 'page two');
  await must(trashEntry(a.core, { id: 'e-two' }), 'trash two');
  a.clock.advance(TRASH_MS + 60_000);
  await must(sweepTrash(a.core), 'sweep two');
  await w.seg(await ownAfter(a, mark2));
  await w.publish();
  assert.deepEqual((await pulled(ctx)).notes, []);
});

test('A1: a line about a table this app has no rules for, between two habit lines: both habits apply, sync goes on, one calm note', async () => {
  const drive = new FakeDrive();
  const a = await dev(NAME_A), b = await dev(NAME_B);
  await plantCert(drive, a.cert);
  const w = new Writer(drive, a);
  const one = await habitLines(a, 'h-one');
  a.clock.advance(60_000);
  const t = a.clock.now();
  const line = { v: 2, kind: 'create', ref: 'planner|p-1', table: 'planner', field_changes: { slot: { new: 1 } }, changed_at: t, device: a.id, hlc: [t, 0], pv: 1, base: {} } as unknown as ChangeLine;
  const planner: ChangeRow = { id: 'line-planner-1', at: t, ref: 'planner|p-1', r: await sealLine(stubCipher(), 'line-planner-1', 'r', line) };
  const two = await habitLines(a, 'h-two');
  await w.seg([...one, planner, ...two]);
  await w.publish();
  const notes = new SyncNotes();
  const ctx = ctxOf(b, drive, notes, a.id);
  const r = await pulled(ctx);
  assert.equal(r.status, 'in-step', 'waiting lines never pause sync and never ask for an update');
  assert.deepEqual(r.notes, [{ kind: 'waiting-for-update' }]);
  assert.ok(has(b, 'h-one') && has(b, 'h-two'));
  assert.deepEqual((await pulled(ctx)).notes, [], 'said once');
});

test('A3: refusals made when an update folded waiting lines are said once, then the row is gone', async () => {
  const drive = new FakeDrive();
  const b = await dev(NAME_B);
  await b.db.device.put({ key: REFUSED_AFTER_UPDATE, value: 2 });
  const r = await pulled(ctxOf(b, drive, new SyncNotes(), b.id));
  assert.deepEqual(r.notes, [{ kind: 'refused-after-update' }]);
  assert.equal(await b.db.device.get(REFUSED_AFTER_UPDATE), undefined);
  assert.deepEqual((await pulled(ctxOf(b, drive, new SyncNotes(), b.id))).notes, [], 'a later unlock does not say it again');
});

test('a re-join: the device\'s old manifest under its old certificate is waited for, not reported; its new one is read', async () => {
  const drive = new FakeDrive();
  const a = await dev(NAME_A), b = await dev(NAME_B);
  const certId = await plantCert(drive, a.cert);
  const w = new Writer(drive, a);
  await w.seg(await habitLines(a, 'h-before'));
  await w.publish();
  const ctx = ctxOf(b, drive, new SyncNotes(), a.id);
  assert.equal((await pulled(ctx)).status, 'in-step');
  // A re-joins: new device keys, the next serial, its certificate file replaced; its manifest is still the old one
  const me2 = (await makeDeviceKeys()).keys;
  const cert2 = await certFor(a.id, NAME_A, me2, true, 2);
  drive.overwrite(certId, await writeCertFile(await signCert(cert2, vk.privateKey), NAME_A, TAG, keys));
  const waiting = await pulled(ctx);
  assert.deepEqual(waiting.notes, [], 'a device mid re-join is waited for');
  assert.equal(waiting.status, 'catching-up');
  w.d = { nameId: NAME_A, me: me2, cert: cert2 };
  await w.seg(await habitLines(a, 'h-after'));
  await w.publish();
  const r = await pulled(ctx);
  assert.equal(r.status, 'in-step');
  assert.ok(has(b, 'h-after'));
  assert.equal((await b.store.state())!.peers[NAME_A]?.serial, 2);
});

test('K6: two approvals of one device that disagree are said once', async () => {
  const drive = new FakeDrive();
  const a = await dev(NAME_A), b = await dev(NAME_B);
  await plantCert(drive, a.cert);
  await plantCert(drive, { ...a.cert, wordsOn: false });
  const notes = new SyncNotes();
  assert.deepEqual((await pulled(ctxOf(b, drive, notes, a.id))).notes, [{ kind: 'disputed', device: a.id }]);
  assert.deepEqual((await pulled(ctxOf(b, drive, notes, a.id))).notes, []);
});

test('§3.5: a removed device\'s files are never read; its list is kept; a device that finds itself removed stops and says so once', async () => {
  const drive = new Watched();
  const a = await dev(NAME_A), b = await dev(NAME_B), c = await dev(NAME_C);
  await plantCert(drive, a.cert);
  await plantCert(drive, c.cert);
  const w = new Writer(drive, a);
  await w.seg(await habitLines(a, 'h-removed'));
  await w.publish();
  const entryA: RemovedEntry = { device: a.id, nameId: NAME_A, watermark: 0, lineWatermark: 0, at: [b.clock.now(), 0] };
  const listId = drive.plant(fileName({ tag: TAG, kind: 'removed' }), await writeRemovedFile(await signRemoved([entryA], vk.privateKey), TAG, keys));
  // a list VK didn't sign changes nothing
  const forger = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const entryC: RemovedEntry = { ...entryA, device: c.id, nameId: NAME_C };
  drive.plant(fileName({ tag: TAG, kind: 'removed' }), await writeRemovedFile(await signRemoved([entryC], forger.privateKey), TAG, keys));
  const notes = new SyncNotes();
  const r = await pulled(ctxOf(b, drive, notes, a.id));
  assert.equal(r.status, 'in-step');
  assert.equal(has(b, 'h-removed'), false);
  assert.deepEqual(drive.reads.filter(id => id === w.manifestId || w.entries.some(e => e.fileId === id)), [], 'not read at all');
  assert.deepEqual((await readRemoved(b.db)).map(e => e.device), [a.id], 'the list VK signed is kept on the device');
  // the list deleted from Drive: still kept here
  await drive.remove(listId);
  assert.equal((await pulled(ctxOf(b, drive, notes, a.id))).status, 'in-step');
  assert.deepEqual((await readRemoved(b.db)).map(e => e.device), [a.id]);
  // B on a list: it stops syncing and says so once
  const entryB: RemovedEntry = { ...entryA, device: b.id, nameId: NAME_B };
  drive.plant(fileName({ tag: TAG, kind: 'removed' }), await writeRemovedFile(await signRemoved([entryB], vk.privateKey), TAG, keys));
  const off = await pulled(ctxOf(b, drive, notes, a.id));
  assert.equal(off.status, 'off');
  assert.deepEqual(off.notes, [{ kind: 'removed-here' }]);
  assert.deepEqual((await pulled(ctxOf(b, drive, notes, a.id))).notes, []);
});

test('§3.2: a new S boxed to this device is handed over once, and files sealed under it are read in the same pull', async () => {
  const drive = new FakeDrive();
  const a = await dev(NAME_A), b = await dev(NAME_B);
  await plantCert(drive, a.cert);
  const raw = crypto.getRandomValues(new Uint8Array(32));
  const s2 = await crypto.subtle.importKey('raw', raw.slice(), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  const skey = await sealSkey({ id: S2_ID, madeAt: a.clock.now(), key: raw.slice() }, [b.cert], { cert: a.cert, keys: a.me }, { tag: TAG, s: keys, sId: S_ID }, []);
  drive.plant(skey.name, skey.bytes);
  const withS2: SyncKeys = { ...keys, s: new Map([...keys.s, [S2_ID, s2]]), current: S2_ID };
  const w = new Writer(drive, a, withS2);
  await w.seg(await habitLines(a, 'h-new-s'));
  await w.publish();
  const handed: string[] = [];
  const receiveKey: PullCtx['receiveKey'] = async version => {
    handed.push(version.id);
    assert.deepEqual(version.key, raw);
    version.key.fill(0);
    return { ...keys, s: new Map([...keys.s, [S2_ID, s2]]) };
  };
  const r = await pulled(ctxOf(b, drive, new SyncNotes(), a.id, { receiveKey }));
  assert.deepEqual(handed, [S2_ID]);
  assert.equal(r.status, 'in-step');
  assert.ok(has(b, 'h-new-s'));
  assert.equal(r.vaultChanged, true, 'the vault row changed: its vault file goes up again');
});

test('a passphrase change on another full device: its copies of M are adopted, the passphrase note said once, the vault file to go up again', async () => {
  const drive = new FakeDrive();
  const pass: Secret = { method: 'passphrase', text: GOLDEN_PASSPHRASE };
  const { vault, wrappers: [passphrase, recovery] } = await goldenVault();
  const made = await enableSync({ vault, passphrase, recovery }, pass, 'device-canary-a', counterRandom(1000), GOLDEN_MADE);
  if (made.kind !== 'Saved') throw new Error('sync did not turn on');
  const row = made.value;
  const { base } = await importMaster(Uint8Array.from({ length: 32 }, (_, i) => i));
  const tag = await vaultTag(row.vault_id);
  // B holds the golden vault with the old copies
  const rec = await openedRecord();
  await rec.db.vault.put(row);
  await rec.db.wrappers.bulkPut([passphrase, recovery]);
  const b = await dev(NAME_B, { rec });
  // A changed the passphrase and published its vault file
  const changed = await changePassphrase({ vault: row, passphrase, recovery }, pass, 'CANARY changed passphrase', counterRandom(11_000), GOLDEN_MADE + 1000);
  if (changed.kind !== 'Done') throw new Error('no change');
  const rowA = { ...row, generation: row.generation + 1, updated_at: GOLDEN_MADE + 1000 };
  drive.plant(fileName({ tag, kind: 'vault', nameId: NAME_A }), await writeVaultFile(rowA, [changed.value, recovery], NAME_A, tag, base, { t: GOLDEN_MADE + 1000, c: 0 }, []));
  const notes = new SyncNotes();
  const ctx = ctxOf(b, drive, notes, 'device-canary-a', { master: base });
  const r = await pulled(ctx);
  assert.deepEqual(r.notes, [{ kind: 'passphrase-changed' }]);
  assert.equal(r.vaultChanged, true);
  assert.deepEqual(await rec.db.wrappers.get('passphrase'), changed.value);
  const stored = (await rec.db.vault.get('main'))!;
  assert.ok(stored.generation > row.generation);
  assert.equal((await unlockWithSecret({ vault: stored, passphrase: changed.value, recovery }, { method: 'passphrase', text: 'CANARY changed passphrase' })).kind, 'Unlocked');
  // the same file at the next pull: nothing to say, nothing changed
  const again = await pulled(ctxOf(b, drive, new SyncNotes(), 'device-canary-a', { master: base }));
  assert.deepEqual(again.notes, []);
  assert.equal(again.vaultChanged, false);
  // a device holding no M (words off) never adopts
  assert.equal((await pulled(ctxOf(b, drive, new SyncNotes(), 'device-canary-a'))).vaultChanged, false);
});

test('R6-3: another device\'s vault file in a newer format says update the app, and its copies of M are not adopted', async () => {
  const drive = new FakeDrive();
  const pass: Secret = { method: 'passphrase', text: GOLDEN_PASSPHRASE };
  const { vault, wrappers: [passphrase, recovery] } = await goldenVault();
  const made = await enableSync({ vault, passphrase, recovery }, pass, 'device-canary-a', counterRandom(1000), GOLDEN_MADE);
  if (made.kind !== 'Saved') throw new Error('sync did not turn on');
  const row = made.value;
  const { base } = await importMaster(Uint8Array.from({ length: 32 }, (_, i) => i));
  const tag = await vaultTag(row.vault_id);
  const rec = await openedRecord();
  await rec.db.vault.put(row);
  await rec.db.wrappers.bulkPut([passphrase, recovery]);
  const b = await dev(NAME_B, { rec });
  const changed = await changePassphrase({ vault: row, passphrase, recovery }, pass, 'CANARY changed passphrase', counterRandom(11_000), GOLDEN_MADE + 1000);
  if (changed.kind !== 'Done') throw new Error('no change');
  const rowA = { ...row, generation: row.generation + 1, updated_at: GOLDEN_MADE + 1000 };
  const file = await writeVaultFile(rowA, [changed.value, recovery], NAME_A, tag, base, { t: GOLDEN_MADE + 1000, c: 0 }, []);
  // the same file as a newer app writes it: its plain header says a higher format version
  const hlen = new DataView(file.buffer, file.byteOffset).getUint32(0);
  const header = JSON.parse(new TextDecoder().decode(file.slice(4, 4 + hlen))) as Record<string, unknown>;
  const edited = new TextEncoder().encode(sortedJson({ ...header, f: 2 }));
  const out = new Uint8Array(4 + edited.length + file.length - 4 - hlen);
  new DataView(out.buffer).setUint32(0, edited.length);
  out.set(edited, 4);
  out.set(file.slice(4 + hlen), 4 + edited.length);
  drive.plant(fileName({ tag, kind: 'vault', nameId: NAME_A }), out);
  const r = await pulled(ctxOf(b, drive, new SyncNotes(), 'device-canary-a', { master: base }));
  assert.equal(r.status, 'update-app', 'a newer app\'s vault file is never passed over in silence');
  assert.deepEqual(r.notes, []);
  assert.equal(r.vaultChanged, false);
  assert.deepEqual(await rec.db.wrappers.get('passphrase'), passphrase, 'its copies of M are not adopted');
});

test('sync off (no name id): a pull touches nothing and says off; Drive failures become calm statuses', async () => {
  const drive = new FakeDrive();
  const plain = await openedRecord();
  const store = syncStore(plain.core);
  const me = (await makeDeviceKeys()).keys;
  const cert = await certFor(plain.core.session!.deviceId, NAME_B, me, true, 1);
  const off = await pull({ drive, store, keys, me, cert, now: plain.clock.now, originDevice: 'x', notes: new SyncNotes() });
  assert.deepEqual(off, { end: 'done', status: 'off', notes: [], vaultChanged: false });
  assert.deepEqual(drive.calls, []);
  const b = await dev(NAME_B);
  for (const [kind, status] of [['offline', 'offline'], ['auth', 'needs-account'], ['server', 'catching-up']] as const) {
    drive.fail({ call: 'list', kind });
    const r = await pull(ctxOf(b, drive, new SyncNotes(), b.id));
    assert.equal(r.end, kind);
    assert.equal(r.status, status);
  }
});

// ---- room for later releases (Task 6.3): a file in a newer format stops its writer for an update, in place ----

test('6.3: a segment in a newer format stops that device for an update; the cursor stays before it, it is read again next time, and other devices go on', async () => {
  for (const kind of ['seg', 'relay'] as const) {
    const drive = new Watched();
    const a = await dev(NAME_A), b = await dev(NAME_B), c = await dev(NAME_C);
    await plantCert(drive, a.cert);
    await plantCert(drive, c.cert);
    const wa = new Writer(drive, a), wc = new Writer(drive, c);
    await wa.seg(await habitLines(a, 'h-one'), kind);
    const later = await wa.seg(await habitLines(a, 'h-two'), kind, newer);
    await wa.seg(await habitLines(a, 'h-three'), kind);
    await wa.publish();
    await wc.seg(await habitLines(c, 'h-other'));
    await wc.publish();
    const ctx = ctxOf(b, drive, new SyncNotes(), a.id);
    const r = await pulled(ctx);
    assert.equal(r.status, 'update-app', kind);
    assert.deepEqual(r.notes, [], `${kind}: a newer file is no damage: no refused note`);
    assert.ok(has(b, 'h-one'), `${kind}: what came before it is kept`);
    assert.equal(has(b, 'h-two'), false, kind);
    assert.equal(has(b, 'h-three'), false, `${kind}: nothing after it is applied`);
    assert.ok(has(b, 'h-other'), `${kind}: another device's lines go on`);
    const peers = (await b.store.state())!.peers;
    assert.deepEqual(peers[NAME_A]?.applied, { seg: kind === 'seg' ? 1 : 0, relay: kind === 'relay' ? 1 : 0 }, `${kind}: the cursor stays before the newer file`);
    drive.reads.length = 0;
    const again = await pulled(ctx);
    assert.equal(again.status, 'update-app', kind);
    assert.deepEqual(again.notes, [], kind);
    assert.ok(drive.reads.includes(later.fileId), `${kind}: the newer file is read again, never passed over`);
    assert.deepEqual((await b.store.state())!.peers[NAME_A]?.applied, peers[NAME_A]?.applied, kind);
  }
});

test('6.3: a manifest in a newer format stops that device for an update: nothing of it applied, no refused note, other devices go on', async () => {
  const drive = new FakeDrive();
  const a = await dev(NAME_A), b = await dev(NAME_B), c = await dev(NAME_C);
  await plantCert(drive, a.cert);
  await plantCert(drive, c.cert);
  const wa = new Writer(drive, a), wc = new Writer(drive, c);
  await wa.seg(await habitLines(a, 'h-a1'));
  drive.plant(wa.manifestName, await reseal(await wa.manifestBytes(1), keys, newer));
  await wc.seg(await habitLines(c, 'h-other'));
  await wc.publish();
  const r = await pulled(ctxOf(b, drive, new SyncNotes(), a.id));
  assert.equal(r.status, 'update-app');
  assert.deepEqual(r.notes, []);
  assert.equal(has(b, 'h-a1'), false);
  assert.ok(has(b, 'h-other'));
  assert.equal((await b.store.state())!.peers[NAME_A], undefined, 'nothing of A kept');
  // a device already read: its manifest replaced by a newer app's stops it in place too
  const drive2 = new FakeDrive();
  const b2 = await dev(NAME_B);
  await plantCert(drive2, a.cert);
  const w2 = new Writer(drive2, a);
  await w2.seg(await habitLines(a, 'h-first'));
  await w2.publish();
  const ctx2 = ctxOf(b2, drive2, new SyncNotes(), a.id);
  assert.equal((await pulled(ctx2)).status, 'in-step');
  const before = (await b2.store.state())!.peers[NAME_A];
  await w2.seg(await habitLines(a, 'h-later'));
  drive2.overwrite(w2.manifestId!, await reseal(await w2.manifestBytes(2), keys, newer));
  const stopped = await pulled(ctx2);
  assert.equal(stopped.status, 'update-app');
  assert.deepEqual(stopped.notes, []);
  assert.equal(has(b2, 'h-later'), false);
  assert.deepEqual((await b2.store.state())!.peers[NAME_A], before, 'its place kept');
});

test('6.3: a certificate or an skey file in a newer format says update the app, never a silent catching up', async () => {
  const drive = new FakeDrive();
  const a = await dev(NAME_A), b = await dev(NAME_B);
  const w = new Writer(drive, a);
  await w.seg(await habitLines(a, 'h-a1'));
  await w.publish();
  const certBytes = await writeCertFile(await signCert(a.cert, vk.privateKey), a.cert.nameId, TAG, keys);
  drive.plant(fileName({ tag: TAG, kind: 'cert', nameId: NAME_A }), await reseal(certBytes, keys, newer));
  const r = await pulled(ctxOf(b, drive, new SyncNotes(), a.id));
  assert.equal(r.status, 'update-app');
  assert.deepEqual(r.notes, []);
  assert.equal(has(b, 'h-a1'), false);

  const drive2 = new FakeDrive();
  const b2 = await dev(NAME_B);
  await plantCert(drive2, a.cert);
  const skeyHeader: HeaderEdit = h => ({ f: 2, kind: 'skey', tag: h.tag, name: NAME_A, s: h.s });
  drive2.plant(fileName({ tag: TAG, kind: 'skey', nameId: NAME_A, sId: S2_ID }), await reseal(certBytes, keys, skeyHeader));
  const r2 = await pulled(ctxOf(b2, drive2, new SyncNotes(), a.id));
  assert.equal(r2.status, 'update-app');
  assert.deepEqual(r2.notes, []);
});

test('6.3: a removed list in a newer format says update the app and stops the pull before anything is applied (a removal may be unknown)', async () => {
  const drive = new FakeDrive();
  const a = await dev(NAME_A), b = await dev(NAME_B);
  await plantCert(drive, a.cert);
  const w = new Writer(drive, a);
  await w.seg(await habitLines(a, 'h-a1'));
  await w.publish();
  const entryC: RemovedEntry = { device: 'device-canary-gone', nameId: NAME_C, watermark: 0, lineWatermark: 0, at: [b.clock.now(), 0] };
  const list = await writeRemovedFile(await signRemoved([entryC], vk.privateKey), TAG, keys);
  drive.plant(fileName({ tag: TAG, kind: 'removed' }), await reseal(list, keys, newer));
  const r = await pulled(ctxOf(b, drive, new SyncNotes(), a.id));
  assert.equal(r.status, 'update-app');
  assert.deepEqual(r.notes, []);
  assert.equal(has(b, 'h-a1'), false, 'nothing applied while a removal may be unknown');
  assert.equal((await b.store.state())!.peers[NAME_A], undefined);
  // R6-1: nor is anything of this device sealed or sent: the removed device may still hold the S it would seal under
  assert.equal(r.sendNothing, true, 'the run that follows must not publish or push');
});

test('R6-6: a second manifest of the same device in a newer format stops that device, even while its older one still opens', async () => {
  const drive = new FakeDrive();
  const a = await dev(NAME_A), b = await dev(NAME_B);
  await plantCert(drive, a.cert);
  const w = new Writer(drive, a);
  await w.seg(await habitLines(a, 'h-first'));
  await w.publish();
  const ctx = ctxOf(b, drive, new SyncNotes(), a.id);
  assert.equal((await pulled(ctx)).status, 'in-step');
  const before = (await b.store.state())!.peers[NAME_A];
  // a later writer keeps the old file and writes its manifest to a new one, in its own format
  await w.seg(await habitLines(a, 'h-later'));
  drive.plant(w.manifestName, await reseal(await w.manifestBytes(2), keys, newer));
  const r = await pulled(ctx);
  assert.equal(r.status, 'update-app');
  assert.deepEqual(r.notes, []);
  assert.equal(has(b, 'h-later'), false, 'nothing past the newer file is applied');
  assert.deepEqual((await b.store.state())!.peers[NAME_A], before, 'its place kept');
});

test('C-5: a device whose manifest the pull refused as a newer format is kept as unread, read before or never; "behind" says so; a later manifest read clears it', async () => {
  // never read before: nothing of it kept but the mark
  const drive = new FakeDrive();
  const a = await dev(NAME_A), b = await dev(NAME_B);
  await plantCert(drive, a.cert);
  const w = new Writer(drive, a);
  await w.seg(await habitLines(a, 'h-a1'));
  drive.plant(w.manifestName, await reseal(await w.manifestBytes(1), keys, newer));
  assert.equal((await pulled(ctxOf(b, drive, new SyncNotes(), a.id))).status, 'update-app');
  let st = (await b.store.state())!;
  assert.equal(st.peers[NAME_A], undefined, 'nothing of A kept but the mark');
  assert.deepEqual(st.unread, { [NAME_A]: 'version' });
  assert.equal(behindHere(st, NAME_A), true, 'its last changes never reached here');

  // read whole before, then its newest manifest is a newer app's: through = seq, yet behind
  const drive2 = new FakeDrive();
  const b2 = await dev(NAME_B);
  await plantCert(drive2, a.cert);
  const w2 = new Writer(drive2, a);
  await w2.seg(await habitLines(a, 'h-first'));
  await w2.publish();
  const ctx2 = ctxOf(b2, drive2, new SyncNotes(), a.id);
  assert.equal((await pulled(ctx2)).status, 'in-step');
  assert.equal(behindHere((await b2.store.state())!, NAME_A), false);
  await w2.seg(await habitLines(a, 'h-later'));
  drive2.overwrite(w2.manifestId!, await reseal(await w2.manifestBytes(2), keys, newer));
  assert.equal((await pulled(ctx2)).status, 'update-app');
  st = (await b2.store.state())!;
  assert.equal(st.peers[NAME_A]!.through, st.peers[NAME_A]!.seq, 'applied whole as far as seq: the old rule says nothing');
  assert.equal(behindHere(st, NAME_A), true);
  // the device updated: its manifest opens again, the mark goes, in the same write as its place
  w2.seq = 2;
  await w2.publish();
  assert.equal((await pulled(ctx2)).status, 'in-step');
  st = (await b2.store.state())!;
  assert.equal(st.unread, undefined, 'no mark kept once every device reads');
  assert.equal(behindHere(st, NAME_A), false);
  assert.ok(has(b2, 'h-later'));
});

test('C-5: a device whose manifest is sealed under an S not held here is kept as unread (key) while it waits, and cleared once the S arrives and it is read', async () => {
  const drive = new FakeDrive();
  const a = await dev(NAME_A), b = await dev(NAME_B);
  await plantCert(drive, a.cert);
  const s2 = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const withS2: SyncKeys = { ...keys, s: new Map([...keys.s, [S2_ID, s2]]), current: S2_ID };
  const w = new Writer(drive, a, withS2);
  await w.seg(await habitLines(a, 'h-under-s2'));
  await w.publish();
  const r = await pulled(ctxOf(b, drive, new SyncNotes(), a.id));
  assert.equal(r.status, 'catching-up', 'waited for, as before');
  assert.deepEqual(r.notes, []);
  let st = (await b.store.state())!;
  assert.deepEqual(st.unread, { [NAME_A]: 'key' });
  assert.equal(behindHere(st, NAME_A), true);
  // the S arrives (here: held by the next run): read, applied, the mark gone
  assert.equal((await pulled(ctxOf(b, drive, new SyncNotes(), a.id, { keys: withS2 }))).status, 'in-step');
  st = (await b.store.state())!;
  assert.equal(st.unread, undefined);
  assert.equal(behindHere(st, NAME_A), false);
  assert.ok(has(b, 'h-under-s2'));
});

test('C-5: the kept mark reads back checked: a mark other than version or key, or for a name that is no name id, won\'t read', async () => {
  const b = await dev(NAME_B);
  const base = (await b.store.state())!;
  await b.store.save({ ...base, unread: { [NAME_A]: 'key' } });
  assert.deepEqual((await b.store.state())!.unread, { [NAME_A]: 'key' });
  await b.store.save({ ...base, unread: {} });
  assert.equal((await b.store.state())!.unread, undefined, 'an empty mark is not kept');
  for (const bad of [{ [NAME_A]: 'signature' }, { 'not-a-name': 'key' }, [NAME_A]]) {
    await writeSync(b.db, 'state', JSON.stringify({ seq: 0, listed: false, uploadedTo: 0, entries: [], pending: [], peers: {}, unread: bad }));
    await assert.rejects(b.store.state(), /won't read/, JSON.stringify(bad));
  }
});

test('R6-2: "applied through" moves only once every file a manifest names is applied; a removal takes that as its watermark, never the sequence only seen', async () => {
  const drive = new FakeDrive();
  const a = await dev(NAME_A), b = await dev(NAME_B);
  await plantCert(drive, a.cert);
  const w = new Writer(drive, a);
  await w.seg(await habitLines(a, 'h-one'));
  await w.publish();
  const ctx = ctxOf(b, drive, new SyncNotes(), a.id);
  assert.equal((await pulled(ctx)).status, 'in-step');
  assert.deepEqual((await b.store.state())!.peers[NAME_A], { manifestId: w.manifestId, seq: 1, serial: 1, applied: { seg: 1, relay: 0 }, through: 1 });
  // sequence 2 names a file this app can't open yet: seen, not applied through
  await w.seg(await habitLines(a, 'h-two'), 'seg', newer);
  await w.publish();
  assert.equal((await pulled(ctx)).status, 'update-app');
  const peer = (await b.store.state())!.peers[NAME_A]!;
  assert.equal(peer.seq, 2, 'the sequence seen still guards against a rollback');
  assert.equal(peer.through, 1, 'applied through stays at the last manifest read whole');
  assert.deepEqual(acceptedThrough((await b.store.state())!), { [NAME_A]: 1 }, 'what a removal of A records as its watermark');
  // the state kept on the device reads back with it
  assert.deepEqual((await syncStore(b.core).state())!.peers[NAME_A], peer);
});

test('R6-1: only a removed list this app can\'t read stops sending; a newer segment, manifest, certificate or skey file stops reading alone', async () => {
  const drive = new FakeDrive();
  const a = await dev(NAME_A), b = await dev(NAME_B);
  await plantCert(drive, a.cert);
  const w = new Writer(drive, a);
  await w.seg(await habitLines(a, 'h-a1'), 'seg', newer);
  await w.publish();
  const r = await pulled(ctxOf(b, drive, new SyncNotes(), a.id));
  assert.equal(r.status, 'update-app');
  assert.equal(r.sendNothing, undefined, 'this device\'s own lines still go up');
});

test('6.4: an event of a type this app doesn\'t know, and a known event with a field it doesn\'t know, between two habit lines: kept, sync goes on, nothing said', async () => {
  const drive = new FakeDrive();
  const a = await dev(NAME_A), b = await dev(NAME_B);
  await plantCert(drive, a.cert);
  const w = new Writer(drive, a);
  const one = await habitLines(a, 'h-one');
  a.clock.advance(60_000);
  const t = a.clock.now();
  const event = async (id: string, at: number, body: object): Promise<ChangeRow> => {
    const line = { v: 2, kind: 'event', changed_at: at, device: a.id, hlc: [at, 0], pv: 1, event: body } as ChangeLine;
    return { id, r: await sealLine(stubCipher(), id, 'r', line) };
  };
  const later = await event('0b7c6f3e-9d41-4f2a-8c55-2e1d0a9b6c01', t, { type: 'timer-started', length: 25 });
  const withRef = await event('5e2a1c9d-7b34-4e86-a0f1-3c8d2b6e9a02', t + 1, { type: 'reminder-shown', due: t, ref: 'reminders|r-later' });
  const two = await habitLines(a, 'h-two');
  await w.seg([...one, later, withRef, ...two]);
  await w.publish();
  const notes = new SyncNotes();
  const ctx = ctxOf(b, drive, notes, a.id);
  const r = await pulled(ctx);
  assert.equal(r.status, 'in-step', 'never a pause, never "update the app"');
  assert.deepEqual(r.notes, [], 'nothing waits, nothing refused');
  assert.ok(has(b, 'h-one') && has(b, 'h-two'));
  assert.ok(await b.db.changes.get(later.id) && await b.db.changes.get(withRef.id), 'both events stored');
  assert.deepEqual((await b.store.state())!.peers[NAME_A]?.applied, { seg: 1, relay: 0 }, 'the cursor is past the whole segment');
  assert.equal((await pulled(ctx)).status, 'in-step');
});

test('6.3: a line about a setting this app doesn\'t know is kept, never stops or waits, and leaves every known setting as it was', async () => {
  const drive = new FakeDrive();
  const a = await dev(NAME_A), b = await dev(NAME_B);
  await plantCert(drive, a.cert);
  const w = new Writer(drive, a);
  const settingsBefore = structuredClone(b.core.session!.model.settings);
  a.clock.advance(60_000);
  const t = a.clock.now();
  const line = { v: 2, kind: 'create', ref: 'settings|future_key', table: 'settings', field_changes: { value: { new: 'CANARY-TEST later' } }, changed_at: t, device: a.id, hlc: [t, 0], pv: 1, base: {} } as unknown as ChangeLine;
  const future: ChangeRow = { id: 'line-future-setting', at: t, ref: 'settings|future_key', r: await sealLine(stubCipher(), 'line-future-setting', 'r', line) };
  const after = await habitLines(a, 'h-after');
  await w.seg([future, ...after]);
  await w.publish();
  const r = await pulled(ctxOf(b, drive, new SyncNotes(), a.id));
  assert.equal(r.status, 'in-step');
  assert.deepEqual(r.notes, [], 'no stop, no waiting');
  assert.ok(has(b, 'h-after'));
  assert.ok(await b.db.settings.get('future_key'), 'stored');
  assert.deepEqual(b.core.session!.model.settings, settingsBefore, 'not in the model; every known setting unchanged');
  assert.deepEqual((await b.store.state())!.peers[NAME_A]?.applied, { seg: 1, relay: 0 });
});
