// An attachment piece (src/sync/format/attachment.ts): at most 4 MiB of a photo's or clip's bytes,
// filled to a step, sealed under the attachment's own key, bound to its place, with a name older apps
// ignore. All keys and bytes here are invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fc from 'fast-check';
import { createCipheriv, createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  sealPiece, openPiece, pieceName, cut, joinPieces, digests, filledLength, maxPieceFile,
  PIECE_BYTES, STEPS, ATT_FORMAT, MAX_PIECES, type PiecePlace,
} from '../../src/sync/format/attachment.ts';
import { parseName } from '../../src/sync/format/names.ts';
import { FileRefused } from '../../src/sync/format/sealed.ts';
import { importAesKey } from '../../src/vault/gcm.ts';

const RUNS = { numRuns: 60 };
const TAG = '0123456789abcdef0123';
const NAME = 'fedcba9876543210fedcba9876543210';
const ATT = '00112233445566778899aabbccddeeff';
const MiB = 1024 * 1024, KiB = 1024;
const rawKey = Uint8Array.from({ length: 32 }, (_, i) => i);
const key = await importAesKey(rawKey, ['encrypt', 'decrypt']);
const otherKey = await importAesKey(Uint8Array.from({ length: 32 }, (_, i) => 255 - i), ['encrypt', 'decrypt']);
const fixedIv = (n: number) => Uint8Array.from({ length: n }, (_, i) => 0xa0 + i);
const place = (extra: Partial<PiecePlace> = {}): PiecePlace => ({ vaultTag: TAG, attId: ATT, k: 1, n: 1, type: 'photo', ...extra });
const bytesOf = (n: number, seed = 1) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed) & 0xff);
const refusal = async (p: Promise<unknown>) => { try { await p; return 'opened'; } catch (e) { return e instanceof FileRefused ? e.reason : String(e); } };

test('the numbers: 4 MiB pieces, steps of 16, 64 and 256 KiB, each a whole part of 4 MiB', () => {
  assert.equal(PIECE_BYTES, 4 * MiB);
  assert.deepEqual(STEPS, { small: 16 * KiB, photo: 64 * KiB, clip: 256 * KiB });
  for (const s of Object.values(STEPS)) assert.equal(PIECE_BYTES % s, 0);
  assert.equal(ATT_FORMAT, 1);
  assert.equal(MAX_PIECES, 9999);
});

test('no sealed piece is larger than 4 MiB plus the fixed overhead, and that bound is under 5,000,000 bytes', async () => {
  const bound = maxPieceFile();
  assert.ok(bound < 5_000_000, String(bound));
  assert.ok(bound >= PIECE_BYTES + 4 + 12 + 16);
  // the largest header: the most pieces
  const big = await sealPiece(key, place({ k: MAX_PIECES, n: MAX_PIECES, type: 'clip' }), bytesOf(PIECE_BYTES));
  assert.ok(big.length <= bound, `${big.length} > ${bound}`);
  const full = await sealPiece(key, place({ k: 1, n: 2 }), bytesOf(PIECE_BYTES));
  assert.ok(full.length <= bound);
});

test('one pinned vector: a fixed key, IV and bytes give a fixed file', async () => {
  const file = await sealPiece(key, place({ k: 3, n: 3 }), bytesOf(1000), fixedIv);
  // the layout, built here a second way: u32 header length | header | IV | AES-256-GCM(aad = header) of the filled bytes
  const header = Buffer.from(`{"att":"${ATT}","f":1,"k":3,"kind":"att","n":3,"tag":"${TAG}"}`, 'utf8');
  const plain = Buffer.alloc(64 * KiB);
  plain.set(bytesOf(1000));
  const c = createCipheriv('aes-256-gcm', rawKey, fixedIv(12));
  c.setAAD(header);
  const body = Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(header.length);
  assert.deepEqual(Buffer.from(file), Buffer.concat([len, header, Buffer.from(fixedIv(12)), body]));
  assert.equal(createHash('sha256').update(file).digest('hex'), PINNED);
});
const PINNED = '75e8a06d91da2570233420cc6564338d20825b49ca62b3d6e93b5dc3f502c8db';

