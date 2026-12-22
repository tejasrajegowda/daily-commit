import { CheckTag } from '../ui/CheckTag.tsx';
import { useEffect, useRef, useState } from 'react';
import { useApp, useSay, type JoinHow, type JoinKept, type JoinSession } from '../app/context.ts';

// "Join (tests)" on the first day (Ruling P10; plan Task 6.2): a new device joins a synced vault before the real
// screens exist. Compiled only into the tests app (FirstRun loads it only when Vite's __DC_TESTS__ is true; it carries
// the panel's mark, which the release check refuses). A join is kept only while the record is locked, so it runs
// from here, where there is no record yet: by approval (this device asks, the other shows the same code, both tap
// that they match, the other chooses words on or off), or with the passphrase from Drive alone. The device's own
// unlock (its code, or the phone's lock) is set up with what the join gave; then the lock screen opens it. Every
// answer is marked for the check (data-x) and shown as words for the tablet's screen reads: states, kinds and the
// code both screens show anyway, never anything of the record.

const STEP_MS = 2_000;

const KEPT_WORDS: Readonly<Record<string, string>> = {
  Joined: 'Joined. Open it with this device\'s own unlock.',
  NotEnrolled: 'This device\'s own unlock was not set up: nothing was kept.',
  NotExported: 'Nothing was replaced.',
  NotKept: 'The join was not kept.',
  NoDrive: 'There is no way to Google Drive here.',
  NotAuthorized: 'Google did not give access.',
  DriveFailed: 'Google Drive could not be reached; try again.',
  NotJoined: 'The join has not finished.',
  WrongSecret: 'That passphrase did not open the vault in Drive.',
  Refused: 'The vault in Drive could not be opened here.',
  Invalid: 'The vault in Drive could not be joined.',
};

type Said = { readonly words: string; readonly mark: string } | undefined;

const keptMark = (r: JoinKept | { readonly kind: string }): string => {
  const reason = 'reason' in r && typeof r.reason === 'string' && /^[a-z-]{1,24}$/.test(r.reason) ? `:${r.reason}` : '';
  return `join:${r.kind}${reason}`;
};

