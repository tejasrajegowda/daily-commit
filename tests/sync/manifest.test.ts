import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sortedJson } from '../../src/vault/aad.ts';
import { toBase64url } from '../../src/vault/encoding.ts';
import type { ChangeRow } from '../../src/record/rows.ts';
import type { Certificate } from '../../src/sync/keys/cert.ts';
import { devicePublicJwks, makeDeviceKeys } from '../../src/sync/keys/deviceKeys.ts';
import type { SyncKeys } from '../../src/sync/keys/syncKeys.ts';
import { vaultTag } from '../../src/sync/format/names.ts';
import { BUCKETS, FORMAT_V, MAX_CONTENT, contentLength, openFile, sealFile, type FileHeader } from '../../src/sync/format/sealed.ts';
import { READS_LINE_VERSION, READS_PAYLOAD_VERSION } from '../../src/sync/merge/lineV2.ts';
import {
  readManifest, writeManifest, type Manifest, type ManifestEntry, type ManifestRefusal,
} from '../../src/sync/format/manifest.ts';
import { fileDigest, readSegment, segmentContent, splitIntoSegments, writeSegment } from '../../src/sync/format/segment.ts';

// Signed manifests and segments (design §3.6, §4.2, R2-3, F20; plan Task 3.2, RF4). A manifest is
// signed by its device over the exact header and body; readers trust only the signed copy of the
// name id, vault tag and sequence, refuse a sequence below the one they hold, and a removed device's
// past its watermark. A segment is bound to the signed manifest by the digest of its bytes.
// Invented values only.

const VAULT = 'vault-canary-a';
const OTHER_VAULT = 'vault-canary-b';
const TAG = await vaultTag(VAULT);
const PHONE_NAME = '1a'.repeat(16);
const TABLET_NAME = '2b'.repeat(16);
const PHONE = 'device-phone-canary';
const TABLET = 'device-tablet-canary';
const S_ID = 'AAAAAAAAAAAAAAAAAAAAAA';
const S2_ID = 'BBBBBBBBBBBBBBBBBBBBBB';

const aes = () => crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
const vk = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
const S = await aes();
const S2 = await aes();
const keys: SyncKeys = { s: new Map([[S_ID, S], [S2_ID, S2]]), current: S_ID, vkPub: vk.publicKey };
const onlyOld: SyncKeys = { s: new Map([[S2_ID, S2]]), current: S2_ID, vkPub: vk.publicKey };

async function device(id: string, nameId: string, serial = 1, vaultId = VAULT) {
  const { keys: dk } = await makeDeviceKeys();
  const pub = await devicePublicJwks(dk);
  const cert: Certificate = { device: id, nameId, signPub: pub.sign, boxPub: pub.box, wordsOn: true, vaultId, serial };
  return { cert, sign: dk.sign.privateKey };
}
const phone = await device(PHONE, PHONE_NAME);
const tablet = await device(TABLET, TABLET_NAME);
const certs = new Map([[PHONE_NAME, phone.cert], [TABLET_NAME, tablet.cert]]);
const certByName = (n: string) => certs.get(n);

const digestA = 'a'.repeat(64);
const ENTRIES: ManifestEntry[] = [
  { n: 1, kind: 'seg', fileId: 'file-id-seg-1', digest: digestA, lines: 3 },
  { n: 2, kind: 'seg', fileId: 'file-id-seg-2', digest: 'b'.repeat(64), lines: 1 },
  { n: 1, kind: 'relay', fileId: 'file-id-relay-1', digest: 'c'.repeat(64), lines: 2 },
];
const MANIFEST: Manifest = { seq: 7, device: PHONE, serial: 1, entries: ENTRIES, seen: { [TABLET_NAME]: 4 } };
const ctx = (over: Partial<Parameters<typeof readManifest>[1]> = {}) =>
  ({ tag: TAG, nameIdFromFile: PHONE_NAME, certByName, s: keys, lastSeq: undefined, ...over });

