// The diary's stored text: a small, fixed dialect of Markdown that this app defines, numbers and
// reads and writes with its own code. Pure: no library, no storage, no screen. No other file
// parses or builds this text; the editor works on the blocks below.
//
// ── Dialect 1, in full ─────────────────────────────────────────────────────────────────────────
//   Paragraph            lines of words; a blank line ends it. A line end inside it is a line
//                        break, written as a backslash at the end of the line.
//   Heading              `# `, `## `, `### ` at the start of a line (the space is part of the mark).
//                        It continues onto the next line only after a backslash line end.
//   Quote                `> ` at the start of every line of it.
//   Bullet list          `- ` items. Numbered list: `1. `, `2. `, … counting up from 1 (any other
//                        number is words). Checklist: `- [ ] ` and `- [x] `. Two levels deep: an
//                        item's second-level list, and its further lines, are indented by the width
//                        of the item's mark (2 for `- ` and checklists, 3 for `1. `).
//   Line across          `---` alone on a line.
//   Bold, italic         `**words**`, `*words*`; italic may sit inside bold, `***words***` is both.
//   Highlight            `==words==`.
//   Link                 `[words](address)`, the address starting `http://`, `https://`, `mailto:`
//                        or `dc:entry/` (another entry, by its id). Any other address is words.
//   Escape               a backslash before ASCII punctuation makes it a plain character.
//   A mark opens only before a character that is not white space, and closes only after one, and
//   only around at least one character. Marks never cross a line end.
//
// Not in dialect 1, and kept as the characters typed: raw HTML, images inside the text (a photo is
// its own part of an entry), tables, code, footnotes, underline, colour. The writer escapes every
// character that dialect 1 or CommonMark could read as one of those marks (`\ * _ = [ ] < | ~ ` and
// a backtick always; `# > - +` and a list number's `.` or `)` at the start of a line; `#` anywhere
// in a heading; `!` before a link; `&` before an entity), so a viewer of standard Markdown shows
// the same words, and nothing typed can ever run. A line whose words start with a space or a tab
// writes that first character as `&#32;` or `&#9;` (the only entities this reader reads, and only at
// a line's start), because CommonMark reads four spaces or a tab at a block's start as code, where
// every backslash would show, and a line of spaces alone as a blank line. A leading U+FEFF and the
// Unicode line and paragraph separators (U+2028, U+2029) are ordinary characters in dialect 1.
//
// ── A later dialect only adds ──────────────────────────────────────────────────────────────────
// Dialect 2 may add constructs (tables, say); it may never change what a dialect 1 text means. It
// may give meaning only to characters that dialect 1's writer always escapes when they are words,
// so every dialect 1 text reads the same under it. The number beside a stored text (`fmt`) is
// stamped by the write door (Task 4.7) and only ever goes up; nothing here lowers it. A build never
// runs this reader over a text whose number is above DIALECT: it shows that text as stored.
//
// ── Never loses a character ────────────────────────────────────────────────────────────────────
// `read` never throws. Whatever it does not understand stays as words. Every character of the input
// (line ends normalised to \n) is either a character of a block's text or used up by a complete mark;
// `readCounted` reports how many were used. A link's address is part of its mark.
//
// ── Long text ──────────────────────────────────────────────────────────────────────────────────
// A text part holds at most PART_CAP_BYTES of UTF-8 (a change line carries a part's old and new
// text). `splitBody` cuts a longer text between blocks, else between lines, else after a sentence,
// else after a space, else between characters, never inside a surrogate pair; `joinBodies` puts the
// pieces of one run back together exactly.

export const DIALECT = 1;
export const PART_CAP_BYTES = 16 * 1024;

export type Inline = { readonly t: 'text'; readonly text: string; readonly bold?: true; readonly italic?: true; readonly mark?: true; readonly href?: string } | { readonly t: 'break' };
export type Block =
  | { readonly t: 'p' | 'h1' | 'h2' | 'h3' | 'quote'; readonly inline: readonly Inline[] }
  | { readonly t: 'ul' | 'ol' | 'tasks'; readonly items: readonly ListItem[] }
  | { readonly t: 'rule' };

