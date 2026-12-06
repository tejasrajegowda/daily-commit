// The diary's kinds (src/rules/diaryKinds.ts): how each kind of entry starts, the starting questions,
// and a saved template put in. All data here is invented.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fc from 'fast-check';
import { KINDS, QUESTIONS, nextQuestion, startFrom, kindWord, type StartCtx } from '../../src/rules/diaryKinds.ts';
import { read, write, plainOf } from '../../src/rules/diaryDoc.ts';

const RUNS = { numRuns: 300 };
const roundTrips = (body: string) => write(read(body)) === body;

test('there are eight built-in kinds, each with an id, a word and its own place', () => {
  assert.deepEqual(KINDS.map(k => k.id), ['free', 'log', 'gratitude', 'morning', 'evening', 'question', 'checklist', 'event']);
  assert.deepEqual(KINDS.map(k => k.word),
    ['Free page', 'Log', 'Gratitude', 'Morning', 'Evening', 'A question', 'Checklist', 'About an event']);
  assert.equal(new Set(KINDS.map(k => k.word)).size, 8);
});

test('every starting body reads back under diaryDoc unchanged', () => {
  const ctxs: StartCtx[] = [
    {},
    { question: 'What went *well*, #really?' },
    { event: { title: 'Studio', at: 600, end: 660 } },
    { event: { title: '**Bold** [link](https://example.com) # = ~ <b>', at: 1470 } },
    { event: { at: 540, end: 600 } },
    { event: {} },
  ];
  for (const k of KINDS) for (const ctx of ctxs) {
    const s = k.start(ctx);
    assert.ok(roundTrips(s.body), `${k.id} with ${JSON.stringify(ctx)}`);
  }
});

test('a free page and a log start empty', () => {
  assert.deepEqual(KINDS.find(k => k.id === 'free')!.start({}), { body: '' });
  assert.deepEqual(KINDS.find(k => k.id === 'log')!.start({}), { body: '' });
});

test('gratitude starts as three empty lines, a checklist as three empty boxes, morning and evening as a heading', () => {
  const start = (id: string, ctx: StartCtx = {}) => KINDS.find(k => k.id === id)!.start(ctx);
  const g = read(start('gratitude').body);
  assert.equal(g.length, 1);
  assert.ok('items' in g[0]! && g[0].items.length === 3 && g[0].items.every(i => i.inline.length === 0));
  const c = read(start('checklist').body);
  assert.ok(c.length === 1 && c[0]!.t === 'tasks' && 'items' in c[0]! && c[0].items.length === 3 && c[0].items.every(i => i.done === false));
  for (const id of ['morning', 'evening']) {
    const b = read(start(id).body);
    assert.equal(b.length, 1);
    assert.ok(b[0]!.t === 'h2');
    assert.equal(plainOf(start(id).body), KINDS.find(k => k.id === id)!.word);
  }
});

test('a question starts with the question as its heading; without one picked, the next of the list', () => {
  const q = KINDS.find(k => k.id === 'question')!;
  assert.equal(plainOf(q.start({ question: 'What did I learn?' }).body), 'What did I learn?');
  assert.ok(read(q.start({ question: 'What did I learn?' }).body)[0]!.t === 'h2');
  assert.equal(plainOf(q.start({}).body), QUESTIONS[0]);
  assert.equal(plainOf(q.start({ lastQuestion: QUESTIONS[0] }).body), QUESTIONS[1]);
  assert.equal(plainOf(q.start({ lastQuestion: 'B', questions: ['A', 'B'] }).body), 'A');
});

test("an event note starts as the event's title and time over a line, and takes that as its title", () => {
  const e = KINDS.find(k => k.id === 'event')!;
  const s = e.start({ event: { title: 'Studio', at: 600, end: 660 } });
  assert.equal(s.title, 'Studio, 10:00–11:00');
  const blocks = read(s.body);
  assert.equal(blocks.length, 2);
  assert.ok(blocks[0]!.t === 'h2');
  assert.equal(plainOf(s.body).trim(), 'Studio, 10:00–11:00');
  assert.ok(blocks[1]!.t === 'rule');
  // a late time sits on the evening's day, and shows as the clock time
  assert.equal(e.start({ event: { title: 'Late', at: 1470 } }).title, 'Late, 00:30');
  // a private event (no title) shows its time only
  assert.equal(e.start({ event: { at: 540, end: 600 } }).title, '09:00–10:00');
  // marks typed in an event's title are words in the body
  const odd = e.start({ event: { title: '**x** # y', at: 60 } });
  assert.equal(plainOf(odd.body).trim(), '**x** # y, 01:00');
  // no event at all: an empty page, no title
  assert.deepEqual(e.start({}), { body: '' });
});

test('there are six starting questions, none blank, none repeated', () => {
  assert.equal(QUESTIONS.length, 6);
  assert.equal(new Set(QUESTIONS).size, 6);
  assert.ok(QUESTIONS.every(q => q.trim() !== ''));
});

test('nextQuestion never gives the same question twice running when the list has two or more', () => {
  fc.assert(fc.property(
    fc.uniqueArray(fc.string({ minLength: 1 }), { minLength: 2, maxLength: 8 }),
    fc.option(fc.string(), { nil: undefined }),
    fc.nat(),
    (list, other, i) => {
      const last = i % 2 === 0 ? list[i % list.length] : other;
      const q = nextQuestion(last, list);
      assert.ok(list.includes(q));
      assert.notEqual(q, last);
    }), RUNS);
});

test('nextQuestion goes round the list in order, and repeats values only when nothing else is left', () => {
  assert.equal(nextQuestion(undefined, QUESTIONS), QUESTIONS[0]);
  for (let i = 0; i < QUESTIONS.length; i++) assert.equal(nextQuestion(QUESTIONS[i], QUESTIONS), QUESTIONS[(i + 1) % QUESTIONS.length]);
  assert.equal(nextQuestion('a', ['a', 'a', 'b']), 'b');
  assert.equal(nextQuestion('only', ['only']), 'only');
  assert.equal(nextQuestion(undefined, []), '');
});

test('startFrom: no template and a free page is an empty body; a template starts as its own kind and text', () => {
  assert.deepEqual(startFrom(undefined, 'free', {}), { kind: 'free', body: '' });
  assert.deepEqual(startFrom({ kind: 'log', body: '## Walk\n\n- ' }, 'free', {}), { kind: 'log', body: '## Walk\n\n- ' });
  assert.deepEqual(startFrom(undefined, 'morning', {}), { kind: 'morning', body: '## Morning' });
  assert.deepEqual(startFrom(undefined, 'event', { event: { title: 'Read', at: 1200 } }),
    { kind: 'event', title: 'Read, 20:00', body: '## Read, 20:00\n\n---' });
});

test("startFrom keeps a kind this build doesn't know, with an empty body (N26)", () => {
  assert.deepEqual(startFrom(undefined, 'dream', {}), { kind: 'dream', body: '' });
});

test("kindWord: a built-in kind's word; any other kind its own word as typed; a blank kind reads as a free page", () => {
  assert.equal(kindWord('gratitude'), 'Gratitude');
  assert.equal(kindWord('event'), 'About an event');
  assert.equal(kindWord('Dream log'), 'Dream log');
  assert.equal(kindWord(''), 'Free page');
  assert.equal(kindWord('constructor'), 'constructor');
});
