import { useEffect, useRef, useState } from 'react';
import { pickBackup, readBackupFile, restoreWith, useApp, useBackLayer, useSay, type FileRead, type RestoreMessage, type Secret, type StopMessage } from '../app/context.ts';
import { I } from '../ui/icons.tsx';
import type { FoundCopy } from './FirstRun.tsx';
import { madeAtWords, RESTORE_WORDS, STOP_WORDS } from './restoreWords.ts';

// Restore from a backup. The file and the secret are checked first; if this phone already holds a
// record, the person is asked before anything is replaced, and told when the file is from a
// different record. The secret waits for that answer in a ref, never in state, and goes when the
// screen does. A replace that fails after the keys were put away for its safety copy says why and
// leads to the lock screen: the question is never asked again, since a second try can't work. From
// the lock screen of a record that can't be opened, nothing is open to put away: a replace that
// fails leaves that record as it was, and can be tried again.

export interface RestoreProps {
  /** this phone already holds a record (restore was opened from Settings, or from the lock screen) */
  readonly replacing: boolean;
  /** the record on this phone can't be opened: restore was opened from the lock screen's note */
  readonly unopened?: boolean;
  /** a file already chosen: the copy Android put back */
  readonly preset?: FoundCopy;
  /** Back, Leave it, Open after Restored, or Open after a replace that stopped (the lock screen) */
  onClose(outcome: 'back' | 'restored'): void;
}

const tz = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

function Note({ title, text }: { readonly title: string; readonly text: string }) {
  return <div className="panel note" data-a="restore-note"><p className="eb">{title}</p><p className="body" style={{ margin: '8px 0 0' }}>{text}</p></div>;
}

function Back({ label, onClick, disabled = false }: { readonly label: string; onClick(): void; readonly disabled?: boolean }) {
  return (
    <button type="button" className="btn btn--text" data-a="back" style={{ paddingLeft: 0, gap: 4, alignSelf: 'flex-start' }} disabled={disabled} onClick={onClick}>
      {I.back({ width: 18, height: 18 })}{label}
    </button>
  );
}