const refusal = (r: unknown): ManifestRefusal | undefined =>
  typeof r === 'object' && r !== null && 'refused' in r ? (r as { refused: ManifestRefusal }).refused : undefined;

const u32 = (n: number) => {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n);
  return b;
};
const cat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
};

/**
 * What any holder of S can do: open a file, keep its sealed plain (signature, body and padding)
 * exactly, and seal it again under a header of its choosing.
 */
async function reseal(file: Uint8Array, s: CryptoKey, edit: (h: Record<string, unknown>) => Record<string, unknown>): Promise<Uint8Array> {
  const hlen = new DataView(file.buffer, file.byteOffset).getUint32(0);
  const header = file.slice(4, 4 + hlen);
  const iv = file.slice(4 + hlen, 16 + hlen);
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: header }, s, file.slice(16 + hlen)));
  const next = new TextEncoder().encode(sortedJson(edit(JSON.parse(new TextDecoder().decode(header)) as Record<string, unknown>)));
  const iv2 = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv2, additionalData: next }, s, plain));
  return cat(u32(next.length), next, iv2, ct);
}

// ---- manifests ----

test('a manifest round-trips: the signed header gives the sequence, the sealed body the rest', async () => {
  const bytes = await writeManifest(MANIFEST, PHONE_NAME, TAG, keys, phone.sign);
  assert.deepEqual(await readManifest(bytes, ctx()), { ...MANIFEST, entries: [...ENTRIES].sort((a, b) => a.kind.localeCompare(b.kind) || a.n - b.n) });
  // nothing about the device is plain: the header holds only the format, kind, tag, name id, sequence and S id
  const hlen = new DataView(bytes.buffer, bytes.byteOffset).getUint32(0);
  const plainHeader = JSON.parse(new TextDecoder().decode(bytes.slice(4, 4 + hlen))) as Record<string, unknown>;
  assert.deepEqual(plainHeader, { f: 1, kind: 'manifest', tag: TAG, name: PHONE_NAME, seq: 7, s: S_ID });
  assert.equal(new TextDecoder('utf-8', { fatal: false }).decode(bytes).includes(PHONE), false, 'the device id is not plain');
});

test('RF4: a holder of S re-seals the phone\'s manifest under a new header with seq 900, and it is refused as signature', async () => {
  const bytes = await writeManifest(MANIFEST, PHONE_NAME, TAG, keys, phone.sign);
  const relabelled = await reseal(bytes, S, h => ({ ...h, seq: 900 }));
  assert.equal(refusal(await readManifest(relabelled, ctx())), 'signature');
  // and a reader that holds the phone at 7 still accepts the phone's real next manifest
  const next = await writeManifest({ ...MANIFEST, seq: 8 }, PHONE_NAME, TAG, keys, phone.sign);
  assert.equal((await readManifest(next, ctx({ lastSeq: 7 })) as Manifest).seq, 8);
});

test('RF4: a manifest another device signed, put under the phone\'s name, is refused as signature', async () => {
  const forged = await writeManifest({ ...MANIFEST, device: PHONE }, PHONE_NAME, TAG, keys, tablet.sign);
  assert.equal(refusal(await readManifest(forged, ctx())), 'signature');
  // the tablet's own genuine manifest copied to the phone's file name: signed by the tablet, not the phone
  const tablets = await writeManifest({ ...MANIFEST, device: TABLET }, TABLET_NAME, TAG, keys, tablet.sign);
  assert.equal(refusal(await readManifest(tablets, ctx())), 'signature');
});

test('a file under a manifest name whose header is another kind carries no manifest signature: refused as signature', async () => {
  const seg = await sealFile({ f: 1, kind: 'seg', tag: TAG, name: PHONE_NAME, n: 1, s: S_ID }, { device: PHONE, entries: [], seen: {}, serial: 1 }, S);
  assert.equal(refusal(await readManifest(seg, ctx())), 'signature');
});

