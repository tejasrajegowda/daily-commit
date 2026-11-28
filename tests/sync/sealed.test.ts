import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, createHash, createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { Certificate } from '../../src/sync/keys/cert.ts';
import type { SyncKeys } from '../../src/sync/keys/syncKeys.ts';
import { readManifest } from '../../src/sync/format/manifest.ts';
import { vaultTag } from '../../src/sync/format/names.ts';
import { readSegment, writeSegment } from '../../src/sync/format/segment.ts';
import {
  BUCKETS, FileRefused, MAX_CONTENT, bucketFor, openFile, sealFile, type FileHeader, type FileRefusal,
} from '../../src/sync/format/sealed.ts';
import {
  FIXTURE_PATH, VECTOR_CONTENT_TEXT, VECTOR_HEADER_TEXT, VECTOR_IV, VECTOR_KEY, VECTOR_S_ID,
  layoutGzip, makeFile, makeVector, openFile as openIndependently,
} from './fixtures/writeFileVector.ts';

// Invented values only: a vault tag, a name id, and S ids shaped as the app makes them.
const TAG = '0123456789abcdef0123';
const NAME = '5a'.repeat(16);
const SID = VECTOR_S_ID;
const fixedIv = () => new Uint8Array(VECTOR_IV);

const S = await crypto.subtle.importKey('raw', new Uint8Array(VECTOR_KEY), 'AES-GCM', false, ['encrypt', 'decrypt']);
const OTHER_S = await crypto.subtle.importKey('raw', new Uint8Array(32).fill(7), 'AES-GCM', false, ['encrypt', 'decrypt']);
const sOf = (id: string) => (id === SID ? S : undefined);
const SIGN = { name: 'ECDSA', namedCurve: 'P-256' } as const;
const signer = await crypto.subtle.generateKey(SIGN, true, ['sign', 'verify']);
const stranger = await crypto.subtle.generateKey(SIGN, true, ['sign', 'verify']);

const SEG: FileHeader = { f: 1, kind: 'seg', tag: TAG, name: NAME, n: 1, s: SID };
const MANIFEST: FileHeader = { f: 1, kind: 'manifest', tag: TAG, name: NAME, seq: 3, s: SID };
const CONTENT = { changes: [{ id: 'CANARY-TEST-1', at: 1767603600000, ref: 'habits|x', r: 'CANARY-TEST' }] };

const refused = async (p: Promise<unknown>, reason: FileRefusal, what: string) => {
  await assert.rejects(p, (e: unknown) => e instanceof FileRefused && e.reason === reason, what);
};
const headerLength = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset).getUint32(0);
const fileSize = (headerText: string, bucket: number) => 4 + Buffer.byteLength(headerText) + 12 + bucket + 16;

// ---- the independent vector ----

test('the golden fixture is the independent maker\'s file, and it opens', async () => {
  const fixture = new Uint8Array(readFileSync(FIXTURE_PATH));
  assert.deepEqual(Buffer.from(fixture), makeVector(), 'the fixture is what the maker makes');
  const opened = await openFile(fixture, { s: sOf });
  assert.deepEqual(opened.header, JSON.parse(VECTOR_HEADER_TEXT));
  assert.equal(Buffer.from(opened.headerBytes).toString('utf8'), VECTOR_HEADER_TEXT);
  assert.deepEqual(opened.content, JSON.parse(VECTOR_CONTENT_TEXT));
  assert.equal(fixture.length, fileSize(VECTOR_HEADER_TEXT, 4096));
});

test('the app\'s file for the same header, content and IV equals the fixture byte for byte', async () => {
  const header = JSON.parse(VECTOR_HEADER_TEXT) as FileHeader;
  // content keys in another order on purpose: the layout writes them sorted
  const content = JSON.parse(VECTOR_CONTENT_TEXT) as { changes: Record<string, unknown>[] };
  const shuffled = { changes: content.changes.map(c => Object.fromEntries(Object.entries(c).reverse())) };
  const ours = await sealFile(header, shuffled, S, undefined, fixedIv);
  assert.deepEqual(Buffer.from(ours), readFileSync(FIXTURE_PATH));
});

