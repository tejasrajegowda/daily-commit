import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CipherError } from '../../src/vault/cipher.ts';
import { toBase64url } from '../../src/vault/encoding.ts';
import type { StoredVault } from '../../src/vault/stored.ts';
import { signCert, type Certificate, type SignedBlob } from '../../src/sync/keys/cert.ts';
import { devicePublicJwks, makeDeviceKeys } from '../../src/sync/keys/deviceKeys.ts';
import {
  CROCKFORD, JOIN_INFO, checkReveal, code, codeTranscript, commitment, crockford40, importJoinPub, joinKey, makeJoinPair,
  openAnswer, sealAnswer, sealDeviceId, type CodeInput, type JoinAnswer, type Reveal,
} from '../../src/sync/keys/join.ts';

// The join messages' crypto: the commitment the new device posts first, the matching code both
// devices show, the key both sides derive from their one-time pairs and that code's transcript,
// the device id sealed under it, and the sealed answer. Invented ids and bytes only.

const fill = (n: number, byte: number) => new Uint8Array(n).fill(byte);
const point = (byte: number) => { const p = fill(65, byte); p[0] = 0x04; return p; };
const jwk = (x: number, y: number): JsonWebKey => ({ kty: 'EC', crv: 'P-256', x: toBase64url(fill(32, x)), y: toBase64url(fill(32, y)) });
const hex = (b: Uint8Array) => Array.from(b, v => v.toString(16).padStart(2, '0')).join('');
const CODE_SHAPE = /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/;

/** The fixed inputs of the vector. The expected values were computed apart from this module (Python, hashlib). */
const VECTOR: CodeInput = {
  c: fill(32, 1), pn: point(2), pe: point(3), nN: fill(32, 5), nE: fill(32, 6),
  joinerName: 'name-joiner', approverName: 'name-approver', vaultTag: 'tag-a', signPub: jwk(7, 8), boxPub: jwk(9, 10),
};

test('fixed inputs give a fixed code and a fixed commitment (vectors computed independently)', async () => {
  assert.equal(hex(new Uint8Array(await crypto.subtle.digest('SHA-256', codeTranscript(VECTOR)))),
    '9986b0f953464ff07ceac6643fa120ae62391e9a1d4ecacdbb068e9a4a3c8439');
  assert.equal(await code(VECTOR), 'K63B-1YAK');
  const c = await commitment({ pn: point(2), nonce: fill(32, 5), nameId: 'name-joiner', signPub: jwk(7, 8), boxPub: jwk(9, 10) }, 'device-joiner');
  assert.equal(hex(c), 'aeede455b4be5664342ba9bc792a45be6a8ff43a3bea295cad19eac308627c4d');
});

test('the code is 40 bits written as 8 characters of the Crockford alphabet, "XXXX-XXXX"', async () => {
  assert.equal(CROCKFORD, '0123456789ABCDEFGHJKMNPQRSTVWXYZ');
  assert.equal(crockford40(fill(5, 0)), '0000-0000');
  assert.equal(crockford40(fill(5, 0xff)), 'ZZZZ-ZZZZ');
  assert.equal(crockford40(Uint8Array.of(0x00, 0x44, 0x32, 0x14, 0xc7)), '0123-4567');
  for (let i = 0; i < 100; i++) {
    const input = { ...VECTOR, nN: crypto.getRandomValues(new Uint8Array(32)), nE: crypto.getRandomValues(new Uint8Array(32)) };
    assert.match(await code(input), CODE_SHAPE);
  }
});

test('changing any one input changes the code', async () => {
  const base = await code(VECTOR);
  const flip = (b: Uint8Array, at = 10) => { const out = b.slice(); out[at] = (out[at] ?? 0) ^ 0x01; return out; };
  const changed: readonly Partial<CodeInput>[] = [
    { c: flip(VECTOR.c) }, { pn: flip(VECTOR.pn) }, { pe: flip(VECTOR.pe) }, { nN: flip(VECTOR.nN) }, { nE: flip(VECTOR.nE) },
    { joinerName: 'name-joiner2' }, { approverName: 'name-approver2' }, { vaultTag: 'tag-b' },
    { signPub: jwk(7, 9) }, { boxPub: jwk(11, 10) },
    // the roles are part of it: the same two names or keys swapped give another code
    { joinerName: 'name-approver', approverName: 'name-joiner' }, { pn: VECTOR.pe, pe: VECTOR.pn },
    { signPub: VECTOR.boxPub, boxPub: VECTOR.signPub },
  ];
  for (const change of changed) assert.notEqual(await code({ ...VECTOR, ...change }), base, JSON.stringify(Object.keys(change)));
});

