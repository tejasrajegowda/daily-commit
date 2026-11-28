import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ChangeRow } from '../../src/record/rows.ts';
import type { Certificate } from '../../src/sync/keys/cert.ts';
import { devicePublicJwks, makeDeviceKeys } from '../../src/sync/keys/deviceKeys.ts';
import type { SyncKeys } from '../../src/sync/keys/syncKeys.ts';
import { vaultTag } from '../../src/sync/format/names.ts';
import { readManifest, writeManifest, type Manifest, type ManifestEntry } from '../../src/sync/format/manifest.ts';
import { readSegment, writeSegment } from '../../src/sync/format/segment.ts';
import { planWipeRewrite, rewrittenManifest, type MadeFile, type WipeRewrite } from '../../src/sync/format/wipeRewrite.ts';

// The wipe rewrite (design §5.6, plan Task 3.6, 0.3.0 ask A2): words deleted for good leave this
// device's own files in Drive too. Every file of its manifest (own segments and relay segments, which
// carry removed devices' lines) holding a words line of a wiped ref is written again without it, under
// a new number; the ref's record lines (the wipe line among them) stay; files holding none are left
// alone; the old files go only after the new manifest is up. Wiped is a set of refs, whatever their
// table. Invented values only.

const VAULT = 'vault-canary-a';
const TAG = await vaultTag(VAULT);
const PHONE_NAME = '1a'.repeat(16);
const PHONE = 'device-phone-canary';
const S_ID = 'AAAAAAAAAAAAAAAAAAAAAA';

const env = (label: string) => ({ v: 1, k: 'key-canary', iv: `iv-${label}`, ct: `ct-${label}` });
const r = (id: string, ref?: string): ChangeRow => ({ id, at: 1_767_571_200_000, ...(ref !== undefined ? { ref } : {}), r: env(id) });
const w = (id: string, ref?: string): ChangeRow => ({ id, at: 1_767_571_200_000, ...(ref !== undefined ? { ref } : {}), w: env(id) });

const PAGE = 'pages|p-canary-1';
const OTHER_PAGE = 'pages|p-canary-2';
const HABIT = 'habits|h-walk';
const PLANNER = 'planner|p-1';   // a table this app has no rules for (0.3.0)

// seg 1: words of the wiped page among other lines; seg 2: untouched; seg 3: only the wiped page's words;
// relay 1: a removed device's lines, the wiped page's words among them; relay 2: untouched
const SEG1 = [r('l-01', PAGE), w('l-02', PAGE), r('l-03', HABIT), w('l-04', OTHER_PAGE), w('l-05', PAGE), r('l-06', PAGE)];
const SEG2 = [r('l-07', HABIT), w('l-08', OTHER_PAGE)];
const SEG3 = [w('l-09', PAGE), w('l-10', PAGE)];
const RELAY1 = [r('l-11', HABIT), w('l-12', PAGE), w('l-13', OTHER_PAGE)];
const RELAY2 = [r('l-14', HABIT)];

const entry = (kind: 'seg' | 'relay', n: number, rows: readonly ChangeRow[]): ManifestEntry =>
  ({ n, kind, fileId: `file-id-${kind}-${n}`, digest: (kind === 'seg' ? 'a' : 'b').repeat(63) + String(n), lines: rows.length });
const FILES: readonly [ManifestEntry, readonly ChangeRow[]][] = [
  [entry('seg', 1, SEG1), SEG1], [entry('seg', 2, SEG2), SEG2], [entry('seg', 3, SEG3), SEG3],
  [entry('relay', 1, RELAY1), RELAY1], [entry('relay', 2, RELAY2), RELAY2],
];
const MANIFEST: Manifest = { seq: 9, device: PHONE, serial: 1, entries: FILES.map(([e]) => e), seen: { ['2b'.repeat(16)]: 4 } };
const CONTENTS = new Map(FILES.map(([e, rows]) => [e.fileId, rows]));
const NEXT = { seg: 4, relay: 3 };

