// Search over the owner's own writing (N40): an index held in memory only, built when Find is opened
// and dropped at lock. Nothing here is written anywhere, and no query is kept.
//
//   - Every word of the query must be in the entry, in any order; each word matches from the start of
//     a word ("walk" finds "walking"). Words in quotes are a phrase: in order, side by side on one line.
//   - Case and accents are folded both ways ("cafe" finds "Café", "café" finds "Cafe").
//   - Filters: book, kind, tag, from and to dates. Results come newest first.
//   - A hit carries the line holding the first match, cut to LINE_CHARS around it: the one place a
//     line of an old entry shows without opening it, because the owner typed the words it holds.
//   - A closed entry is left out unless the caller passes a fresh proof of the device unlock (N39).
//   - The index copies what it needs and keeps no object it was given; nothing at module level keeps
//     an index, so dropping it drops every word.
//
// A word is a run of letters, digits and marks. Text is put in NFC first, and folded one character at
// a time to a string of the same length, so a match in the folded text is the same span of the text.
//
// Pure: no storage, no screen, no clock.
import type { LocalDate } from './types.ts';
import type { Unlocked } from './diary.ts';

export interface SearchDoc {
  readonly ref: string; readonly date: LocalDate; readonly book: string; readonly kind: string;
  readonly tags: readonly string[]; readonly title?: string;
  /** `plainOf` of the entry's joined parts */
  readonly text: string;
  readonly closed?: boolean;
}
export interface SearchFilter { readonly book?: string; readonly kind?: string; readonly tag?: string; readonly from?: LocalDate; readonly to?: LocalDate }
/** A hit: `at` is where the match sits in `line`. */
export interface Hit { readonly ref: string; readonly date: LocalDate; readonly line: string; readonly at: readonly [number, number] }

export const LINE_CHARS = 120;

interface Held {
  readonly ref: string; readonly date: LocalDate; readonly book: string; readonly kind: string;
  readonly tags: ReadonlySet<string>; readonly text: string; readonly folded: string;
}
interface IndexData { readonly docs: readonly Held[]; readonly terms: readonly string[]; readonly postings: ReadonlyMap<string, readonly number[]> }
declare const indexBrand: unique symbol;
/** An index made by buildIndex; opaque. */
export interface Index { readonly [indexBrand]: true }

const WORD = /[\p{L}\p{N}\p{M}]+/gu;
const NOT_WORD_BEFORE = '(?<![\\p{L}\\p{N}\\p{M}])';
const BETWEEN = '[^\\p{L}\\p{N}\\p{M}\\n]+';             // a phrase's words, side by side on one line

// ---------- folding ----------

/** One character folded: no accent, lower case, the same length. A mark with nothing to sit on stays. */
function foldChar(ch: string): string {
  const f = ch.normalize('NFD').replace(/\p{M}/gu, '').normalize('NFC').toLowerCase();
  if (f.length === ch.length) return f;
  if (f === '') return ch;
  if (f.length > ch.length) return f.slice(0, ch.length);
  return f + '͏'.repeat(ch.length - f.length);
}

/** A text folded character by character (ASCII fast), the same length as the text. */
function foldText(s: string, kept: Map<string, string>): string {
  let out = '';
  for (const ch of s) {
    const c = ch.charCodeAt(0);
    if (c < 128) { out += c >= 65 && c <= 90 ? String.fromCharCode(c + 32) : ch; continue; }
    let f = kept.get(ch);
    if (f === undefined) { f = foldChar(ch); kept.set(ch, f); }
    out += f;
  }
  return out;
}

const tokens = (folded: string) => folded.match(WORD) ?? [];
const foldTag = (t: string, kept: Map<string, string>) => foldText(t.normalize('NFC').trim(), kept);

// ---------- building ----------

/** The index of the entries given; a closed one only with a fresh unlock. */
export function buildIndex(docs: Iterable<SearchDoc>, proof?: Unlocked): Index {
  const kept = new Map<string, string>();
  const held: Held[] = [];
  const postings = new Map<string, number[]>();
  for (const d of docs) {
    if (d.closed === true && proof === undefined) continue;
    const title = d.title !== undefined && d.title.trim() !== '' ? `${d.title}\n` : '';
    const text = (title + d.text).normalize('NFC');
    const folded = foldText(text, kept);
    const i = held.length;
    held.push({ ref: d.ref, date: d.date, book: d.book, kind: d.kind, tags: new Set(d.tags.map(t => foldTag(t, kept))), text, folded });
    for (const t of tokens(folded)) {
      let p = postings.get(t);
      if (p === undefined) { p = []; postings.set(t, p); }
      if (p[p.length - 1] !== i) p.push(i);
    }
  }
  const terms = [...postings.keys()].sort();
  const data: IndexData = { docs: held, terms, postings };
  return data as unknown as Index;
}

