// Search over the diary (src/rules/search.ts): an index held in memory only, every word of the query
// in any order, each word matched from its start, case and accents folded, quotes for a phrase, and
// filters. All data here is invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fc from 'fast-check';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { buildIndex, find, byTitle, LINE_CHARS, type SearchDoc, type Hit } from '../../src/rules/search.ts';
import type { Unlocked } from '../../src/rules/diary.ts';

const RUNS = { numRuns: 200 };
const PROOF = {} as Unlocked;
const doc = (ref: string, date: string, text: string, extra: Partial<SearchDoc> = {}): SearchDoc =>
  ({ ref, date, book: 'diary', kind: 'free', tags: [], text, ...extra });
const refs = (hits: readonly Hit[]) => hits.map(h => h.ref);

const DOCS: SearchDoc[] = [
  doc('a', '2026-01-05', 'Went walking by the river.\nThe water was high.', { tags: ['Walk'] }),
  doc('b', '2026-01-04', 'Read two chapters, then a walk.', { book: 'stories', kind: 'log' }),
  doc('c', '2026-01-03', 'A quiet day. Café in the afternoon, then reading.', { tags: ['read', 'Café'] }),
  doc('d', '2026-01-02', 'River walk, river walk, river walk.'),
  doc('e', '2026-01-06', 'Nothing about it here.', { title: 'Walking notes' }),
];
const index = buildIndex(DOCS);

test('every word of the query must be in the entry, in any order', () => {
  assert.deepEqual(refs(find(index, 'river walk')), ['a', 'd']);
  assert.deepEqual(refs(find(index, 'walk river')), ['a', 'd']);
  assert.deepEqual(refs(find(index, 'river chapters')), []);
});

test('a word matches from its start: "walk" finds "walking", and "alk" finds nothing', () => {
  assert.deepEqual(refs(find(index, 'walk')), ['e', 'a', 'b', 'd']);
  assert.deepEqual(refs(find(index, 'alk')), []);
  assert.deepEqual(refs(find(index, 'read')), ['b', 'c']);          // "Read" and "reading"
});

test('case and accents are folded, both ways', () => {
  assert.deepEqual(refs(find(index, 'CAFE')), ['c']);
  assert.deepEqual(refs(find(index, 'café')), ['c']);
  const decomposed = buildIndex([doc('x', '2026-01-01', 'Café au lait'), doc('y', '2026-01-02', 'Résumé sent')]);
  assert.deepEqual(refs(find(decomposed, 'cafe')), ['x']);
  assert.deepEqual(refs(find(decomposed, 'CAFÉ')), ['x']);
  assert.deepEqual(refs(find(decomposed, 'resume')), ['y']);
});

test('quotes search a phrase: its words in order, side by side', () => {
  assert.deepEqual(refs(find(index, '"river walk"')), ['d']);
  assert.deepEqual(refs(find(index, '"walk river"')), ['d']);           // "walk, river" in d
  assert.deepEqual(refs(find(index, '"by the river"')), ['a']);
  assert.deepEqual(refs(find(index, '"the river by"')), []);
  assert.deepEqual(refs(find(index, '"then a" read')), ['b']);
  assert.deepEqual(refs(find(index, '"then a" café')), []);
});

test('a title is searched with the text', () => {
  const [h] = find(index, 'notes');
  assert.equal(h!.ref, 'e');
  assert.equal(h!.line, 'Walking notes');
});

test('filters by book, kind, tag and dates', () => {
  assert.deepEqual(refs(find(index, 'walk', { book: 'stories' })), ['b']);
  assert.deepEqual(refs(find(index, 'walk', { kind: 'free' })), ['e', 'a', 'd']);
  assert.deepEqual(refs(find(index, 'the', { tag: ' walk ' })), ['a']);
  assert.deepEqual(refs(find(index, 'the', { tag: 'CAFE' })), ['c']);
  assert.deepEqual(refs(find(index, 'walk', { from: '2026-01-03', to: '2026-01-05' })), ['a', 'b']);
});

test('results come newest first', () => {
  const hits = find(index, 'the');                                       // "the" and "then"
  assert.deepEqual(refs(hits), ['a', 'b', 'c']);
  assert.ok(hits.every((h, i) => i === 0 || hits[i - 1]!.date >= h.date));
});

test('an empty query, or one of only marks, finds nothing', () => {
  assert.deepEqual(find(index, ''), []);
  assert.deepEqual(find(index, '  " " , ; '), []);
});

test('the line is the line holding the first match, with where the match sits in it', () => {
  const [h] = find(index, 'water');
  assert.deepEqual([h!.ref, h!.line, h!.at], ['a', 'The water was high.', [4, 9]]);
  const [w] = find(index, 'high water');
  assert.deepEqual([w!.line, w!.at], ['The water was high.', [4, 9]]);   // the first match in the text, not the first word typed
  const [p] = find(index, '"by the river"');
  assert.deepEqual([p!.line.slice(p!.at[0], p!.at[1])], ['by the river']);
});