const plan = (): WipeRewrite => planWipeRewrite(MANIFEST, CONTENTS, new Set([PAGE]), NEXT);
const rowsOf = (p: WipeRewrite) => p.write.flatMap(f => f.rows);
const keptRows = (p: WipeRewrite): ChangeRow[] => {
  const dropped = new Set(p.drop);
  return [...MANIFEST.entries.filter(e => !dropped.has(e.fileId)).flatMap(e => CONTENTS.get(e.fileId)!), ...rowsOf(p)];
};
const made = (p: WipeRewrite): MadeFile[] =>
  p.write.map(f => ({ kind: f.kind, n: f.n, fileId: `new-${f.kind}-${f.n}`, digest: 'c'.repeat(64), lines: f.rows.length }));

test('after the plan no kept file holds a words line of a wiped ref; its record lines, the wipe line among them, stay', () => {
  const p = plan();
  const kept = keptRows(p);
  assert.equal(kept.filter(row => row.w !== undefined && row.ref === PAGE).length, 0);
  assert.deepEqual(kept.filter(row => row.ref === PAGE).map(row => row.id).sort(), ['l-01', 'l-06']);
});

test('every other line is kept exactly once, in its file and in its order', () => {
  const p = plan();
  const expected = [...SEG1, ...SEG2, ...SEG3, ...RELAY1, ...RELAY2].filter(row => !(row.w !== undefined && row.ref === PAGE));
  const kept = keptRows(p);
  assert.deepEqual(kept.map(row => row.id).sort(), expected.map(row => row.id).sort());
  assert.equal(new Set(kept.map(row => row.id)).size, kept.length);
  const seg = p.write.find(f => f.replaces === 'file-id-seg-1')!;
  assert.deepEqual(seg.rows.map(row => row.id), ['l-01', 'l-03', 'l-04', 'l-06']);
  assert.deepEqual(seg.rows[2], w('l-04', OTHER_PAGE), 'a kept line is carried exactly as it was');
  const relay = p.write.find(f => f.replaces === 'file-id-relay-1')!;
  assert.equal(relay.kind, 'relay', 'a relay file is written again as a relay file');
  assert.deepEqual(relay.rows.map(row => row.id), ['l-11', 'l-13']);
});

test('numbers continue from the counters, each kind its own run, in the old files\' order', () => {
  const p = plan();
  assert.deepEqual(p.write.map(f => [f.kind, f.n, f.replaces]), [
    ['seg', 4, 'file-id-seg-1'],
    ['relay', 3, 'file-id-relay-1'],
  ]);
  assert.deepEqual(p.counts, { seg: 1, relay: 1 });
  const twoSegs = planWipeRewrite(MANIFEST, CONTENTS, new Set([PAGE, OTHER_PAGE]), { seg: 10, relay: 20 });
  assert.deepEqual(twoSegs.write.map(f => [f.kind, f.n, f.replaces]), [
    ['seg', 10, 'file-id-seg-1'], ['seg', 11, 'file-id-seg-2'], ['relay', 20, 'file-id-relay-1'],
  ]);
  assert.deepEqual(twoSegs.counts, { seg: 2, relay: 1 });
  assert.deepEqual(twoSegs.write.map(f => f.rows.map(row => row.id)), [['l-01', 'l-03', 'l-06'], ['l-07'], ['l-11']]);
});

test('a file that held only wiped words is dropped and nothing is written for it', () => {
  const p = plan();
  assert.ok(p.drop.includes('file-id-seg-3'));
  assert.ok(!p.write.some(f => f.replaces === 'file-id-seg-3'));
  assert.deepEqual([...p.drop].sort(), ['file-id-relay-1', 'file-id-seg-1', 'file-id-seg-3']);
});