test('the commitment changes with every field, the device id included', async () => {
  const fields = { pn: point(2), nonce: fill(32, 5), nameId: 'name-joiner', signPub: jwk(7, 8), boxPub: jwk(9, 10) };
  const base = hex(await commitment(fields, 'device-joiner'));
  assert.notEqual(hex(await commitment(fields, 'device-other')), base);
  for (const change of [{ pn: point(4) }, { nonce: fill(32, 6) }, { nameId: 'name-other' }, { signPub: jwk(7, 7) }, { boxPub: jwk(9, 9) }])
    assert.notEqual(hex(await commitment({ ...fields, ...change }, 'device-joiner')), base);
});

test('malformed inputs are refused, not hashed: a short nonce, a compressed point, a key with a private part, an empty name', async () => {
  await assert.rejects(code({ ...VECTOR, nN: fill(31, 5) }), TypeError);
  await assert.rejects(code({ ...VECTOR, c: fill(33, 1) }), TypeError);
  await assert.rejects(code({ ...VECTOR, pn: fill(65, 2) }), TypeError);
  await assert.rejects(code({ ...VECTOR, signPub: { ...jwk(7, 8), d: toBase64url(fill(32, 1)) } }), TypeError);
  await assert.rejects(code({ ...VECTOR, vaultTag: '' }), TypeError);
  await assert.rejects(commitment({ pn: point(2), nonce: fill(32, 5), nameId: 'name-joiner', signPub: jwk(7, 8), boxPub: jwk(9, 10) }, ''), TypeError);
});

/** Both sides of a join, up to the reveal: each with its one-time pair and nonce, and the transcript both build. */
async function sides(deviceId = 'device-joiner') {
  const joiner = await makeJoinPair(), approver = await makeJoinPair();
  const { keys } = await makeDeviceKeys();
  const pub = await devicePublicJwks(keys);
  const reveal0 = { pn: joiner.raw, nonce: crypto.getRandomValues(new Uint8Array(32)), nameId: 'name-joiner', signPub: pub.sign, boxPub: pub.box };
  const c = await commitment(reveal0, deviceId);
  const nE = crypto.getRandomValues(new Uint8Array(32));
  const input: CodeInput = { c, pn: joiner.raw, pe: approver.raw, nN: reveal0.nonce, nE, joinerName: 'name-joiner', approverName: 'name-approver', vaultTag: 'tag-a', signPub: pub.sign, boxPub: pub.box };
  const transcript = codeTranscript(input);
  const joinerKey = await joinKey(joiner.priv, await importJoinPub(approver.raw), transcript);
  const approverKey = await joinKey(approver.priv, await importJoinPub(joiner.raw), transcript);
  const reveal: Reveal = { ...reveal0, sealedId: await sealDeviceId(deviceId, joinerKey) };
  return { joiner, approver, reveal0, reveal, c, input, transcript, joinerKey, approverKey };
}

test('both sides derive the same join key; the approver opens the sealed device id and the reveal matches the commitment', async () => {
  const s = await sides();
  assert.deepEqual(await checkReveal(s.reveal, s.c, s.approverKey), { deviceId: 'device-joiner' });
  assert.equal(JOIN_INFO, 'dc/join/v1');
  assert.equal(s.joinerKey.extractable, false);
  assert.equal(s.joiner.priv.extractable, false);
  assert.equal(s.reveal.sealedId.length > 12 + 16, true);
  // the device id never travels plain
  assert.equal(new TextDecoder('latin1').decode(s.reveal.sealedId).includes('device-joiner'), false);
});