test('a signed name id differing from the file name is refused as name', async () => {
  const other = '3c'.repeat(16);
  const bytes = await writeManifest(MANIFEST, other, TAG, keys, phone.sign);
  assert.equal(refusal(await readManifest(bytes, ctx())), 'name');
});

test('a sequence below the stored one is refused as rollback; the same one is read again', async () => {
  const bytes = await writeManifest(MANIFEST, PHONE_NAME, TAG, keys, phone.sign);
  assert.equal(refusal(await readManifest(bytes, ctx({ lastSeq: 8 }))), 'rollback');
  assert.equal((await readManifest(bytes, ctx({ lastSeq: 7 })) as Manifest).seq, 7);
  assert.equal((await readManifest(bytes, ctx({ lastSeq: 0 })) as Manifest).seq, 7);
});

test('a certificate from another vault, a missing one, or one for another name is refused as cert', async () => {
  const stranger = await device(PHONE, PHONE_NAME, 1, OTHER_VAULT);
  const bytes = await writeManifest(MANIFEST, PHONE_NAME, TAG, keys, stranger.sign);
  assert.equal(refusal(await readManifest(bytes, ctx({ certByName: () => stranger.cert }))), 'cert');
  assert.equal(refusal(await readManifest(bytes, ctx({ certByName: () => undefined }))), 'cert');
  const mine = await writeManifest(MANIFEST, PHONE_NAME, TAG, keys, phone.sign);
  assert.equal(refusal(await readManifest(mine, ctx({ certByName: () => ({ ...phone.cert, nameId: TABLET_NAME }) }))), 'cert');
});

test('a manifest naming another device, or another certificate serial, than its certificate is refused as cert', async () => {
  const asTablet = await writeManifest({ ...MANIFEST, device: TABLET }, PHONE_NAME, TAG, keys, phone.sign);
  assert.equal(refusal(await readManifest(asTablet, ctx())), 'cert');
  const oldSerial = await writeManifest({ ...MANIFEST, serial: 2 }, PHONE_NAME, TAG, keys, phone.sign);
  assert.equal(refusal(await readManifest(oldSerial, ctx())), 'cert');
});

test('a manifest whose signed tag is another vault\'s is refused as vault', async () => {
  const otherTag = await vaultTag(OTHER_VAULT);
  const bytes = await writeManifest(MANIFEST, PHONE_NAME, otherTag, keys, phone.sign);
  assert.equal(refusal(await readManifest(bytes, ctx())), 'vault');
});

test('a removed device\'s manifest past its watermark is refused as removed; at the watermark it is read', async () => {
  const at = await writeManifest({ ...MANIFEST, seq: 5 }, PHONE_NAME, TAG, keys, phone.sign);
  const past = await writeManifest({ ...MANIFEST, seq: 6 }, PHONE_NAME, TAG, keys, phone.sign);
  assert.equal((await readManifest(at, ctx({ watermark: 5 })) as Manifest).seq, 5);
  assert.equal(refusal(await readManifest(past, ctx({ watermark: 5 }))), 'removed');
});

test('the layout\'s own refusals pass through: an S version not held is key, a changed byte is seal, a newer format is version', async () => {
  const bytes = await writeManifest(MANIFEST, PHONE_NAME, TAG, keys, phone.sign);
  assert.equal(refusal(await readManifest(bytes, ctx({ s: onlyOld }))), 'key');
  const flipped = bytes.slice();
  flipped[flipped.length - 1] = (flipped[flipped.length - 1] ?? 0) ^ 1;
  assert.equal(refusal(await readManifest(flipped, ctx())), 'seal');
  const newer = await reseal(bytes, S, h => ({ ...h, f: 2 }));
  assert.equal(refusal(await readManifest(newer, ctx())), 'version');
  assert.equal(refusal(await readManifest(new Uint8Array(3), ctx())), 'shape');
});

