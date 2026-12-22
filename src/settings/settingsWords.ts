import type { DeviceMode } from '../app/context.ts';
import type { CueRecord, Settings } from '../record/model.ts';

// Settings' words, kept apart from the screen so a test can read every line: nothing stale from the
// design rounds, and no exclamation marks or percentages.

export type Category = 'day' | 'display' | 'privacy' | 'data' | 'pause' | 'support' | 'about';

export const CATEGORIES: readonly (readonly [Category, string])[] = [
  ['day', 'Day and time'], ['display', 'Display'], ['privacy', 'Privacy'], ['data', 'Your data'], ['pause', 'Pause'],
  ['support', 'Support'], ['about', 'About'],
];

/** Today's own switch from morning to evening (today/'s EVENING_FROM; a test keeps them equal). */
export const MORNING_UNTIL = 840;

export const hm = (m: number): string => `${String(Math.floor(m / 60) % 24).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

export interface Line {
  readonly nm: string;
  readonly sub: string;
}

/** Day and time: the boundary, the morning, the warm hours. Read-only for now. */
export function dayLines(s: Settings): readonly Line[] {
  const late = (s.boundary + 1440 - 210) % 1440;          // a lights-out 3½ hours before the boundary still counts
  return [
    { nm: `A day ends at ${hm(s.boundary)}`, sub: `so a ${hm(late)} lights out belongs to the day you were awake for` },
    { nm: `Morning until ${hm(MORNING_UNTIL)}`, sub: 'then Today switches to the evening' },
    { nm: 'Warm colours from 19:00', sub: 'cool again at 05:00' },
  ];
}

/** The check-ins that are set, earliest first. */
export function checkinLines(cues: Iterable<CueRecord>): readonly Line[] {
  const first = (c: CueRecord) => ('at' in c.times ? c.times.at[0] : c.times.from) ?? 0;
  return [...cues]
    .filter(c => c.kind === 'checkin' && c.enabled)
    .sort((a, b) => first(a) - first(b))
    .map(c => ({ nm: `${first(c) < MORNING_UNTIL ? 'Morning' : 'Evening'} · ${hm(first(c))}`, sub: c.private ? 'shows only "Daily Commit"' : `"${c.text}"` }));
}

const DOW = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MON = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** When a copy was made, on the home clock: "today, 13:20" or "Sunday 20 September, 14:02". */
export function whenWords(ms: number, nowMs: number, tz: string): string {
  const of = (t: number) => Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: tz, year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(t).map(p => [p.type, p.value]));
  const p = of(ms);
  const n = of(nowMs);
  const time = `${p.hour}:${p.minute}`;
  if (p.year === n.year && p.month === n.month && p.day === n.day) return `today, ${time}`;
  const day = new Date(Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day)));
  return `${DOW[day.getUTCDay()]} ${day.getUTCDate()} ${MON[day.getUTCMonth()]}, ${time}`;
}

/** How a size reads: "2.4 MB", "640 KB". */
export function sizeWords(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export const SETTINGS_WORDS = {
  noCheckins: 'No check-ins are set. Nothing reminds you to log unless a habit has its own reminder.',
  cues: { nm: 'Reminders for habits', sub: 'set inside each habit, in Plan. This one switch turns every one of them off' },
  cuesNote: 'Two check-ins a day at most, and each one only invites you to log. Nothing is ever repeated if you ignore it. A reminder kept private shows only "Daily Commit", even on a locked phone.',
  contrast: { nm: 'Contrast', sub: 'Lifts or lowers every panel and line at once. Try 70 at night and 110 in the morning.' },
  dim: { nm: 'Dim at night', sub: 'after 19:00 the whole app runs a little dimmer. Black stays exactly black' },
  auto: (when: string | undefined) => ({ nm: 'Saved automatically', sub: `a locked copy is made each time the app locks after a change. ${when ? `Last one: ${when}` : 'None made yet'}` }),
  android: { nm: "Carried by Android's backup", sub: 'to your Google account, about once a day. A new phone needs your Google sign-in and your passphrase' },
  export: { nm: 'Export a copy', sub: 'to a place you choose' },
  exported: { Saved: 'Saved where you chose.', Cancelled: 'Nothing was saved.', NoSave: "This device can't save a file.", Failed: "The copy couldn't be made. Nothing was changed." },
  restore: { nm: 'Restore from a backup', sub: 'replaces everything on this phone, after asking' },
  // C21: a phone with no screen lock can't hold a key that needs one
  noLock: {
    phoneLock: { nm: "Your phone's lock", sub: "This phone has no screen lock, so this can't be chosen yet. Once the phone has a PIN, pattern or password, it can." },
    finger: { nm: 'Fingerprint opens it too', sub: 'needs a screen lock on the phone first' },
    note: 'For now your passphrase opens Daily Commit. A code of your own can open it day to day instead.',
  },
  // C11: `kept` is the phone's answer to the request for persistent storage; undefined where it wasn't asked
  space: (size: string | undefined, kept?: boolean) => ({
    nm: size ? `On this phone · ${size}` : 'On this phone',
    sub: kept === true ? "kept in the app's own storage. The phone agreed to keep it safe from clean-up when space runs low"
      : kept === false ? "kept in the app's own storage. The phone may clear it if space runs very low; the saved copies cover that, and nothing needs doing"
      : "kept in the app's own storage. Android may clear it only if the phone runs out of space, and the saved copies cover that",
  }),
  // piece B Ruling 11: a key bound to every use needs Android's prompt to make the copy and again to check it
  twice: 'Android asks twice: once to set it up, once to check it.',
  dataNote: 'Every copy is locked. Without your passphrase or the recovery code, none of them can be read, by anyone.',
  pause: { nm: 'Pause tracking', sub: 'hides every habit, keeps the diary, deletes nothing, sends nothing' },
  pauseNote: 'It lives here from day one and the app never suggests it.',
  changed: 'What changed',
  about: (version: string) => ({ nm: 'Daily Commit', sub: `a notebook, not a treatment · version ${version}` }),
  cant: [
    { nm: 'Copies made before a change', sub: 'still open with the passphrase that was in use when they were made' },
    { nm: 'When, not what', sub: 'the times things changed are readable, for example when a day was closed. What you wrote is not' },
    { nm: 'Erasing from memory', sub: "an app like this can't promise text is wiped from the phone's memory the instant it locks" },
  ] as readonly Line[],
  // D-83: the one connection the PC app makes with sync off, and it isn't the app's own
  engineCheck: { nm: 'A check by Windows at start', sub: "On Windows, the system's web engine may check the computer's own secure-DNS server once at start; it carries nothing from the app." },
  aboutNote: 'Said once, here.',
  opensOn: (wide: boolean) => `How Daily Commit opens on ${wide ? 'your phone' : 'this phone'}`,
  phoneLock: { nm: "Your phone's lock", sub: 'Fingerprint, or the PIN or pattern that unlocks your phone. Anyone who knows that PIN or pattern can open Daily Commit too.' },
  ownCode: { nm: 'A separate code, only for Daily Commit', sub: "Six digits or more, only for this app, and after 5 wrong tries only your passphrase opens it. It stops people. Against someone who can break into the phone's software it is weaker than your phone's lock; setting it up says how much." },
  finger: { nm: 'Fingerprint opens it too', sub: 'If anyone adds a new fingerprint to the phone, this switches itself off until you type your code.' },
  changeCode: { nm: 'Change the code', sub: 'six digits or more' },
  passAlways: "Your passphrase always works too. It's the only way in on a new phone, or after 5 wrong codes.",
  passOnly: 'Here only your passphrase opens Daily Commit. On the phone, its own lock or a code of your own can open it day to day.',
  locks: { nm: 'Locks the moment you leave', sub: "switching apps, or the screen going off. Picking a file or sharing from inside the app doesn't count" },
  locksPc: { nm: 'Locks when you step away', sub: "the window minimised or closed, Windows locked or asleep, or five minutes without the keyboard or mouse. Switching to another window doesn't count" },
  changePass: { nm: 'Change passphrase', sub: 'your record stays as it is; only the lock on it changes' },
  checkCode: { nm: 'Check your recovery code', sub: 'type it from the paper' },
  newCode: { nm: 'Make a new recovery code', sub: 'if the paper is lost, or someone has seen it' },
  supportRow: { nm: 'Support', sub: 'always here, in the same place' },
} as const;

/**
 * A way of opening the phone couldn't confirm. A first code, the phone's lock or the fingerprint
 * changes nothing else. A changed code the phone couldn't confirm keeps the old code (C-11). A
 * changed code whose new copy opened to some other key switched the old code off with it. Settings
 * is told which through its variant, `notverified-<path>`.
 */
export type NotVerifiedPath = 'new-code' | 'code-change' | 'phone-lock' | 'fingerprint';

const NOT_VERIFIED: Readonly<Record<NotVerifiedPath, { readonly title: string; readonly what: string; readonly again: string }>> = {
  'new-code': { title: "The code wasn't set", what: "The phone couldn't confirm the new code, so it wasn't kept. Nothing else was changed.", again: 'Set it up again whenever you like.' },
  'code-change': { title: "The code wasn't changed", what: "The phone couldn't confirm the new code, so it wasn't kept, and the old code is still the one in use.", again: 'Change it again whenever you like.' },
  'phone-lock': { title: "The phone's lock wasn't set up", what: "The phone couldn't confirm its lock, so nothing was changed.", again: 'You can try again whenever you like.' },
  'fingerprint': { title: 'Fingerprint is still off', what: "The phone couldn't confirm the fingerprint, so nothing was changed.", again: 'You can try again whenever you like.' },
};

/** A changed code whose new copy opened to some other key: the old code went too (C-11). */
const CODE_OFF = { title: 'The separate code is off', what: "The phone couldn't confirm the new code, so it wasn't kept, and the old code was switched off with it.", again: 'Set a code again whenever you like.' };

export const notVerifiedVariant = (path: NotVerifiedPath): string => `notverified-${path}`;

/** The path a Settings variant names, if it names one. */
export function notVerifiedPath(variant: string): NotVerifiedPath | undefined {
  return (Object.keys(NOT_VERIFIED) as NotVerifiedPath[]).find(p => variant === notVerifiedVariant(p));
}

/** What still opens it, from the device copies there are now; a fingerprint counts only beside the code, as on the lock screen. */
function stillOpens(modes: readonly DeviceMode[]): string {
  if (modes.includes('own-code')) return modes.includes('fingerprint') ? 'Your code, the fingerprint and your passphrase still open Daily Commit.' : 'Your code and your passphrase still open Daily Commit.';
  if (modes.includes('phone-lock')) return "Your phone's lock and your passphrase still open Daily Commit.";
  return 'For now only your passphrase opens Daily Commit.';
}

/** The note after a way of opening wasn't confirmed: what wasn't set, then what opens it now. */
export function notVerifiedWords(path: NotVerifiedPath, modes: readonly DeviceMode[]): { readonly title: string; readonly text: string } {
  const w = path === 'code-change' && !modes.includes('own-code') ? CODE_OFF : NOT_VERIFIED[path];
  const finger = path === 'code-change' && modes.includes('fingerprint') && !modes.includes('own-code') ? ' The fingerprint works only beside a code, so it is off too.' : '';
  return { title: w.title, text: `${w.what}${finger} ${stillOpens(modes)} ${w.again}` };
}

/** The setup for reminders on this phone (Task 0), and its line in Settings → Day and time. */
export const REMINDER_WORDS = {
  row: { nm: 'Reminders on this phone', sub: 'allowing them, keeping them arriving, and what a locked phone shows' },
  off: { nm: 'Notifications are off for Daily Commit', sub: "so no check-in or reminder arrives. Android's Settings → Apps → Daily Commit → Notifications turns them on. The app won't ask again" },
  step: (n: number, of: number) => `Step ${n} of ${of} · reminders on this phone`,
  ask: {
    title: 'Let Daily Commit send reminders',
    text: "Android asks once whether Daily Commit may send notifications. They are only the check-ins and reminders you set. They arrive without a sound, the app's icon never shows a dot, and nothing is repeated if you ignore it.",
    note: "If you say no, nothing else changes, and you can turn them on later in Android's settings.",
    notNow: 'Not now', go: 'Continue',
  },
  denied: {
    title: 'Notifications are off',
    text: "Daily Commit won't send check-ins or reminders on this phone. Everything else works as before.",
    note: "To turn them on later: Android's Settings → Apps → Daily Commit → Notifications. Daily Commit won't ask again.",
    done: 'Done',
  },
  samsung: {
    title: 'Keep reminders arriving',
    text: "Samsung phones put apps to sleep to save battery, and a sleeping app's reminders can arrive late or not at all. On the never-sleeping list they arrive on time. Daily Commit doesn't run in the background; Android wakes it only at a reminder's time.",
    steps: ["Open the phone's Settings.", 'Battery and device care → Battery.', 'Background usage limits → Never sleeping apps.', 'Tap +, choose Daily Commit, then Add.'],
    note: "Daily Commit locks while you're in Settings, as it always does when you leave. These steps stay here in Settings → Day and time.",
    leave: 'Leave it', next: 'Next',
  },
  lockscreen: {
    title: 'What a locked phone shows',
    text: 'Daily Commit asks Android to show only its name on a locked phone. The phone\'s own setting comes first, though, so a reminder\'s words, like "Walk", can still show there unless the phone hides notification content.',
    steps: ["Open the phone's Settings.", 'Lock screen → Notifications.', 'Turn on Hide content.'],
    note: "This hides every app's words on the locked phone, not only Daily Commit's. A reminder you keep private never shows its words anywhere, whatever this setting says.",
    done: 'Done',
  },
} as const;

/** Samsung's step only on a Samsung phone (from the maker's name). */
export const isSamsung = (manufacturer: string | undefined): boolean => manufacturer?.trim().toLowerCase() === 'samsung';

export const SUPPORT_WORDS = {
  intro: 'Always in this place. Never highlighted, never triggered by anything you log.',
  manas: 'Tele-MANAS · free · 24 hours · Government of India',
  elsewhere: 'findahelpline.com lists free lines by country.',
  trusted: 'Stored only on this phone. The app never contacts anyone.',
  notePlaceholder: "If you're reading this on a bad night…",
  noteMeta: "Written by you, for you. It's only ever shown here.",
} as const;
