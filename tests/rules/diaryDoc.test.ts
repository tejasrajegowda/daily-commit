// The diary's stored text: Markdown, dialect 1, read and written by src/rules/diaryDoc.ts.
// The properties below run over arbitrary strings and generated documents, because a
// hand-written reader is where subtle bugs live. All text here is invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as fc from 'fast-check';
import {
  DIALECT, PART_CAP_BYTES, read, readCounted, write, escapePlain, plainOf, wordCount,
  splitBody, joinBodies, entryAddress,
  type Block, type Inline, type SubList,
} from '../../src/rules/diaryDoc.ts';

const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8').replace(/\r\n?/g, '\n');
const norm = (s: string) => s.replace(/\r\n?/g, '\n');
const utf8 = (s: string) => Buffer.byteLength(s, 'utf8');
const RUNS = { numRuns: 400 };

// ---------- helpers, independent of the module ----------

type Text = Extract<Inline, { t: 'text' }>;
type ListBlock = Extract<Block, { items: unknown }>;
const isList = (b: Block): b is ListBlock => 'items' in b;
const inl = (b: Block | undefined): readonly Inline[] => (b && 'inline' in b ? b.inline : []);

const inlinePlain = (xs: readonly Inline[]) => xs.map(x => (x.t === 'break' ? '\n' : x.text)).join('');
function blockPlain(b: Block): string {
  if (b.t === 'rule') return '';
  if (isList(b)) return b.items.map(it => inlinePlain(it.inline) + (it.sub ? '\n' + blockPlain(it.sub) : '')).join('\n');
  return inlinePlain(b.inline);
}
const blocksPlain = (bs: readonly Block[]) => bs.filter(b => b.t !== 'rule').map(blockPlain).join('\n\n');

function inlinesOf(bs: readonly Block[]): Inline[] {
  const out: Inline[] = [];
  const walk = (b: Block) => {
    if (b.t === 'rule') return;
    if (isList(b)) for (const it of b.items) { out.push(...it.inline); if (it.sub) walk(it.sub); }
    else out.push(...b.inline);
  };
  bs.forEach(walk);
  return out;
}
const textLength = (bs: readonly Block[]) =>
  inlinesOf(bs).reduce((n, x) => n + (x.t === 'text' ? x.text.length : 0), 0);

const SAFE = /^(?:https?:\/\/|mailto:)\S+$|^dc:entry\/\S+$/i;
// Every character that is not white space, with the marks it carries (a link's address only if safe).
function marked(bs: readonly Block[]): string[] {
  const out: string[] = [];
  for (const x of inlinesOf(bs)) {
    if (x.t !== 'text') continue;
    const href = x.href !== undefined && SAFE.test(x.href) ? x.href : '';
    for (const c of x.text.split('')) if (!/\s/u.test(c)) out.push(`${c}|${x.bold ? 'b' : ''}${x.italic ? 'i' : ''}${x.mark ? 'm' : ''}|${href}`);
  }
  return out;
}
function shape(bs: readonly Block[]): unknown[] {
  return bs.map(b => isList(b)
    ? [b.t, b.items.map(it => [b.t === 'tasks' ? Boolean(it.done) : null, it.sub ? shape([it.sub]) : null])]
    : b.t);
}

