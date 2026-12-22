import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { NOTE_WORDS, useApp, useLockNote, useSay, type DeviceMode, type LockNote } from '../app/context.ts';
import { I } from '../ui/icons.tsx';
import { CodePad, MAX_DIGITS, MIN_DIGITS } from '../ui/CodePad.tsx';
import { fingerprintKey, lockLayout, NO_ANSWER_WORDS, NO_PASSPHRASE_WORDS, OPENING_WORDS, SLOW_MS } from './lockView.ts';

// The lock screen. What it offers comes only from the device copies that exist. The passphrase is
// read from its field once, when Open is pressed, and the field is emptied; it is never kept. An
// own code is kept in a ref, and only how many digits there are is drawn. A record that can't be
// opened gets a way to Restore beside its note, since a backup may still open it.

export interface LockScreenProps {
  readonly offered: readonly DeviceMode[];
  readonly busy: boolean;
  /** the person chose the passphrase; kept by the app, so a failed try's brief blank doesn't forget it */
  readonly passphraseOnly: boolean;
  setPassphraseOnly(on: boolean): void;
  readonly byCode: boolean;
  setByCode(on: boolean): void;
  /** Restore from a backup, offered only when the record can't be opened */
  onRestore(): void;
  /**
   * false where the passphrase can't open this record (R5-10: no copy of M here yet, or a device without the words):
   * only the device copies are offered, and with none a calm line says how to get back in
   */
  readonly passphrase?: boolean;
  /** the device didn't say which copies there are; `onAskAgain` asks it once more */
  readonly unanswered?: boolean;
  onAskAgain(): Promise<void>;
}

/** True once `busy` has lasted SLOW_MS; false again the moment it ends. */
function useSlow(busy: boolean): boolean {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!busy) { setSlow(false); return undefined; }
    const t = setTimeout(() => setSlow(true), SLOW_MS);
    return () => clearTimeout(t);
  }, [busy]);
  return busy && slow;
}

function Opening() {
  return (
    <div className="lock" data-a="opening">
      <div className="lk-mark">{I.brand()}</div>
      <p className="eb lk-eb" style={{ marginBottom: 32 }}>{OPENING_WORDS.title}</p>
      <div className="lk-wait" role="progressbar" aria-label="Opening" />
      <p className="lk-hint" style={{ marginTop: 24 }}>{OPENING_WORDS.hint}</p>
    </div>
  );
}