test('a signed file made by the independent maker opens; one the app signed verifies there', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const headerText = `{"f":1,"kind":"manifest","name":"${NAME}","s":"${SID}","seq":3,"tag":"${TAG}"}`;
  const theirs = makeFile({ headerText, content: '{"seen":{"a":1}}', signer: privateKey });
  const theirKey = await crypto.subtle.importKey('jwk', publicKey.export({ format: 'jwk' }), SIGN, true, ['verify']);
  const opened = await openFile(new Uint8Array(theirs), { s: sOf, verifier: () => theirKey });
  assert.deepEqual(opened.content, { seen: { a: 1 } });
  assert.deepEqual(opened.header, MANIFEST);

  const ours = Buffer.from(await sealFile(MANIFEST, CONTENT, S, signer.privateKey));
  const { header, plain } = openIndependently(ours);
  const len = plain.readUInt32BE(64);
  const gz = plain.subarray(68, 68 + len);
  const pub = createPublicKey({ key: await crypto.subtle.exportKey('jwk', signer.publicKey) as never, format: 'jwk' });
  assert.equal(verify('sha256', Buffer.concat([header, plain.subarray(64, 68), gz]), { key: pub, dsaEncoding: 'ieee-p1363' }, plain.subarray(0, 64)), true);
  assert.equal(plain.subarray(68 + len).every(b => b === 0), true, 'zero padding');
});

test('R3-11: a real manifest and a real segment, made by the independent maker alone, are read by the app\'s own readers', async () => {
  const vaultId = 'vault-canary-vector';
  const tag = await vaultTag(vaultId);
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' }) as JsonWebKey;
  const cert: Certificate = { device: 'device-canary-vector', nameId: NAME, signPub: jwk, boxPub: jwk, wordsOn: true, vaultId, serial: 2 };
  // a segment: one change line as a device stores it (an id, a time, a ref, a sealed slot), written out by hand, sorted
  const segHeader = `{"f":1,"kind":"seg","n":7,"name":"${NAME}","s":"${SID}","tag":"${tag}"}`;
  const segBody = '{"lines":[{"at":1767603600000,"id":"01900000-0000-7000-8000-000000000001","r":{"ct":"CANARY-TEST","iv":"AAAAAAAAAAAAAAAA","k":"kid-canary","v":1},"ref":"habits|h-canary"}]}';
  const seg = makeFile({ headerText: segHeader, content: segBody });
  const digest = createHash('sha256').update(seg).digest('hex');
  // the manifest naming it, signed with node:crypto over header | u32 | gzip
  const manHeader = `{"f":1,"kind":"manifest","name":"${NAME}","s":"${SID}","seq":9,"tag":"${tag}"}`;
  const manBody = `{"device":"device-canary-vector","entries":[{"digest":"${digest}","fileId":"file-canary-7","kind":"seg","lines":1,"n":7}],"seen":{"${NAME}":8},"serial":2}`;
  const man = makeFile({ headerText: manHeader, content: manBody, signer: privateKey });
  const keys: SyncKeys = { s: new Map([[SID, S]]), vkPub: signer.publicKey };
  const read = await readManifest(new Uint8Array(man), { tag, nameIdFromFile: NAME, certByName: n => (n === NAME ? cert : undefined), s: keys, lastSeq: 8 });
  assert.deepEqual(read, { seq: 9, device: 'device-canary-vector', serial: 2, entries: [{ n: 7, kind: 'seg', fileId: 'file-canary-7', digest, lines: 1 }], seen: { [NAME]: 8 } });
  if ('refused' in read) throw new Error('refused');
  const lines = await readSegment(new Uint8Array(seg), read.entries[0]!, keys, { tag, nameId: NAME });
  assert.deepEqual(lines, JSON.parse(segBody).lines);
  // and the app's own segment of the same line is read back by the maker as the same body
  const ours = await writeSegment(JSON.parse(segBody).lines, 'seg', NAME, 7, tag, { ...keys, current: SID });
  const plain = openIndependently(Buffer.from(ours.bytes)).plain;
  assert.equal(gunzipSync(plain.subarray(4, 4 + plain.readUInt32BE(0))).toString('utf8'), segBody);
});

// ---- padding ----

test('a body pads to the first bucket that holds it', () => {
  assert.deepEqual(BUCKETS, [4096, 16384, 65536, 262144, 1048576]);
  assert.equal(MAX_CONTENT, 1048576 - 68);
  for (const [i, size] of BUCKETS.entries()) {
    assert.equal(bucketFor(size), size);
    assert.equal(bucketFor(size + 1), BUCKETS[i + 1]);
    assert.equal(bucketFor((BUCKETS[i - 1] ?? 0) + 1), size);
  }
  assert.equal(bucketFor(1), 4096);
  assert.equal(bucketFor(1048577), undefined);
});