test('a validly signed body that is not exactly a manifest is refused as shape', async () => {
  const header: FileHeader = { f: 1, kind: 'manifest', tag: TAG, name: PHONE_NAME, seq: 7, s: S_ID };
  const good = { device: PHONE, serial: 1, entries: [], seen: {} };
  const bad: unknown[] = [
    { ...good, extra: 1 },
    { device: PHONE, serial: 1, entries: [] },
    { ...good, seq: 7 },
    { ...good, entries: [{ ...ENTRIES[0], extra: true }] },
    { ...good, entries: [{ ...ENTRIES[0], digest: 'A'.repeat(64) }] },
    { ...good, entries: [{ ...ENTRIES[0], digest: 'a'.repeat(63) }] },
    { ...good, entries: [{ ...ENTRIES[0], kind: 'manifest' }] },
    { ...good, entries: [{ ...ENTRIES[0], n: 0 }] },
    { ...good, entries: [{ ...ENTRIES[0], lines: 0 }] },
    { ...good, entries: [{ ...ENTRIES[0], fileId: '' }] },
    { ...good, entries: [{ ...ENTRIES[0], fileId: 'has space' }] },
    { ...good, entries: [ENTRIES[0], { ...ENTRIES[0], fileId: 'another-file' }] },
    { ...good, entries: [ENTRIES[0], { ...ENTRIES[1], fileId: ENTRIES[0]?.fileId }] },
    { ...good, seen: { 'not-a-name-id': 1 } },
    { ...good, seen: { [TABLET_NAME]: -1 } },
    { ...good, seen: { [TABLET_NAME]: 1.5 } },
    { ...good, serial: 0 },
    { ...good, device: '' },
    [good],
  ];
  for (const body of bad) {
    const bytes = await sealFile(header, body, S, phone.sign);
    assert.equal(refusal(await readManifest(bytes, ctx())), 'shape', JSON.stringify(body));
  }
});

// ---- the ignorable part `x` (Task 6.3): what an older reader may safely ignore; anything it must understand bumps f ----

/** The gzip of sorted JSON, as the layout writes it. */
async function gz(content: unknown): Promise<Uint8Array> {
  const stream = new Blob([new TextEncoder().encode(sortedJson(content))]).stream().pipeThrough(new CompressionStream('gzip'));
  const out = new Uint8Array(await new Response(stream).arrayBuffer());
  out[9] = 0xff;
  return out;
}

const SORTED = [...ENTRIES].sort((a, b) => a.kind.localeCompare(b.kind) || a.n - b.n);
const GOOD_BODY = { device: PHONE, serial: 1, entries: SORTED, seen: { [TABLET_NAME]: 4 } };
const HEADER: FileHeader = { f: 1, kind: 'manifest', tag: TAG, name: PHONE_NAME, seq: 7, s: S_ID };