// What the "never loses a character" property compares: everything but ASCII punctuation, white
// space, ASCII digits and the letter x (the only letters and digits a mark can use: `- [x]`, `1.`).
const words = (s: string) => [...s].filter(c => !/[\s!-/:-@[-`{-~0-9x]/u.test(c)).join('');
const isSubsequence = (small: string, big: string) => {
  const a = [...small], b = [...big];
  let j = 0;
  for (const c of b) if (j < a.length && a[j] === c) j++;
  return j === a.length;
};

// ---------- generators ----------

const CHARS = ['a', 'b', 'Z', 'é', 'ß', '中', '😀', 'א', 'ا', ' ', ' ', '\t', ' ', '*', '_', '#', '=',
  '>', '-', '+', '[', ']', '(', ')', '!', '\\', '<', '&', '`', '|', '~', '.', '1', '2', 'x', ':', '/', '\ud83d', '\udc00'];
const HREFS = ['https://example.com/a', 'https://example.com/a_(b)', 'mailto:someone@example.com', 'dc:entry/abc-123',
  'HTTPS://EXAMPLE.COM', 'javascript:alert(1)', 'https://ex ample.com', 'data:text/plain,x', 'file:///c/x'];
const textArb = fc.string({ unit: fc.constantFrom(...CHARS), minLength: 1, maxLength: 10 });
const runArb: fc.Arbitrary<Inline> = fc.record({
  text: textArb, bold: fc.boolean(), italic: fc.boolean(), mark: fc.boolean(),
  href: fc.option(fc.constantFrom(...HREFS), { nil: undefined, freq: 3 }),
}).map(r => ({
  t: 'text' as const, text: r.text,
  ...(r.bold ? { bold: true as const } : {}), ...(r.italic ? { italic: true as const } : {}),
  ...(r.mark ? { mark: true as const } : {}), ...(r.href !== undefined ? { href: r.href } : {}),
}));
const inlineArb = fc.array(fc.oneof({ weight: 6, arbitrary: runArb }, { weight: 1, arbitrary: fc.constant<Inline>({ t: 'break' }) }), { maxLength: 6 });
const kindArb = fc.constantFrom('ul' as const, 'ol' as const, 'tasks' as const);
const itemsArb = (kind: 'ul' | 'ol' | 'tasks', sub: fc.Arbitrary<SubList | undefined>) =>
  fc.array(fc.record({ inline: inlineArb, done: fc.boolean(), sub }), { minLength: 1, maxLength: 4 })
    .map(items => items.map(it => ({
      inline: it.inline, ...(kind === 'tasks' ? { done: it.done } : {}), ...(it.sub ? { sub: it.sub } : {}),
    })));
const list2Arb: fc.Arbitrary<SubList> = kindArb.chain(t => itemsArb(t, fc.constant(undefined)).map(items => ({ t, items })));
const list1Arb: fc.Arbitrary<Block> = kindArb.chain(t =>
  itemsArb(t, fc.option(list2Arb, { nil: undefined })).map(items => ({ t, items })));
const blockArb: fc.Arbitrary<Block> = fc.oneof(
  { weight: 4, arbitrary: inlineArb.filter(xs => xs.length > 0).map(inline => ({ t: 'p' as const, inline })) },
  { weight: 1, arbitrary: fc.tuple(fc.constantFrom('h1' as const, 'h2' as const, 'h3' as const), inlineArb).map(([t, inline]) => ({ t, inline })) },
  { weight: 1, arbitrary: inlineArb.map(inline => ({ t: 'quote' as const, inline })) },
  { weight: 1, arbitrary: fc.constant<Block>({ t: 'rule' }) },
  { weight: 2, arbitrary: list1Arb },
);
const docArb = fc.array(blockArb, { maxLength: 6 });

const TOKENS = ['a', 'word', 'Zé', ' ', '  ', '\n', '\n\n', '\r\n', '\r', '\t', '*', '**', '***', '_', '#', '# ', '## ', '#### ',
  '=', '==', '>', '> ', '-', '- ', '---', '- [ ] ', '- [x] ', '- [X] ', '1. ', '2. ', '+ ', '[', ']', '](', '(', ')',
  'https://example.com', 'javascript:x', 'dc:entry/1', '!', '\\', '\\*', '<b>', '&amp;', '`', '```', '|', '~', '😀',
  '\ud83d', '\udc00', '中', 'א', '  - ', '   ', ' '];
const mdArb = fc.oneof(
  { weight: 3, arbitrary: fc.array(fc.constantFrom(...TOKENS), { maxLength: 40 }).map(a => a.join('')) },
  { weight: 1, arbitrary: fc.string({ unit: 'binary', maxLength: 60 }) },
  { weight: 1, arbitrary: fc.string({ unit: fc.constantFrom(...CHARS, '\n', '\r'), maxLength: 60 }) },
);

// ---------- the dialect's number and the entry address ----------

test('the dialect is number 1, and an entry is addressed as dc:entry/<id>', () => {
  assert.equal(DIALECT, 1);
  assert.equal(entryAddress('abc-123'), 'dc:entry/abc-123');
  assert.equal(PART_CAP_BYTES, 16 * 1024);
});

// ---------- the golden sample ----------

test('the golden sample (every construct of dialect 1) is read and written back byte for byte', () => {
  const sample = fixture('dialect1.md');
  const blocks = read(sample);
  assert.equal(write(blocks), sample);
  assert.deepEqual(blocks.map(b => b.t),
    ['h1', 'h2', 'h3', 'p', 'p', 'p', 'p', 'ul', 'ol', 'tasks', 'quote', 'rule', 'p']);
  const first = { inline: inl(blocks[3]) };
  assert.deepEqual(first.inline.slice(0, 8), [
    { t: 'text', text: 'A first paragraph with ' }, { t: 'text', text: 'bold words', bold: true },
    { t: 'text', text: ', ' }, { t: 'text', text: 'a little italic', italic: true }, { t: 'text', text: ', ' },
    { t: 'text', text: 'both at once', bold: true, italic: true }, { t: 'text', text: ' and ' },
    { t: 'text', text: 'a highlight', mark: true },
  ]);
  assert.equal(first.inline.filter(x => x.t === 'break').length, 1);
  const links = inlinesOf(blocks).filter((x): x is Text => x.t === 'text' && x.href !== undefined);
  assert.deepEqual(links.map(l => [l.text, l.href]), [
    ['a web page', 'https://example.com/notes'],
    ['another entry', entryAddress('00000000-0000-4000-8000-000000000001')],
  ]);
  const escaped = { inline: inl(blocks[5]) };
  assert.equal(inlinePlain(escaped.inline),
    'Kept as text: an escaped *star*, a [bracket], 1 < 2, a_b, == marks, `ticks`, a | bar and a ~ wave.');
  assert.equal(inlinePlain(inl(blocks[6])),
    '# not a heading\n- not a list\n1. not a number\n> not a quote');
  const ul = blocks[7] as ListBlock;
  assert.equal(ul.items.length, 3);
  assert.equal(ul.items[1]!.sub?.t, 'ul');
  assert.deepEqual((blocks[9] as ListBlock).items.map(i => i.done), [false, true]);
});

// ---------- each construct, read ----------

test('each construct reads as its block, and a heading needs its space', () => {
  assert.deepEqual(read('# One'), [{ t: 'h1', inline: [{ t: 'text', text: 'One' }] }]);
  assert.deepEqual(read('### Three'), [{ t: 'h3', inline: [{ t: 'text', text: 'Three' }] }]);
  assert.deepEqual(read('#### Four'), [{ t: 'p', inline: [{ t: 'text', text: '#### Four' }] }]);
  assert.deepEqual(read('#No'), [{ t: 'p', inline: [{ t: 'text', text: '#No' }] }]);
  assert.deepEqual(read('> said'), [{ t: 'quote', inline: [{ t: 'text', text: 'said' }] }]);
  assert.deepEqual(read('---'), [{ t: 'rule' }]);
  assert.deepEqual(read('- [ ] Walk\n- [x] Read'), [{ t: 'tasks', items: [
    { inline: [{ t: 'text', text: 'Walk' }], done: false }, { inline: [{ t: 'text', text: 'Read' }], done: true }] }]);
  assert.deepEqual(read('1. Walk\n2. Read'), [{ t: 'ol', items: [
    { inline: [{ t: 'text', text: 'Walk' }] }, { inline: [{ t: 'text', text: 'Read' }] }] }]);
  assert.deepEqual(read('a\nb'), [{ t: 'p', inline: [{ t: 'text', text: 'a' }, { t: 'break' }, { t: 'text', text: 'b' }] }]);
  assert.deepEqual(read('a\\\nb'), read('a\nb'), 'a backslash line end and a bare one are the same break');
  assert.deepEqual(read('a\n\nb').map(b => b.t), ['p', 'p']);
});

test('a numbered list starts at 1 and counts up; any other number stays words', () => {
  assert.deepEqual(read('3. Walk'), [{ t: 'p', inline: [{ t: 'text', text: '3. Walk' }] }]);
  assert.deepEqual(read('1. a\n3. b').map(b => b.t), ['ol', 'p']);
  assert.equal(write(read('1. a\n2. b\n3. c')), '1. a\n2. b\n3. c');
});

test('lists go two levels deep; deeper levels (untyped input only) are written at the second level, every word kept', () => {
  const deep = [{ t: 'ul', items: [{ inline: [{ t: 'text', text: 'one' }], sub: { t: 'ul', items: [
    { inline: [{ t: 'text', text: 'two' }], sub: { t: 'ol', items: [{ inline: [{ t: 'text', text: 'three' }] }] } },
    { inline: [{ t: 'text', text: 'four' }] }] } }] }] as unknown as Block[];
  const md = write(deep);
  assert.equal(md, '- one\n  - two\n  - three\n  - four');
  assert.equal(plainOf(md), 'one\ntwo\nthree\nfour');
  const odd = [{ t: 'ul', items: [{ inline: [{ t: 'text', text: 'item' }], sub: { t: 'p', inline: [{ t: 'text', text: 'under' }] } }] }] as unknown as Block[];
  assert.equal(plainOf(write(odd)), 'item\nunder');
});

// ---------- round trip ----------

test('round trip: write(read(x)) === x for every x that write can produce', () => {
  fc.assert(fc.property(docArb, doc => {
    const md = write(doc);
    assert.equal(write(read(md)), md);
  }), RUNS);
});

test('write keeps every character of a document, and every non-space character keeps its marks', () => {
  fc.assert(fc.property(docArb, doc => {
    const back = read(write(doc));
    assert.equal(blocksPlain(back), blocksPlain(doc));
    assert.deepEqual(marked(back), marked(doc));
    assert.deepEqual(shape(back), shape(doc));
  }), RUNS);
});

test('write(read(x)) is a fixed point for any string at all', () => {
  fc.assert(fc.property(mdArb, x => {
    const once = write(read(x));
    assert.equal(write(read(once)), once);
  }), RUNS);
});

// ---------- never loses a character ----------

test('read never throws, and every character is accounted for: marks used + text = length', () => {
  fc.assert(fc.property(mdArb, x => {
    const { blocks, used } = readCounted(x);
    assert.deepEqual(blocks, read(x));
    assert.equal(used + textLength(blocks), norm(x).length);
  }), RUNS);
});

test('no character but a mark is lost: plainOf(write(read(x))) holds the rest of x, in order', () => {
  fc.assert(fc.property(mdArb, x => {
    const out = plainOf(write(read(x)));
    if (!x.includes('](')) assert.equal(words(out), words(x));          // no link can form: exact
    else assert.ok(isSubsequence(words(out), words(x)), 'a link keeps its words; its address is its mark');
  }), RUNS);
});

test('a string made only of marks that form no complete mark comes back whole', () => {
  for (const c of ['*', '_', '#', '=', '>', '-']) {
    for (const n of [1, 2, 3]) {
      const s = c.repeat(n);
      if (s === '---') continue;                                          // the dialect's line across, named below
      assert.equal(plainOf(write(read(s))), s, JSON.stringify(s));
      assert.equal(readCounted(s).used, 0, JSON.stringify(s));
    }
  }
  assert.deepEqual(read('---'), [{ t: 'rule' }], '"---" is a complete mark: the line across');
  for (const s of ['****', '** **', '= =', '[]', '](', '#\t', '>\ta', '-\ta', '1.a', '1)', '+ a', '[x]', '- [X]a'])
    assert.equal(plainOf(write(read(s))), s.startsWith('- ') ? s.slice(2) : s, JSON.stringify(s));
  assert.equal(plainOf(write(read('* a *'))), '* a *', 'a mark beside a space is not a mark');
  assert.deepEqual(read('*a *'), [{ t: 'p', inline: [{ t: 'text', text: '*a *' }] }], 'a mark closes only after a character that is not a space');
  assert.deepEqual(read('**a **b**'), [{ t: 'p', inline: [{ t: 'text', text: 'a **b', bold: true }] }],
    'a run beside a space neither closes nor opens; it stays words inside the bold');
  assert.equal(plainOf(write(read('[](https://a.b)'))), '[](https://a.b)', 'a link with no words is not a link');
});

test('a lone surrogate, right-to-left text, tabs and Windows line ends come back', () => {
  const x = 'a\ud800b\r\nשלום\tمرحبا\r\n\udfffend';
  assert.equal(plainOf(write(read(x))), 'a\ud800b\nשלום\tمرحبا\n\udfffend');
});

// ---------- old plain text ----------

test('escapePlain: plain text keeps its meaning, and never becomes a heading, a list, a quote or bold', () => {
  fc.assert(fc.property(mdArb, p => {
    const md = escapePlain(p);
    assert.equal(plainOf(md), norm(p));
    for (const b of read(md)) {
      assert.equal(b.t, 'p');
      for (const x of inl(b))
        if (x.t === 'text') assert.deepEqual(Object.keys(x).sort(), ['t', 'text']);
    }
  }), RUNS);
  for (const p of ['# Heading', '- a', '1. a', '> a', '**a**', '---', '- [ ] a', '[a](https://x.y)', 'a\n\n\n\nb', 'a\n\n', '\n\nb', '  ']) {
    const md = escapePlain(p);
    assert.equal(plainOf(md), p, JSON.stringify(p));
    assert.ok(read(md).every(b => b.t === 'p'), JSON.stringify(p));
  }
  assert.equal(escapePlain('# Heading\n- a\n1. a'), '\\# Heading\\\n\\- a\\\n1\\. a');
});

// ---------- not in the dialect ----------

test('raw HTML, an image, a table row and a fenced code block stay the characters typed', () => {
  for (const x of ['<b>bold</b> <script>x()</script>', '![a picture](https://example.com/p.png)', '| a | b |', '```js\ncode\n```', '~~gone~~', '<https://example.com>']) {
    const blocks = read(x);
    assert.ok(blocks.every(b => b.t === 'p'), x);
    assert.ok(inlinesOf(blocks).every(i => i.t === 'break' || (!i.bold && !i.italic && !i.mark && i.href === undefined)), x);
    assert.equal(plainOf(x), x);
    assert.equal(plainOf(write(read(x))), x);
  }
  assert.equal(write(read('<b>x</b>')), '\\<b>x\\</b>', 'a < is written escaped, so no viewer ever runs it');
});

test('a link keeps its address only for http, https, mailto and dc:entry; anything else stays words', () => {
  const link = (md: string) => inlinesOf(read(md)).find((x): x is Text => x.t === 'text' && x.href !== undefined)?.href;
  assert.equal(link('[a](https://example.com/x)'), 'https://example.com/x');
  assert.equal(link('[a](http://example.com)'), 'http://example.com');
  assert.equal(link('[a](mailto:someone@example.com)'), 'mailto:someone@example.com');
  assert.equal(link('[a](dc:entry/abc)'), 'dc:entry/abc');
  assert.equal(link('[a](https://example.com/a_(b))'), 'https://example.com/a_(b)', 'balanced brackets in an address');
  for (const bad of ['[a](javascript:alert(1))', '[a](data:text/html,x)', '[a](file:///c/x)', '[a](vbscript:x)', '[a](https://ex ample.com)', '[a](dc:entry/)']) {
    assert.equal(link(bad), undefined, bad);
    assert.equal(plainOf(write(read(bad))), bad, bad);
  }
  const unsafe: Block[] = [{ t: 'p', inline: [{ t: 'text', text: 'click', href: 'javascript:alert(1)' }] }];
  assert.equal(write(unsafe), 'click', 'the writer drops an unsafe address and keeps the words');
  assert.equal(write([{ t: 'p', inline: [{ t: 'text', text: 'x', href: 'https://example.com/a_(b)' }] }]),
    '[x](https://example.com/a_\\(b\\))');
});

// ---------- splitting long text ----------

test('splitBody: pieces are at most the cap in UTF-8, join back exactly, and never split a surrogate pair', () => {
  fc.assert(fc.property(mdArb, fc.integer({ min: 8, max: 64 }), (x, cap) => {
    const parts = splitBody(x, cap);
    assert.equal(joinBodies(parts), x);
    for (const p of parts) {
      assert.ok(utf8(p) <= cap, `${utf8(p)} > ${cap}`);
      assert.ok(p.length > 0 || parts.length === 1);
    }
    for (let k = 0; k < parts.length - 1; k++) {
      const end = parts[k]!.charCodeAt(parts[k]!.length - 1), next = parts[k + 1]!.charCodeAt(0);
      assert.ok(!(end >= 0xd800 && end <= 0xdbff && next >= 0xdc00 && next <= 0xdfff), 'a surrogate pair was split');
    }
  }), RUNS);
});

test('splitBody cuts between blocks, never inside a paragraph or a list that fits', () => {
  fc.assert(fc.property(docArb, fc.integer({ min: 40, max: 400 }), (doc, cap) => {
    const md = write(doc);
    const pieces = md === '' ? [] : md.split('\n\n');
    fc.pre(pieces.every(p => utf8(p) + 2 <= cap));
    const parts = splitBody(md, cap);
    assert.equal(joinBodies(parts), md);
    for (const p of parts.slice(0, -1)) assert.ok(p.endsWith('\n\n'), 'a cut falls after a blank line');
  }), RUNS);
});

test('splitBody: a single paragraph over the cap is cut at a sentence end, then at a space', () => {
  const sentences = 'One walk by the sea. Two pages read today. Three letters posted at noon.';
  const parts = splitBody(sentences, 52);                    // the last space that fits is after "Three"; the sentence wins
  assert.deepEqual(parts, ['One walk by the sea. Two pages read today. ', 'Three letters posted at noon.']);
  const spaces = 'alpha beta gamma delta epsilon zeta eta theta iota kappa';
  const sp = splitBody(spaces, 20);
  assert.equal(joinBodies(sp), spaces);
  for (const p of sp.slice(0, -1)) assert.ok(p.endsWith(' '), JSON.stringify(p));
  const solid = '😀'.repeat(10);
  const so = splitBody(solid, 9);
  assert.deepEqual(so, ['😀😀', '😀😀', '😀😀', '😀😀', '😀😀']);
  assert.deepEqual(splitBody('short'), ['short']);
  assert.deepEqual(splitBody(''), ['']);
});

test('splitBody: the default cap is 16 KB, and a long text of many paragraphs is cut only between them', () => {
  const para = 'CANARY-TEST words for a long page. '.repeat(20).trim();
  const md = Array.from({ length: 60 }, () => para).join('\n\n');
  const parts = splitBody(md);
  assert.ok(parts.length > 1);
  assert.equal(joinBodies(parts), md);
  for (const p of parts) assert.ok(utf8(p) <= PART_CAP_BYTES);
  for (const p of parts.slice(0, -1)) assert.ok(p.endsWith('\n\n'));
});

// ---------- word count ----------

test('wordCount counts the words of plainOf, the same for a text and its escaped plain form', () => {
  assert.equal(wordCount('# A day\n\n- [ ] Walk the dog\n- [x] Read'), 6, 'a checklist box is not a word');
  assert.equal(wordCount('**bold** and *italic* — [a link](https://example.com)'), 5);
  assert.equal(wordCount(''), 0);
  assert.equal(wordCount('---'), 0);
  fc.assert(fc.property(mdArb, p => {
    const plain = norm(p);
    const n = plain.split(/\s+/u).filter(w => /[\p{L}\p{N}]/u.test(w)).length;
    assert.equal(wordCount(escapePlain(p)), n);
  }), RUNS);
});

// ---------- a newer dialect ----------

test('a text of a newer dialect: read, by mistake, still never throws and accounts for every character', () => {
  const sample = fixture('dialect2-sample.md');
  const { blocks, used } = readCounted(sample);
  assert.equal(used + textLength(blocks), sample.length);
  assert.equal(words(plainOf(write(blocks))), words(sample), 'even a bug shows the words');
  // The screen is handed the stored string itself for a part whose fmt is above DIALECT (Task 1.10).
  assert.ok(DIALECT < 2);
});

// ---------- size ----------

test('a large or hostile text reads in linear time', () => {
  const hostile = ['[a](', '*', '**a', '==', '\\', '[', '](', '(('].map(t => t.repeat(Math.ceil(250_000 / t.length)));
  const started = Date.now();
  for (const h of hostile) {
    const { blocks, used } = readCounted(h);
    assert.equal(used + textLength(blocks), h.length);
  }
  const big = escapePlain('CANARY-TEST line with *marks* and [brackets].\n'.repeat(40_000));
  assert.ok(write(read(big)) === big, 'canonical text is written back unchanged');
  assert.ok(Date.now() - started < 15_000, `took ${Date.now() - started} ms`);
});

// ---------- review 030 (7 Dec 2026): standard Markdown never sees an indented code block ----------

const t = (text: string): Inline => ({ t: 'text', text });

test('a line that starts with a space or a tab writes that one character as an entity, so no viewer sees code', () => {
  // CommonMark reads four spaces or a tab at a block's start as code, where the backslashes would show.
  assert.equal(escapePlain('    a < b'), '&#32;   a \\< b');
  assert.equal(write([{ t: 'p', inline: [t('    a * b')] }]), '&#32;   a \\* b');
  assert.equal(write([{ t: 'quote', inline: [t('\ta < b'), { t: 'break' }, t('    c')] }]), '> &#9;a \\< b\\\n> &#32;   c');
  assert.equal(write([{ t: 'ul', items: [{ inline: [t('    x'), { t: 'break' }, t('  y')] }] }]), '- &#32;   x\\\n  &#32; y');
  assert.equal(write([{ t: 'h2', inline: [t(' h')] }]), '## &#32;h');
  assert.equal(write([{ t: 'p', inline: [t('a'), { t: 'break' }, t('   ')] }]), 'a\\\n&#32;  ', 'a line of spaces alone is not a blank line');
  for (const md of ['&#32;   a \\< b', '> &#9;a \\< b\\\n> &#32;   c', '- &#32;   x\\\n  &#32; y', '## &#32;h']) {
    assert.equal(write(read(md)), md);
  }
  assert.deepEqual(read('&#32;   a \\< b'), [{ t: 'p', inline: [t('    a < b')] }]);
  assert.deepEqual(read('&#9;x'), [{ t: 'p', inline: [t('\tx')] }]);
  assert.equal(readCounted('&#32;x').used, 4);
  assert.equal(readCounted('&#9;x').used, 3);
  assert.equal(plainOf(escapePlain('    a < b')), '    a < b');
  // only at a line's start: elsewhere it stays the characters typed, and typed text is escaped
  assert.deepEqual(read('a&#32;b'), [{ t: 'p', inline: [t('a&#32;b')] }]);
  assert.equal(write([{ t: 'p', inline: [t('&#32;x')] }]), '\\&#32;x');
  assert.deepEqual(read('\\&#32;x'), [{ t: 'p', inline: [t('&#32;x')] }]);
});

// The x and digits `words` leaves out are counted exactly: an x is used only by a ticked box, a digit
// only by a list number or a line-start entity, and otherwise both by a link's address alone.
function marksOf(bs: readonly Block[]): { x: number; digits: string; link: boolean } {
  let x = 0, digits = '', link = false;
  const walk = (b: Block) => {
    if (b.t === 'rule') return;
    if (isList(b)) b.items.forEach((it, k) => {
      if (b.t === 'tasks' && it.done) x++;
      if (b.t === 'ol') digits += String(k + 1);
      for (const r of it.inline) if (r.t === 'text' && r.href !== undefined) link = true;
      if (it.sub) walk(it.sub);
    });
    else for (const r of b.inline) if (r.t === 'text' && r.href !== undefined) link = true;
  };
  bs.forEach(walk);
  return { x, digits, link };
}
const countOf = (s: string, re: RegExp) => [...s].filter(c => re.test(c)).length;

test('no word, x or digit is lost unless a mark that really formed used it (property)', () => {
  fc.assert(fc.property(mdArb, x => {
    const { blocks } = readCounted(x);
    const text = inlinesOf(blocks).map(r => (r.t === 'text' ? r.text : '')).join('');
    const m = marksOf(blocks);
    const out = plainOf(write(blocks));
    if (!m.link) {
      // the `](` allowance only where a link formed: a stray `](` is words like any other
      assert.equal(words(out), words(x));
      assert.equal(countOf(norm(x), /x/), countOf(text, /x/) + m.x, 'an x is used only by a ticked box');
      if (!x.includes('&#')) {
        const ds = (s: string) => [...s].filter(c => /[0-9]/.test(c)).sort().join('');
        assert.equal(ds(norm(x)), ds(text + m.digits), 'a digit is used only by a list number');
      }
    } else {
      assert.ok(isSubsequence(words(out), words(x)), 'a link keeps its words; its address is its mark');
    }
  }), RUNS);
  // the stray `](` cases, named
  for (const s of ['a](b extra', 'x](y) 12', '[a](b c) next', '](x)x'])
    assert.equal(words(plainOf(write(read(s)))), words(s), JSON.stringify(s));
});

test('no line write produces starts its words with a space or a tab (property)', () => {
  const lead = /^(?:> |#{1,3} )?[ \t]/;
  fc.assert(fc.property(docArb, doc => {
    const flat = doc.filter(b => !isList(b));
    for (const line of write(flat).split('\n')) assert.ok(!lead.test(line), JSON.stringify(line));
  }), RUNS);
  fc.assert(fc.property(fc.string({ unit: fc.constantFrom(...CHARS, '\n'), maxLength: 40 }), x => {
    for (const line of escapePlain(x).split('\n')) assert.ok(!/^[ \t]/.test(line), JSON.stringify(line));
  }), RUNS);
});

test('splitBody: a block over the cap is cut inside itself and joins back to the same blocks; a cap under 4 is refused', () => {
  const md = write([{ t: 'ul', items: [{ inline: [{ t: 'text', text: 'CANARY-TEST '.repeat(20), bold: true }] }] }]);
  const parts = splitBody(md, 64);
  assert.ok(parts.length > 1);
  for (const p of parts) assert.ok(utf8(p) <= 64);
  assert.equal(joinBodies(parts), md);
  assert.deepEqual(read(joinBodies(parts)), read(md), 'a run is read only once joined');
  assert.notDeepEqual(read(parts[0]!), read(md), 'a piece alone is not the document');
  assert.throws(() => splitBody('abc', 3), RangeError);
  assert.throws(() => splitBody('abc', Number.NaN), RangeError);
  assert.deepEqual(splitBody('abcd', 4), ['abcd']);
});

test('the Block type holds only what dialect 1 can write: two list levels, and only a list under an item', () => {
  const two: Block = { t: 'ul', items: [{ inline: [t('one')], sub: { t: 'tasks', items: [{ inline: [t('two')], done: true }] } }] };
  assert.equal(write([two]), '- one\n  - [x] two');
  const third: Block = { t: 'ul', items: [{ inline: [t('a')], sub: { t: 'ul', items: [
    // @ts-expect-error: a third level does not compile
    { inline: [t('b')], sub: { t: 'ul', items: [{ inline: [t('c')] }] } }] } }] };
  // @ts-expect-error: a line across under an item does not compile
  const rule: Block = { t: 'ul', items: [{ inline: [t('a')], sub: { t: 'rule' } }] };
  // @ts-expect-error: a paragraph under an item does not compile
  const para: Block = { t: 'ul', items: [{ inline: [t('a')], sub: { t: 'p', inline: [t('b')] } }] };
  // untyped input that slips past the type still keeps every word
  assert.equal(plainOf(write([third])), 'a\nb\nc');
  assert.equal(plainOf(write([para])), 'a\nb');
  assert.equal(plainOf(write([rule])), 'a');
});
