import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { CipherError, type Secret } from '../../src/vault/cipher.ts';
import { encodeDataCopy, openDataCopy } from '../../src/vault/dataCopy.ts';
import { gcmOpen, gcmSeal, importAesKey } from '../../src/vault/gcm.ts';
import { exportVaultKeys, importMaster, openKeys } from '../../src/vault/keys.ts';
import type { StoredVault } from '../../src/vault/stored.ts';
import { withRawMasterKey, type VaultRowsIn } from '../../src/vault/vault.ts';
import { isNameId, newNameId, vaultTag } from '../../src/sync/format/names.ts';
import { signCert, type Certificate, type SignedBlob } from '../../src/sync/keys/cert.ts';
import { deviceKeysHold, devicePublicJwks, makeDeviceKeys, openDeviceKeys } from '../../src/sync/keys/deviceKeys.ts';
import { checkReveal, code, codeTranscript, importJoinPub, joinKey, makeJoinPair, sealAnswer, type JoinAnswer } from '../../src/sync/keys/join.ts';
import {
  Approver, CLEANUP_AFTER_MS, Joiner, REQUEST_LIFETIME_MS, joinFileName, wipeJoinResult,
  type ApproverVault, type JoinChannel, type JoinResult, type JoinerState, type LocalIdentity, type MasterDoor,
} from '../../src/sync/keys/joinFlow.ts';
import { enableSync, openSyncKeys } from '../../src/sync/keys/syncKeys.ts';
import { signRemoved, type RemovedEntry } from '../../src/sync/format/removed.ts';
import { counterRandom, GOLDEN_MADE, GOLDEN_PASSPHRASE } from '../vault/vectors.ts';
import { freshVault, goldenVault } from '../vault/helpers.ts';
import { FakeChannel, manualClock } from './fakeChannel.ts';

// Joining a device by approval, both sides as state machines over a stand-in for the Drive folder
// (design §3.4). The approver is a real vault with sync on (the golden one); the fake approver is a
// vault of its own. Invented ids, names and passphrases only.

const T0 = GOLDEN_MADE + 86_400_000;
const APPROVER_DEVICE = 'device-approver';
const APPROVER_NAME = '0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a';
const PASS: Secret = { method: 'passphrase', text: GOLDEN_PASSPHRASE };
const goldenRaw = () => Uint8Array.from({ length: 32 }, (_, i) => i);

interface Home {
  readonly row: StoredVault;
  readonly tag: string;
  readonly door: MasterDoor;
  readonly approverCert: SignedBlob;
  readonly vkPriv: CryptoKey;
}

async function certFor(vkPriv: CryptoKey, vaultId: string, device: string, nameId: string, wordsOn: boolean, serial = 1): Promise<SignedBlob> {
  const { keys } = await makeDeviceKeys();
  const pub = await devicePublicJwks(keys);
  const cert: Certificate = { device, nameId, signPub: pub.sign, boxPub: pub.box, wordsOn, vaultId, serial };
  return signCert(cert, vkPriv);
}

let home: Promise<Home> | undefined;
/** The golden vault with sync on, and the approving device's certificate. */
function realHome(): Promise<Home> {
  home ??= (async () => {
    const { vault, wrappers: [passphrase, recovery] } = await goldenVault();
    const made = await enableSync({ vault, passphrase, recovery }, PASS, APPROVER_DEVICE, counterRandom(1000), T0);
    if (made.kind !== 'Saved') throw new Error('sync did not turn on');
    const row = made.value;
    const { vkPriv } = await openSyncKeys((await importMaster(goldenRaw())).master, row);
    if (!vkPriv) throw new Error('no VK');
    const door: MasterDoor = async job => ({ kind: 'Done', value: await job(goldenRaw()) });
    return { row, tag: await vaultTag(row.vault_id), door, vkPriv, approverCert: await certFor(vkPriv, row.vault_id, APPROVER_DEVICE, APPROVER_NAME, true) };
  })();
  return home;
}

const FAKE_PASS: Secret = { method: 'passphrase', text: 'CANARY fake approver passphrase' };
let fake: Promise<Home> | undefined;
/** Someone else's vault, with sync on: what a fake approver controlling the folder would hold. */
function fakeHome(): Promise<Home> {
  fake ??= (async () => {
    const { vault, wrappers: [passphrase, recovery] } = await freshVault(FAKE_PASS.text);
    const made = await enableSync({ vault, passphrase, recovery }, FAKE_PASS, 'device-mallory', n => crypto.getRandomValues(new Uint8Array(n)), T0);
    if (made.kind !== 'Saved') throw new Error('sync did not turn on');
    const rows: VaultRowsIn = { vault: made.value, passphrase, recovery };
    const door: MasterDoor = job => withRawMasterKey(rows, FAKE_PASS, job);
    const opened = await door(async raw => (await openSyncKeys((await importMaster(raw.slice())).master, made.value)).vkPriv);
    if (opened.kind !== 'Done' || !opened.value) throw new Error('no VK');
    return { row: made.value, tag: await vaultTag(made.value.vault_id), door, vkPriv: opened.value,
      approverCert: await certFor(opened.value, made.value.vault_id, 'device-mallory', '0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b', true) };
  })();
  return fake;
}

const INSIDER_PASS: Secret = { method: 'passphrase', text: 'CANARY insider passphrase' };
let insider: Promise<Home> | undefined;
/**
 * A vault an insider made under the real vault's id: a holder of S (a words-off device, a removed one)
 * knows that id, so it can make its own M, W, R, S and VK and sign certificates for it.
 */
