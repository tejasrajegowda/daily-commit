// A page whose words hold Markdown marks, as this version shows and saves it. A newer version stores a page's words
// as Markdown in `entries.body` while an older device is still in use, so an older device must show the marks as the
// plain characters they are, and save a page that was opened and left with no edit back byte for byte.
// Invented words only; no exclamation mark and no emoji, which the screens' own wording check flags on any drawn text. Runs inside flows.mjs (or alone: DC_ONLY=markdown-pin node scripts/screens/flows.mjs).

const FIELD = '[data-a="page-text"]';
const MARKS = [
  ['marks', '# CANARY heading\n\nSome **bold**, _italic_, `code` and ~~strike~~ words.\n\n- one\n- two\n  - nested\n\n1. first\n2. second\n\n> quoted\n\n[a link](https://example.invalid/x) and [img](a.png)\n\n---\n\n```\nfenced\n```\n'],
  ['html-looking', 'CANARY <b>not bold</b> &amp; <script>x()</script> \* \_ a_b_c 5 * 3 * 2'],
  ['spaces', 'CANARY  two  spaces,\ttab,\n   indented line\ntrailing spaces   \n\n\n\nthree blank lines above'],
  ['ends', '\n\nCANARY starts and ends with blank lines\n\n'],
  ['crlf', 'CANARY line one\r\nline two\r\n\r\nline four'],
  ['unicode', 'CANARY caf\u00e9 \u65e5\u672c\u8a9e \u00a0nbsp\u200bzwsp'],
  ['long', 'CANARY ' + 'a line of words in a long page.\n'.repeat(700)],
];

export async function runMarkdownPin(h, check, errors, PHONE) {
  const p = await h.page(PHONE, errors);
  const until = (fn, arg) => p.waitForFunction(fn, arg, { timeout: 8000 }).then(() => true, () => false);
  for (const [name, body] of MARKS) {
    await h.open(p, 's=diary&t=22:20');
    await p.waitForSelector(FIELD, { state: 'attached', timeout: 8000 });
    const saved = await p.evaluate(b => window.harness.putPage(b), body);
    check(`Markdown pin (${name}): a page holding it is in the record as given`,
      saved && await until(b => window.harness.pages().some(e => e.body === b), body));
    // what the person is shown: the same characters (the field turns each line break into a break and back)
    const want = body.replace(/\r\n/g, '\n').replace(/\n+$/, '');
    check(`Markdown pin (${name}): it is shown as the plain characters`,
      await until(w => (document.querySelector('[data-a="page-text"]')?.innerText ?? '').replace(/\n+$/, '') === w, want));
    const before = await p.evaluate(() => window.harness.pages().map(e => e.body));
    await p.tap(FIELD);                                   // focus, then leave, with no edit
    await p.tap('.diary .top .meta');
    await new Promise(r => setTimeout(r, 700));
    const after = await p.evaluate(() => window.harness.pages().map(e => e.body));
    check(`Markdown pin (${name}): opened and left with no edit, every page is saved back byte for byte`,
      JSON.stringify(before) === JSON.stringify(after) && (await p.locator('.diary .panel.note').count()) === 0);
  }
}
