// Writing sessions (N41): when a sitting at the page starts and ends, and how many words it added.
//
// A session starts at the first key pressed in an entry and ends at the last key before three minutes
// with none, or when the entry is left. It holds two times and the entry's word count before and
// after; the caller adds which entry and which kind of device. A sitting under ten seconds that
// changed nothing is not a session. Keys, pastes and corrections are not kept: the machine is fed
// times and counts only, so it can't hold a character of the writing.
//
// "Words added" is the one measure the screens call that (B-7): the sum of each session's growth,
// never below 0, taken from sessions alone, so it has no way to be handed a page's length.
//
// Pure: no storage, no screen, no clock (every event carries its own time).
import type { ClockMinute, LocalDate } from './types.ts';
import { localDateOf } from './dates.ts';

export interface Session { readonly from: number; readonly to: number; readonly wordsFrom: number; readonly wordsTo: number }
export interface SessionRules { readonly idleMs: number; readonly minMs: number }
export const SESSION_RULES: SessionRules = { idleMs: 180_000, minMs: 10_000 };

/** Fed by the page; each event answers the session it finished, if any. One machine serves one entry at a time. */
export interface SessionMachine {
  /** an entry was opened with this many words: the count the next session starts from */
  opened(words: number): void;
  /** a key was pressed at `at`; `words` is the entry's count after it */
  key(at: number, words: number): Session | undefined;
  /** the entry was left (or the app went behind another, or locked) at `at`, with this many words */
  left(at: number, words: number): Session | undefined;
  /** time passed with no key */
  tick(at: number): Session | undefined;
}

export function sessionMachine(rules: SessionRules): SessionMachine {
  let known: number | undefined;                       // the entry's last count seen
  let open: { from: number; lastKey: number; wordsFrom: number; wordsAtKey: number } | undefined;

  const finish = (to: number, wordsTo: number): Session | undefined => {
    const s = open;
    open = undefined;
    if (!s) return undefined;
    const session = { from: s.from, to, wordsFrom: s.wordsFrom, wordsTo };             // `to` is never before the first key: lastKey only grows
    return session.to - session.from >= rules.minMs || session.wordsTo !== session.wordsFrom ? session : undefined;
  };
  /** The session, if the quiet since its last key has already ended it at that key. */
  const quietEnded = (at: number): Session | undefined =>
    open && at - open.lastKey >= rules.idleMs ? finish(open.lastKey, open.wordsAtKey) : undefined;

  return {
    opened(words) {
      known = words;
    },
    key(at, words) {
      const ended = quietEnded(at);
      if (!open) open = { from: at, lastKey: at, wordsFrom: known ?? words, wordsAtKey: words };
      else open = { ...open, lastKey: Math.max(at, open.lastKey), wordsAtKey: words };
      known = words;
      return ended;
    },
    left(at, words) {
      const ended = quietEnded(at);
      const now = open ? finish(Math.max(at, open.lastKey), words) : undefined;
      known = words;
      return ended ?? now;
    },
    tick(at) {
      return quietEnded(at);
    },
  };
}

/** The app day a session belongs to: the day it started on, whatever time it ended. */
export function daysOf(session: Session, boundary: ClockMinute, tz: string): LocalDate {
  return localDateOf(session.from, tz, boundary);
}

/** Words added: the sum of each session's growth, where it grew. */
export function wordsWritten(sessions: readonly Session[]): number {
  let sum = 0;
  for (const s of sessions) if (s.wordsTo > s.wordsFrom) sum += s.wordsTo - s.wordsFrom;
  return sum;
}

/** Minutes at the page: every session's length, added, rounded once. */
export function minutesAtPage(sessions: readonly Session[]): number {
  let ms = 0;
  for (const s of sessions) ms += Math.max(0, s.to - s.from);
  return Math.round(ms / 60_000);
}