function insiderHome(): Promise<Home> {
  insider ??= (async () => {
    const real = await realHome();
    const { vault, wrappers: [passphrase, recovery] } = await freshVault(INSIDER_PASS.text);
    const own = { ...vault, vault_id: real.row.vault_id };
    const made = await enableSync({ vault: own, passphrase, recovery }, INSIDER_PASS, 'device-insider', n => crypto.getRandomValues(new Uint8Array(n)), T0);
    if (made.kind !== 'Saved') throw new Error('sync did not turn on');
    const rows: VaultRowsIn = { vault: made.value, passphrase, recovery };
    const door: MasterDoor = job => withRawMasterKey(rows, INSIDER_PASS, job);
    const opened = await door(async raw => (await openSyncKeys((await importMaster(raw.slice())).master, made.value)).vkPriv);
    if (opened.kind !== 'Done' || !opened.value) throw new Error('no VK');
    return { row: made.value, tag: real.tag, door, vkPriv: opened.value,
      approverCert: await certFor(opened.value, made.value.vault_id, 'device-insider', '0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b', true) };
  })();
  return insider;
}

/** What a device of the real vault knows of it, for a re-join. */
function localOf(h: Home, deviceId: string, nameId: string, more: Partial<LocalIdentity> = {}): LocalIdentity {
  return { vaultId: h.row.vault_id, deviceId, nameId, seen: {}, generation: h.row.generation, vkPub: h.row.keys.v?.pub, ...more };
}

function approverOn(h: Home, channel: JoinChannel, clock: () => number, vault?: Partial<ApproverVault>, nameId = APPROVER_NAME): Approver {
  return new Approver({
    channel, clock, nameId, openMaster: h.door,
    vault: { row: h.row, certs: [h.approverCert], removed: [], seen: { [APPROVER_NAME]: 7 }, ...vault },
  });
}

let deviceCounter = 0;
const nextDevice = () => `device-joiner-${++deviceCounter}`;

/** Runs both sides through a whole join; the joiner taps "they match" before the approver approves. */
async function join(j: Joiner, a: Approver, tag: string, wordsOn: boolean): Promise<JoinResult> {
  await j.start(tag);
  await a.step();
  await j.step();
  await a.step();
  const shown = j.code();
  assert.ok(shown);
  assert.equal(a.code(), shown);
  await j.confirm();
  assert.equal((await a.approve({ wordsOn })).kind, 'approved');
  await j.step();
  const result = j.result();
  assert.ok(result, `joiner ended ${JSON.stringify(j.state())}`);
  return result;
}

/** Runs both sides as far as the joiner's answer, both tapping; the joiner's final state. */
async function tryJoin(j: Joiner, a: Approver, tag: string, wordsOn: boolean): Promise<JoinerState> {
  await j.start(tag);
  await a.step();
  await j.step();
  await a.step();
  assert.ok(j.code());
  assert.equal(a.code(), j.code());
  await j.confirm();
  assert.equal((await a.approve({ wordsOn })).kind, 'approved');
  return j.step();
}

/** Whether two AES keys are the same key: what one seals, the other opens. */
async function sameKey(a: CryptoKey, b: CryptoKey): Promise<boolean> {
  const iv = new Uint8Array(12), aad = new Uint8Array(0), plain = new TextEncoder().encode('CANARY-TEST');
  return (await gcmOpen(b, iv, aad, await gcmSeal(a, iv, aad, plain))) !== undefined;
}

const text = (bytes: Uint8Array) => new TextDecoder('latin1').decode(bytes);

// ---- names ----

test('the vault tag is the first 80 bits of SHA-256 over its context and the vault id (computed apart, with node:crypto)', async () => {
  const expected = createHash('sha256').update('dc/vaulttag/v1|vault-a', 'utf8').digest('hex').slice(0, 20);
  assert.equal(await vaultTag('vault-a'), expected);
  assert.notEqual(await vaultTag('vault-b'), expected);
  assert.ok(isNameId(newNameId(counterRandom(5))));
  assert.equal(joinFileName(expected, 'f'.repeat(32), 'req'), `dc1.${expected}.join.${'f'.repeat(32)}.req`);
});

// ---- the removed list (Task 3.5, K10) ----

const GONE = 'device-canary-gone';
const GONE_NAME = '0e'.repeat(16);
const goneEntry = (device = GONE, nameId = GONE_NAME): RemovedEntry => ({ device, nameId, watermark: 3, lineWatermark: T0, at: [T0, 0] });

test('a removed device can\'t come back under its old id: the approver shows no code for it, and approves nothing', async () => {
  const h = await realHome();
  const goneCert = await certFor(h.vkPriv, h.row.vault_id, GONE, GONE_NAME, true);
  const list = await signRemoved([goneEntry()], h.vkPriv);
  const channel = new FakeChannel(), clock = manualClock(T0);
  const j = new Joiner({ channel, clock: clock.now, newDeviceId: nextDevice, local: localOf(h, GONE, GONE_NAME) });
  const a = approverOn(h, channel, clock.now, { certs: [h.approverCert, goneCert], removed: [list] });
  await j.start(h.tag);
  await a.step();
  await j.step();
  const s = await a.step();
  assert.equal(s.kind, 'refused');
  assert.equal(s.kind === 'refused' && s.reason, 'removed');
  assert.equal(a.code(), undefined);
  assert.equal((await a.approve({ wordsOn: true })).kind, 'refused');
  assert.equal((await channel.list(`dc1.${h.tag}.`)).some(n => n.endsWith('.ans')), false, 'no answer posted');
  assert.ok((await channel.list(`dc1.${h.tag}.`)).some(n => n.endsWith('.rev')), 'the folder listing is read');
});

