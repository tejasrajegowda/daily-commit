import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { CLEAR_AFTER_MS, copyNote, copyWords } from '../../src/diary/copy.ts';
import type { ClipboardPort } from '../../src/app/context.ts';
import { BACK_POCKET_WORDS, copyOffered, HIDDEN_LINE } from '../../src/diary/diaryView.ts';

// Back Pocket (D-49, D-50 Q1): the words on every screen, the copy button and its clipboard, and the Secret line's
// dots. Invented words only.

const SRC = join(import.meta.dirname, '..', '..', 'src');
function files(dir: string): string[] {
  return readdirSync(dir).flatMap(n => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? files(p) : /\.(ts|tsx)$/.test(n) ? [p] : [];
  });
}
/** A file's text with its comments taken out, so only what can reach a screen is left. */
const live = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');

test('"Not yet" is gone from every screen and every string: it is called Back Pocket', () => {
  const said: string[] = [];
  for (const f of files(SRC)) {
    const text = live(readFileSync(f, 'utf8'));
    // in a string, a template or between tags; the stored names (`notyet`, `notYet…`) are code, not words
    for (const m of text.matchAll(/['"`>]\s*Not yet\b/g)) said.push(`${f.slice(SRC.length)}: ${m[0]}`);
  }
  assert.deepEqual(said, []);
  const all = files(SRC).map(f => live(readFileSync(f, 'utf8'))).join('\n');
  assert.match(all, /Back Pocket/);
});

test('the intro says what Back Pocket holds and that nothing in it is tracked', () => {
  assert.match(BACK_POCKET_WORDS.intro, /private notes/);
  assert.match(BACK_POCKET_WORDS.intro, /Nothing here is tracked, counted, scheduled or brought up/);
});

test('a Secret line shows the same dots whatever its length, so the dots say nothing about it', () => {
  assert.equal(typeof HIDDEN_LINE, 'string');
  assert.doesNotMatch(HIDDEN_LINE, /[A-Za-z0-9]/);
});

test('D-50 Q1: a plain line always offers Copy; a Secret line only once the tablet test has shown the keyboard keeps no copy', () => {
  assert.equal(copyOffered({ secret: undefined }, false), true);
  assert.equal(copyOffered({ secret: true }, false), false);
  assert.equal(copyOffered({ secret: true }, true), true);
});

/** A clipboard that records each copy. */
function fakeClipboard(o: { readonly ok?: boolean; readonly throws?: boolean; readonly clears?: ClipboardPort['clears'] } = {}) {
  const copies: { text: string; sensitive: boolean; clearAfterMs: number }[] = [];
  const clipboard: ClipboardPort = {
    clears: o.clears ?? 'always',
    async copy(text, c) {
      if (o.throws) throw new Error('denied');
      copies.push({ text, ...c });
      return o.ok ?? true;
    },
  };
  return { clipboard, copies };
}

test('nothing is copied while the record is locked', async () => {
  const { clipboard, copies } = fakeClipboard();
  assert.equal(await copyWords({ unlocked: false, clipboard, text: 'CANARY-TEST', sensitive: false }), 'locked');
  assert.deepEqual(copies, []);
});

test('a copy goes to the clipboard marked sensitive for a Secret line, with the time after which it is cleared', async () => {
  const { clipboard, copies } = fakeClipboard();
  assert.equal(await copyWords({ unlocked: true, clipboard, text: 'CANARY-TEST plain', sensitive: false }), 'copied');
  assert.equal(await copyWords({ unlocked: true, clipboard, text: 'CANARY-TEST secret', sensitive: true }), 'copied');
  assert.deepEqual(copies, [
    { text: 'CANARY-TEST plain', sensitive: false, clearAfterMs: CLEAR_AFTER_MS },
    { text: 'CANARY-TEST secret', sensitive: true, clearAfterMs: CLEAR_AFTER_MS },
  ]);
  assert.ok(CLEAR_AFTER_MS >= 30_000 && CLEAR_AFTER_MS <= 120_000, 'long enough to paste, short enough not to linger');
});

test('a device that refuses the clipboard, or has none, copies nothing and says so', async () => {
  assert.equal(await copyWords({ unlocked: true, clipboard: fakeClipboard({ ok: false }).clipboard, text: 'CANARY-TEST', sensitive: false }), 'not-copied');
  assert.equal(await copyWords({ unlocked: true, clipboard: fakeClipboard({ throws: true }).clipboard, text: 'CANARY-TEST', sensitive: false }), 'not-copied');
  assert.equal(await copyWords({ unlocked: true, clipboard: undefined, text: 'CANARY-TEST', sensitive: false }), 'not-copied');
});

test('the words after a copy say honestly when the clipboard forgets it', () => {
  const always = copyNote('copied', 'always');
  assert.equal(always.title, 'Copied');
  assert.equal(always.text, "Android's clipboard forgets it in a minute, but your keyboard may keep its own copy.");
  const inFront = copyNote('copied', 'in-front');
  assert.match(inFront.text, /in front/);
  assert.match(inFront.text, /your keyboard may keep its own copy\.$/);
  assert.doesNotMatch(inFront.text, /^The clipboard/);
  // on the PC it goes with the app as well, and no history or cloud keeps it (desktop/src-tauri/src/clipboard.rs)
  const pc = copyNote('copied', 'always', true);
  assert.deepEqual(pc, { title: 'Copied', text: 'Windows forgets it in a minute, or when Daily Commit closes, and keeps it out of its clipboard history.' });
  for (const onWindows of [false, true]) {
    assert.equal(copyNote('not-copied', 'always', onWindows).title, 'Not copied');
    assert.equal(copyNote('locked', 'always', onWindows).title, 'Not copied');
  }
});
