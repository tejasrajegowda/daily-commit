// The diary's kinds: how an entry of each kind starts, and the starting questions.
//
// A kind is one open word on an entry plus a starting page (N26, N37). A kind this build doesn't know
// is kept as typed and shown under its own word; it starts as an empty page. "Story" is not a kind: a
// story is an entry in the Stories book. The built-in kinds are templates the app ships; they live
// here as constants and are never stored. Every starting page is built with diaryDoc's own writer, so
// it reads back unchanged.
//
// Pure: no storage, no screen, no clock.
import { write, type Block, type Inline } from './diaryDoc.ts';
import type { DayMinute } from './types.ts';

/** What a starting page may use: the event an entry is about, and the question picked. Never the writing. */
export interface StartCtx {
  /** the event an "About an event" entry is about: its title (absent when private or words off) and its times */
  readonly event?: { readonly title?: string; readonly at?: DayMinute; readonly end?: DayMinute };
  /** the question picked behind the plus */
  readonly question?: string;
  /** with no question picked: the one used last, and the owner's list (QUESTIONS when absent) */
  readonly lastQuestion?: string;
  readonly questions?: readonly string[];
}

export interface Start { readonly title?: string; readonly body: string }
export interface Kind { readonly id: string; readonly word: string; readonly start: (ctx: StartCtx) => Start }

/** The six starting questions (rule 33): offered behind the plus only, never the same one twice running. */
export const QUESTIONS: readonly string[] = [
  'What would make this week lighter?',
  'What did I put off, and why?',
  'Who did I enjoy talking to?',
  'What am I carrying that is not mine?',
  'What went better than I expected?',
  'What do I want to remember about this month?',
];

const words = (s: string): Inline[] => (s === '' ? [] : [{ t: 'text', text: s }]);
const heading = (s: string): Block => ({ t: 'h2', inline: words(s) });
const emptyList = (t: 'ol' | 'tasks', n: number): Block =>
  ({ t, items: Array.from({ length: n }, () => (t === 'tasks' ? { inline: [], done: false } : { inline: [] })) });

/** A DayMinute as the clock reads it, "HH:MM" (a late night on its evening's day reads as the early hours). */
export function clockWords(m: DayMinute): string {
  const x = ((Math.floor(m) % 1440) + 1440) % 1440;
  return `${String(Math.floor(x / 60)).padStart(2, '0')}:${String(x % 60).padStart(2, '0')}`;
}

/** An event note: the event's title and time as a header over a line, and the same words as its title. */
function eventStart(ctx: StartCtx): Start {
  const e = ctx.event;
  if (!e) return { body: '' };
  const time = e.at === undefined ? undefined : e.end === undefined ? clockWords(e.at) : `${clockWords(e.at)}–${clockWords(e.end)}`;
  const title = e.title?.trim() ? e.title.trim() : undefined;
  const label = [title, time].filter((s): s is string => s !== undefined).join(', ');
  if (label === '') return { body: '' };
  return { title: label, body: write([heading(label), { t: 'rule' }]) };
}

export const KINDS: readonly Kind[] = [
  { id: 'free', word: 'Free page', start: () => ({ body: '' }) },
  { id: 'log', word: 'Log', start: () => ({ body: '' }) },                         // the time is shown beside it, not written
  { id: 'gratitude', word: 'Gratitude', start: () => ({ body: write([emptyList('ol', 3)]) }) },
  { id: 'morning', word: 'Morning', start: () => ({ body: write([heading('Morning')]) }) },
  { id: 'evening', word: 'Evening', start: () => ({ body: write([heading('Evening')]) }) },
  {
    id: 'question', word: 'A question',
    start: ctx => ({ body: write([heading(ctx.question ?? nextQuestion(ctx.lastQuestion, ctx.questions ?? QUESTIONS))]) }),
  },
  { id: 'checklist', word: 'Checklist', start: () => ({ body: write([emptyList('tasks', 3)]) }) },
  { id: 'event', word: 'About an event', start: eventStart },
];

const byId = new Map(KINDS.map(k => [k.id, k]));

/** The word a list shows for a kind: a built-in kind's own, any other kind as typed (N26). */
export function kindWord(kind: string): string {
  if (kind.trim() === '') return byId.get('free')!.word;
  return byId.get(kind)?.word ?? kind;
}

/** The question after `last` in the list, going round; never `last` itself while the list holds another. */
export function nextQuestion(last: string | undefined, list: readonly string[]): string {
  if (list.length === 0) return '';
  const i = last === undefined ? -1 : list.indexOf(last);
  if (i < 0) return list[0]!;
  for (let step = 1; step <= list.length; step++) {
    const q = list[(i + step) % list.length]!;
    if (q !== last) return q;
  }
  return last!;
}

/** How a new entry starts: a saved template as its own kind and text, else the kind's starting page. */
export function startFrom(template: { readonly kind: string; readonly body: string } | undefined, kind: string, ctx: StartCtx): { readonly kind: string; readonly title?: string; readonly body: string } {
  if (template) return { kind: template.kind, body: template.body };
  const k = byId.get(kind);
  if (!k) return { kind, body: '' };
  const s = k.start(ctx);
  return s.title === undefined ? { kind, body: s.body } : { kind, title: s.title, body: s.body };
}