test('a join carries the removed lists VK signed, and only those; the removed device\'s certificate stays among the certificates', async () => {
  const h = await realHome();
  const goneCert = await certFor(h.vkPriv, h.row.vault_id, GONE, GONE_NAME, true);
  const stranger = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const forged = await signRemoved([goneEntry('device-canary-forged', '0f'.repeat(16))], stranger.privateKey);
  const list = await signRemoved([goneEntry()], h.vkPriv);
  const channel = new FakeChannel(), clock = manualClock(T0);
  const j = new Joiner({ channel, clock: clock.now, newDeviceId: nextDevice });
  const a = approverOn(h, channel, clock.now, { certs: [h.approverCert, goneCert], removed: [forged, list] });
  const r = await join(j, a, h.tag, true);
  assert.deepEqual(r.removedEntries, [goneEntry()]);
  assert.equal(r.removed.length, 1);
  assert.equal(r.certs.get(GONE)?.nameId, GONE_NAME);
  wipeJoinResult(r);
});

test('the new device refuses an answer from a removed approver: on the answer\'s own list, or on the one its record keeps', async () => {
  const h = await realHome();
  const selfListed = await signRemoved([goneEntry(APPROVER_DEVICE, APPROVER_NAME)], h.vkPriv);
  {
    const channel = new FakeChannel(), clock = manualClock(T0);
    const j = new Joiner({ channel, clock: clock.now, newDeviceId: nextDevice });
    const a = approverOn(h, channel, clock.now, { removed: [selfListed] });
    assert.deepEqual(await tryJoin(j, a, h.tag, true), { kind: 'refused', reason: 'removed' });
    assert.equal(j.result(), undefined);
  }
  {
    const channel = new FakeChannel(), clock = manualClock(T0);
    const rejoining = 'device-canary-rejoining', rejoinName = '0d'.repeat(16);
    const own = await certFor(h.vkPriv, h.row.vault_id, rejoining, rejoinName, true);
    const j = new Joiner({ channel, clock: clock.now, newDeviceId: nextDevice, local: localOf(h, rejoining, rejoinName, { removed: [goneEntry(APPROVER_DEVICE, APPROVER_NAME)] }) });
    const a = approverOn(h, channel, clock.now, { certs: [h.approverCert, own] });
    assert.deepEqual(await tryJoin(j, a, h.tag, true), { kind: 'refused', reason: 'removed' });
  }
});

// ---- the happy joins ----