// Invented incompressible text, and content whose gzip is exactly `target` bytes.
const NOISE = (() => {
  let x = 0x2545f491;
  return Array.from({ length: 2_200_000 }, () => {
    x ^= x << 13; x ^= x >>> 17; x ^= x << 5;
    return (x >>> 28).toString(16);
  }).join('');
})();
function contentOfGzipSize(target: number): { readonly p: string } {
  const size = (k: number) => layoutGzip(JSON.stringify({ p: NOISE.slice(0, k) })).length;
  let lo = 0;
  let hi = NOISE.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (size(mid) < target) lo = mid + 1;
    else hi = mid;
  }
  for (let k = lo; k < lo + 64; k++) if (size(k) === target) return { p: NOISE.slice(0, k) };
  throw new Error(`no content gzips to ${target} bytes`);
}

test('each bucket edge pads to the right size, signed and unsigned', async () => {
  const seg = JSON.stringify(SEG);
  const man = JSON.stringify(MANIFEST);
  const cases: [FileHeader, CryptoKey | undefined, number, number][] = [
    [SEG, undefined, 4096 - 4, 4096],
    [SEG, undefined, 4096 - 3, 16384],
    [MANIFEST, signer.privateKey, 4096 - 68, 4096],
    [MANIFEST, signer.privateKey, 4096 - 67, 16384],
    [SEG, undefined, 65536 - 4, 65536],
    [SEG, undefined, 65536 - 3, 262144],
  ];
  for (const [header, key, gz, bucket] of cases) {
    const content = contentOfGzipSize(gz);
    const bytes = await sealFile(header, content, S, key);
    assert.equal(bytes.length, fileSize(header === SEG ? seg : man, bucket), `${header.kind} gzip ${gz}`);
    const opened = await openFile(bytes, { s: sOf, verifier: () => signer.publicKey });
    assert.deepEqual(opened.content, content);
  }
});

test('content at the limit fills 1 MiB signed; one byte over is refused at seal', async () => {
  const atLimit = contentOfGzipSize(MAX_CONTENT);
  const bytes = await sealFile(MANIFEST, atLimit, S, signer.privateKey);
  assert.equal(bytes.length, fileSize(JSON.stringify(MANIFEST), 1048576));
  assert.deepEqual((await openFile(bytes, { s: sOf, verifier: () => signer.publicKey })).content, atLimit);
  await refused(sealFile(SEG, contentOfGzipSize(MAX_CONTENT + 1), S), 'size', 'one byte over, unsigned');
  await refused(sealFile(MANIFEST, contentOfGzipSize(MAX_CONTENT + 1), S, signer.privateKey), 'size', 'one byte over, signed');
});

// ---- what the reader refuses ----

/** The vector with its header text replaced, re-framed as is (so the seal no longer matches). */
function withHeaderText(file: Uint8Array, text: string): Uint8Array {
  const old = headerLength(file);
  const head = Buffer.from(text, 'utf8');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(head.length);
  return new Uint8Array(Buffer.concat([len, head, Buffer.from(file.subarray(4 + old))]));
}

test('a changed byte anywhere fails the seal', async () => {
  const good = new Uint8Array(makeVector());
  const hlen = headerLength(good);
  const tagAt = Buffer.from(good).indexOf('0123456789abcdef0123');
  for (const at of [tagAt, 4 + hlen, 4 + hlen + 12, good.length - 1]) {
    const bad = good.slice();
    bad[at] = (bad[at] ?? 0) ^ (at === tagAt ? 0x03 : 0x01); // '0' → '3' keeps the tag hex
    await refused(openFile(bad, { s: sOf }), 'seal', `byte ${at}`);
  }
  await refused(openFile(good, { s: () => OTHER_S }), 'seal', 'another key under the same id');
});