/** A second-level item: dialect 1 has no third level. */
export interface SubItem { readonly inline: readonly Inline[]; readonly done?: boolean }
/** The list under a first-level item; nothing else may sit under an item. */
export interface SubList { readonly t: 'ul' | 'ol' | 'tasks'; readonly items: readonly SubItem[] }
export interface ListItem { readonly inline: readonly Inline[]; readonly done?: boolean; readonly sub?: SubList }

type ListType = 'ul' | 'ol' | 'tasks';
type ListBlock = Extract<Block, { readonly items: unknown }>;
type Item = ListBlock['items'][number];
type TextRun = Extract<Inline, { t: 'text' }>;

const ENTRY = 'dc:entry/';
const PUNCT = /[!-/:-@[-`{-~]/;
const isPunct = (c: string | undefined) => c !== undefined && c.length === 1 && PUNCT.test(c);
const isSpace = (c: string | undefined) => c !== undefined && /\s/u.test(c);
const normalise = (s: string) => s.replace(/\r\n?/g, '\n');
const isList = (b: Block): b is ListBlock => 'items' in b;

/** The address of another entry, for a link to it. */
export function entryAddress(id: string): string {
  return ENTRY + id;
}

/** An address a link may keep: the web, mail, or another entry; nothing with white space or control characters. */
function safeHref(h: string): boolean {
  if (/[\s\u0000-\u001f\u007f]/u.test(h)) return false;
  const web = /^(?:https?:\/\/|mailto:)/i.exec(h);
  if (web) return h.length > web[0].length;
  return h.startsWith(ENTRY) && h.length > ENTRY.length;
}

// ═══ Reading ═══════════════════════════════════════════════════════════════════════════════════

interface Acc { used: number }

/** A text's blocks. Never throws; what it cannot place stays as words. */
export function read(md: string): Block[] {
  return readCounted(md).blocks;
}

/** A text's blocks, with how many of its characters (line ends normalised) were used up as marks. */
export function readCounted(md: string): { readonly blocks: Block[]; readonly used: number } {
  const lines = normalise(md).split('\n');
  const acc: Acc = { used: lines.length - 1 };               // every line end is structure
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line === '') { i++; continue; }
    if (line === '---') { blocks.push({ t: 'rule' }); acc.used += 3; i++; continue; }
    const h = /^(#{1,3}) /.exec(line);
    if (h) {
      const level = h[1]!.length;
      acc.used += level + 1;
      const contents = [line.slice(level + 1)];
      i++;
      while (endsWithBreak(contents[contents.length - 1]!) && i < lines.length && lines[i] !== '' && !startsBlock(lines[i]!)) {
        contents.push(lines[i]!);
        i++;
      }
      blocks.push({ t: level === 1 ? 'h1' : level === 2 ? 'h2' : 'h3', inline: inlineOfLines(contents, acc) });
      continue;
    }
    if (line.startsWith('> ')) {
      const contents: string[] = [];
      while (i < lines.length && lines[i]!.startsWith('> ')) {
        contents.push(lines[i]!.slice(2));
        acc.used += 2;
        i++;
      }
      blocks.push({ t: 'quote', inline: inlineOfLines(contents, acc) });
      continue;
    }
    const m = marker(line, 1);
    if (m) {
      const r = readList(lines, i, 0, m.type, true, acc);
      blocks.push(r.block);
      i = r.next;
      continue;
    }
    const contents = [line];
    i++;
    while (i < lines.length && lines[i] !== '' && !startsBlock(lines[i]!)) {
      contents.push(lines[i]!);
      i++;
    }
    blocks.push({ t: 'p', inline: inlineOfLines(contents, acc) });
  }
  return { blocks, used: acc.used };
}

interface Marker { readonly type: ListType; readonly len: number; readonly ci: number; readonly done?: boolean }

/** The list mark at the start of `rem`, if any; a numbered item must carry the number `n`. */
function marker(rem: string, n: number): Marker | null {
  const t = /^- \[( |x)\](?: |$)/.exec(rem);
  if (t) return { type: 'tasks', len: t[0].length, ci: 2, done: t[1] === 'x' };
  if (rem.startsWith('- ')) return { type: 'ul', len: 2, ci: 2 };
  const num = `${n}. `;
  if (rem.startsWith(num)) return { type: 'ol', len: num.length, ci: num.length };
  return null;
}

/** A line that starts a block of its own, and so ends a paragraph above it. */
function startsBlock(line: string): boolean {
  return line === '---' || /^#{1,3} /.test(line) || line.startsWith('> ') || marker(line, 1) !== null;
}

/** An odd run of backslashes at the end: the last one is a line break, not a character. */
function endsWithBreak(s: string): boolean {
  let n = 0;
  for (let k = s.length - 1; k >= 0 && s[k] === '\\'; k--) n++;
  return n % 2 === 1;
}

function readList(lines: readonly string[], start: number, base: number, type: ListType, allowSub: boolean, acc: Acc): { block: ListBlock; next: number } {
  const items: Item[] = [];
  const pad = ' '.repeat(base);
  let i = start;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.startsWith(pad)) break;
    const rem = line.slice(base);
    const m = marker(rem, items.length + 1);
    if (!m || m.type !== type) break;
    acc.used += base + m.len;
    const contents = [rem.slice(m.len)];
    i++;
    const cpad = base + m.ci;
    let sub: SubList | undefined;                         // read at the second level, so it holds no list of its own
    while (i < lines.length) {
      const next = lines[i]!;
      if (next === '' || !next.startsWith(' '.repeat(cpad))) break;
      const crem = next.slice(cpad);
      if (allowSub) {
        const sm = marker(crem, 1);
        if (sm) {
          const r = readList(lines, i, cpad, sm.type, false, acc);
          sub = r.block;
          i = r.next;
          break;
        }
      }
      contents.push(crem);
      acc.used += cpad;
      i++;
    }
    items.push({
      inline: inlineOfLines(contents, acc),
      ...(type === 'tasks' ? { done: m.done === true } : {}),
      ...(sub ? { sub } : {}),
    });
  }
  return { block: { t: type, items }, next: i };
}

/** The lines of one block, with a break between each two and after a last line ending in a backslash. */
function inlineOfLines(contents: readonly string[], acc: Acc): Inline[] {
  const out: Inline[] = [];
  contents.forEach((c, k) => {
    const brk = endsWithBreak(c);
    if (brk) acc.used += 1;
    for (const r of parseInline(brk ? c.slice(0, -1) : c, acc)) pushRun(out, r);
    if (k < contents.length - 1 || brk) out.push({ t: 'break' });
  });
  return out;
}

const sameMarks = (a: TextRun, b: TextRun) => a.bold === b.bold && a.italic === b.italic && a.mark === b.mark && a.href === b.href;

function pushRun(out: Inline[], r: TextRun): void {
  if (r.text === '') return;
  const last = out[out.length - 1];
  if (last && last.t === 'text' && sameMarks(last, r)) out[out.length - 1] = { ...last, text: last.text + r.text };
  else out.push(r);
}

const LEAD_ENTITY = /^&#(?:32|9);/;

type Kind = 'B' | 'I' | 'M' | 'L';
interface Entry { readonly kind: Kind; readonly src: string; readonly at: number; closed: boolean; closeSrc: string; href?: string }
type Tok = { readonly k: 'text'; readonly s: string } | { readonly k: 'open'; readonly e: Entry } | { readonly k: 'close'; readonly e: Entry };

/** One line's words and marks. Unmatched marks stay as the characters typed. */
function parseInline(s: string, acc: Acc): TextRun[] {
  const n = s.length;
  // Which characters a backslash makes plain, and which `(` closes where (an address holds no white space).
  const escaped = new Uint8Array(n);
  for (let k = 0; k < n; k++) if (s[k] === '\\' && isPunct(s[k + 1])) { escaped[k + 1] = 1; k++; }
  const closeOf = new Int32Array(n).fill(-1);
  const opens: number[] = [];
  for (let k = 0; k < n; k++) {
    const c = s[k]!;
    if (escaped[k] || c === '\\') continue;
    if (/[\s\u0000-\u001f\u007f]/u.test(c)) opens.length = 0;
    else if (c === '(') opens.push(k);
    else if (c === ')' && opens.length) closeOf[opens.pop()!] = k;
  }

  const toks: Tok[] = [];
  const stack: Entry[] = [];
  let buf = '';
  let textCount = 0;
  let bang = false;                                          // the last character was a plain, unescaped `!`
  const flush = () => { if (buf) { toks.push({ k: 'text', s: buf }); buf = ''; } };
  const text = (t: string) => { buf += t; textCount += t.length; };
  const has = (kind: Kind) => stack.some(e => e.kind === kind);
  const open = (kind: Kind, src: string) => {
    flush();
    const e: Entry = { kind, src, at: textCount, closed: false, closeSrc: '' };
    stack.push(e);
    toks.push({ k: 'open', e });
  };
  const close = (src: string) => {
    flush();
    const e = stack.pop()!;
    e.closed = true;
    e.closeSrc = src;
    toks.push({ k: 'close', e });
  };

  let pos = 0;
  // A line whose words start with a space or a tab: the writer writes that one character as an entity
  // (see writeSegment). Read only here, at a line's start; anywhere else it stays the characters typed.
  const lead = LEAD_ENTITY.exec(s);
  if (lead) {
    acc.used += lead[0].length - 1;
    text(lead[0] === '&#32;' ? ' ' : '\t');
    pos = lead[0].length;
  }
  while (pos < n) {
    const c = s[pos]!;
    if (c === '\\' && isPunct(s[pos + 1])) {
      acc.used += 1;
      text(s[pos + 1]!);
      pos += 2;
      bang = false;
      continue;
    }
    if (c === '*' || c === '=') {
      let end = pos;
      while (end < n && s[end] === c) end++;
      const before = s[pos - 1];
      const after = s[end];
      const canClose = (e: Entry) => before !== undefined && !isSpace(before) && textCount > e.at;
      const canOpen = after !== undefined && !isSpace(after);
      let left = end - pos;
      if (c === '*') {
        for (;;) {
          const top = stack[stack.length - 1];
          if (top?.kind === 'I' && left >= 1 && canClose(top)) { close('*'); left -= 1; continue; }
          if (top?.kind === 'B' && left >= 2 && canClose(top)) { close('**'); left -= 2; continue; }
          break;
        }
        if (left > 0 && canOpen) {
          if (!has('B') && !has('I') && left <= 3) {
            if (left >= 2) open('B', '**');
            if (left !== 2) open('I', '*');
            left = 0;
          } else if (has('B') && !has('I') && left === 1) {
            open('I', '*');
            left = 0;
          }
        }
      } else {
        const top = stack[stack.length - 1];
        if (top?.kind === 'M' && left >= 2 && canClose(top)) { close('=='); left -= 2; }
        if (left === 2 && canOpen && !has('M')) { open('M', '=='); left = 0; }
      }
      if (left > 0) text(c.repeat(left));
      pos = end;
      bang = false;
      continue;
    }
    if (c === '[') {
      if (!bang && !has('L')) open('L', '[');
      else text('[');
      pos++;
      bang = false;
      continue;
    }
    if (c === ']' && s[pos + 1] === '(') {
      const top = stack[stack.length - 1];
      const end = closeOf[pos + 1]!;
      if (top?.kind === 'L' && textCount > top.at && end > pos + 2) {
        const href = s.slice(pos + 2, end).replace(/\\([!-/:-@[-`{-~])/g, '$1');
        if (safeHref(href)) {
          top.href = href;
          close(s.slice(pos, end + 1));
          pos = end + 1;
          bang = false;
          continue;
        }
      }
      text(']');
      pos++;
      bang = false;
      continue;
    }
    text(c);
    bang = c === '!';
    pos++;
  }
  flush();

  // Marks still open at the end of the line were never marks: they are words again.
  const runs: TextRun[] = [];
  const active = { B: 0, I: 0, M: 0 };
  let href: string | undefined;
  const emit = (t: string) => {
    if (!t) return;
    runs.push({
      t: 'text', text: t,
      ...(active.B ? { bold: true as const } : {}), ...(active.I ? { italic: true as const } : {}),
      ...(active.M ? { mark: true as const } : {}), ...(href !== undefined ? { href } : {}),
    });
  };
  for (const tok of toks) {
    if (tok.k === 'text') { emit(tok.s); continue; }
    const e = tok.e;
    if (!e.closed) { emit(e.src); continue; }
    if (tok.k === 'open') {
      acc.used += e.src.length + e.closeSrc.length;
      if (e.kind === 'L') href = e.href;
      else active[e.kind]++;
    } else if (e.kind === 'L') href = undefined;
    else active[e.kind]--;
  }
  const merged: Inline[] = [];
  for (const r of runs) pushRun(merged, r);
  return merged as TextRun[];
}