test('a reveal that does not match the commitment is detected', async () => {
  const s = await sides();
  // another device id sealed than the one committed to
  const otherId: Reveal = { ...s.reveal, sealedId: await sealDeviceId('device-other', s.joinerKey) };
  assert.deepEqual(await checkReveal(otherId, s.c, s.approverKey), { refused: 'commitment' });
  // another nonce, name or signing key than committed to
  assert.deepEqual(await checkReveal({ ...s.reveal, nonce: fill(32, 9) }, s.c, s.approverKey), { refused: 'commitment' });
  assert.deepEqual(await checkReveal({ ...s.reveal, nameId: 'name-other' }, s.c, s.approverKey), { refused: 'commitment' });
  const { keys } = await makeDeviceKeys();
  const other = await devicePublicJwks(keys);
  assert.deepEqual(await checkReveal({ ...s.reveal, signPub: other.sign }, s.c, s.approverKey), { refused: 'commitment' });
  assert.deepEqual(await checkReveal({ ...s.reveal, boxPub: other.box }, s.c, s.approverKey), { refused: 'commitment' });
  // a sealed id that isn't bytes sealed under this key
  assert.deepEqual(await checkReveal({ ...s.reveal, sealedId: fill(40, 1) }, s.c, s.approverKey), { refused: 'sealed-id' });
});

test('a swapped one-time key gives another key and another code: the sealed id no longer opens', async () => {
  const s = await sides();
  const mallory = await makeJoinPair();
  // someone in the folder swaps PN in the reveal: the approver's key from the swapped PN is not the joiner's
  const swappedInput = { ...s.input, pn: mallory.raw };
  const swappedKey = await joinKey(s.approver.priv, await importJoinPub(mallory.raw), codeTranscript(swappedInput));
  assert.notEqual(await code(swappedInput), await code(s.input));
  assert.deepEqual(await checkReveal({ ...s.reveal, pn: mallory.raw }, s.c, swappedKey), { refused: 'sealed-id' });
});

test('the join key is bound to the transcript: the same pairs under another transcript open nothing', async () => {
  const s = await sides();
  const otherTranscript = codeTranscript({ ...s.input, vaultTag: 'tag-b' });
  const otherKey = await joinKey(s.approver.priv, await importJoinPub(s.joiner.raw), otherTranscript);
  assert.deepEqual(await checkReveal(s.reveal, s.c, otherKey), { refused: 'sealed-id' });
});

test('a one-time public key that is not a P-256 point is refused', async () => {
  await assert.rejects(importJoinPub(point(2)));
  await assert.rejects(importJoinPub(fill(64, 4)));
});

// ---- the sealed answer ----

const envelope = (k: string) => ({ v: 1, k, iv: toBase64url(fill(12, 1)), ct: toBase64url(fill(48, 2)) });

async function answerFor(wordsOn: boolean, deviceId = 'device-joiner') {
  const vk = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const { kty, crv, x, y } = await crypto.subtle.exportKey('jwk', vk.publicKey);
  const vkPub = { kty, crv, x, y };
  const certOf = async (device: string, nameId: string, on: boolean): Promise<SignedBlob> => {
    const { keys } = await makeDeviceKeys();
    const pub = await devicePublicJwks(keys);
    const cert: Certificate = { device, nameId, signPub: pub.sign, boxPub: pub.box, wordsOn: on, vaultId: 'vault-a', serial: 1 };
    return signCert(cert, vk.privateKey);
  };
  const vaultRow: StoredVault = {
    key: 'main', vault_id: 'vault-a', kid: 'kid-a', generation: 4,
    keys: { w: { id: 'w-id', wrap: envelope('kid-a') }, r: { id: 'r-id', wrap: envelope('kid-a') },
      s: [{ id: 's-1', wrap: envelope('kid-a'), made_at: 100 }, { id: 's-2', wrap: envelope('kid-a'), made_at: 200 }],
      v: { id: 'v-id', wrap: envelope('kid-a'), pub: vkPub } },
    sync_origin: 'device-first', created_at: 50, updated_at: 200,
  };
  const key = () => toBase64url(crypto.getRandomValues(new Uint8Array(32)));
  const cert = await certOf(deviceId, 'name-joiner', wordsOn);
  const approverCert = await certOf('device-approver', 'name-approver', true);
  const answer: JoinAnswer = {
    vaultId: 'vault-a', origin: 'device-first', deviceId,
    ...(wordsOn ? { m: key(), w: key() } : {}),
    r: key(), s: [{ id: 's-1', key: key() }, { id: 's-2', key: key() }], vkPub, vaultRow,
    cert, certs: [approverCert, cert], removed: [], seen: { 'name-approver': 7, 'name-first': 3 },
  };
  return answer;
}