test('6.3: writeManifest always writes x.reads, the versions this app reads, from the constants the readers use', async () => {
  const bytes = await writeManifest(MANIFEST, PHONE_NAME, TAG, keys, phone.sign);
  const verifier = await crypto.subtle.importKey('jwk', phone.cert.signPub, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  const opened = await openFile(bytes, { s: id => keys.s.get(id), verifier: () => verifier });
  const x = (opened.content as { x?: unknown }).x;
  assert.deepEqual(x, { reads: { f: FORMAT_V, line: READS_LINE_VERSION, payload: READS_PAYLOAD_VERSION } });
  assert.deepEqual(x, { reads: { f: 1, line: 2, payload: 1 } });
  assert.deepEqual(Object.keys(opened.content as object).sort(), ['device', 'entries', 'seen', 'serial', 'x']);
});

test('6.3: a manifest with an x part reads and x is ignored; one without x reads too', async () => {
  const later = { x: { reads: { f: 3, line: 4, payload: 2, attachments: 1 }, later: { index: ['CANARY-TEST'], nested: { any: true } } } };
  for (const body of [{ ...GOOD_BODY, ...later }, GOOD_BODY, { ...GOOD_BODY, x: {} }]) {
    const bytes = await sealFile(HEADER, body, S, phone.sign);
    assert.deepEqual(await readManifest(bytes, ctx()), { ...MANIFEST, entries: SORTED }, JSON.stringify(body).slice(0, 80));
  }
});

test('6.3: an x that is not a JSON object, or is over 16 KiB as sorted JSON, is refused as shape', async () => {
  for (const x of [[], 'later', 5, null, true, [{ reads: {} }]]) {
    const bytes = await sealFile(HEADER, { ...GOOD_BODY, x }, S, phone.sign);
    assert.equal(refusal(await readManifest(bytes, ctx())), 'shape', JSON.stringify(x));
  }
  // `{"p":"…"}` is 8 bytes around the string: exactly 16 KiB reads, one byte more is shape
  const at = { p: 'a'.repeat(16 * 1024 - 8) };
  assert.equal(sortedJson(at).length, 16 * 1024);
  assert.equal((await readManifest(await sealFile(HEADER, { ...GOOD_BODY, x: at }, S, phone.sign), ctx()) as Manifest).seq, 7);
  const over = { p: 'a'.repeat(16 * 1024 - 7) };
  assert.equal(refusal(await readManifest(await sealFile(HEADER, { ...GOOD_BODY, x: over }, S, phone.sign), ctx())), 'shape');
  // counted in UTF-8 bytes, not characters
  const wide = { p: 'é'.repeat(8 * 1024) };
  assert.equal(refusal(await readManifest(await sealFile(HEADER, { ...GOOD_BODY, x: wide }, S, phone.sign), ctx())), 'shape');
});

test('6.3: x is signed with the rest: one changed byte in it fails the signature', async () => {
  const body = { ...GOOD_BODY, x: { reads: { f: 1, line: 2, payload: 1 } } };
  const bytes = await sealFile(HEADER, body, S, phone.sign);
  const hlen = new DataView(bytes.buffer, bytes.byteOffset).getUint32(0);
  const header = bytes.slice(4, 4 + hlen);
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(4 + hlen, 16 + hlen), additionalData: header }, S, bytes.slice(16 + hlen)));
  // the same signature, over a body whose x says payload 2
  const changed = await gz({ ...body, x: { reads: { f: 1, line: 2, payload: 2 } } });
  const next = new Uint8Array(plain.length);
  next.set(plain.subarray(0, 64));
  next.set(u32(changed.length), 64);
  next.set(changed, 68);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: header }, S, next));
  assert.equal(refusal(await readManifest(cat(u32(hlen), header, iv, ct), ctx())), 'signature');
  // and the untouched file reads
  assert.equal((await readManifest(bytes, ctx()) as Manifest).seq, 7);
});

test('writeManifest refuses a manifest it would refuse to read', async () => {
  const bad: Manifest[] = [
    { ...MANIFEST, seq: -1 },
    { ...MANIFEST, serial: 0 },
    { ...MANIFEST, entries: [{ ...ENTRIES[0] as ManifestEntry, digest: 'zz' }] },
    { ...MANIFEST, seen: { nope: 1 } },
  ];
  for (const m of bad) await assert.rejects(writeManifest(m, PHONE_NAME, TAG, keys, phone.sign), TypeError, JSON.stringify(m));
  await assert.rejects(writeManifest(MANIFEST, 'not-a-name', TAG, keys, phone.sign), TypeError);
});

test('a manifest is sealed under the current S, and one sealed under an older version still reads', async () => {
  const old = await writeManifest(MANIFEST, PHONE_NAME, TAG, onlyOld, phone.sign);
  assert.equal((await readManifest(old, ctx()) as Manifest).seq, 7);
  const hlen = new DataView(old.buffer, old.byteOffset).getUint32(0);
  assert.equal((JSON.parse(new TextDecoder().decode(old.slice(4, 4 + hlen))) as FileHeader).s, S2_ID);
});