test('a full join: one code on both, and only after both taps the new device holds M, its keys and a VK-signed certificate', async () => {
  const h = await realHome();
  const channel = new FakeChannel(), clock = manualClock(T0);
  const j = new Joiner({ channel, clock: clock.now, newDeviceId: nextDevice });
  const a = approverOn(h, channel, clock.now);
  await j.start(h.tag);
  assert.equal(j.state().kind, 'requested');
  await a.step();
  assert.equal(a.state().kind, 'waiting');
  await j.step();
  await a.step();
  const shown = j.code();
  assert.match(shown ?? '', /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
  assert.equal(a.code(), shown);
  // the approver says yes first: the answer is in the folder, but the new device has not tapped
  assert.equal((await a.approve({ wordsOn: true })).kind, 'approved');
  for (let i = 0; i < 3; i++) await j.step();
  assert.equal(j.result(), undefined);
  assert.equal(j.state().kind, 'code');
  await j.confirm();
  await j.step();
  const r = j.result();
  assert.ok(r, JSON.stringify(j.state()));
  assert.equal(j.state().kind, 'joined');

  assert.equal(r.rejoin, false);
  assert.equal(r.vaultId, h.row.vault_id);
  assert.equal(r.origin, APPROVER_DEVICE);
  assert.ok(isNameId(r.nameId));
  assert.equal(r.wordsOn, true);
  assert.equal(r.cert.device, r.deviceId);
  assert.equal(r.cert.nameId, r.nameId);
  assert.equal(r.cert.serial, 1);
  assert.equal(r.cert.wordsOn, true);
  assert.deepEqual([...r.certs.keys()].sort(), [APPROVER_DEVICE, r.deviceId].sort());
  assert.deepEqual(r.seen, { [APPROVER_NAME]: 7 });
  assert.equal(r.device.sign.privateKey.extractable, false);
  assert.equal(r.device.box.privateKey.extractable, false);
  // M opens the vault row, and its R is the vault's R
  assert.equal(r.atRest.kind, 'full');
  if (r.atRest.kind !== 'full') return;
  const opened = await openKeys(r.atRest.master.slice(), r.vaultRow);
  const golden = await openKeys(goldenRaw(), h.row);
  assert.ok(await sameKey(opened.r.key, golden.r.key));
  assert.ok(await sameKey(opened.w.key, golden.w.key));
  // its device keys are sealed at rest under M, and open back as the same pairs
  const back = await openDeviceKeys(r.atRest.devkeys, (await importMaster(r.atRest.master.slice())).base);
  assert.ok(await deviceKeysHold(back));
  assert.deepEqual(await devicePublicJwks(back), await devicePublicJwks(r.device));
  // no device id is ever plain in the folder (R2-18)
  for (const bytes of channel.files.values()) {
    assert.equal(text(bytes).includes(r.deviceId), false);
    assert.equal(text(bytes).includes(APPROVER_DEVICE), false);
  }
  const m = r.atRest.master;
  wipeJoinResult(r);
  assert.ok(m.every(b => b === 0));
});

test('a words-off join: no M, no W; the device copy it builds opens to R and every S version, and nothing else', async () => {
  const h = await realHome();
  const channel = new FakeChannel(), clock = manualClock(T0);
  const r = await join(new Joiner({ channel, clock: clock.now, newDeviceId: nextDevice }), approverOn(h, channel, clock.now), h.tag, false);
  assert.equal(r.wordsOn, false);
  assert.equal(r.cert.wordsOn, false);
  assert.equal(r.atRest.kind, 'words-off');
  if (r.atRest.kind !== 'words-off') return;
  assert.equal('master' in r.atRest, false);
  const copy = r.atRest.copy;
  assert.deepEqual(copy.s.map(s => s.id), (h.row.keys.s ?? []).map(s => s.id));
  assert.equal(copy.vkPub.length, 65);
  const keys = await openDataCopy(encodeDataCopy(copy), r.vaultRow);
  const golden = await openKeys(goldenRaw(), h.row);
  assert.ok(await sameKey(keys.r.key, golden.r.key));
  const goldenS = await openSyncKeys((await importMaster(goldenRaw())).master, h.row);
  assert.equal('current' in keys, false, 'the copy picks no sealing version (R3-2)');
  for (const [id, key] of goldenS.s) assert.ok(await sameKey(keys.s.get(id)!, key));
});

// ---- someone controlling the folder ----

/** Someone controlling the folder, playing an approver with a vault of its own, written by hand from the join's crypto. */
class FakeApprover {
  readonly name: string;
  readonly channel: FakeChannel;
  readonly tag: string;
  readonly f: Home;
  readonly at: number;
  #base = '';
  #c: Uint8Array = new Uint8Array(0);
  #pair: { readonly priv: CryptoKey; readonly raw: Uint8Array<ArrayBuffer> } | undefined;
  #nE = crypto.getRandomValues(new Uint8Array(32));
  #key: CryptoKey | undefined;
  #deviceId = '';
  #reveal: Record<string, unknown> = {};

  constructor(channel: FakeChannel, tag: string, f: Home, at: number, name = '0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b') {
    this.channel = channel;
    this.tag = tag;
    this.f = f;
    this.at = at;
    this.name = name;
  }

  /** Answers the request under its own one-time key, as an approver would. */
  async answerKey(): Promise<void> {
    const reqName = (await this.channel.list(`dc1.${this.tag}.join.`)).find(n => n.endsWith('.req'));
    assert.ok(reqName);
    this.#base = reqName.slice(0, -'.req'.length);
    this.#c = Buffer.from(this.channel.json(reqName).c as string, 'base64url');
    this.#pair = await makeJoinPair();
    this.channel.setJson(`${this.#base}.ape`, { f: 1, part: 'ape', c: b64u(this.#c), pe: b64u(this.#pair.raw), nE: b64u(this.#nE), name: this.name, at: this.at });
  }

  /**
   * Reads the reveal and opens the device id. It uses the real vault's tag, read from the file
   * names, so the code it gets is the joiner's own: the joiner can't tell it apart; only the user
   * comparing with the real device can.
   */
  async readReveal(): Promise<string> {
    const rev = this.channel.json(`${this.#base}.rev`);
    this.#reveal = rev;
    const reveal = {
      pn: new Uint8Array(Buffer.from(rev.pn as string, 'base64url')), nonce: new Uint8Array(Buffer.from(rev.nonce as string, 'base64url')),
      nameId: rev.name as string, signPub: rev.signPub as JsonWebKey, boxPub: rev.boxPub as JsonWebKey,
      sealedId: new Uint8Array(Buffer.from(rev.sealedId as string, 'base64url')),
    };
    const pair = this.#pair;
    assert.ok(pair);
    const input = {
      c: this.#c, pn: reveal.pn, pe: pair.raw, nN: reveal.nonce, nE: this.#nE, joinerName: reveal.nameId,
      approverName: this.name, vaultTag: this.tag, signPub: reveal.signPub, boxPub: reveal.boxPub,
    };
    this.#key = await joinKey(pair.priv, await importJoinPub(reveal.pn), codeTranscript(input));
    const check = await checkReveal(reveal, this.#c, this.#key);
    assert.ok('deviceId' in check);
    this.#deviceId = check.deviceId;
    return code(input);
  }

  /**
   * Approves into the vault it holds, every key and certificate valid for it, with none of the real
   * approver's rules: its own vault (one the joiner never asked to join), an insider's vault under the
   * real vault's id, or the real vault with a words choice the real approver would refuse.
   */
  async approve(wordsOn = true): Promise<void> {
    const { row, door, vkPriv, approverCert } = this.f;
    const rev = this.#reveal, key = this.#key;
    assert.ok(key && row.sync_origin && row.keys.v);
    const origin = row.sync_origin, vkPub = row.keys.v.pub;
    const cert = await signCert({ device: this.#deviceId, nameId: rev.name as string, signPub: rev.signPub as JsonWebKey, boxPub: rev.boxPub as JsonWebKey, wordsOn, vaultId: row.vault_id, serial: 1 }, vkPriv);
    const done = await door(async raw => {
      const keys = await exportVaultKeys((await importMaster(raw.slice())).master, row);
      const answer: JoinAnswer = {
        vaultId: row.vault_id, origin, deviceId: this.#deviceId, ...(wordsOn ? { m: b64u(raw), w: b64u(keys.w) } : {}), r: b64u(keys.r),
        s: keys.s.map(s => ({ id: s.id, key: b64u(s.key) })), vkPub, vaultRow: row, cert, certs: [approverCert, cert], removed: [], seen: {},
      };
      return sealAnswer(answer, key);
    });
    assert.equal(done.kind, 'Done');
    if (done.kind !== 'Done') return;
    this.channel.setJson(`${this.#base}.ans`, { f: 1, part: 'ans', sealed: b64u(done.value), at: this.at });
  }
}

const b64u = (b: Uint8Array) => Buffer.from(b).toString('base64url');

test('a fake approver with its own vault: its code differs from the real approver\'s, and the joiner never completes without its own tap', async () => {
  const h = await realHome(), f = await fakeHome();
  const clock = manualClock(T0);
  // the folder is split: the joiner talks to the fake approver; the real approver talks to the fake's own joiner
  const toJoiner = new FakeChannel(), toApprover = new FakeChannel();
  const joiner = new Joiner({ channel: toJoiner, clock: clock.now, newDeviceId: nextDevice });
  const fakeApprover = new FakeApprover(toJoiner, h.tag, f, T0);
  const fakeJoiner = new Joiner({ channel: toApprover, clock: clock.now, newDeviceId: () => 'device-mallory-2' });
  const realApprover = approverOn(h, toApprover, clock.now);

  await joiner.start(h.tag);
  await fakeApprover.answerKey();
  await joiner.step();
  const fakeCode = await fakeApprover.readReveal();
  await fakeJoiner.start(h.tag);
  await realApprover.step();
  await fakeJoiner.step();
  await realApprover.step();
  const joinerCode = joiner.code(), approverCode = realApprover.code();
  assert.ok(joinerCode && approverCode);
  // the fake sees the joiner's own code; the real device shows another
  assert.equal(fakeCode, joinerCode);
  assert.notEqual(joinerCode, approverCode);

  // the fake approves at once, with a well-formed answer; without the new device's own tap nothing is accepted
  await fakeApprover.approve();
  for (let i = 0; i < 5; i++) await joiner.step();
  assert.equal(joiner.result(), undefined);
  assert.equal(joiner.state().kind, 'code');
  // an outsider's vault is refused even after a mistaken tap: the answer is for another vault id than the one
  // it asked to join. (An insider who knows this vault's id is stopped on a first join only by the codes
  // compared on both devices; see the insider tests below.)
  await joiner.confirm();
  await joiner.step();
  assert.equal(joiner.result(), undefined);
  assert.deepEqual(joiner.state(), { kind: 'refused', reason: 'vault' });
  // the real approver, its code not matched, says no: its request files are gone
  assert.equal((await realApprover.refuse()).kind, 'refused');
  assert.deepEqual(await toApprover.list(`dc1.${h.tag}.join.`), []);
});

test('a one-time key swapped in the reveal is refused, and no code is shown', async () => {
  const h = await realHome();
  const channel = new FakeChannel(), clock = manualClock(T0);
  const j = new Joiner({ channel, clock: clock.now, newDeviceId: nextDevice });
  const a = approverOn(h, channel, clock.now);
  await j.start(h.tag);
  await a.step();
  await j.step();
  const [rev] = (await channel.list('')).filter(n => n.endsWith('.rev'));
  assert.ok(rev);
  const other = await makeJoinPair();
  channel.setJson(rev, { ...channel.json(rev), pn: Buffer.from(other.raw).toString('base64url') });
  await a.step();
  assert.deepEqual(a.state(), { kind: 'refused', joinId: (a.state() as { joinId: string }).joinId, reason: 'sealed-id' });
  assert.equal(a.code(), undefined);
  assert.equal((await a.approve({ wordsOn: true })).kind, 'refused');
  assert.equal((await channel.list('')).some(n => n.endsWith('.ans')), false);
});

test('a commitment that changes after the code is shown is refused', async () => {
  const h = await realHome();
  const channel = new FakeChannel(), clock = manualClock(T0);
  const j = new Joiner({ channel, clock: clock.now, newDeviceId: nextDevice });
  const a = approverOn(h, channel, clock.now);
  await j.start(h.tag);
  await a.step();
  await j.step();
  await a.step();
  assert.ok(a.code());
  const [req] = (await channel.list('')).filter(n => n.endsWith('.req'));
  assert.ok(req);
  channel.setJson(req, { ...channel.json(req), c: Buffer.alloc(32, 7).toString('base64url') });
  assert.equal((await a.approve({ wordsOn: true })).kind, 'refused');
  assert.equal((a.state() as { reason?: string }).reason, 'commitment-changed');
  assert.equal((await channel.list('')).some(n => n.endsWith('.ans')), false);
});

test('the joiner refuses when the approver\'s key changes after its code, and an answer not sealed under the key in its code', async () => {
  const h = await realHome();
  // the approver's message swapped after the code was shown
  {
    const channel = new FakeChannel(), clock = manualClock(T0);
    const j = new Joiner({ channel, clock: clock.now, newDeviceId: nextDevice });
    const a = approverOn(h, channel, clock.now);
    await j.start(h.tag);
    await a.step();
    await j.step();
    const [ape] = (await channel.list('')).filter(n => n.endsWith('.ape'));
    assert.ok(ape);
    const other = await makeJoinPair();
    channel.setJson(ape, { ...channel.json(ape), pe: Buffer.from(other.raw).toString('base64url') });
    await j.step();
    assert.deepEqual(j.state(), { kind: 'refused', reason: 'approver-changed' });
  }
  // an answer from another join put in place of this one's
  {
    const clock = manualClock(T0);
    const elsewhere = new FakeChannel();
    await join(new Joiner({ channel: elsewhere, clock: clock.now, newDeviceId: nextDevice }), approverOn(h, elsewhere, clock.now), h.tag, true);
    const [otherAns] = (await elsewhere.list('')).filter(n => n.endsWith('.ans'));
    assert.ok(otherAns);
    const channel = new FakeChannel();
    const j = new Joiner({ channel, clock: clock.now, newDeviceId: nextDevice });
    const a = approverOn(h, channel, clock.now);
    await j.start(h.tag);
    await a.step();
    await j.step();
    await a.step();
    await j.confirm();
    const mine = (await channel.list('')).find(n => n.endsWith('.req'))!.replace(/\.req$/, '.ans');
    await channel.put(mine, (await elsewhere.get(otherAns))!);
    await j.step();
    assert.deepEqual(j.state(), { kind: 'refused', reason: 'answer' });
    assert.equal(j.result(), undefined);
  }
});

test('requests expire after 15 minutes: an old request is never shown, a shown one can no longer be approved, and the joiner gives up', async () => {
  const h = await realHome();
  // never shown
  {
    const channel = new FakeChannel(), clock = manualClock(T0);
    const j = new Joiner({ channel, clock: clock.now, newDeviceId: nextDevice });
    await j.start(h.tag);
    clock.advance(REQUEST_LIFETIME_MS + 1);
    const a = approverOn(h, channel, clock.now);
    assert.deepEqual(await a.pending(), []);
    assert.equal((await a.step()).kind, 'idle');
    assert.equal((await channel.list('')).some(n => n.endsWith('.ape')), false);
    await j.step();
    assert.equal(j.state().kind, 'expired');
  }
  // shown, then too late to approve
  {
    const channel = new FakeChannel(), clock = manualClock(T0);
    const j = new Joiner({ channel, clock: clock.now, newDeviceId: nextDevice });
    const a = approverOn(h, channel, clock.now);
    await j.start(h.tag);
    await a.step();
    await j.step();
    await a.step();
    assert.ok(a.code());
    clock.advance(REQUEST_LIFETIME_MS + 1);
    assert.equal((await a.approve({ wordsOn: true })).kind, 'expired');
    assert.equal(a.code(), undefined);
    assert.equal((await channel.list('')).some(n => n.endsWith('.ans')), false);
  }
});

test('a second request while one is shown waits until the first is done', async () => {
  const h = await realHome();
  const channel = new FakeChannel(), clock = manualClock(T0);
  const j1 = new Joiner({ channel, clock: clock.now, newDeviceId: nextDevice });
  const j2 = new Joiner({ channel, clock: clock.now, newDeviceId: nextDevice });
  const a = approverOn(h, channel, clock.now);
  await j1.start(h.tag);
  clock.advance(1000);
  await j2.start(h.tag);
  await a.step();
  const first = a.state() as { joinId: string };
  assert.equal(await channel.get(joinFileName(h.tag, first.joinId, 'ape')) !== undefined, true);
  const waiting = await a.pending();
  assert.equal(waiting.length, 1);
  assert.notEqual(waiting[0]?.joinId, first.joinId);
  assert.equal(await channel.get(joinFileName(h.tag, waiting[0]!.joinId, 'ape')), undefined);
  await j1.step();
  await a.step();
  assert.equal(a.code(), j1.code());
  // the second gets no approver's key while the first is shown
  for (let i = 0; i < 3; i++) await j2.step();
  assert.equal(j2.state().kind, 'requested');
  await j1.confirm();
  await a.approve({ wordsOn: true });
  await j1.step();
  assert.ok(j1.result());
  // now the second one is taken
  await a.step();
  assert.deepEqual(a.state(), { kind: 'waiting', joinId: waiting[0]!.joinId });
  await j2.step();
  await a.step();
  assert.equal(a.code(), j2.code());
});

// ---- re-join of a known device ----

test('a re-join keeps the local record\'s device id and name id, with new device keys and certificate serial 2', async () => {
  const h = await realHome();
  const clock = manualClock(T0);
  const first = new FakeChannel();
  const r1 = await join(new Joiner({ channel: first, clock: clock.now, newDeviceId: nextDevice }), approverOn(h, first, clock.now), h.tag, false);
  // its own unlock is gone; it asks again, holding its record
  const again = new FakeChannel();
  const j = new Joiner({
    channel: again, clock: clock.now, newDeviceId: () => { throw new Error('a re-join makes no new device id'); },
    local: localOf(h, r1.deviceId, r1.nameId, { seen: { [r1.nameId]: 40, [APPROVER_NAME]: 7 }, wordsOn: false }),
  });
  const r2 = await join(j, approverOn(h, again, clock.now, { certs: [h.approverCert, r1.certBlob] }), h.tag, false);
  assert.equal(r2.rejoin, true);
  assert.equal(r2.deviceId, r1.deviceId);
  assert.equal(r2.nameId, r1.nameId);
  assert.equal(r2.cert.serial, 2);
  assert.equal(r2.certs.get(r1.deviceId)?.serial, 2);
  assert.notDeepEqual(r2.cert.signPub, r1.cert.signPub);
  assert.notDeepEqual(r2.cert.boxPub, r1.cert.boxPub);
});

test('a joiner holding a record of another vault joins as a new device, not a re-join', async () => {
  const h = await realHome();
  const channel = new FakeChannel(), clock = manualClock(T0);
  const j = new Joiner({ channel, clock: clock.now, newDeviceId: () => 'device-fresh', local: { vaultId: 'vault-elsewhere', deviceId: 'device-old', nameId: 'c'.repeat(32), seen: {}, generation: 9 } });
  const r = await join(j, approverOn(h, channel, clock.now), h.tag, true);
  assert.equal(r.rejoin, false);
  assert.equal(r.deviceId, 'device-fresh');
  assert.notEqual(r.nameId, 'c'.repeat(32));
});

test('a re-joining device refuses an answer whose seen vector is below a sequence it already saw (R2-19)', async () => {
  const h = await realHome();
  const clock = manualClock(T0);
  const first = new FakeChannel();
  const r1 = await join(new Joiner({ channel: first, clock: clock.now, newDeviceId: nextDevice }), approverOn(h, first, clock.now), h.tag, false);
  const again = new FakeChannel();
  const j = new Joiner({ channel: again, clock: clock.now, newDeviceId: nextDevice,
    local: localOf(h, r1.deviceId, r1.nameId, { seen: { [APPROVER_NAME]: 9 } }) });
  const a = approverOn(h, again, clock.now, { certs: [h.approverCert, r1.certBlob] });
  await j.start(h.tag);
  await a.step();
  await j.step();
  await a.step();
  await j.confirm();
  await a.approve({ wordsOn: false });
  await j.step();
  assert.deepEqual(j.state(), { kind: 'refused', reason: 'stale' });
  assert.equal(j.result(), undefined);
});

test('the approver refuses a joiner claiming a name id another device already holds', async () => {
  const h = await realHome();
  const channel = new FakeChannel(), clock = manualClock(T0);
  // it pretends to be a re-join of a device under the approver's own name id
  const j = new Joiner({ channel, clock: clock.now, newDeviceId: nextDevice,
    local: localOf(h, 'device-impostor', APPROVER_NAME) });
  const a = approverOn(h, channel, clock.now);
  await j.start(h.tag);
  await a.step();
  await j.step();
  await a.step();
  assert.equal((await a.approve({ wordsOn: true })).kind, 'refused');
  assert.equal((a.state() as { reason?: string }).reason, 'identity');
  assert.equal((await channel.list('')).some(n => n.endsWith('.ans')), false);
});

test('a re-join keeps the kind of device: an approval that would turn words on or off is refused and posts nothing (§3.3)', async () => {
  const h = await realHome();
  for (const [was, asked] of [[false, true], [true, false]] as const) {
    const clock = manualClock(T0);
    const first = new FakeChannel();
    const r1 = await join(new Joiner({ channel: first, clock: clock.now, newDeviceId: nextDevice }), approverOn(h, first, clock.now), h.tag, was);
    const again = new FakeChannel();
    const j = new Joiner({ channel: again, clock: clock.now, newDeviceId: nextDevice, local: localOf(h, r1.deviceId, r1.nameId, { wordsOn: was }) });
    const a = approverOn(h, again, clock.now, { certs: [h.approverCert, r1.certBlob] });
    await j.start(h.tag);
    await a.step();
    await j.step();
    await a.step();
    assert.equal(a.code(), j.code());
    await j.confirm();
    const s = await a.approve({ wordsOn: asked });
    assert.equal(s.kind, 'refused', `was ${was}, asked ${asked}`);
    assert.equal((s as { reason?: string }).reason, 'words-change');
    assert.equal((await again.list('')).some(n => n.endsWith('.ans')), false);
    for (let i = 0; i < 3; i++) await j.step();
    assert.equal(j.result(), undefined);
  }
});

test('the approver shows which device a re-join replaces, and refuses a request naming the approver itself before any code', async () => {
  const h = await realHome();
  const clock = manualClock(T0);
  const first = new FakeChannel();
  const r1 = await join(new Joiner({ channel: first, clock: clock.now, newDeviceId: nextDevice }), approverOn(h, first, clock.now), h.tag, false);
  // a re-join: the code comes with the device it replaces
  {
    const channel = new FakeChannel();
    const j = new Joiner({ channel, clock: clock.now, newDeviceId: nextDevice, local: localOf(h, r1.deviceId, r1.nameId, { wordsOn: false }) });
    const a = approverOn(h, channel, clock.now, { certs: [h.approverCert, r1.certBlob] });
    await j.start(h.tag);
    await a.step();
    await j.step();
    await a.step();
    const s = a.state();
    assert.equal(s.kind, 'code');
    assert.deepEqual((s as { replaces?: unknown }).replaces, { nameId: r1.nameId, wordsOn: false, serial: 1 });
  }
  // a new device replaces nothing
  {
    const channel = new FakeChannel();
    const j = new Joiner({ channel, clock: clock.now, newDeviceId: nextDevice });
    const a = approverOn(h, channel, clock.now, { certs: [h.approverCert, r1.certBlob] });
    await j.start(h.tag);
    await a.step();
    await j.step();
    await a.step();
    assert.equal(a.state().kind, 'code');
    assert.equal('replaces' in a.state(), false);
  }
  // a request naming the approver's own device id and name id: refused before any code, nothing posted
  {
    const channel = new FakeChannel();
    const j = new Joiner({ channel, clock: clock.now, newDeviceId: nextDevice, local: localOf(h, APPROVER_DEVICE, APPROVER_NAME) });
    const a = approverOn(h, channel, clock.now);
    await j.start(h.tag);
    await a.step();
    await j.step();
    await a.step();
    assert.equal(a.code(), undefined);
    assert.equal((a.state() as { reason?: string }).reason, 'identity');
    assert.equal((await a.approve({ wordsOn: true })).kind, 'refused');
    assert.equal((await channel.list('')).some(n => n.endsWith('.ans')), false);
  }
});

test('a re-joining device refuses an answer under another vault key (an insider playing approver with this vault\'s id), an older vault row, and a certificate of another kind', async () => {
  const h = await realHome(), ins = await insiderHome();
  const clock = manualClock(T0);
  const local = localOf(h, 'device-rejoining', 'd'.repeat(32), { wordsOn: true });
  // an insider's vault under the real vault id: every check passes but the vault key it pins
  for (const wordsOn of [true, false]) {
    const channel = new FakeChannel();
    const j = new Joiner({ channel, clock: clock.now, newDeviceId: nextDevice, local: { ...local, wordsOn } });
    const fake = new FakeApprover(channel, h.tag, ins, T0);
    await j.start(h.tag);
    await fake.answerKey();
    await j.step();
    assert.equal(await fake.readReveal(), j.code());
    await fake.approve(wordsOn);
    await j.confirm();
    await j.step();
    assert.deepEqual(j.state(), { kind: 'refused', reason: 'vault' }, `words ${wordsOn}`);
    assert.equal(j.result(), undefined);
  }
  // the real approver, but its vault row is older than the one this device's record holds
  {
    const channel = new FakeChannel();
    const j = new Joiner({ channel, clock: clock.now, newDeviceId: nextDevice, local: { ...local, generation: h.row.generation + 1 } });
    assert.deepEqual(await tryJoin(j, approverOn(h, channel, clock.now), h.tag, true), { kind: 'refused', reason: 'stale' });
  }
  // the real vault key, but a certificate that turns a words-off device into a full one (no real approver signs it)
  {
    const channel = new FakeChannel();
    const j = new Joiner({ channel, clock: clock.now, newDeviceId: nextDevice, local: { ...local, wordsOn: false } });
    const fake = new FakeApprover(channel, h.tag, h, T0, APPROVER_NAME);
    await j.start(h.tag);
    await fake.answerKey();
    await j.step();
    assert.equal(await fake.readReveal(), j.code());
    await fake.approve(true);
    await j.confirm();
    await j.step();
    assert.deepEqual(j.state(), { kind: 'refused', reason: 'certificate' });
    assert.equal(j.result(), undefined);
  }
  // the same device with everything matching re-joins
  {
    const channel = new FakeChannel();
    const r = await join(new Joiner({ channel, clock: clock.now, newDeviceId: nextDevice, local }), approverOn(h, channel, clock.now), h.tag, true);
    assert.equal(r.rejoin, true);
    wipeJoinResult(r);
  }
});

test('an insider holding this vault\'s id, playing approver on a first join, gets nothing before the new device\'s own tap', async () => {
  const h = await realHome(), ins = await insiderHome();
  const channel = new FakeChannel(), clock = manualClock(T0);
  const j = new Joiner({ channel, clock: clock.now, newDeviceId: nextDevice });
  const fake = new FakeApprover(channel, h.tag, ins, T0);
  await j.start(h.tag);
  await fake.answerKey();
  await j.step();
  assert.equal(await fake.readReveal(), j.code());
  await fake.approve(true);
  for (let i = 0; i < 5; i++) await j.step();
  assert.equal(j.result(), undefined);
  assert.equal(j.state().kind, 'code');
});

test('an unreadable approver\'s key, or one bound to another request, does not hide a request: the approver takes it', async () => {
  const h = await realHome();
  for (const junk of ['unreadable', 'another commitment'] as const) {
    const channel = new FakeChannel(), clock = manualClock(T0);
    const j = new Joiner({ channel, clock: clock.now, newDeviceId: nextDevice });
    await j.start(h.tag);
    const req = (await channel.list('')).find(n => n.endsWith('.req'));
    assert.ok(req);
    const ape = req.replace(/\.req$/, '.ape');
    if (junk === 'unreadable') await channel.put(ape, new TextEncoder().encode('CANARY-TEST junk'));
    else {
      const pair = await makeJoinPair();
      channel.setJson(ape, { f: 1, part: 'ape', c: b64u(new Uint8Array(32).fill(5)), pe: b64u(pair.raw), nE: b64u(new Uint8Array(32).fill(6)), name: '0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b', at: T0 });
    }
    const a = approverOn(h, channel, clock.now);
    assert.equal((await a.pending()).length, 1, junk);
    assert.equal((await a.step()).kind, 'waiting');
    await j.step();
    await a.step();
    assert.ok(j.code());
    assert.equal(a.code(), j.code());
  }
});

// ---- cleanup ----

test('the approver removes the four files when the joiner\'s first manifest appears, or after 24 hours', async () => {
  const h = await realHome();
  const channel = new FakeChannel(), clock = manualClock(T0);
  const a = approverOn(h, channel, clock.now);
  const r = await join(new Joiner({ channel, clock: clock.now, newDeviceId: nextDevice }), a, h.tag, true);
  const prefix = `dc1.${h.tag}.join.`;
  assert.equal((await channel.list(prefix)).length, 4);
  assert.equal(await a.cleanup(clock.now(), () => false), 0);
  assert.equal((await channel.list(prefix)).length, 4);
  assert.equal(await a.cleanup(clock.now(), name => name === r.nameId), 4);
  assert.deepEqual(await channel.list(prefix), []);
  // a request nobody answered goes after 24 hours
  const j = new Joiner({ channel, clock: clock.now, newDeviceId: nextDevice });
  await j.start(h.tag);
  assert.equal(await a.cleanup(clock.now() + CLEANUP_AFTER_MS - 1, () => false), 0);
  assert.equal(await a.cleanup(clock.now() + CLEANUP_AFTER_MS + 1, () => false), 1);
  assert.deepEqual(await channel.list(prefix), []);
});

// ---- the approver's raw keys ----

test('the raw keys for an answer come out only under the vault\'s own master key', async () => {
  const h = await realHome();
  const keys = await exportVaultKeys((await importMaster(goldenRaw())).master, h.row);
  assert.equal(keys.w.length, 32);
  assert.equal(keys.r.length, 32);
  assert.deepEqual(keys.s.map(s => s.id), (h.row.keys.s ?? []).map(s => s.id));
  const golden = await openKeys(goldenRaw(), h.row);
  assert.ok(await sameKey(await importAesKey(keys.r, ['encrypt', 'decrypt']), golden.r.key));
  const wrong = (await importMaster(new Uint8Array(32).fill(9))).master;
  await assert.rejects(exportVaultKeys(wrong, h.row), (e: unknown) => e instanceof CipherError && e.failure === 'damaged');
});