test('a long line is cut to 120 characters around the match', () => {
  const long = `${'lorem '.repeat(60)}needle ${'ipsum '.repeat(60)}`;
  const [h] = find(buildIndex([doc('l', '2026-01-01', long)]), 'needle');
  assert.equal(LINE_CHARS, 120);
  assert.ok(h!.line.length <= 120);
  assert.equal(h!.line.slice(h!.at[0], h!.at[1]), 'needle');
  assert.ok(h!.at[0] > 40 && h!.at[0] < 80, String(h!.at[0]));
  const [s] = find(buildIndex([doc('s', '2026-01-01', `needle ${'x '.repeat(100)}`)]), 'needle');
  assert.deepEqual(s!.at, [0, 6]);
  assert.ok(s!.line.length <= 120);
  // never cuts a character in half
  for (const emoji of [`${'😀'.repeat(80)} needle ${'😀'.repeat(80)}`, `${'😀'.repeat(80)} needle  ${'😀'.repeat(80)}`, `a${'😀'.repeat(80)} needle ${'😀'.repeat(80)}`]) {
    const [e] = find(buildIndex([doc('m', '2026-01-01', emoji)]), 'needle');
    assert.ok(e!.line.length <= 120);
    assert.ok(!/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/.test(e!.line), JSON.stringify(e!.line.slice(-2)));
    assert.equal(e!.line.slice(e!.at[0], e!.at[1]), 'needle');
  }
});

test('the line and its match hold for any text: the match is the query word, at a word start', () => {
  fc.assert(fc.property(fc.array(fc.constantFrom('walk', 'river', 'Café', 'résumé', 'a', 'x', '\n', ' ', ', ', '😀', 'İ'), { maxLength: 80 }), parts => {
    const text = parts.join(' ');
    const idx = buildIndex([doc('p', '2026-01-01', text)]);
    for (const q of ['walk', 'cafe', 'resume', 'riv']) {
      const hits = find(idx, q);
      const has = new RegExp(`(^|[^\\p{L}\\p{N}\\p{M}])${q === 'cafe' ? 'caf[eé]' : q === 'resume' ? 'r[eé]sum[eé]' : q}`, 'iu').test(text.normalize('NFC'));
      assert.equal(hits.length, has ? 1 : 0, `${q} in ${JSON.stringify(text)}`);
      for (const h of hits) {
        assert.ok(h.line.length <= LINE_CHARS);
        const m = h.line.slice(h.at[0], h.at[1]).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
        assert.equal(m, q);
      }
    }
  }), RUNS);
});

test('a closed entry is never in the index unless it was passed in on purpose, with a fresh unlock', () => {
  const docs = [doc('o', '2026-01-01', 'walk'), doc('c', '2026-01-02', 'walk', { closed: true })];
  assert.deepEqual(refs(find(buildIndex(docs), 'walk')), ['o']);
  assert.deepEqual(refs(find(buildIndex(docs, PROOF), 'walk')), ['c', 'o']);
});

test('byTitle: every word of the query from a word start in the title, case and accents folded; no title, no match', () => {
  const rows = [
    { ref: 'a', title: 'Walking notes' }, { ref: 'b', title: 'Café, late' }, { ref: 'c', title: undefined }, { ref: 'd', title: 'Notes on walking' },
  ];
  assert.deepEqual(byTitle(rows, 'notes walk').map(r => r.ref), ['a', 'd']);
  assert.deepEqual(byTitle(rows, 'CAFE').map(r => r.ref), ['b']);
  assert.deepEqual(byTitle(rows, 'otes'), []);
  assert.deepEqual(byTitle(rows, ''), []);
});

// ---------- in memory only ----------

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;
const settle = async () => { for (let i = 0; i < 4; i++) { await new Promise(r => setImmediate(r)); gc(); } };

test('the index holds nothing it was given, and nothing outside it holds the index: dropping it drops every word', async () => {
  let kept: ReturnType<typeof buildIndex> | undefined;
  const made = (() => {
    const docs = Array.from({ length: 50 }, (_, i) => ({ ...doc(`r${i}`, '2026-01-01', `CANARY-TEST words number ${i}`, { tags: ['CANARY-TEST'] }) }));
    const idx = buildIndex(docs);
    assert.equal(find(idx, 'canary').length, 50);
    kept = idx;
    return { docs: docs.map(d => new WeakRef(d)), tags: docs.map(d => new WeakRef(d.tags)), index: new WeakRef(idx) };
  })();
  await settle();
  assert.ok(kept !== undefined && made.index.deref() !== undefined);
  assert.equal(made.docs.filter(r => r.deref() !== undefined).length, 0, 'the index kept a document it was given');
  assert.equal(made.tags.filter(r => r.deref() !== undefined).length, 0, 'the index kept a list it was given');
  kept = undefined;
  await settle();
  assert.equal(made.index.deref(), undefined, 'something outside the index still holds it');
});

// ---------- the gate number (N40) ----------

test('5,000 entries of 300 words: ready within 3 s, and a query answers within 100 ms', () => {
  let seed = 7;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const syll = ['ka', 'lo', 'mi', 'ne', 'ru', 'sa', 'ti', 'vo', 'pe', 'da', 'ré', 'zu'];
  const vocab = Array.from({ length: 4000 }, () => Array.from({ length: 2 + Math.floor(rnd() * 3) }, () => syll[Math.floor(rnd() * syll.length)]).join(''));
  const docs = Array.from({ length: 5000 }, (_, i) => doc(`e${i}`, `20${10 + (i % 16)}-0${1 + (i % 9)}-1${i % 10}`,
    Array.from({ length: 300 }, (_, w) => vocab[Math.floor(rnd() * vocab.length)] + (w % 12 === 11 ? '.\n' : '')).join(' ')));
  const t0 = performance.now();
  const idx = buildIndex(docs);
  const built = performance.now() - t0;
  assert.ok(built < 3000, `built in ${built.toFixed(0)} ms`);
  for (const q of ['ka', 'kalo mi', `"${vocab[1]} ${vocab[2]}"`, vocab[3]!, 're']) {
    let best = Infinity;
    for (let i = 0; i < 3; i++) { const t = performance.now(); find(idx, q); best = Math.min(best, performance.now() - t); }
    assert.ok(best < 100, `"${q}" answered in ${best.toFixed(1)} ms`);
  }
});