// ---- segments ----

/** Bytes that don't compress, as sealed ciphertext doesn't (getRandomValues fills at most 64 KiB a call). */
const noise = (size: number) => {
  const out = new Uint8Array(size);
  for (let at = 0; at < size; at += 65536) crypto.getRandomValues(out.subarray(at, Math.min(size, at + 65536)));
  return out;
};
const env = (n: number, size = 48) => ({ v: 1, k: 'key-id-canary', iv: toBase64url(new Uint8Array(12).fill(n % 256)), ct: toBase64url(noise(size)) });
const row = (i: number, size?: number): ChangeRow => ({ id: `CANARY-TEST-${String(i).padStart(6, '0')}`, at: 1767603600000 + i, ref: `habits|walk-${i % 5}`, r: env(i, size) });
const ROWS: ChangeRow[] = [row(1), row(2), { id: 'CANARY-TEST-w', at: 1767603600009, ref: 'entries|e-1', w: env(9) }];
const from = { tag: TAG, nameId: PHONE_NAME };
const entryOf = (written: { digest: string }, n = 1, kind: 'seg' | 'relay' = 'seg', lines = ROWS.length, fileId = 'file-id-1'): ManifestEntry =>
  ({ n, kind, fileId, digest: written.digest, lines });

test('a segment round-trips; its digest is the SHA-256 of its bytes; the storing sequence never leaves the device', async () => {
  const stored = ROWS.map((r, i) => ({ ...r, seq: 40 + i }));
  const written = await writeSegment(stored, 'seg', PHONE_NAME, 1, TAG, keys);
  assert.equal(written.digest, await fileDigest(written.bytes));
  assert.match(written.digest, /^[0-9a-f]{64}$/);
  assert.deepEqual(await readSegment(written.bytes, entryOf(written), keys, from), ROWS);
  const opened = await openFile(written.bytes, { s: id => keys.s.get(id) });
  assert.deepEqual(opened.content, segmentContent(ROWS));
  assert.equal(JSON.stringify(opened.content).includes('"seq"'), false);
  assert.deepEqual(opened.header, { f: 1, kind: 'seg', tag: TAG, name: PHONE_NAME, n: 1, s: S_ID });
});

test('a relay segment round-trips the same way', async () => {
  const written = await writeSegment(ROWS, 'relay', PHONE_NAME, 3, TAG, keys);
  assert.deepEqual(await readSegment(written.bytes, entryOf(written, 3, 'relay'), keys, from), ROWS);
});

test('a segment whose digest differs from the signed manifest\'s is refused as digest, before it is opened', async () => {
  const written = await writeSegment(ROWS, 'seg', PHONE_NAME, 1, TAG, keys);
  const other = await writeSegment(ROWS, 'seg', PHONE_NAME, 1, TAG, keys);
  assert.notEqual(other.digest, written.digest, 'a fresh IV per file');
  assert.deepEqual(await readSegment(other.bytes, entryOf(written), keys, from), { refused: 'digest' });
  // the digest is checked first: a file with no key to open it is still refused as digest
  assert.deepEqual(await readSegment(other.bytes, entryOf(written), onlyOld, from), { refused: 'digest' });
});

test('a segment that matches its digest but not its entry or writer is refused as shape', async () => {
  const written = await writeSegment(ROWS, 'seg', PHONE_NAME, 1, TAG, keys);
  const cases: [ManifestEntry, typeof from][] = [
    [entryOf(written, 2), from],
    [entryOf(written, 1, 'relay'), from],
    [entryOf(written, 1, 'seg', ROWS.length + 1), from],
    [entryOf(written), { tag: TAG, nameId: TABLET_NAME }],
    [entryOf(written), { tag: await vaultTag(OTHER_VAULT), nameId: PHONE_NAME }],
  ];
  for (const [e, f] of cases) assert.deepEqual(await readSegment(written.bytes, e, keys, f), { refused: 'shape' }, JSON.stringify([e, f]));
  assert.deepEqual(await readSegment(written.bytes, entryOf(written), onlyOld, from), { refused: 'key' });
});

