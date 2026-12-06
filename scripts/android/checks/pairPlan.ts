// The two-device check's own logic (plan Task 6.2; the 6.2 prep piece): pure, so it is tested without a device.
// - The steps, in the plan's order, and the arguments: --dry (both sides on the test emulator, the second in an
//   Android user of its own, its Drive carried by the host between turns) or live (side A the emulator against the
//   tests Google account, side B the tablet's Tests user, the owner's hands on both).
// - What the check reads of a tests panel: every marked answer, by devtools on the emulator (data-a / data-x) and
//   from the screen's text on the tablet (its ⟦mark=value⟧ tags, ui/CheckTag.tsx), into one shape.
// - What it may press and type: the panels' own controls only; the screen side finds each button by its words.
// - How each step is judged, and the plain words the owner is told. Nothing here prints anything of the record:
//   marks are states, kinds, counts, digests and the join code both screens show anyway.

export const PAIR_STEPS = [
  'brief', 'A ready', 'B joins (words on)', 'same record', 'Step 2 by hand', 'remove B', 'B joins again (words off)',
  'a forced delete is refused', 'passphrase join from Drive alone', 'release',
] as const;

export type PairStep = typeof PAIR_STEPS[number];

/** How long a live run waits for the owner at Google's screen or at the hand edits, unless --owner-wait says. */
export const OWNER_WAIT_S = 600;

export interface PairArgs {
  readonly dry: boolean;
  /** live only: the tablet's serial (its Tests user is side B) */
  readonly serial: string | undefined;
  /** the step to start from (an earlier run stopped before it) */
  readonly from: PairStep;
  /**
   * live only: the check presses both panels itself (B's through the tablet lane, inside the Tests user; A's through
   * devtools) and compares the two codes; the owner is left Google's screens on the tablet and Step 2's hand edits.
   */
  readonly standIn: boolean;
  /** live: how long the owner is waited for at one of his steps before the run stops for him (exit 3) */
  readonly ownerWaitS: number;
}

export function pairArgs(rest: readonly string[]): PairArgs | undefined {
  let dry = false;
  let serial: string | undefined;
  let from: PairStep = 'brief';
  let standIn = false;
  let ownerWaitS = OWNER_WAIT_S;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--dry') dry = true;
    else if (a === '--stand-in') standIn = true;
    else if (a === '--owner-wait') {
      const s = rest[++i] ?? '';
      if (!/^\d{1,4}$/.test(s) || Number(s) < 1 || Number(s) > 3600) return undefined;
      ownerWaitS = Number(s);
    } else if (a === '--tablet') {
      const s = rest[++i];
      if (s === undefined || s.startsWith('-') || s.startsWith('emulator-') || !/^[\w.:-]{4,64}$/.test(s)) return undefined;
      serial = s;
    } else if (a === '--from') {
      const s = rest[++i];
      if (!(PAIR_STEPS as readonly string[]).includes(s ?? '')) return undefined;
      from = s as PairStep;
    } else return undefined;
  }
  if (dry === (serial !== undefined)) return undefined;
  if (dry && standIn) return undefined;                // the dry run has its own stand-in
  return { dry, serial, from, standIn, ownerWaitS };
}

/** Google's own screens (the account chooser, a consent screen) come from this package. */
export const GOOGLE_PKG = 'com.google.android.gms';

/**
 * A whole-screen read of the tablet's Tests user, split: the tests app's own nodes go on to be read; every other
 * app's are dropped unread, and of them only whether Google's screen is up is kept (its account names never leave).
 */
export function screenSplit<N extends { readonly pkg?: string | undefined }>(nodes: readonly N[], own: string): { readonly own: N[]; readonly google: boolean } {
  return { own: nodes.filter(n => n.pkg === own), google: nodes.some(n => n.pkg === GOOGLE_PKG) };
}