test('unchanged files are not written again', () => {
  const p = plan();
  for (const id of ['file-id-seg-2', 'file-id-relay-2']) {
    assert.ok(!p.drop.includes(id));
    assert.ok(!p.write.some(f => f.replaces === id));
  }
  assert.deepEqual(p.kept.map(e => e.fileId), ['file-id-seg-2', 'file-id-relay-2']);
  const nothing = planWipeRewrite(MANIFEST, CONTENTS, new Set(['pages|p-not-here']), NEXT);
  assert.deepEqual([nothing.write, nothing.drop, nothing.counts], [[], [], { seg: 0, relay: 0 }]);
  assert.deepEqual(nothing.kept, MANIFEST.entries);
  const none = planWipeRewrite(MANIFEST, CONTENTS, new Set(), NEXT);
  assert.deepEqual([none.write, none.drop], [[], []]);
});

test('A2: a wiped ref of a table this app has no rules for leaves too, by ref (no table list)', () => {
  const seg = [r('l-20', PLANNER), w('l-21', PLANNER), r('l-22', PLANNER), w('l-23', 'planner|p-2')];
  const e = entry('seg', 1, seg);
  const m: Manifest = { ...MANIFEST, entries: [e] };
  const p = planWipeRewrite(m, new Map([[e.fileId, seg]]), new Set([PLANNER]), { seg: 2, relay: 1 });
  assert.deepEqual(p.write.map(f => f.rows.map(row => row.id)), [['l-20', 'l-22', 'l-23']]);
  assert.deepEqual(p.drop, [e.fileId]);
});

test('a words line with no ref and a record line of a wiped ref are kept', () => {
  const seg = [w('l-30'), r('l-31', PAGE), w('l-32', PAGE)];
  const e = entry('seg', 1, seg);
  const p = planWipeRewrite({ ...MANIFEST, entries: [e] }, new Map([[e.fileId, seg]]), new Set([PAGE]), { seg: 2, relay: 1 });
  assert.deepEqual(p.write[0]!.rows.map(row => row.id), ['l-30', 'l-31']);
});

test('the plan is refused when it could leave words behind or number a file twice', () => {
  const missing = new Map(CONTENTS);
  missing.delete('file-id-seg-2');
  assert.throws(() => planWipeRewrite(MANIFEST, missing, new Set([PAGE]), NEXT), TypeError, 'a file whose lines are not given');
  const short = new Map(CONTENTS);
  short.set('file-id-seg-2', SEG2.slice(1));
  assert.throws(() => planWipeRewrite(MANIFEST, short, new Set([PAGE]), NEXT), TypeError, 'a file whose lines differ from its entry');
  assert.throws(() => planWipeRewrite(MANIFEST, CONTENTS, new Set([PAGE]), { seg: 3, relay: 3 }), RangeError, 'a seg number already listed');
  assert.throws(() => planWipeRewrite(MANIFEST, CONTENTS, new Set([PAGE]), { seg: 4, relay: 2 }), RangeError, 'a relay number already listed');
  assert.throws(() => planWipeRewrite(MANIFEST, CONTENTS, new Set([PAGE]), { seg: 999_999, relay: 999_999 + 1 }), RangeError, 'past the last number');
  assert.throws(() => planWipeRewrite(MANIFEST, CONTENTS, new Set([PAGE, OTHER_PAGE]), { seg: 999_999, relay: 3 }), RangeError, 'two segs from the last number');
  assert.doesNotThrow(() => planWipeRewrite(MANIFEST, CONTENTS, new Set([PAGE]), { seg: 999_999, relay: 999_999 }));
});

test('the new manifest names the new files and the unchanged ones, and none of the dropped', () => {
  const p = plan();
  const m = rewrittenManifest(MANIFEST, p, made(p), 10);
  assert.equal(m.seq, 10);
  assert.deepEqual([m.device, m.serial, m.seen], [MANIFEST.device, MANIFEST.serial, MANIFEST.seen]);
  assert.deepEqual(m.entries.map(e => e.fileId).sort(), ['file-id-relay-2', 'file-id-seg-2', 'new-relay-3', 'new-seg-4']);
  for (const id of p.drop) assert.ok(!m.entries.some(e => e.fileId === id));
  assert.deepEqual(m.entries.find(e => e.fileId === 'new-seg-4'), { n: 4, kind: 'seg', fileId: 'new-seg-4', digest: 'c'.repeat(64), lines: 4 });
  assert.deepEqual(m.entries.find(e => e.fileId === 'file-id-seg-2'), MANIFEST.entries[1], 'an unchanged entry is kept as it was');
});