test('a newer format version says so; anything else malformed is a shape refusal', async () => {
  const good = new Uint8Array(makeVector());
  await refused(openFile(withHeaderText(good, VECTOR_HEADER_TEXT.replace('"f":1', '"f":2')), { s: sOf }), 'version', 'f: 2');
  const shapes: [string, string][] = [
    ['"f":1', '"f":"1"'],
    ['"f":1', '"f":0'],
    ['"f":1', '"f":1.5'],
    ['"kind":"seg"', '"kind":"vault"'],
    ['"kind":"seg"', '"kind":"join"'],
    ['"kind":"seg"', '"kind":"other"'],
    ['"n":1,', ''],
    ['"n":1', '"n":0'],
    ['"n":1', '"n":1000000'],
    ['"n":1', '"n":1,"seq":2'],
    [`"s":"${SID}",`, ''],
    [`"s":"${SID}"`, '"s":"short"'],
    ['"tag":"0123456789abcdef0123"', '"tag":"0123456789ABCDEF0123"'],
    [`"name":"${NAME}"`, '"name":"5a"'],
    ['"f":1,', '"f":1,"x":1,'],
    ['"f":1,', '"f":1, '], // not the canonical text
    ['{"f":1,', '{"kind":"seg","f":1,'], // keys out of order
  ];
  for (const [from, to] of shapes) {
    const text = VECTOR_HEADER_TEXT.replace(from, to);
    assert.notEqual(text, VECTOR_HEADER_TEXT, from);
    await refused(openFile(withHeaderText(good, text), { s: sOf }), 'shape', `${from} → ${to}`);
  }
  await refused(openFile(withHeaderText(good, '[1]'), { s: sOf }), 'shape', 'not an object');
  await refused(openFile(withHeaderText(good, '{"f":1'), { s: sOf }), 'shape', 'not JSON');
  await refused(openFile(new Uint8Array([0, 0, 0]), { s: sOf }), 'shape', 'shorter than a length');
  await refused(openFile(new Uint8Array([0, 0, 0, 0]), { s: sOf }), 'shape', 'an empty header');
  await refused(openFile(new Uint8Array([0, 0, 0x10, 0, 0x7b]), { s: sOf }), 'shape', 'a header longer than the limit');
  await refused(openFile(good.subarray(0, 40), { s: sOf }), 'shape', 'cut inside the header');
});

test('a file whose sealed part is not a bucket size is refused before any key is used', async () => {
  const good = new Uint8Array(makeVector());
  let used = false;
  const s = (id: string) => { used = true; return sOf(id); };
  await refused(openFile(good.subarray(0, good.length - 1), { s }), 'size', 'one byte short');
  await refused(openFile(new Uint8Array([...good, 0]), { s }), 'size', 'one byte long');
  assert.equal(used, false);
});

test('an unknown S id, or a signed kind with no key to check it, is a key refusal', async () => {
  await refused(openFile(new Uint8Array(makeVector()), { s: () => undefined }), 'key', 'no such S');
  const signed = await sealFile(MANIFEST, CONTENT, S, signer.privateKey);
  await refused(openFile(signed, { s: sOf }), 'key', 'no verifier');
  await refused(openFile(signed, { s: sOf, verifier: () => undefined }), 'key', 'verifier has no key');
});

test('a signature by another key, or over other bytes, is a signature refusal', async () => {
  const signed = await sealFile(MANIFEST, CONTENT, S, signer.privateKey);
  await refused(openFile(signed, { s: sOf, verifier: () => stranger.publicKey }), 'signature', 'another key');
  let asked: FileHeader | undefined;
  await openFile(signed, { s: sOf, verifier: h => { asked = h; return signer.publicKey; } });
  assert.deepEqual(asked, MANIFEST, 'the verifier is asked with the header');
  // a holder of S re-seals another device's signed body, signature and all, under a header with a higher sequence
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const headerText = `{"f":1,"kind":"manifest","name":"${NAME}","s":"${SID}","seq":3,"tag":"${TAG}"}`;
  const { plain } = openIndependently(makeFile({ headerText, content: '{"a":1}', signer: privateKey }));
  const body = plain.subarray(0, 68 + plain.readUInt32BE(64));
  const theirKey = await crypto.subtle.importKey('jwk', createPublicKey(privateKey).export({ format: 'jwk' }), SIGN, true, ['verify']);
  assert.deepEqual((await openFile(new Uint8Array(rawFile(headerText, body)), { s: sOf, verifier: () => theirKey })).content, { a: 1 }, 'the frame is right');
  const relabelled = rawFile(headerText.replace('"seq":3', '"seq":900'), body);
  await refused(openFile(new Uint8Array(relabelled), { s: sOf, verifier: () => theirKey }), 'signature', 'relabelled to seq 900');
});

/** A file whose plain bytes before the zero padding are exactly `body`, sealed under the vector's key with node:crypto. */
function rawFile(headerText: string, body: Buffer): Buffer {
  const header = Buffer.from(headerText, 'utf8');
  const plain = Buffer.alloc([4096, 16384, 65536, 262144, 1048576].find(s => s >= body.length) ?? 0);
  body.copy(plain);
  const cipher = createCipheriv('aes-256-gcm', VECTOR_KEY, VECTOR_IV);
  cipher.setAAD(header);
  const ct = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(header.length);
  return Buffer.concat([len, header, VECTOR_IV, ct]);
}