/** The tablet's screen state line (shellAllow TESTS_WAKEFULNESS) reads as asleep: dozing or asleep. No answer is not asleep. */
export function screenAsleep(line: string): boolean {
  return /mWakefulness=(Asleep|Dozing)/.test(line);
}

/** What the owner is told when Google's screen is up on the tablet (a live stand-in run waits for him there). */
export const GOOGLE_ACCOUNT_WORDS: readonly string[] = [
  'On the tablet, in its Tests user, Google\'s "Choose an account" screen is up: tap the test Google account.',
  'If Google then asks to allow Daily Commit (tests) its own Drive folder, Allow is yours to tap. The check does the rest.',
];

/** The run's last line; when it stopped for the owner, the command that carries on from that step (no serial). */
export function pairEndLine(o: { readonly failed: boolean; readonly ownerAt: PairStep | undefined; readonly wall: string }): string {
  if (o.ownerAt !== undefined) {
    return `two-device pass: OWNER NEEDED at "${o.ownerAt}" (${o.wall} min); with the owner at hand, run again: DC_TESTS_BUILD=1 node scripts/android/checks/run.ts pair --tablet <tablet serial> --stand-in --from "${o.ownerAt}"`;
  }
  return o.failed ? `two-device pass: FAIL (${o.wall} min)` : `two-device pass: every step PASS (${o.wall} min)`;
}

/** A panel's answers by mark, each mark's values in the order shown (notes and device rows repeat). */
export type Marks = ReadonlyMap<string, readonly string[]>;

const add = (m: Map<string, string[]>, a: string, x: string) => { m.set(a, [...(m.get(a) ?? []), x]); };

/** The page's marks as pageMarks() answers them ([mark, value] pairs), or undefined for anything else. */
export function marksFromPage(v: unknown): Marks | undefined {
  if (!Array.isArray(v)) return undefined;
  const m = new Map<string, string[]>();
  for (const pair of v) {
    if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || typeof pair[1] !== 'string') return undefined;
    add(m, pair[0], pair[1]);
  }
  return m;
}

const TAG = /⟦([a-z][a-z-]{0,31})=([^⟦⟧]{0,64})⟧/g;

/** The marks shown on screen as ⟦mark=value⟧ (the tablet's tests panel), from the screen's text nodes. */
export function marksFromScreen(texts: readonly string[]): Marks {
  const m = new Map<string, string[]>();
  for (const t of texts) for (const [, a, x] of t.matchAll(TAG)) add(m, a!, x!);
  return m;
}

export const markOf = (m: Marks | undefined, a: string): string | undefined => m?.get(a)?.[0];

/** Reads every marked answer of the page: [mark, value] for each element with data-a and data-x. */
export function pageMarks(): string {
  return `Array.from(document.querySelectorAll('[data-a][data-x]')).map(e => [e.getAttribute('data-a') || '', e.getAttribute('data-x') || ''])`;
}

/** The panels' buttons, by mark, with the words the screen side finds them by. */
export const PRESS_TEXT: Readonly<Record<string, string>> = {
  'sync-on': 'Turn sync on',
  'join-mode-code': 'Open this device with its own code',
  'join-mode-lock': 'Open it with the phone\'s lock',
  'join-start': 'Ask another device to approve',
  'join-match': 'They match',
  'join-step': 'Check now',
  'join-passphrase': 'Join with the passphrase',
  'approve-start': 'Look for a device asking to join',
  'approve-sure': 'Is it really lost?',
  'approve-on': 'They match: approve, words on',
  'approve-off': 'They match: approve, words off',
  'approve-refuse': 'They don\'t match',
  'devices-show': 'Show devices',
  'device-remove': 'Remove',
  'remove-confirm': 'Remove it',
  'remove-keep': 'Keep it',
  'confirm-own-code': 'Confirm with the code',
  'confirm-phone-lock': 'Confirm with the phone\'s lock',
  digest: 'Show the record digest',
  'force-delete': 'Force a delete line (test)',
  'sweep-test-clock': 'Sweep the trash as in 7 days (test)',
};