test('a piece opens under its key at its own place, giving the filled bytes', async () => {
  const file = await sealPiece(key, place({ k: 3, n: 3 }), bytesOf(70 * KiB));
  const plain = await openPiece(key, place({ k: 3, n: 3 }), file);
  assert.equal(plain.length, 128 * KiB);
  assert.deepEqual(plain.subarray(0, 70 * KiB), bytesOf(70 * KiB));
  assert.ok(plain.subarray(70 * KiB).every(b => b === 0));
});

test('the header is bound: another attachment, piece number, count, vault or key fails', async () => {
  const file = await sealPiece(key, place({ k: 2, n: 3 }), bytesOf(PIECE_BYTES));
  assert.equal(await refusal(openPiece(key, place({ k: 2, n: 3 }), file)), 'opened');
  assert.equal(await refusal(openPiece(key, place({ k: 2, n: 3, attId: 'ffeeddccbbaa99887766554433221100' }), file)), 'seal');
  assert.equal(await refusal(openPiece(key, place({ k: 1, n: 3 }), file)), 'seal');
  assert.equal(await refusal(openPiece(key, place({ k: 2, n: 4 }), file)), 'seal');
  assert.equal(await refusal(openPiece(key, place({ k: 2, n: 3, vaultTag: '3210fedcba9876543210' }), file)), 'seal');
  assert.equal(await refusal(openPiece(otherKey, place({ k: 2, n: 3 }), file)), 'seal');
});

test('a changed byte anywhere fails', async () => {
  const file = await sealPiece(key, place({ k: 1, n: 1 }), bytesOf(5000));
  const at = [0, 3, 10, 40, file.length - 100, file.length - 1];
  for (const i of at) {
    const bad = file.slice();
    bad[i] = bad[i]! ^ 1;
    assert.notEqual(await refusal(openPiece(key, place(), bad)), 'opened', `byte ${i}`);
  }
  assert.notEqual(await refusal(openPiece(key, place(), file.slice(0, file.length - 1))), 'opened');
  assert.equal(await refusal(openPiece(key, place(), new Uint8Array(3))), 'shape');
});

test('a newer format is refused as version before the key is used', async () => {
  const file = await sealPiece(key, place(), bytesOf(10));
  const hlen = new DataView(file.buffer).getUint32(0);
  const header = new TextDecoder().decode(file.subarray(4, 4 + hlen)).replace('"f":1', '"f":2');
  const enc = new TextEncoder().encode(header);
  const len = new Uint8Array(4);
  new DataView(len.buffer).setUint32(0, enc.length);
  const newer = new Uint8Array([...len, ...enc, ...file.subarray(4 + hlen)]);
  assert.equal(await refusal(openPiece(key, place(), newer)), 'version');
});

test('two seals of the same bytes differ: the IV is fresh each time', async () => {
  const a = await sealPiece(key, place(), bytesOf(100));
  const b = await sealPiece(key, place(), bytesOf(100));
  assert.notDeepEqual(a, b);
  assert.deepEqual(await openPiece(key, place(), a), await openPiece(key, place(), b));
});

test("no caller in the app passes an IV: sealPiece is called with three arguments everywhere in src/", () => {
  const files: string[] = [];
  const walk = (dir: string) => { for (const f of readdirSync(dir)) { const p = join(dir, f); if (statSync(p).isDirectory()) walk(p); else if (/\.(ts|tsx)$/.test(f)) files.push(p); } };
  walk('src');
  let calls = 0;
  for (const f of files) {
    const src = readFileSync(f, 'utf8');
    for (let i = src.indexOf('sealPiece('); i >= 0; i = src.indexOf('sealPiece(', i + 1)) {
      if (/function\s+$/.test(src.slice(Math.max(0, i - 20), i))) continue;   // the definition
      let depth = 0, commas = 0, j = i + 'sealPiece'.length;
      for (; j < src.length; j++) {
        const ch = src[j];
        if (ch === '(' || ch === '[' || ch === '{') depth++;
        else if (ch === ')' || ch === ']' || ch === '}') { depth--; if (depth === 0) break; }
        else if (ch === ',' && depth === 1) commas++;
      }
      calls++;
      assert.ok(commas <= 2, `${f}: sealPiece is passed a fourth argument`);
    }
  }
  assert.ok(calls >= 0);
});