export function Restore(props: RestoreProps) {
  const deps = useApp();
  const say = useSay();
  const [file, setFile] = useState<FoundCopy | undefined>(props.preset);
  const [method, setMethod] = useState<Secret['method']>('passphrase');
  const [message, setMessage] = useState<RestoreMessage | undefined>(undefined);
  const [step, setStep] = useState<'pick' | 'ask' | 'done' | 'stopped'>('pick');
  const [stopped, setStopped] = useState<StopMessage>('not-finished');
  const [other, setOther] = useState(false);
  const [busy, setBusy] = useState(false);
  const secret = useRef<Secret | undefined>(undefined);
  const field = useRef<HTMLInputElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  useEffect(() => () => { secret.current = undefined; }, []);

  const unopened = props.unopened === true;
  const backLabel = props.replacing && !unopened ? 'Settings' : 'Back';
  const close = (outcome: 'back' | 'restored') => {
    secret.current = undefined;
    props.onClose(outcome);
  };
  useBackLayer(true, () => { if (!busy) close(step === 'done' ? 'restored' : 'back'); }); // done matches Open; pick, ask and stopped stay back

  const attempt = async (s: Secret, replace: boolean) => {
    if (!file) return;
    setBusy(true);
    try {
      const result = await restoreWith(deps, file.bytes, s, replace, unopened, file.onDevice === true);
      if (result.kind === 'Ask') {
        secret.current = s;
        setOther(result.otherRecord);
        setStep('ask');
        return;
      }
      secret.current = undefined;                        // nothing else ever asks for it again
      if (result.kind === 'Restored') {
        setStep('done');
      } else if (result.kind === 'Stopped') {
        setStopped(result.message);
        setStep('stopped');
      } else if (result.kind === 'Locked') {
        // the keys were already gone and never come back on their own: only the lock screen opens it now
        close('back');
      } else {
        setMessage(result.message);
        setStep('pick');
      }
    } finally {
      setBusy(false);
    }
  };

  const onRestore = () => {
    const el = field.current;
    if (!el || !file || busy) return;
    const text = el.value;
    el.value = '';
    if (text.trim()) void attempt({ method, text }, false);
  };

  const takeFile = (read: FileRead) => {
    if (read.kind === 'File') {
      setFile({ bytes: read.bytes, madeAt: read.madeAt });
      setMessage(undefined);
    } else {
      setFile(undefined);
      setMessage(read.kind === 'Newer' ? 'newer' : read.kind === 'NotBackup' ? 'not-backup' : 'damaged');
    }
  };

  const choose = async () => {
    if (busy) return;
    const picked = await pickBackup(deps);
    if (picked === undefined) { picker.current?.click(); return; }          // a browser: the page's own file input
    if (picked.kind === 'Cancelled') return;
    if (picked.kind === 'TooLarge') { setFile(undefined); setMessage('not-backup'); return; }
    if (picked.kind === 'NotRead') { setFile(undefined); setMessage('not-finished'); return; }
    takeFile(picked);
  };

  const onFile = async (chosen: File | undefined) => {
    if (!chosen) return;
    takeFile(readBackupFile(new Uint8Array(await chosen.arrayBuffer())));
  };

  const made = file ? madeAtWords(file.madeAt, tz()) : '';

  if (step === 'done') {
    return (
      <div className="center-col first">
        <div className="fr-mark">{I.brand()}</div>
        <h1 className="t-l" style={{ marginTop: 6 }}>Restored</h1>
        <p className="body" style={{ margin: '12px 0 0' }}>Your record is back as it was on {made}. Open it with your passphrase.</p>
        {deps.device.deviceModes
          ? <p className="meta" style={{ margin: '12px 0 26px' }}>{say("After that, Settings → Privacy sets up your phone's lock or your own code again.")}{props.replacing ? say(' They were switched off, because they belonged to the record that was here before.') : ''}</p>
          : <div style={{ height: 26 }} />}
        <button type="button" className="btn btn--primary wide" data-a="open" onClick={() => close('restored')}>Open</button>
      </div>
    );
  }

  if (step === 'stopped') {
    const words = say(STOP_WORDS[stopped]);
    return (
      <div className="center-col first" data-a="restore-stopped">
        <div className="fr-mark">{I.brand()}</div>
        <h1 className="t-l" style={{ marginTop: 6 }}>{words.title}</h1>
        <p className="body" style={{ margin: '12px 0 26px' }}>{words.text}</p>
        <button type="button" className="btn btn--primary wide" data-a="open" onClick={() => close('back')}>Open</button>
      </div>
    );
  }

  if (step === 'ask') {
    return (
      <div className="center-col first">
        {/* nothing stops a replace once it runs, so leaving is closed until it ends, like "Leave it" */}
        <Back label={backLabel} disabled={busy} onClick={() => close('back')} />
        <h1 className="t-l" style={{ marginTop: 14 }}>{say('Replace everything on this phone?')}</h1>
        <p className="body" style={{ margin: '12px 0 0' }}>{say(unopened ? "The record on this phone can't be opened." : 'This phone already holds a record.')} Restoring replaces all of it with the backup made on {made}. There is no merging.</p>
        {other && <div style={{ marginTop: 14 }}><Note {...RESTORE_WORDS.other} /></div>}
        <p className="meta" style={{ margin: '16px 0 22px' }}>{say("A copy of what's here now is kept on this phone for 7 days, in case.")}</p>
        <div className="two">
          <button type="button" className="btn btn--secondary" data-a="leave" disabled={busy} onClick={() => close('back')}>Leave it</button>
          <button type="button" className="btn btn--secondary" data-a="replace" disabled={busy}
            onClick={() => { const s = secret.current; if (s) void attempt(s, true); }}>Replace everything</button>
        </div>
      </div>
    );
  }

  return (
    <div className="center-col first">
      <Back label={backLabel} onClick={() => close('back')} />
      <h1 className="t-l" style={{ marginTop: 14 }}>Restore from a backup</h1>
      <p className="body" style={{ margin: '12px 0 18px' }}>A backup file opens with the passphrase that was in use when it was made, or with your recovery code.</p>
      <div className="panel file-row">
        <p className="eb">Backup</p>
        <p className="body" style={{ margin: '6px 0 0' }}>{file ? `Made ${made}` : 'No file chosen yet'}</p>
        <button type="button" className="btn btn--text" data-a="choose" style={{ paddingLeft: 0, marginTop: 4 }} onClick={() => { void choose(); }}>{file ? 'Choose another file' : 'Choose a file'}</button>
        <input ref={picker} type="file" hidden onChange={e => { void onFile(e.currentTarget.files?.[0]); e.currentTarget.value = ''; }} />
      </div>
      <form onSubmit={e => { e.preventDefault(); onRestore(); }}>
        <input ref={field} key={method} className="pass" type="password" placeholder={method === 'passphrase' ? 'Passphrase' : 'Recovery code'}
          aria-label={method === 'passphrase' ? 'Passphrase' : 'Recovery code'} style={{ marginTop: 18 }}
          autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false} disabled={busy} />
      </form>
      {message && <div style={{ margin: '14px 0 0' }}><Note {...say(RESTORE_WORDS[message])} /></div>}
      <button type="button" className="btn btn--primary wide" data-a="restore-go" style={{ marginTop: 18 }} disabled={busy}
        onClick={file ? onRestore : () => { void choose(); }}>{busy ? 'Checking…' : 'Restore'}</button>
      <button type="button" className="btn btn--text wide" data-a="method" style={{ marginTop: 6 }}
        onClick={() => setMethod(method === 'passphrase' ? 'recovery' : 'passphrase')}>{method === 'passphrase' ? 'Use the recovery code instead' : 'Use the passphrase instead'}</button>
    </div>
  );
}