test('inside the seal: non-zero padding, a length past the end, bad gzip, bad JSON and a gzip bomb', async () => {
  const at = (o: Parameters<typeof makeFile>[0]) => new Uint8Array(makeFile(o));
  const base = { headerText: VECTOR_HEADER_TEXT };
  await refused(openFile(at({ ...base, content: VECTOR_CONTENT_TEXT, padByte: 1 }), { s: sOf }), 'shape', 'padding not zero');
  await refused(openFile(at({ ...base, content: VECTOR_CONTENT_TEXT, declaredLength: 4093 }), { s: sOf }), 'shape', 'length past the end');
  await refused(openFile(at({ ...base, content: Buffer.from('not gzip at all') }), { s: sOf }), 'shape', 'not gzip');
  await refused(openFile(at({ ...base, content: layoutGzip('{"a":') }), { s: sOf }), 'shape', 'not JSON');
  await refused(openFile(at({ ...base, content: layoutGzip(Buffer.from([0xff, 0xfe])) }), { s: sOf }), 'shape', 'not UTF-8');
  const gz = layoutGzip(VECTOR_CONTENT_TEXT);
  await refused(openFile(at({ ...base, content: gz.subarray(0, gz.length - 3) }), { s: sOf }), 'shape', 'gzip cut short');
  const bomb = gzipSync(Buffer.from(`{"p":"${'0'.repeat(20 * 1024 * 1024)}"}`));
  assert.ok(bomb.length < 64 * 1024, 'the bomb itself is small');
  await refused(openFile(at({ ...base, content: bomb }), { s: sOf }), 'size', 'inflates past the limit');
});

// ---- what the writer refuses ----

test('the writer refuses a header that isn\'t one, a signer where none belongs, and content that isn\'t JSON', async () => {
  const bad: [FileHeader, CryptoKey | undefined][] = [
    [{ ...SEG, kind: 'vault' } as FileHeader, undefined],
    [{ ...SEG, kind: 'join' } as FileHeader, undefined],
    [{ ...SEG, n: undefined } as unknown as FileHeader, undefined],
    [{ ...SEG, seq: 1 }, undefined],
    [{ ...SEG, tag: 'x' }, undefined],
    [{ ...SEG, s: undefined } as unknown as FileHeader, undefined],
    [{ ...SEG, extra: 1 } as unknown as FileHeader, undefined],
    [{ ...SEG, f: 2 } as unknown as FileHeader, undefined],
    [SEG, signer.privateKey],
    [MANIFEST, undefined],
    [{ ...MANIFEST, seq: undefined } as unknown as FileHeader, signer.privateKey],
    [{ f: 1, kind: 'removed', tag: TAG, name: NAME, s: SID }, signer.privateKey],
    // a certificate file carries VK's signature inside its content, not a file signature
    [{ f: 1, kind: 'cert', tag: TAG, name: NAME, s: SID }, signer.privateKey],
    // and so does the removed list (Task 3.5)
    [{ f: 1, kind: 'removed', tag: TAG, s: SID }, signer.privateKey],
  ];
  for (const [h, key] of bad) await assert.rejects(sealFile(h, CONTENT, S, key), TypeError, JSON.stringify(h));
  await assert.rejects(sealFile(SEG, undefined, S), TypeError, 'undefined content');
  await assert.rejects(sealFile(SEG, () => 1, S), TypeError, 'a function');
});

test('every kind the layout seals round-trips, each with a fresh IV', async () => {
  const headers: [FileHeader, boolean][] = [
    [SEG, false],
    [{ f: 1, kind: 'relay', tag: TAG, name: NAME, n: 7, s: SID }, false],
    [MANIFEST, true],
    [{ f: 1, kind: 'cert', tag: TAG, name: NAME, s: SID }, false],
    [{ f: 1, kind: 'removed', tag: TAG, s: SID }, false],
    [{ f: 1, kind: 'removed', tag: TAG, seq: 2, s: SID }, false],
    [{ f: 1, kind: 'skey', tag: TAG, name: NAME, s: SID }, true],
  ];
  for (const [h, signed] of headers) {
    const a = await sealFile(h, CONTENT, S, signed ? signer.privateKey : undefined);
    const b = await sealFile(h, CONTENT, S, signed ? signer.privateKey : undefined);
    assert.notDeepEqual(a.subarray(0, 4 + headerLength(a) + 12), b.subarray(0, 4 + headerLength(b) + 12), `${h.kind}: IVs differ`);
    const opened = await openFile(a, { s: sOf, verifier: () => signer.publicKey });
    assert.deepEqual(opened.header, h);
    assert.deepEqual(opened.content, CONTENT);
  }
});