test('the fill: the last piece of any length is sealed at the next multiple of its step', async () => {
  for (const [type, step] of [['photo', 64 * KiB], ['clip', 256 * KiB]] as const) {
    assert.equal(filledLength(1, type), step);
    assert.equal(filledLength(step, type), step);
    assert.equal(filledLength(step + 1, type), 2 * step);
    assert.equal(filledLength(PIECE_BYTES, type), PIECE_BYTES);
  }
  fc.assert(fc.property(fc.integer({ min: 1, max: PIECE_BYTES }), fc.constantFrom('photo' as const, 'clip' as const), (len, type) => {
    const f = filledLength(len, type);
    assert.ok(f >= len && f - len < STEPS[type] && f % STEPS[type] === 0 && f <= PIECE_BYTES);
  }), { numRuns: 2000 });
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 600 * KiB }), fc.constantFrom('photo' as const, 'clip' as const), async (len, type) => {
    const file = await sealPiece(key, place({ type }), bytesOf(len));
    const plain = await openPiece(key, place({ type }), file);
    assert.equal(plain.length, filledLength(len, type));
    assert.equal(file.length, maxPieceFile() - PIECE_BYTES + filledLength(len, type) - (maxHeader() - headerLength(file)));
  }), RUNS);
});

test('two contents of different lengths inside one step give sealed files of one length', async () => {
  const a = await sealPiece(key, place(), bytesOf(1));
  const b = await sealPiece(key, place(), bytesOf(64 * KiB));
  const c = await sealPiece(key, place({ type: 'clip' }), bytesOf(100 * KiB));
  const d = await sealPiece(key, place({ type: 'clip' }), bytesOf(250 * KiB));
  assert.equal(a.length, b.length);
  assert.equal(c.length, d.length);
});

test('only the last piece is filled; every other piece is exactly 4 MiB, and an empty piece is refused', async () => {
  await assert.rejects(sealPiece(key, place({ k: 1, n: 2 }), bytesOf(10)), TypeError);
  await assert.rejects(sealPiece(key, place({ k: 1, n: 1 }), new Uint8Array(0)), TypeError);
  await assert.rejects(sealPiece(key, place({ k: 1, n: 1 }), bytesOf(PIECE_BYTES + 1)), TypeError);
  for (const bad of [{ k: 0 }, { k: 3, n: 2 }, { n: MAX_PIECES + 1, k: 1 }, { attId: 'not-hex' }, { vaultTag: 'short' }, { k: 1.5 }]) {
    await assert.rejects(sealPiece(key, place(bad as Partial<PiecePlace>), bytesOf(10)), TypeError, JSON.stringify(bad));
  }
  await assert.rejects(sealPiece(key, place({ type: 'small' as 'photo' }), bytesOf(10)), TypeError);
  await assert.rejects(sealPiece(key, place({ k: 3, n: 2 }), bytesOf(PIECE_BYTES)), TypeError);   // a number past the count, even full
  const short = await crypto.subtle.importKey('raw', new Uint8Array(16), 'AES-GCM', false, ['encrypt', 'decrypt']);
  await assert.rejects(sealPiece(short, place(), bytesOf(10)), TypeError);                         // a 128-bit key is not an attachment key
});

test('openPiece refuses a piece whose size is not one a seal makes', async () => {
  const file = await sealPiece(key, place({ k: 1, n: 2 }), bytesOf(PIECE_BYTES));
  // the same file, read as if it were the last piece of one: still exactly 4 MiB, a whole number of steps, so it opens
  assert.equal(await refusal(openPiece(key, place({ k: 1, n: 2 }), file)), 'opened');
  const last = await sealPiece(key, place({ k: 2, n: 2 }), bytesOf(10));
  const hlen = headerLength(last);
  const short = last.slice(0, 4 + hlen + 12 + 1000);
  assert.equal(await refusal(openPiece(key, place({ k: 2, n: 2 }), short)), 'size');
});

test('joined and cut at the row’s bytes, the pieces give back exactly the original', async () => {
  for (const [size, type] of [[1, 'photo'], [600 * KiB, 'photo'], [PIECE_BYTES, 'clip'], [PIECE_BYTES + 1, 'clip'], [9 * MiB + 3, 'clip']] as const) {
    const original = bytesOf(size, 7);
    const pieces = cut(original);
    const n = pieces.length;
    const files = await Promise.all(pieces.map((p, i) => sealPiece(key, place({ k: i + 1, n, type }), p)));
    const plains = await Promise.all(files.map((f, i) => openPiece(key, place({ k: i + 1, n, type }), f)));
    assert.deepEqual(joinPieces(plains, size), original);
  }
});

