import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sortedJson } from '../../src/vault/aad.ts';
import { CERT_CONTEXT, certDisputes, certSignedBytes, currentCerts, signCert, verifyCert, type Certificate, type SignedBlob } from '../../src/sync/keys/cert.ts';
import { devicePublicJwks, makeDeviceKeys } from '../../src/sync/keys/deviceKeys.ts';

// Device certificates: signed with the vault signing key VK and nothing else. A device's own key,
// another vault's VK, or a certificate naming another vault is refused. Invented ids only.

const VAULT = 'vault-a';
const SIG = { name: 'ECDSA', hash: 'SHA-256' } as const;
const newVk = () => crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
const utf8 = (text: string) => new TextEncoder().encode(text);

async function certFor(device: string, serial: number, wordsOn = true, vaultId = VAULT): Promise<{ readonly cert: Certificate; readonly devPriv: CryptoKey }> {
  const { keys } = await makeDeviceKeys();
  const pub = await devicePublicJwks(keys);
  return { cert: { device, nameId: `name-${device}`, signPub: pub.sign, boxPub: pub.box, wordsOn, vaultId, serial }, devPriv: keys.sign.privateKey };
}

/** VK's signature over any body, made exactly as the module makes it: for building refused shapes. */
async function vkSigned(body: Uint8Array, vkPriv: CryptoKey): Promise<SignedBlob> {
  return { body, sig: new Uint8Array(await crypto.subtle.sign(SIG, vkPriv, certSignedBytes(body))) };
}

test('a certificate signed with VK verifies back to itself; the body is its sorted JSON and the signature 64 bytes', async () => {
  const vk = await newVk();
  const { cert } = await certFor('device-a', 1, false);
  const blob = await signCert(cert, vk.privateKey);
  assert.equal(new TextDecoder().decode(blob.body), sortedJson(cert));
  assert.equal(blob.sig.length, 64);
  assert.deepEqual(await verifyCert(blob, vk.publicKey, VAULT), cert);
});

test('a self-signed certificate is refused: the device\'s own key is not VK', async () => {
  const vk = await newVk();
  const { cert, devPriv } = await certFor('device-a', 1);
  const self: SignedBlob = { body: utf8(sortedJson(cert)), sig: new Uint8Array(await crypto.subtle.sign(SIG, devPriv, certSignedBytes(utf8(sortedJson(cert))))) };
  assert.deepEqual(await verifyCert(self, vk.publicKey, VAULT), { refused: 'signature' });
});

test('a certificate signed by another vault\'s VK is refused', async () => {
  const vk = await newVk(), stranger = await newVk();
  const { cert } = await certFor('device-a', 1);
  assert.deepEqual(await verifyCert(await signCert(cert, stranger.privateKey), vk.publicKey, VAULT), { refused: 'signature' });
});

test('a certificate for another vault id is refused, even signed with this VK', async () => {
  const vk = await newVk();
  const { cert } = await certFor('device-a', 1, true, 'vault-b');
  assert.deepEqual(await verifyCert(await signCert(cert, vk.privateKey), vk.publicKey, VAULT), { refused: 'vault' });
});

test('a changed body or signature is refused, and so is a VK signature made without the certificate context', async () => {
  const vk = await newVk();
  const { cert } = await certFor('device-a', 1, false);
  const blob = await signCert(cert, vk.privateKey);
  // words off turned on after signing
  const raised = utf8(sortedJson({ ...cert, wordsOn: true }));
  assert.deepEqual(await verifyCert({ body: raised, sig: blob.sig }, vk.publicKey, VAULT), { refused: 'signature' });
  const flipped = blob.sig.slice();
  flipped[10] = flipped[10]! ^ 1;
  assert.deepEqual(await verifyCert({ body: blob.body, sig: flipped }, vk.publicKey, VAULT), { refused: 'signature' });
  assert.deepEqual(await verifyCert({ body: blob.body, sig: blob.sig.subarray(0, 63) }, vk.publicKey, VAULT), { refused: 'signature' });
  assert.deepEqual(await verifyCert({ body: blob.body, sig: new Uint8Array(0) }, vk.publicKey, VAULT), { refused: 'signature' });
  // VK's signature over the bare body (as another kind of signed file might carry) is not a certificate signature
  const bare: SignedBlob = { body: blob.body, sig: new Uint8Array(await crypto.subtle.sign(SIG, vk.privateKey, new Uint8Array(blob.body))) };
  assert.deepEqual(await verifyCert(bare, vk.publicKey, VAULT), { refused: 'signature' });
  assert.equal(CERT_CONTEXT, 'dc/cert/v1');
});