export function LockScreen(props: LockScreenProps) {
  const { offered, busy, passphraseOnly, setPassphraseOnly, byCode, setByCode, onRestore } = props;
  const passphrase = props.passphrase !== false;
  const { lock, device } = useApp();
  const say = useSay();
  const note = useLockNote();
  const slow = useSlow(busy);
  const layout = passphraseOnly && passphrase ? 'passphrase' : lockLayout(offered);
  if (slow) return <Opening />;

  if (layout === 'passphrase' && !passphrase) return props.unanswered === true ? <NoAnswerHere onAskAgain={props.onAskAgain} /> : <NoWayHere />;
  if (layout === 'passphrase') {
    const back = offered.length > 0 && passphraseOnly;
    return <PassphraseLock computer={!device.deviceModes} note={note} busy={busy} onRestore={onRestore} code={byCode} setCode={setByCode} back={back ? (offered.includes('own-code') ? 'Use your code' : say('Use fingerprint')) : undefined} onBack={() => setPassphraseOnly(false)} />;
  }
  if (layout === 'code') return <CodeLock bio={fingerprintKey(offered)} note={note} busy={busy} onRestore={onRestore} onPassphrase={passphrase ? () => setPassphraseOnly(true) : undefined} />;
  return (
    <div className="lock">
      <div className="lk-mark">{I.brand()}</div>
      <p className="eb lk-eb" style={note ? { marginBottom: 22 } : undefined}>Locked</p>
      {note && <NoteCard note={note} busy={busy} onRestore={onRestore} />}
      <button type="button" className="lk-finger" data-a="bio" aria-label={say('Unlock with fingerprint')} disabled={busy} onClick={() => void lock.unlock({ mode: 'phone-lock' })}>{I.finger()}</button>
      <p className="lk-hint">{say('Touch the sensor')}</p>
      {/* Windows Hello asks for the PIN in the same place as the finger, so the PC needs no second button */}
      {!device.onWindows && <button type="button" className="btn btn--text lk-alt" data-a="devcred" disabled={busy} onClick={() => void lock.unlock({ mode: 'phone-lock' })}>Use your phone's PIN or pattern</button>}
      {passphrase && <button type="button" className="btn btn--text" data-a="lockpass" style={{ fontSize: 13, color: 'var(--ink-4)' }} onClick={() => setPassphraseOnly(true)}>Use your passphrase</button>}
    </div>
  );
}

/** A device the passphrase can't open, with no copy of its own left (R5-10): it gets back in by joining again. */
function NoWayHere() {
  return (
    <div className="lock" data-a="no-way-here">
      <div className="lk-mark">{I.brand()}</div>
      <p className="eb lk-eb" style={{ marginBottom: 22 }}>{NO_PASSPHRASE_WORDS.title}</p>
      <p className="lk-hint">{NO_PASSPHRASE_WORDS.text}</p>
    </div>
  );
}

/** The same device while its own unlock doesn't answer: it is asked again by itself, and at once when pressed. */
function NoAnswerHere({ onAskAgain }: { onAskAgain(): Promise<void> }) {
  const words = useSay()(NO_ANSWER_WORDS);
  const [asking, setAsking] = useState(false);
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const ask = () => { setAsking(true); void onAskAgain().finally(() => { if (live.current) setAsking(false); }); };
  return (
    <div className="lock" data-a="no-answer-here">
      <div className="lk-mark">{I.brand()}</div>
      <p className="eb lk-eb" style={{ marginBottom: 22 }}>{words.title}</p>
      <p className="lk-hint">{words.text}</p>
      <button type="button" className="btn btn--text lk-alt" data-a="ask-again" disabled={asking} onClick={ask}>{asking ? words.asking : words.again}</button>
    </div>
  );
}

function NoteCard({ note, busy, onRestore }: { readonly note: LockNote; readonly busy: boolean; onRestore(): void }) {
  const words = useSay()(NOTE_WORDS[note]);
  return (
    <div className="panel note lk-note">
      {words.title && <p className="eb">{words.title}</p>}
      <p className="body" style={{ margin: words.title ? '8px 0 0' : 0 }}>{words.text}</p>
      {note === 'damaged' && <RestoreLink busy={busy} onRestore={onRestore} style={{ paddingLeft: 0, marginTop: 4 }} />}
    </div>
  );
}

function RestoreLink({ busy, onRestore, style }: { readonly busy: boolean; onRestore(): void; readonly style?: CSSProperties }) {
  return <button type="button" className="btn btn--text" data-a="lockrestore" style={style} disabled={busy} onClick={onRestore}>Restore from a backup</button>;
}

function PassphraseLock(p: { readonly computer: boolean; readonly note: LockNote | undefined; readonly busy: boolean; onRestore(): void; readonly code: boolean; setCode(on: boolean): void; readonly back?: string; onBack(): void }) {
  const { lock } = useApp();
  const say = useSay();
  const field = useRef<HTMLInputElement>(null);
  // the recovery code stands in for a forgotten passphrase: the first day's "the only way back"
  const { code, setCode } = p;
  const open = () => {
    const el = field.current;
    if (!el || p.busy) return;
    const text = el.value;
    el.value = '';
    if (text.trim()) void lock.unlock({ method: code ? 'recovery' : 'passphrase', text });
  };
  const switchTo = (next: boolean) => {
    if (field.current) field.current.value = '';
    setCode(next);
  };
  return (
    <div className="lock">
      <div className="lk-mark">{I.brand()}</div>
      <p className="eb lk-eb" style={p.note ? { marginBottom: 22 } : undefined}>Locked</p>
      {p.note && <NoteCard note={p.note} busy={p.busy} onRestore={p.onRestore} />}
      <form className="lk-pass" onSubmit={e => { e.preventDefault(); open(); }}>
        <input ref={field} className="pass" type="password" placeholder={code ? 'Recovery code' : 'Passphrase'} aria-label={code ? 'Recovery code' : 'Passphrase'}
          autoComplete="off" autoCapitalize={code ? 'characters' : 'off'} autoCorrect="off" spellCheck={false} disabled={p.busy} />
        <button type="submit" className="btn btn--primary wide" data-a="unlock" disabled={p.busy}>{p.busy ? 'Opening…' : 'Open'}</button>
      </form>
      <p className="lk-hint">{code ? "The code from the first day, as written on paper. Spaces don't matter." : p.computer ? 'This computer never remembers it, and the app locks again when you leave the tab.' : say('Your passphrase. Your phone never stores it.')}</p>
      <button type="button" className="btn btn--text lk-alt" data-a="usecode" disabled={p.busy} onClick={() => switchTo(!code)}>{code ? 'Use the passphrase instead' : 'Use the recovery code instead'}</button>
      {p.back && <button type="button" className="btn btn--text lk-alt" data-a="lockbio" onClick={p.onBack}>{p.back}</button>}
    </div>
  );
}

function CodeLock(p: { readonly bio: boolean; readonly note: LockNote | undefined; readonly busy: boolean; onRestore(): void; readonly onPassphrase: (() => void) | undefined }) {
  const { lock } = useApp();
  const say = useSay();
  const digits = useRef('');
  const [count, setCount] = useState(0);
  const [fading, setFading] = useState(false);

  const add = (d: string) => {
    if (digits.current.length >= MAX_DIGITS || p.busy) return;
    digits.current += d;
    setCount(digits.current.length);
  };
  const drop = () => {
    digits.current = digits.current.slice(0, -1);
    setCount(digits.current.length);
  };
  const ok = async () => {
    if (digits.current.length < MIN_DIGITS || p.busy) return;
    const code = digits.current;
    digits.current = '';
    setCount(0);
    const outcome = await lock.unlock({ mode: 'own-code', code });
    if (outcome.kind === 'WrongCode') {
      setFading(true);
      setTimeout(() => setFading(false), 400);
    }
  };
  // a laptop's keyboard types the code too
  const keys = useRef({ add, drop, ok });
  keys.current = { add, drop, ok };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (/^[0-9]$/.test(e.key)) keys.current.add(e.key);
      else if (e.key === 'Backspace') keys.current.drop();
      else if (e.key === 'Enter') void keys.current.ok();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const hint = p.note && p.note !== 'code-off' ? say(NOTE_WORDS[p.note].text) : undefined;
  return (
    <div className="lock">
      <div className="lk-mark">{I.brand()}</div>
      <p className="eb lk-eb" style={{ marginBottom: hint ? 18 : 34 }}>Locked</p>
      {hint && <p className="lk-hint" style={{ margin: p.note === 'damaged' ? 0 : '0 0 26px' }}>{hint}</p>}
      {p.note === 'damaged' && <RestoreLink busy={p.busy} onRestore={p.onRestore} style={{ margin: '4px 0 18px' }} />}
      <CodePad count={count} bio={p.bio} fading={fading} busy={p.busy} label="Open"
        onDigit={add} onDelete={drop} onOk={() => void ok()} onBio={() => void lock.unlock({ mode: 'fingerprint' })} />
      {p.onPassphrase && <button type="button" className="btn btn--text lk-alt" data-a="lockpass" onClick={p.onPassphrase}>Use your passphrase</button>}
    </div>
  );
}