/** The panels' fields, by mark, with the label the screen side finds each by. */
export const FIELD_LABEL: Readonly<Record<string, string>> = {
  'sync-secret': 'Passphrase to turn sync on',
  'join-code-input': 'This device\'s own code',
  'join-secret': 'Passphrase to join',
  'approve-secret': 'Passphrase to approve',
  'confirm-code': 'This device\'s own code',
};

/**
 * The field a label names on a screen read: Android's screen reader shows a web field with no words of its own, so it
 * is the first editable node after the node showing its label, in the screen's order. Undefined when there is none.
 */
export function fieldAfter<N extends { readonly text: string; readonly desc: string; readonly cls: string }>(nodes: readonly N[], label: string): N | undefined {
  const at = nodes.findIndex(n => n.text.trim().toLowerCase() === label.toLowerCase() || n.desc.trim().toLowerCase() === label.toLowerCase());
  if (at < 0) return undefined;
  return nodes.slice(at + 1).find(n => n.cls.endsWith('EditText'));
}

const JOIN_PANEL = 'Join a synced vault (tests)';

/**
 * Where a join stands from what B shows: the panel's answer once it has one; 'join:Joined' once the lock screen took
 * the first screen's place (a kept join moves the app on to its lock screen, and the panel with its answer is gone);
 * undefined while it is still working.
 */
export function joinEnded(said: string | undefined, lockShown: boolean): string | undefined {
  if (lockShown) return 'join:Joined';
  return said !== undefined && said.startsWith('join:') && said !== 'join:working' ? said : undefined;
}

/** The lock screen on a screen read: its "Locked" heading (shown in capitals), and no join panel beside it. */
export function lockScreenShown(texts: readonly string[]): boolean {
  return texts.some(t => /^locked$/i.test(t.trim())) && !texts.some(t => t.includes(JOIN_PANEL));
}

/** The same on the page, answered as a boolean only (never the page's text). */
export function pageLockShown(): string {
  return `(() => { const t = (document.body && document.body.innerText) || ''; return /(^|\\n)\\s*locked\\s*(\\n|$)/i.test(t) && !t.includes(${JSON.stringify(JOIN_PANEL)}); })()`;
}

/** Presses a panel control by its mark (the nth when several share it): 'clicked', 'disabled' or 'absent'. */
export function pagePress(mark: string, nth = 0): string {
  if (!Object.hasOwn(PRESS_TEXT, mark)) throw new Error('not a panel control');
  return `(() => {
  const e = document.querySelectorAll('[data-a="${mark}"]')[${Math.max(0, Math.floor(nth))}];
  if (e === undefined) return 'absent';
  if (e.disabled) return 'disabled';
  e.click();
  return 'clicked';
})()`;
}

/** Types into a panel field the way React hears typing: 'typed' or 'absent'. */
export function pageType(mark: string, text: string): string {
  if (!Object.hasOwn(FIELD_LABEL, mark)) throw new Error('not a panel field');
  if (text === '') throw new Error('nothing to type');
  return `(() => {
  const field = document.querySelector('[data-a="${mark}"]');
  if (field === null) return 'absent';
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  set.call(field, ${JSON.stringify(text)});
  field.dispatchEvent(new Event('input', { bubbles: true }));
  return 'typed';
})()`;
}

/** The dry Drive's folder as DriveSync's dryFolder answers it, or undefined. */
export function folderOf(v: unknown): string | undefined {
  const f = (typeof v === 'object' && v !== null ? v as { folder?: unknown } : {}).folder;
  return typeof f === 'string' ? f : undefined;
}

/** The dry relay through the page: the folder read, or (with `load`) replaced first. */
export function pageFolder(load?: string): string {
  return `Capacitor.nativePromise('DriveSync', 'dryFolder', ${load === undefined ? '{}' : `{ load: ${JSON.stringify(load)} }`}).then(r => r, e => 'refused ' + ((e && e.code) || ''))`;
}