test('a body signed with VK but not a certificate\'s exact shape is refused as shape', async () => {
  const vk = await newVk();
  const { cert } = await certFor('device-a', 1);
  const { publicKey: p384 } = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-384' }, true, ['sign']);
  const p384Jwk = await crypto.subtle.exportKey('jwk', p384);
  const withD = await crypto.subtle.exportKey('jwk', (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign'])).privateKey);
  const bodies: [string, string][] = [
    ['not json', '{"device":'],
    ['an array', '[]'],
    ['extra field', sortedJson({ ...cert, extra: 1 })],
    ['missing field', sortedJson({ ...cert, serial: undefined })],
    ['serial 0', sortedJson({ ...cert, serial: 0 })],
    ['serial 1.5', sortedJson({ ...cert, serial: 1.5 })],
    ['serial as text', sortedJson({ ...cert, serial: '1' })],
    ['words on as text', sortedJson({ ...cert, wordsOn: 'true' })],
    ['empty device', sortedJson({ ...cert, device: '' })],
    ['empty name id', sortedJson({ ...cert, nameId: '' })],
    ['empty vault id', sortedJson({ ...cert, vaultId: '' })],
    ['a private part in a public key', sortedJson({ ...cert, signPub: { ...cert.signPub, d: withD.d } })],
    ['a key on P-384', sortedJson({ ...cert, boxPub: { kty: 'EC', crv: 'P-384', x: p384Jwk.x, y: p384Jwk.y } })],
    ['a point not on the curve', sortedJson({ ...cert, boxPub: { ...cert.boxPub, y: cert.signPub.y } })],
    ['keys out of order', JSON.stringify({ wordsOn: cert.wordsOn, device: cert.device, nameId: cert.nameId, signPub: cert.signPub, boxPub: cert.boxPub, vaultId: cert.vaultId, serial: cert.serial })],
  ];
  for (const [what, text] of bodies) {
    assert.deepEqual(await verifyCert(await vkSigned(utf8(text), vk.privateKey), vk.publicKey, VAULT), { refused: 'shape' }, what);
  }
  // bytes that are not UTF-8
  assert.deepEqual(await verifyCert(await vkSigned(Uint8Array.of(0xff, 0xfe), vk.privateKey), vk.publicKey, VAULT), { refused: 'shape' });
});

test('signing refuses a certificate that is not the exact shape, and a key that is not an ECDSA P-256 signing key', async () => {
  const vk = await newVk();
  const { cert } = await certFor('device-a', 1);
  await assert.rejects(signCert({ ...cert, serial: 0 }, vk.privateKey), /certificate/);
  await assert.rejects(signCert({ ...cert, device: '' }, vk.privateKey), /certificate/);
  await assert.rejects(signCert({ ...cert, extra: true } as Certificate, vk.privateKey), /certificate/);
  await assert.rejects(signCert(cert, vk.publicKey));
});

test('serial 2 replaces serial 1 for the same device, whatever order they come in; other devices are kept', async () => {
  const a1 = (await certFor('device-a', 1)).cert, a2 = (await certFor('device-a', 2)).cert, b1 = (await certFor('device-b', 1)).cert;
  for (const order of [[a1, a2, b1], [a2, a1, b1], [b1, a2, a1]]) {
    const current = currentCerts(order);
    assert.equal(current.size, 2);
    assert.deepEqual(current.get('device-a'), a2);
    assert.deepEqual(current.get('device-b'), b1);
  }
  assert.equal(currentCerts([]).size, 0);
});

test('at a same-serial tie words off wins over words on, whatever the JSON, and certDisputes names that device', async () => {
  // a pair whose sorted JSON alone would pick the words-on one
  let on: Certificate, off: Certificate;
  do {
    on = (await certFor('device-a', 3, true)).cert;
    off = (await certFor('device-a', 3, false)).cert;
  } while (sortedJson(on) < sortedJson(off));
  const b1 = (await certFor('device-b', 1)).cert, a2 = (await certFor('device-a', 2)).cert;
  for (const order of [[on, off, b1], [off, on, b1], [b1, on, a2, off]]) assert.deepEqual(currentCerts(order).get('device-a'), off);
  assert.deepEqual([...certDisputes([on, off, b1])], ['device-a']);
  assert.deepEqual([...certDisputes([b1, off, a2, on])], ['device-a']);
  // no dispute: one certificate, the same one twice, or a tie below the top serial
  assert.equal(certDisputes([on, b1]).size, 0);
  assert.equal(certDisputes([on, { ...on }]).size, 0);
  const a4 = (await certFor('device-a', 4)).cert;
  assert.equal(certDisputes([on, off, a4]).size, 0);
});

test('two different certificates with the same serial for one device: the same one wins in any order', async () => {
  const x = (await certFor('device-a', 3)).cert, y = (await certFor('device-a', 3)).cert;
  const first = currentCerts([x, y]).get('device-a'), second = currentCerts([y, x]).get('device-a');
  assert.deepEqual(first, second);
  assert.equal(sortedJson(first), [sortedJson(x), sortedJson(y)].sort()[1]);
});