// ═══ Writing ═══════════════════════════════════════════════════════════════════════════════════

/** The one canonical text of a list of blocks. */
export function write(blocks: readonly Block[]): string {
  const out: string[] = [];
  for (const b of blocks) {
    const lines = writeBlock(b);
    if (lines.length) out.push(lines.join('\n'));
  }
  return out.join('\n\n');
}

function writeBlock(b: Block): string[] {
  switch (b.t) {
    case 'rule': return ['---'];
    case 'p': {
      const lines = inlineLines(b.inline, false);
      return lines.length === 1 && lines[0] === '' ? [] : lines;
    }
    case 'quote': return inlineLines(b.inline, false).map(l => '> ' + l);
    case 'h1': case 'h2': case 'h3': {
      const lines = inlineLines(b.inline, true);
      lines[0] = '#'.repeat(Number(b.t[1])) + ' ' + lines[0];
      return lines;
    }
    default: return writeList(b, '', true);
  }
}

/** An item as untyped input may hold it (data that slipped past the type): any block under any item. */
type LooseItem = { readonly inline: readonly Inline[]; readonly done?: boolean; readonly sub?: Block | { readonly t: ListType; readonly items: readonly LooseItem[] } };

/** The type allows only a list under a first-level item. Untyped input that holds more still keeps
 *  every word: a third level is written at the second, a non-list joins the item's words. */
