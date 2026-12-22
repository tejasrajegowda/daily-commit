// The screens' words are written for the phone. Inside the Windows app the same screens say what is true there: Windows
// Hello in place of the phone's lock, the PC's disk, Windows' own clipboard. Each sentence that differs is here, whole,
// beside what the PC says; where only the device's name differs, "this phone" becomes "this PC" by itself. A test reads
// every screen, so a new sentence about the phone can't reach the PC unnoticed (tests/app/pcWords.test.ts).

const SENTENCES: readonly (readonly [string, string])[] = [
  // the lock screen
  ["The phone's lock didn't answer, so Daily Commit didn't open.", "Windows Hello didn't answer, so Daily Commit didn't open."],
  ['Unlock with fingerprint', 'Unlock with Windows Hello'],
  ['Touch the sensor', 'Press it, then use your PIN, fingerprint or face'],
  ['Use fingerprint', 'Use Windows Hello'],
  ['Your passphrase. Your phone never stores it.', 'Your passphrase. This PC never stores it.'],
  ["Open it with the phone's lock", 'Open it with Windows Hello'],
  ["Confirm with the phone's lock", 'Confirm with Windows Hello'],
  // a start that failed, or a record that is newer than the app
  ["Uninstalling isn't needed, and would remove the record from this phone.", "Uninstalling isn't needed, and could remove the record from this PC."],
  // the first day
  ['Your record came back with this phone', 'A copy of your record is still here'],
  ['Android restored a locked copy made on', 'This PC kept a locked copy made on'],
  ['Write it on paper and keep it away from this phone and your laptop.', 'Write it on paper and keep it away from this PC and your phone.'],
  ["Day to day, Daily Commit opens with your phone's own lock. You can give it a separate code of its own any time, in Settings → Privacy.",
    "Day to day, Daily Commit opens with Windows Hello, if this PC has it set up: your PIN, fingerprint or face. Without it, your passphrase opens it."],
  ['When you finish, Android asks twice: once to set it up, once to check it.', 'When you finish, Windows asks twice: once to set it up, once to check it.'],
  // restore
  ["After that, Settings → Privacy sets up your phone's lock or your own code again.", 'After that, Settings → Privacy sets up Windows Hello again.'],
  ['They were switched off, because they belonged to the record that was here before.', 'It was switched off, because it belonged to the record that was here before.'],
  ['The phone is full', "This PC's disk is full"],
  ['Android closed Daily Commit while', 'Daily Commit closed while'],
  // Plan: a reminder comes on the phone, wherever it was asked for
  ['Without it, the words appear in the notification, and Android keeps them in its notification history.',
    'Without it, the words appear in the notification on your phone, and the phone keeps them in its notification history.'],
  // Settings
  ['How Daily Commit opens on your phone', 'How Daily Commit opens on this PC'],
  ["Your phone's lock and your passphrase still open Daily Commit.", 'Windows Hello and your passphrase still open Daily Commit.'],
  ["The phone's lock wasn't set up", "Windows Hello wasn't set up"],
  ["The phone couldn't confirm its lock, so nothing was changed.", "Windows couldn't confirm it, so nothing was changed."],
  ["This phone has no screen lock, so this can't be chosen yet. Once the phone has a PIN, pattern or password, it can.",
    "Windows Hello isn't set up on this PC, so this can't be chosen yet. Windows' Settings → Accounts → Sign-in options sets it up."],
  ['For now your passphrase opens Daily Commit. A code of your own can open it day to day instead.', 'For now your passphrase opens Daily Commit.'],
  ['Fingerprint, or the PIN or pattern that unlocks your phone. Anyone who knows that PIN or pattern can open Daily Commit too.',
    'Your PIN, fingerprint or face, as you sign in to Windows. Anyone who knows that PIN can open Daily Commit too.'],
  ["Your phone's lock", 'Windows Hello'],
  ["Switching to your phone's lock needs it once.", 'Setting up Windows Hello needs it once.'],
  ['Android asks twice: once to set it up, once to check it.', 'Windows asks twice: once to set it up, once to check it.'],
  ["It's the only way in on a new phone, or after 5 wrong codes.", "It's the only way in on a new device, or when Windows Hello doesn't open it."],
  ['The phone agreed to keep it safe from clean-up when space runs low', 'Windows\' web engine agreed to keep it safe from clean-up when space runs low'],
  ['The phone may clear it if space runs very low; the saved copies cover that, and nothing needs doing',
    "Windows' web engine may clear it if the disk is nearly full; the saved copies cover that, and nothing needs doing"],
  ['Android may clear it only if the phone runs out of space, and the saved copies cover that',
    "Windows' web engine may clear it only if the disk is nearly full, and the saved copies cover that"],
  ["an app like this can't promise text is wiped from the phone's memory the instant it locks", "an app like this can't promise text is wiped from the PC's memory the instant it locks"],
  ['The first version on this phone.', 'The first version, on the phone.'],
];

/** A sentence, or several together, as the PC says them. */
export function onPc(text: string): string {
  let said = text;
  for (const [phone, pc] of SENTENCES) said = said.replaceAll(phone, pc);
  return said.replaceAll('this phone', 'this PC').replaceAll('This phone', 'This PC');
}

const known = new WeakMap<object, unknown>();

/** Words as this device says them: a sentence, a list, an object of them, or a function that makes them. */
export function said<T>(words: T, onWindows: boolean | undefined): T {
  if (!onWindows) return words;
  if (typeof words === 'string') return onPc(words) as T;
  if (typeof words === 'function') return ((...args: unknown[]) => said((words as unknown as (...a: unknown[]) => unknown)(...args), true)) as T;
  if (typeof words !== 'object' || words === null) return words;
  const before = known.get(words);
  if (before !== undefined) return before as T;
  const next = Array.isArray(words) ? words.map(w => said(w, true)) : Object.fromEntries(Object.entries(words).map(([k, w]) => [k, said(w, true)]));
  known.set(words, next);
  return next as T;
}

/** The sentences written for the phone, for the test that each one is still on a screen. */
export const phoneSentences = (): readonly string[] => SENTENCES.map(([phone]) => phone);