test('a segment body whose lines are not exactly change lines is refused as shape', async () => {
  const header: FileHeader = { f: 1, kind: 'seg', tag: TAG, name: PHONE_NAME, n: 1, s: S_ID };
  const one = ROWS[0] as ChangeRow;
  const bad: unknown[] = [
    { lines: [] },
    { lines: [{ ...one, seq: 4 }] },
    { lines: [{ ...one, extra: 1 }] },
    { lines: [{ ...one, w: env(1) }] },
    { lines: [{ id: one.id, at: one.at, ref: one.ref }] },
    { lines: [{ ...one, id: '' }] },
    { lines: [{ ...one, at: 1.5 }] },
    { lines: [{ ...one, ref: 5 }] },
    { lines: [{ ...one, r: { ...one.r, extra: 1 } }] },
    { lines: [{ ...one, r: { ...one.r, v: '1' } }] },
    { lines: [one, one] },
    { lines: [one], more: 1 },
    [one],
  ];
  for (const body of bad) {
    const bytes = await sealFile(header, body, S);
    const lines = Array.isArray((body as { lines?: unknown[] }).lines) ? ((body as { lines: unknown[] }).lines.length || 1) : 1;
    const e: ManifestEntry = { n: 1, kind: 'seg', fileId: 'f', digest: await fileDigest(bytes), lines };
    assert.deepEqual(await readSegment(bytes, e, keys, from), { refused: 'shape' }, JSON.stringify(body));
  }
});

test('writeSegment refuses rows it would refuse to read, and an empty batch', async () => {
  const one = ROWS[0] as ChangeRow;
  for (const rows of [[], [{ ...one, r: undefined }], [{ ...one, w: env(2) }], [one, one]] as ChangeRow[][]) {
    await assert.rejects(writeSegment(rows, 'seg', PHONE_NAME, 1, TAG, keys), TypeError, JSON.stringify(rows));
  }
});

test('a large batch splits into segments, each under 1 MiB after gzip, in order, each well filled', async () => {
  // ~3.5 MiB of lines whose ciphertext doesn't compress, as real sealed lines don't
  const rows = Array.from({ length: 5200 }, (_, i) => row(i, 480));
  const parts = await splitIntoSegments(rows);
  assert.ok(parts.length >= 3, `parts: ${parts.length}`);
  assert.deepEqual(parts.flat(), rows, 'every line once, in order');
  let n = 0;
  for (const [i, part] of parts.entries()) {
    const gz = await contentLength(segmentContent(part));
    assert.ok(gz <= MAX_CONTENT, `part ${i}: ${gz}`);
    if (i < parts.length - 1) assert.ok(gz > MAX_CONTENT * 0.85, `part ${i} is well filled: ${gz}`);
    const written = await writeSegment(part, 'seg', PHONE_NAME, ++n, TAG, keys);
    assert.ok(written.bytes.length < (BUCKETS.at(-1) ?? 0) + 200, 'within the largest bucket');
  }
  assert.deepEqual(await splitIntoSegments([]), []);
  assert.deepEqual(await splitIntoSegments(ROWS), [ROWS]);
});

test('a batch too large for one segment is refused at write, and a single line too large to split is refused at split', async () => {
  const rows = Array.from({ length: 2600 }, (_, i) => row(i, 480));
  await assert.rejects(writeSegment(rows, 'seg', PHONE_NAME, 1, TAG, keys), (e: unknown) => e instanceof Error && 'reason' in e && (e as { reason: string }).reason === 'size');
  await assert.rejects(splitIntoSegments([row(1, 2 * 1024 * 1024)]), RangeError);
});