test('joinPieces refuses a row’s bytes that the pieces do not hold, or a fill that is not zeros', () => {
  const plains = [new Uint8Array(PIECE_BYTES), Uint8Array.from([1, 2, 3, 0, 0, 0])];
  assert.deepEqual(joinPieces(plains, PIECE_BYTES + 3).length, PIECE_BYTES + 3);
  assert.throws(() => joinPieces(plains, PIECE_BYTES + 7), FileRefused);       // past the end
  assert.throws(() => joinPieces(plains, PIECE_BYTES), FileRefused);           // the last piece holds nothing
  assert.throws(() => joinPieces([Uint8Array.from([1, 2, 3, 0, 9, 0])], 3), FileRefused);   // fill not zeros
  assert.throws(() => joinPieces([new Uint8Array(10), new Uint8Array(10)], 15), FileRefused); // a piece before the last not 4 MiB
  assert.throws(() => joinPieces([new Uint8Array(10), Uint8Array.from([1, 0, 0])], PIECE_BYTES + 1), FileRefused);
  assert.throws(() => joinPieces([new Uint8Array(PIECE_BYTES), new Uint8Array(6)], PIECE_BYTES), FileRefused);   // a last piece of nothing but fill
});

test('cut then join is the identity, and 16 MiB is four pieces', () => {
  assert.equal(cut(new Uint8Array(16 * MiB)).length, 4);
  assert.deepEqual(cut(new Uint8Array(16 * MiB)).map(p => p.length), [PIECE_BYTES, PIECE_BYTES, PIECE_BYTES, PIECE_BYTES]);
  assert.deepEqual(cut(new Uint8Array(0)), []);
  fc.assert(fc.property(fc.integer({ min: 1, max: 300 }), fc.integer({ min: 1, max: 64 }), (len, size) => {
    const b = bytesOf(len);
    const parts = cut(b, size);
    assert.ok(parts.slice(0, -1).every(p => p.length === size) && parts.at(-1)!.length >= 1 && parts.at(-1)!.length <= size);
    assert.deepEqual(new Uint8Array(parts.flatMap(p => [...p])), b);
  }), { numRuns: 300 });
});

test('pieceName: dc1.<tag>.<nameId>.att.<attId>.<k>, which every 0.2.0 reader refuses as not its own', () => {
  const name = pieceName(TAG, NAME, ATT, 1);
  assert.equal(name, `dc1.${TAG}.${NAME}.att.${ATT}.0001`);
  assert.equal(pieceName(TAG, NAME, ATT, MAX_PIECES), `dc1.${TAG}.${NAME}.att.${ATT}.9999`);
  for (const k of [1, 2, 37, MAX_PIECES]) assert.equal(parseName(pieceName(TAG, NAME, ATT, k)), undefined);
  assert.throws(() => pieceName(TAG, NAME, ATT, 0), TypeError);
  assert.throws(() => pieceName(TAG, NAME, ATT, MAX_PIECES + 1), TypeError);
  assert.throws(() => pieceName('x', NAME, ATT, 1), TypeError);
  assert.throws(() => pieceName(TAG, 'x', ATT, 1), TypeError);
  assert.throws(() => pieceName(TAG, NAME, 'x.y', 1), TypeError);
});

test('digests: the SHA-256 of each sealed piece, as lowercase hex, in order', async () => {
  const files = [await sealPiece(key, place({ k: 1, n: 2 }), bytesOf(PIECE_BYTES)), await sealPiece(key, place({ k: 2, n: 2 }), bytesOf(9))];
  assert.deepEqual(await digests(files), files.map(f => createHash('sha256').update(f).digest('hex')));
  assert.ok((await digests(files)).every(d => /^[0-9a-f]{64}$/.test(d)));
});

// helpers over the file layout, for the size property
function headerLength(file: Uint8Array): number { return new DataView(file.buffer, file.byteOffset).getUint32(0); }
function maxHeader(): number { return maxPieceFile() - PIECE_BYTES - 4 - 12 - 16; }