test('a full answer seals and opens back to itself under the join key', async () => {
  const s = await sides();
  const answer = await answerFor(true);
  const sealed = await sealAnswer(answer, s.approverKey);
  assert.deepEqual(await openAnswer(sealed, s.joinerKey), answer);
  assert.ok(answer.m && answer.w);
});

test('a words-off answer carries no m and no w, and the module refuses to seal one that does', async () => {
  const s = await sides();
  const answer = await answerFor(false);
  const opened = await openAnswer(await sealAnswer(answer, s.approverKey), s.joinerKey);
  assert.equal('m' in opened, false);
  assert.equal('w' in opened, false);
  assert.deepEqual(opened, answer);
  const leaky = { ...answer, m: toBase64url(fill(32, 1)), w: toBase64url(fill(32, 2)) };
  await assert.rejects(sealAnswer(leaky, s.approverKey), TypeError);
  // and a full device's answer without M is refused too: a full joiner needs it
  const full = await answerFor(true);
  const { m: _m, w: _w, ...noKeys } = full;
  await assert.rejects(sealAnswer(noKeys, s.approverKey), TypeError);
  await assert.rejects(sealAnswer({ ...full, w: undefined } as unknown as JoinAnswer, s.approverKey), TypeError);
});

test('a tampered answer fails to open, as does one under another key or a sealed id passed as an answer', async () => {
  const s = await sides();
  const sealed = await sealAnswer(await answerFor(true), s.approverKey);
  for (const at of [0, 11, 12, 40, sealed.length - 1]) {
    const bad = sealed.slice();
    bad[at] = (bad[at] ?? 0) ^ 0x01;
    await assert.rejects(openAnswer(bad, s.joinerKey), (e: unknown) => e instanceof CipherError && e.failure === 'damaged');
  }
  await assert.rejects(openAnswer(sealed.subarray(0, 20), s.joinerKey), CipherError);
  const other = await sides();
  await assert.rejects(openAnswer(sealed, other.joinerKey), CipherError);
  // the sealed id and the answer are sealed for different purposes: one never opens as the other
  await assert.rejects(openAnswer(s.reveal.sealedId, s.approverKey), CipherError);
  assert.deepEqual(await checkReveal({ ...s.reveal, sealedId: sealed }, s.c, s.approverKey), { refused: 'sealed-id' });
});

test('an answer whose parts disagree is refused: the certificate names another device or vault, or the vault row another vault or VK', async () => {
  const s = await sides();
  const answer = await answerFor(true);
  const strange = await answerFor(true, 'device-other');
  await assert.rejects(sealAnswer({ ...answer, deviceId: 'device-other' }, s.approverKey), TypeError);
  await assert.rejects(sealAnswer({ ...answer, cert: strange.cert }, s.approverKey), TypeError);
  await assert.rejects(sealAnswer({ ...answer, vaultId: 'vault-b' }, s.approverKey), TypeError);
  await assert.rejects(sealAnswer({ ...answer, vkPub: strange.vkPub }, s.approverKey), TypeError);
  await assert.rejects(sealAnswer({ ...answer, s: [{ id: 's-1', key: answer.s[0]!.key }] }, s.approverKey), TypeError);
  await assert.rejects(sealAnswer({ ...answer, r: toBase64url(fill(31, 1)) }, s.approverKey), TypeError);
  await assert.rejects(sealAnswer({ ...answer, seen: { 'name-approver': -1 } }, s.approverKey), TypeError);
});