function itemParts(it: LooseItem, level1: boolean): { inline: readonly Inline[]; sub?: ListBlock } {
  const sub = it.sub;
  if (!sub) return { inline: it.inline };
  if (!('items' in sub)) {
    const extra = sub.t === 'rule' ? [] : sub.inline;
    return { inline: extra.length ? [...it.inline, { t: 'break' }, ...extra] : it.inline };
  }
  return level1 ? { inline: it.inline, sub: { t: sub.t, items: flatItems(sub.items) } } : { inline: it.inline };
}

function flatItems(items: readonly LooseItem[]): Item[] {
  const out: Item[] = [];
  for (const it of items) {
    const { inline, sub } = itemParts(it, true);
    out.push({ inline, ...(it.done !== undefined ? { done: it.done } : {}) });
    if (sub) out.push(...flatItems(sub.items));
  }
  return out;
}

function writeList(b: ListBlock, base: string, level1: boolean): string[] {
  const lines: string[] = [];
  b.items.forEach((it, k) => {
    const mark = b.t === 'ol' ? `${k + 1}. ` : b.t === 'tasks' ? (it.done ? '- [x] ' : '- [ ] ') : '- ';
    const indent = base + ' '.repeat(b.t === 'ol' ? mark.length : 2);
    const { inline, sub } = itemParts(it, level1);
    const ls = inlineLines(inline, false);
    lines.push(base + mark + ls[0]);
    for (const l of ls.slice(1)) lines.push(indent + l);
    if (sub) lines.push(...writeList(sub, indent, false));
  });
  return lines;
}

