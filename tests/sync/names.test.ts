import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileName, parseName, type ParsedName } from '../../src/sync/format/names.ts';
import { joinFileName, parseJoinFileName } from '../../src/sync/keys/joinFlow.ts';

// Invented values: a vault tag, two name ids, a join id and an S id shaped as the app makes them.
const TAG = '0123456789abcdef0123';
const NAME = 'a'.repeat(32);
const OTHER = '0f'.repeat(16);
const JOIN = 'c'.repeat(32);
const SID = 'AAECAwQFBgcICQoLDA0ODw';

const FORMS: readonly [string, ParsedName][] = [
  [`dc1.${TAG}.${NAME}.manifest`, { tag: TAG, kind: 'manifest', nameId: NAME }],
  [`dc1.${TAG}.${NAME}.seg.000001`, { tag: TAG, kind: 'seg', nameId: NAME, n: 1 }],
  [`dc1.${TAG}.${OTHER}.seg.999999`, { tag: TAG, kind: 'seg', nameId: OTHER, n: 999999 }],
  [`dc1.${TAG}.${NAME}.relay.000042`, { tag: TAG, kind: 'relay', nameId: NAME, n: 42 }],
  [`dc1.${TAG}.${NAME}.vault`, { tag: TAG, kind: 'vault', nameId: NAME }],
  [`dc1.${TAG}.${NAME}.cert`, { tag: TAG, kind: 'cert', nameId: NAME }],
  [`dc1.${TAG}.removed`, { tag: TAG, kind: 'removed' }],
  [`dc1.${TAG}.join.${JOIN}.req`, { tag: TAG, kind: 'join', joinId: JOIN, part: 'req' }],
  [`dc1.${TAG}.join.${JOIN}.ape`, { tag: TAG, kind: 'join', joinId: JOIN, part: 'ape' }],
  [`dc1.${TAG}.join.${JOIN}.rev`, { tag: TAG, kind: 'join', joinId: JOIN, part: 'rev' }],
  [`dc1.${TAG}.join.${JOIN}.ans`, { tag: TAG, kind: 'join', joinId: JOIN, part: 'ans' }],
  [`dc1.${TAG}.${NAME}.skey.${SID}`, { tag: TAG, kind: 'skey', nameId: NAME, sId: SID }],
];

test('every form of §4.1 parses to its parts and is written back to the same name', () => {
  for (const [name, parsed] of FORMS) {
    assert.deepEqual(parseName(name), parsed, name);
    assert.equal(fileName(parsed), name, name);
  }
});

test('near-misses are ignored, never half-read', () => {
  const misses = [
    `dc1.${TAG}.x`,
    `dc1.${TAG}.${NAME}.x`,
    `dc1.${TAG}.${NAME}.seg.00001`, // five digits
    `dc1.${TAG}.${NAME}.seg.0000001`, // seven digits
    `dc1.${TAG}.${NAME}.seg.000000`, // numbers start at 1
    `dc1.${TAG}.${NAME}.seg.00000a`,
    `dc1.${TAG}.${NAME}.seg.+00001`,
    `dc1.${TAG}.${NAME}.seg`,
    `dc1.${TAG}.${NAME}.manifest.000001`,
    `dc1.${TAG}.${NAME}.manifest.`,
    `dc1.${TAG.toUpperCase()}.${NAME}.manifest`, // uppercase tag
    `dc1.${TAG}.${NAME.toUpperCase()}.manifest`, // uppercase name id
    `DC1.${TAG}.${NAME}.manifest`,
    `dc1.${TAG}.${NAME}.MANIFEST`,
    `dc2.${TAG}.${NAME}.manifest`,
    `dc1.${TAG.slice(1)}.${NAME}.manifest`, // short tag
    `dc1.${TAG}.${NAME.slice(1)}.manifest`, // short name id
    `dc1.${TAG}.${NAME}0.manifest`,
    `dc1.${TAG}.removed.000001`,
    `dc1.${TAG}.${NAME}.removed`,
    `dc1.${TAG}.join.${JOIN}.xyz`,
    `dc1.${TAG}.join.${JOIN}`,
    `dc1.${TAG}.join.${JOIN.toUpperCase()}.req`,
    `dc1.${TAG}.join.${JOIN}.req.1`,
    `dc1.${TAG}.${NAME}.skey.${SID.slice(1)}`,
    `dc1.${TAG}.${NAME}.skey.${SID}=`,
    `dc1.${TAG}.${NAME}.skey`,
    ` dc1.${TAG}.removed`,
    `dc1.${TAG}.removed `,
    `dc1..removed`,
    'dc1',
    '',
  ];
  for (const name of misses) assert.equal(parseName(name), undefined, name);
});

test('a name is written only from parts that make a valid name', () => {
  const bad: ParsedName[] = [
    { tag: TAG.toUpperCase(), kind: 'removed' },
    { tag: TAG, kind: 'manifest' },
    { tag: TAG, kind: 'manifest', nameId: NAME, n: 1 },
    { tag: TAG, kind: 'seg', nameId: NAME },
    { tag: TAG, kind: 'seg', nameId: NAME, n: 0 },
    { tag: TAG, kind: 'seg', nameId: NAME, n: 1_000_000 },
    { tag: TAG, kind: 'seg', nameId: NAME, n: 1.5 },
    { tag: TAG, kind: 'removed', nameId: NAME },
    { tag: TAG, kind: 'join', joinId: JOIN },
    { tag: TAG, kind: 'join', nameId: NAME, joinId: JOIN, part: 'req' },
    { tag: TAG, kind: 'skey', nameId: NAME },
    { tag: TAG, kind: 'skey', nameId: NAME, sId: 'a.b' },
  ];
  for (const p of bad) assert.throws(() => fileName(p), TypeError, JSON.stringify(p));
});

test('the join names are the same names, read by the same parser', () => {
  assert.equal(joinFileName(TAG, JOIN, 'rev'), fileName({ tag: TAG, kind: 'join', joinId: JOIN, part: 'rev' }));
  assert.deepEqual(parseJoinFileName(`dc1.${TAG}.join.${JOIN}.ans`, TAG), { joinId: JOIN, part: 'ans' });
  assert.equal(parseJoinFileName(`dc1.${TAG}.join.${JOIN}.ans`, '1'.repeat(20)), undefined);
  assert.equal(parseJoinFileName(`dc1.${TAG}.${NAME}.manifest`, TAG), undefined);
});

// Task 6.3: names a later release may put in the folder (an attachment lane's pieces and index, any new kind) are
// none of this app's: parseName gives undefined, so no reader opens them and no delete path names them.
const futureNames = (tag: string, nameId: string): string[] => [
  `dc1.${tag}.${nameId}.att.${'e'.repeat(32)}.0001`,
  `dc1.${tag}.${nameId}.att.${'e'.repeat(32)}`,
  `dc1.${tag}.blobs`,
];

test('6.3: a later release\'s names (attachment pieces, a new kind) parse to nothing', () => {
  for (const name of [...futureNames(TAG, NAME), ...futureNames(TAG, OTHER)]) assert.equal(parseName(name), undefined, name);
});