test('the new manifest is refused unless the made files are exactly the planned ones, under a higher sequence', () => {
  const p = plan();
  const ok = made(p);
  assert.throws(() => rewrittenManifest(MANIFEST, p, ok, 9), RangeError, 'sequence not higher');
  assert.throws(() => rewrittenManifest(MANIFEST, p, ok.slice(1), 10), TypeError, 'one missing');
  assert.throws(() => rewrittenManifest(MANIFEST, p, [...ok, { ...ok[0]!, fileId: 'new-extra' }], 10), TypeError, 'one twice');
  assert.throws(() => rewrittenManifest(MANIFEST, p, [{ ...ok[0]!, n: 5 }, ok[1]!], 10), TypeError, 'another number');
  assert.throws(() => rewrittenManifest(MANIFEST, p, [{ ...ok[0]!, kind: 'relay' }, ok[1]!], 10), TypeError, 'another kind');
  assert.throws(() => rewrittenManifest(MANIFEST, p, [{ ...ok[0]!, lines: 6 }, ok[1]!], 10), TypeError, 'another line count');
  assert.throws(() => rewrittenManifest(MANIFEST, p, [{ ...ok[0]!, fileId: 'file-id-seg-2' }, ok[1]!], 10), TypeError, 'a kept file id');
  assert.throws(() => rewrittenManifest(MANIFEST, p, [{ ...ok[0]!, fileId: 'file-id-seg-1' }, ok[1]!], 10), TypeError, 'a dropped file id');
  assert.throws(() => rewrittenManifest(MANIFEST, p, [{ ...ok[0]!, digest: 'not-hex' }, ok[1]!], 10), TypeError, 'not a digest');
  assert.throws(() => rewrittenManifest({ ...MANIFEST, seq: 8 }, p, ok, 10), TypeError, 'another manifest than the planned one');
});

test('end to end: the rewritten files and manifest are written, signed and read back, and hold no wiped words', async () => {
  const S = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const vk = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const keys: SyncKeys = { s: new Map([[S_ID, S]]), current: S_ID, vkPub: vk.publicKey };
  const { keys: dk } = await makeDeviceKeys();
  const pub = await devicePublicJwks(dk);
  const cert: Certificate = { device: PHONE, nameId: PHONE_NAME, signPub: pub.sign, boxPub: pub.box, wordsOn: true, vaultId: VAULT, serial: 1 };

  const p = plan();
  const files = new Map<string, Uint8Array>();
  const madeFiles: MadeFile[] = [];
  for (const f of p.write) {
    const { bytes, digest } = await writeSegment(f.rows, f.kind, PHONE_NAME, f.n, TAG, keys);
    const fileId = `drive-${f.kind}-${f.n}`;
    files.set(fileId, bytes);
    madeFiles.push({ kind: f.kind, n: f.n, fileId, digest, lines: f.rows.length });
  }
  const m = rewrittenManifest(MANIFEST, p, madeFiles, 10);
  const bytes = await writeManifest(m, PHONE_NAME, TAG, keys, dk.sign.privateKey);
  const read = await readManifest(bytes, { tag: TAG, nameIdFromFile: PHONE_NAME, certByName: n => (n === PHONE_NAME ? cert : undefined), s: keys, lastSeq: 9 });
  assert.ok(!('refused' in read));
  for (const e of read.entries.filter(x => files.has(x.fileId))) {
    const rows = await readSegment(files.get(e.fileId)!, e, keys, { tag: TAG, nameId: PHONE_NAME });
    assert.ok(Array.isArray(rows));
    assert.ok(!rows.some(row => row.w !== undefined && row.ref === PAGE));
  }
  assert.equal(read.entries.filter(x => files.has(x.fileId)).length, 2);
});