interface Ch { readonly c: string; readonly b: boolean; readonly i: boolean; readonly m: boolean; readonly l: string | undefined }

/** One line per stretch between breaks, each but the last ending in the break's backslash. */
function inlineLines(inline: readonly Inline[], heading: boolean): string[] {
  const segs: Ch[][] = [[]];
  for (const r of inline) {
    if (r.t === 'break') { segs.push([]); continue; }
    const l = r.href !== undefined && safeHref(r.href) ? r.href : undefined;
    for (const c of normalise(r.text)) {
      if (c === '\n') { segs.push([]); continue; }
      segs[segs.length - 1]!.push({ c, b: r.bold === true, i: r.italic === true, m: r.mark === true, l });
    }
  }
  const lines = segs.map((seg, k) => writeSegment(seg, heading) + (k < segs.length - 1 ? '\\' : ''));
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

type El = { readonly kind: 'B' | 'I' | 'M' } | { readonly kind: 'L'; readonly href: string };
const ALWAYS = new Set(['\\', '*', '_', '`', '[', ']', '<', '|', '~', '=']);
const ENTITY = /&(?:#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z][A-Za-z0-9]{0,31});/y;
const entityAt = (s: string, at: number) => { ENTITY.lastIndex = at; return ENTITY.test(s); };

function matches(el: El, ch: Ch): boolean {
  switch (el.kind) {
    case 'B': return ch.b;
    case 'I': return ch.i;
    case 'M': return ch.m;
    default: return ch.l === el.href;
  }
}

/**
 * One line of words with its marks. Marks open just before a character that is not white space and
 * close just after one; white space between two characters sits inside the marks both keep. Bold
 * never opens inside italic (italic is closed and opened again around it), so `*` runs read back
 * one way only.
 */
function writeSegment(chars: readonly Ch[], heading: boolean): string {
  const plain = chars.map(x => x.c).join('');
  const offsets: number[] = [];
  let off = 0;
  for (const x of chars) { offsets.push(off); off += x.c.length; }

  let out = '';
  const stack: El[] = [];
  let state: 'start' | 'digits' | 'other' = 'start';        // where we are in the line, for the escapes a line start needs
  let bangAt = -1;                                         // index in `out` of a plain `!` just written
  let pending = '';
  const delim = (d: string) => { out += d; state = 'other'; bangAt = -1; };
  const closeEl = (el: El) => delim(el.kind === 'L' ? `](${el.href.replace(/[\\()]/g, '\\$&')})` : el.kind === 'B' ? '**' : el.kind === 'I' ? '*' : '==');
  const spaces = () => {
    if (!pending) return;
    out += pending;
    pending = '';
    if (state === 'digits') state = 'other';
    bangAt = -1;
  };

  chars.forEach((ch, j) => {
    // Four spaces or a tab at a block's start are code in CommonMark, and a line of spaces alone is a
    // blank line, so a line's first space or tab is written as an entity; the reader takes it back.
    if (j === 0 && (ch.c === ' ' || ch.c === '\t')) { out += ch.c === ' ' ? '&#32;' : '&#9;'; return; }
    if (isSpace(ch.c)) { pending += ch.c; return; }
    let keep = 0;
    while (keep < stack.length && matches(stack[keep]!, ch)) keep++;
    if (ch.b && !stack.slice(0, keep).some(e => e.kind === 'B')) {
      const iAt = stack.findIndex((e, k) => k < keep && e.kind === 'I');
      if (iAt >= 0) keep = iAt;
    }
    while (stack.length > keep) closeEl(stack.pop()!);
    spaces();
    const opening: El[] = [];
    if (ch.l !== undefined && !stack.some(e => e.kind === 'L')) opening.push({ kind: 'L', href: ch.l });
    if (ch.b && !stack.some(e => e.kind === 'B')) opening.push({ kind: 'B' });
    if (ch.i && !stack.some(e => e.kind === 'I')) opening.push({ kind: 'I' });
    if (ch.m && !stack.some(e => e.kind === 'M')) opening.push({ kind: 'M' });
    for (const el of opening) {
      if (el.kind === 'L' && bangAt >= 0) out = out.slice(0, bangAt) + '\\!' + out.slice(bangAt + 1);
      delim(el.kind === 'L' ? '[' : el.kind === 'B' ? '**' : el.kind === 'I' ? '*' : '==');
      stack.push(el);
    }
    // the character itself
    const c = ch.c;
    let esc = ALWAYS.has(c) || (heading && c === '#') || (c === '&' && entityAt(plain, offsets[j]!));
    const digit = c >= '0' && c <= '9';
    if (state === 'start') { if ('#>-+'.includes(c)) esc = true; state = digit ? 'digits' : 'other'; }
    else if (state === 'digits') { if (c === '.' || c === ')') esc = true; state = digit ? 'digits' : 'other'; }
    bangAt = c === '!' ? out.length : -1;
    out += esc ? '\\' + c : c;
  });
  while (stack.length) closeEl(stack.pop()!);
  spaces();
  return out;
}

// ═══ Old plain text, plain words, counting ═════════════════════════════════════════════════════

/**
 * Plain text, as a page before 0.3.0 holds it, as Markdown that means the same: paragraphs and line
 * breaks only, every special character escaped. Two line ends between words are a paragraph break;
 * every other line end is a line break, so blank lines and a last line end are kept.
 */
export function escapePlain(plain: string): string {
  const s = normalise(plain);
  const blocks: Block[] = [];
  let cur: Inline[] = [];
  let text = '';
  const flush = () => { if (text) { cur.push({ t: 'text', text }); text = ''; } };
  for (let k = 0; k < s.length; k++) {
    const c = s[k]!;
    if (c !== '\n') { text += c; continue; }
    if (s[k + 1] === '\n' && (text !== '' || cur.length > 0) && k + 2 < s.length) {
      flush();
      blocks.push({ t: 'p', inline: cur });
      cur = [];
      k++;
      continue;
    }
    flush();
    cur.push({ t: 'break' });
  }
  flush();
  if (cur.length) blocks.push({ t: 'p', inline: cur });
  return write(blocks);
}

/** The words without the marks (for search, the word count and the print view). A link keeps its words, not its address. */
export function plainOf(md: string): string {
  return read(md).filter(b => b.t !== 'rule').map(blockPlain).join('\n\n');
}

function blockPlain(b: Block): string {
  if (b.t === 'rule') return '';
  if (isList(b)) return b.items.map(it => inlinePlain(it.inline) + (it.sub ? '\n' + blockPlain(it.sub) : '')).join('\n');
  return inlinePlain(b.inline);
}

const inlinePlain = (xs: readonly Inline[]) => xs.map(x => (x.t === 'break' ? '\n' : x.text)).join('');

/** Words of plainOf: pieces between white space holding a letter or a digit. A checklist box is not a word. */
export function wordCount(md: string): number {
  return plainOf(md).split(/\s+/u).filter(w => /[\p{L}\p{N}]/u.test(w)).length;
}

// ═══ Long text ═════════════════════════════════════════════════════════════════════════════════

const unitBytes = (s: string, k: number): number => {
  const c = s.charCodeAt(k);
  if (c < 0x80) return 1;
  if (c < 0x800) return 2;
  if (c >= 0xd800 && c <= 0xdbff) {
    const d = s.charCodeAt(k + 1);
    if (d >= 0xdc00 && d <= 0xdfff) return 4;                 // the pair counts at its first half
  }
  if (c >= 0xdc00 && c <= 0xdfff) {
    const p = s.charCodeAt(k - 1);
    if (k > 0 && p >= 0xd800 && p <= 0xdbff) return 0;        // the second half of a counted pair
  }
  return 3;                                                  // a lone half is written as U+FFFD
};
const pairAt = (s: string, k: number) => {
  const a = s.charCodeAt(k - 1), b = s.charCodeAt(k);
  return k > 0 && a >= 0xd800 && a <= 0xdbff && b >= 0xdc00 && b <= 0xdfff;
};

/**
 * Pieces of at most `cap` bytes of UTF-8 that join back to `md` exactly: cut after a blank line
 * (between blocks), else after a line end, else after a sentence's end, else after a space, else at
 * the last character that fits, never between the halves of a surrogate pair. A block longer than
 * `cap` is cut inside itself (between a mark and its word, or between two lines of one list item), so
 * a piece alone is not a document: a run's pieces are always joined (joinBodies) before `read`.
 */
export function splitBody(md: string, cap: number = PART_CAP_BYTES): string[] {
  if (!(cap >= 4)) throw new RangeError('splitBody: cap must be at least 4 bytes');
  let remaining = 0;
  for (let k = 0; k < md.length; k++) remaining += unitBytes(md, k);
  const parts: string[] = [];
  let start = 0;
  while (remaining > cap) {
    let bytes = 0;
    let limit = start;
    while (limit < md.length) {
      const b = unitBytes(md, limit);
      if (bytes + b > cap) break;
      bytes += b;
      limit++;
    }
    const best = (ok: (c: number) => boolean) => {
      for (let c = limit; c > start; c--) if (!pairAt(md, c) && ok(c)) return c;
      return -1;
    };
    let cut = best(c => md[c - 1] === '\n' && md[c - 2] === '\n' && c - 2 >= start);
    if (cut < 0) cut = best(c => md[c - 1] === '\n');
    if (cut < 0) cut = best(c => (md[c - 1] === ' ' && /[.!?…]/.test(md[c - 2] ?? '') && c - 2 >= start) || /[。！？]/.test(md[c - 1]!));
    if (cut < 0) cut = best(c => md[c - 1] === ' ' || md[c - 1] === '\t');
    if (cut < 0) cut = limit;
    for (let k = start; k < cut; k++) remaining -= unitBytes(md, k);
    parts.push(md.slice(start, cut));
    start = cut;
  }
  parts.push(md.slice(start));
  return parts;
}

/** The pieces of one run, as splitBody cut them, back into one text. (The door joins two runs with a blank line.) */
export function joinBodies(parts: readonly string[]): string {
  return parts.join('');
}
