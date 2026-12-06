import type { EntryRecord, Model, NotYetRecord } from '../record/model.ts';
import { TRASH_MS } from '../record/ops/words.ts';
import { addDays, toUtcMs } from '../rules/dates.ts';
import type { LocalDate } from '../rules/types.ts';

// The diary's index and trash, worked out from the record. Only the person's own screen ever shows
// the words; nothing here counts, scores or summarises them.

const DOW = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MON = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** Pages not in the trash, newest first. */
export function pages(model: Model): EntryRecord[] {
  return [...model.entries.values()].filter(e => e.trashedAt === undefined).sort((a, b) => (a.date === b.date ? (a.id < b.id ? 1 : -1) : a.date < b.date ? 1 : -1));
}

/** Today's page, if one was started today. */
export function todaysPage(model: Model, today: LocalDate): EntryRecord | undefined {
  return pages(model).find(e => e.date === today);
}

/**
 * Whether a new page's id, made on `made`, can still take today's new page. Not once that page is in
 * the trash (a save to it would be refused), and not once the day has moved on (it would land on
 * the day before's page): a new page then gets a new id.
 */
export function freshStill(model: Model, fresh: { readonly id: string; readonly made: LocalDate | undefined }, today: LocalDate): boolean {
  const page = model.entries.get(fresh.id);
  return fresh.made === today && (page === undefined || (page.trashedAt === undefined && page.date === today));
}

/** Pages and Not-yet items waiting in the trash, with the day their words go. */
export function inTrash<T extends EntryRecord | NotYetRecord>(items: Iterable<T>): { readonly item: T; readonly goneAt: number }[] {
  return [...items].filter(x => x.trashedAt !== undefined).map(item => ({ item, goneAt: (item.trashedAt ?? 0) + TRASH_MS }));
}

/** When an id made by the app was made: its first 48 bits are the time (UUIDv7). */
export function writtenAt(id: string): number | undefined {
  const hex = id.replaceAll('-', '');
  if (!/^[0-9a-f]{32}$/i.test(hex) || hex[12] !== '7') return undefined;
  return Number.parseInt(hex.slice(0, 12), 16);
}

/** "Today", "Yesterday", or "Tuesday 22". */
export function dayLabel(date: LocalDate, today: LocalDate): string {
  if (date === today) return 'Today';
  if (date === addDays(today, -1)) return 'Yesterday';
  const d = new Date(toUtcMs(date));
  return `${DOW[d.getUTCDay()]} ${d.getUTCDate()}`;
}

export const longDate = (date: LocalDate) => {
  const d = new Date(toUtcMs(date));
  return `${DOW[d.getUTCDay()]} ${d.getUTCDate()} ${MON[d.getUTCMonth()]}`;
};

/** A day and month for an instant, in the home timezone: "12 January". */
export function dayOf(ms: number, tz: string): string {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: tz, day: 'numeric', month: 'numeric' }).formatToParts(ms).map(x => [x.type, x.value]));
  return `${p.day} ${MON[Number(p.month) - 1]}`;
}

/**
 * What the page field holds for a page's saved words: the same characters, as the field keeps them (line breaks as
 * plain line feeds, none at the very end). Words typed that equal this are the page as it already is.
 */
export const fieldText = (body: string) => body.replace(/\r\n?/g, '\n').replace(/\n+$/, '');

/** The first line of a page, for the index. */
export const firstLine = (body: string) => body.trim().split('\n')[0]?.slice(0, 80) ?? '';

export const DIARY_WORDS = {
  trashAsk: 'Move this page to the trash?',
  trashSay: 'It stays in the trash for 7 days, and you can put it back until then. After that its words are wiped, from this phone and from every copy made afterwards.',
  trashYes: 'Move to trash',
  trashNo: 'Keep it',
  notSaved: 'not saved yet',
} as const;

/** Back Pocket's words (D-49: the place once called Not yet). */
export const BACK_POCKET_WORDS = {
  title: 'Back Pocket',
  sub: 'Thoughts and private notes',
  intro: "Things you're thinking about, and private notes you want close at hand. Nothing here is tracked, counted, scheduled or brought up by the app.",
  field: "Something you're thinking about",
  secretField: 'A secret line',
  add: 'Write something down',
  secret: 'Secret',
  secretSay: 'Shown as dots until you tap it. Its words are locked like the diary, and never reach a device set up without the words.',
  show: 'Tap to show',
  hide: 'Tap to hide',
  copy: 'Copy',
} as const;

/** What a Secret line shows until tapped: the same dots whatever the line, so they say nothing about it. */
export const HIDDEN_LINE = '••••••••';

/**
 * Whether a line offers Copy (D-50 Q1): a plain line always; a Secret line only once the tablet test has shown that
 * the keyboard keeps no copy of a clip marked sensitive (`secretCopy`).
 */
export function copyOffered(item: { readonly secret?: boolean }, secretCopy: boolean): boolean {
  return item.secret !== true || secretCopy;
}