// ---------- the query ----------

interface Term { readonly tokens: readonly string[]; readonly pattern: RegExp }

/** Phrases in quotes, then the other words; each a list of folded words. A stray quote is a space. */
function parse(query: string, kept: Map<string, string>): Term[] {
  const phrases: string[] = [];
  const rest = query.normalize('NFC').replace(/"([^"]*)"/g, (_, p: string) => { phrases.push(p); return ' '; });
  const lists = [...phrases.map(p => tokens(foldText(p, kept))), ...tokens(foldText(rest, kept)).map(t => [t])].filter(l => l.length > 0);
  return lists.map(l => ({ tokens: l, pattern: new RegExp(NOT_WORD_BEFORE + l.join(BETWEEN), 'u') }));
}

function lowerBound(xs: readonly string[], x: string): number {
  let lo = 0, hi = xs.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (xs[mid]! < x) lo = mid + 1; else hi = mid; }
  return lo;
}

/** The entries holding a word that starts with `prefix`. */
function withPrefix(ix: IndexData, prefix: string): Uint8Array {
  const mark = new Uint8Array(ix.docs.length);
  for (let k = lowerBound(ix.terms, prefix); k < ix.terms.length && ix.terms[k]!.startsWith(prefix); k++) {
    for (const i of ix.postings.get(ix.terms[k]!)!) mark[i] = 1;
  }
  return mark;
}

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;

/** The line holding [from, to), cut to LINE_CHARS around the match, never inside a character. */
function lineAround(text: string, from: number, to: number): { readonly line: string; readonly at: readonly [number, number] } {
  const start = text.lastIndexOf('\n', from - 1) + 1;
  let end = text.indexOf('\n', from);
  if (end < 0) end = text.length;
  let line = text.slice(start, end), a = from - start, b = Math.min(to, end) - start;
  if (line.length > LINE_CHARS) {
    let s = b - a >= LINE_CHARS ? a : Math.max(0, Math.min(a - Math.floor((LINE_CHARS - (b - a)) / 2), line.length - LINE_CHARS));
    let e = Math.min(line.length, s + LINE_CHARS);
    if (s > 0 && isLow(line.charCodeAt(s))) s++;
    if (e < line.length && isHigh(line.charCodeAt(e - 1))) e--;
    line = line.slice(s, e);
    a -= s;
    b = Math.min(b - s, line.length);
  }
  return { line, at: [a, b] };
}

/** Every entry holding every word of the query, newest first, each with its first match's line. */
export function find(index: Index, query: string, filter: SearchFilter = {}): Hit[] {
  const ix = index as unknown as IndexData;
  const kept = new Map<string, string>();
  const terms = parse(query, kept);
  if (terms.length === 0) return [];
  let cand: Uint8Array | undefined;
  for (const t of terms) for (const w of t.tokens) {
    const m = withPrefix(ix, w);
    if (cand) for (let i = 0; i < cand.length; i++) cand[i] = cand[i]! & m[i]!;
    else cand = m;
  }
  const tag = filter.tag === undefined ? undefined : foldTag(filter.tag, kept);
  const hits: Hit[] = [];
  ix.docs.forEach((d, i) => {
    if (!cand![i]) return;
    if ((filter.book !== undefined && d.book !== filter.book) || (filter.kind !== undefined && d.kind !== filter.kind)
      || (filter.from !== undefined && d.date < filter.from) || (filter.to !== undefined && d.date > filter.to)
      || (tag !== undefined && !d.tags.has(tag))) return;
    let first: { readonly from: number; readonly to: number } | undefined;
    for (const t of terms) {
      const m = t.pattern.exec(d.folded);
      if (!m) return;                                    // a phrase whose words are all there, but not side by side
      if (!first || m.index < first.from) first = { from: m.index, to: m.index + m[0].length };
    }
    hits.push({ ref: d.ref, date: d.date, ...lineAround(d.text, first!.from, first!.to) });
  });
  return hits.sort((x, y) => (x.date !== y.date ? (x.date < y.date ? 1 : -1) : x.ref < y.ref ? -1 : x.ref > y.ref ? 1 : 0));
}

/** Find by title, with no index and no page read: every word of the query from a word start in the title. */
export function byTitle<T extends { readonly title: string | undefined }>(rows: readonly T[], query: string): T[] {
  const kept = new Map<string, string>();
  const terms = parse(query, kept);
  if (terms.length === 0) return [];
  return rows.filter(r => {
    if (r.title === undefined) return false;
    const folded = foldText(r.title.normalize('NFC'), kept);
    return terms.every(t => t.pattern.test(folded));
  });
}