/** The tests app's pid in one Android user, from `ps -A -o PID,USER,NAME` (user N runs as uN_aXXX). */
export function pidOfUser(ps: string, user: number, id: string): string | undefined {
  for (const line of ps.split(/\r?\n/)) {
    const [pid, owner, name] = line.trim().split(/\s+/);
    if (name === id && pid !== undefined && /^\d+$/.test(pid) && owner?.startsWith(`u${user}_`)) return pid;
  }
  return undefined;
}

// ---- verdicts ----

export function codesProblem(a: string | undefined, b: string | undefined): string | undefined {
  if (a === undefined || b === undefined) return `no code on ${a === undefined ? 'A' : 'B'}`;
  return a === b ? undefined : 'the codes on the two devices differ';
}

/**
 * The same record on both: a digest is `<whole>|<record-key part>` (settings/syncTestsActions.ts modelDigests). Two
 * full devices hold the same whole record; a device without the words holds exactly A's record-key part.
 */
export function digestProblem(a: string | undefined, b: string | undefined, bWordsOff: boolean): string | undefined {
  if (a === undefined || b === undefined) return `no digest from ${a === undefined ? 'A' : 'B'}`;
  const [aWhole, aKey] = a.split('|');
  const [bWhole, bKey] = b.split('|');
  if (bWordsOff) return bWhole === aKey && bKey === aKey ? undefined : 'B does not hold the record-key part of A\'s record';
  return aWhole === bWhole ? undefined : 'A and B are not the same record';
}

export function refusedOnceProblem(notes: readonly string[]): string | undefined {
  const n = notes.filter(k => k === 'refused').length;
  if (n === 0) return 'the refused change was not reported';
  return n > 1 ? 'the refused change was reported more than once' : undefined;
}

export function wordsOffProblems(marks: Marks, passphraseOffered: boolean): string[] {
  const problems: string[] = [];
  if (markOf(marks, 'sync-kind') !== 'words-off') problems.push('B says it holds the words');
  if (passphraseOffered) problems.push('B\'s lock screen offers the passphrase');
  return problems;
}

// ---- what the owner is told ----

/** The plain words for the owner at a step (live; the dry run's stand-in does his part). */
export function ownerWords(step: PairStep): readonly string[] {
  switch (step) {
    case 'brief': return [
      'This is the two-device pass: the emulator (A) and the tablet\'s Tests user (B).',
      'Only invented data is used. Only the tablet\'s Tests user and the test Google account are touched.',
      'Twice you will compare two codes, one on each device, and tap "They match" on both when they are the same.',
    ];
    case 'B joins (words on)': return [
      'On the tablet (Tests user), on the first screen: choose "Open this device with its own code", type a code of six digits or more, and tap "Ask another device to approve".',
      'On A, the check opens the approval. When both show a code, compare them.',
      'If they are the same: tap "They match" on the tablet, and "They match: approve, words on" on A (type the passphrase the check names).',
    ];
    case 'Step 2 by hand': return [
      'With both offline, edit the same day\'s intent on each; then both online: the newer shows and the other is kept beside it.',
      'Offline, take a rest day on each, and make a plan; online: two rest days are counted.',
      'Mark a habit done on one and "not today" in advance on the other: done wins.',
      'Reorder the habits on both: both end in the same order. The check compares the two devices\' digests after each.',
    ];
    case 'B joins again (words off)': return [
      'The tablet was removed. The check clears the tests app\'s data on the tablet; then on its first screen join again as before.',
      'This time, on A, tap "They match: approve, words off". The tablet must then show no words and offer no passphrase.',
    ];
    case 'passphrase join from Drive alone': return [
      'A is switched off. The check clears the tests app\'s data on the tablet.',
      'On the tablet\'s first screen: choose its own code, type the test passphrase in "Passphrase to join", tap "Join with the passphrase".',
    ];
    default: return [];
  }
}