export function JoinTests({ onDone }: { readonly onDone: () => void }) {
  const { join } = useApp();
  const say = useSay();
  const [mode, setMode] = useState<'own-code' | 'phone-lock'>('own-code');
  const [session, setSession] = useState<JoinSession | undefined>(undefined);
  const [, redraw] = useState(0);
  const [said, setSaid] = useState<Said>(undefined);
  const [busy, setBusy] = useState(false);
  const code = useRef<HTMLInputElement>(null);
  const secret = useRef<HTMLInputElement>(null);
  const stepping = useRef(false);
  const how = useRef<JoinHow | undefined>(undefined);

  /** The device unlock to set up: the code field is read once, here, and emptied. */
  const takeHow = (): JoinHow | undefined => {
    if (mode === 'phone-lock') return { mode };
    const c = code.current?.value ?? '';
    if (code.current) code.current.value = '';
    if (!/^[0-9]{6,}$/.test(c)) {
      setSaid({ words: 'The code is six digits or more.', mark: 'join:code-too-short' });
      return undefined;
    }
    return { mode, code: c };
  };

  const kept = (r: JoinKept | { readonly kind: string }) => {
    setSaid({ words: KEPT_WORDS[r.kind] ?? `Not joined (${r.kind}).`, mark: keptMark(r) });
    if (r.kind === 'Joined') onDone();
  };

  // the join moves on every STEP_MS while the page is in front, and at once with "Check now"; once joined it is kept
  const move = useRef<(force: boolean) => Promise<void>>(async () => {});
  useEffect(() => {
    if (session === undefined) return undefined;
    const tick = async (force = false) => {
      if (stepping.current || (!force && document.visibilityState !== 'visible')) return;
      stepping.current = true;
      try {
        const st = await session.step();
        if (st.kind === 'joined') {
          setSession(undefined);
          kept(await session.keep());
        } else if (st.kind === 'refused' || st.kind === 'expired') {
          setSession(undefined);
          setSaid({ words: st.kind === 'expired' ? 'The request expired: ask again.' : `Refused (${st.reason}).`, mark: st.kind === 'expired' ? 'join:expired' : `join:refused:${st.reason}` });
        }
      } catch {
        // tried again at the next tick
      } finally {
        stepping.current = false;
        redraw(n => n + 1);
      }
    };
    move.current = tick;
    const t = setInterval(() => void tick(), STEP_MS);
    return () => clearInterval(t);
  }, [session]);

  if (join === undefined) return null;

  const ask = async () => {
    const h = takeHow();
    if (h === undefined || busy) return;
    how.current = h;
    setBusy(true);
    setSaid(undefined);
    try {
      const tags = await join.vaults();
      if (!Array.isArray(tags)) return kept(tags as JoinKept);
      const [tag] = tags as readonly string[];
      if (tag === undefined) return setSaid({ words: 'No synced vault is in this Google account\'s Drive.', mark: 'join:no-vault' });
      const s = await join.start(tag, h);
      if (!('step' in s)) return kept(s);
      setSession(s);
    } catch {
      setSaid({ words: 'That did not finish.', mark: 'join:failed' });
    } finally {
      setBusy(false);
    }
  };

  const byPassphrase = async () => {
    const h = takeHow();
    const text = secret.current?.value ?? '';
    if (secret.current) secret.current.value = '';
    if (h === undefined || busy || text === '') return;
    setBusy(true);
    setSaid({ words: 'Joining…', mark: 'join:working' });
    try {
      kept(await join.byPassphrase({ method: 'passphrase', text }, h));
    } catch {
      setSaid({ words: 'That did not finish.', mark: 'join:failed' });
    } finally {
      setBusy(false);
    }
  };

  const st = session?.state();
  const shown = session?.code();
  return (
    <section className="panel" data-marker="dc-sync-tests-panel" data-a="join-tests" style={{ marginTop: 28, textAlign: 'left' }}>
      <p className="eb">Join a synced vault (tests)</p>
      <div style={{ marginTop: 8 }}>
        <label className="sub"><input type="radio" name="join-mode" data-a="join-mode-code" checked={mode === 'own-code'} onChange={() => setMode('own-code')} /> Open this device with its own code</label>
        <label className="sub" style={{ display: 'block' }}><input type="radio" name="join-mode" data-a="join-mode-lock" checked={mode === 'phone-lock'} onChange={() => setMode('phone-lock')} /> {say("Open it with the phone's lock")}</label>
        {mode === 'own-code' && (
          <label className="sub" style={{ display: 'block', marginTop: 6 }}>
            <span style={{ display: 'block' }}>This device's own code</span>
            <input ref={code} type="password" inputMode="numeric" autoComplete="off" aria-label="This device's own code" data-a="join-code-input" />
          </label>
        )}
      </div>
      {session === undefined && (
        <div style={{ marginTop: 10 }}>
          <button type="button" className="btn btn--secondary wide" data-a="join-start" disabled={busy} onClick={() => void ask()}>Ask another device to approve</button>
          <label className="sub" style={{ display: 'block', marginTop: 10 }}>
            <span style={{ display: 'block' }}>Passphrase to join</span>
            <input ref={secret} type="password" autoComplete="off" aria-label="Passphrase to join" data-a="join-secret" />
          </label>
          <button type="button" className="btn btn--text wide" data-a="join-passphrase" disabled={busy} onClick={() => void byPassphrase()}>Join with the passphrase</button>
        </div>
      )}
      {session !== undefined && (
        <div style={{ marginTop: 10 }}>
          <CheckTag a="join-state" x={st?.kind} />
          <p className="sub" data-a="join-state" data-x={st?.kind}>{st?.kind === 'requested' ? 'Asked: open the other device and approve there.' : st?.kind === 'code' ? 'Compare this code with the other device.' : st?.kind === 'confirmed' ? 'Waiting for the other device\'s yes.' : `State: ${st?.kind ?? ''}`}</p>
          {shown !== undefined && <p className="t-l" data-a="join-code" data-x={shown}>Code: {shown}</p>}
          <CheckTag a="join-code" x={shown} />
          {st?.kind === 'code' && <button type="button" className="btn btn--primary wide" data-a="join-match" onClick={() => void session.confirm().then(() => redraw(n => n + 1))}>They match</button>}
          <button type="button" className="btn btn--text wide" data-a="join-step" onClick={() => void move.current(true)}>Check now</button>
          <CheckTag a="join-failure" x={session.failure()} />
          {session.failure() !== undefined && <p className="sub" data-a="join-failure" data-x={session.failure()}>Drive could not be reached ({session.failure()}); trying again.</p>}
        </div>
      )}
      {said !== undefined && <p className="sub" data-a="join-said" data-x={said.mark}>{said.words}</p>}
      <CheckTag a="join-said" x={said?.mark} />
    </section>
  );
}

export default JoinTests;
