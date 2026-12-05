import { useState, useSyncExternalStore } from 'react';
import { noteWords, STATUS_WORDS, useApp, type AppSync, type SyncView } from '../app/context.ts';
import { countDriveFiles, deleteDriveFiles } from './syncTestsActions.ts';

// "Sync (tests)" (Ruling P10): a plain panel in Settings that drives sync on the emulator and the tablet's Tests user
// before the real screens exist (they wait for the design talk). It is compiled only into the tests app: Settings
// loads it only when Vite's __DC_TESTS__ is true, and the release check refuses a release bundle that carries its
// mark. It shows the calm status and the notes as words the design talk will replace, and turns sync on with the
// passphrase. Task 6.1's emulator check drives it: "Count my Drive files" and "Delete my Drive files" (counts only), each
// answer also marked for the check (data-x). Joining, approving, codes, words on or off and removing come with the
// two-device pass (Task 6.2), which drives them.

const OFF: SyncView = { status: 'off', notes: [] };
const noSync = { subscribe: () => () => {}, view: () => OFF };

const STATUS = STATUS_WORDS;

const RESULT: Readonly<Record<string, string>> = {
  On: 'Sync is on.',
  NotAuthorized: 'Google did not give access. Sync stays off.',
  NotOn: 'Could not reach Google Drive. Sync stays off; try again.',
  JoinInstead: 'This vault already syncs from another device: join it instead.',
  WrongSecret: 'That passphrase did not open the vault.',
  NoDrive: 'There is no way to Google Drive here.',
};


export function SyncTests() {
  const { sync } = useApp();
  const source: Pick<AppSync, 'subscribe' | 'view'> = sync ?? noSync;
  const view = useSyncExternalStore(source.subscribe, source.view);
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<{ readonly words: string; readonly mark: string } | undefined>(undefined);
  const [files, setFiles] = useState<string | undefined>(undefined);

  /** A Drive action's answer: a count, or why there is none (sync off or locked, or a calm Drive failure). */
  const drive = async (act: 'count' | 'delete') => {
    if (!sync || busy) return;
    setBusy(true);
    // each action clears its last answer first, so whoever reads the panel never takes an old one for the new
    if (act === 'count') setFiles(undefined);
    else setSaid(undefined);
    try {
      const n = act === 'count' ? await countDriveFiles(sync) : await deleteDriveFiles(sync);
      if (act === 'count') setFiles(String(n));
      else setSaid({ words: typeof n === 'number' ? `Deleted ${n} file(s) from Drive.` : `Nothing deleted (${n}).`, mark: `deleted:${n}` });
    } catch {
      setSaid({ words: 'That did not finish.', mark: 'failed' });
    } finally {
      setBusy(false);
    }
  };

  const turnOn = async () => {
    if (!sync || busy) return;
    setBusy(true);
    setSaid(undefined);
    try {
      const r = await sync.turnOn({ method: 'passphrase', text: secret });
      setSaid({ words: RESULT[r.kind] ?? 'Sync did not turn on.', mark: `on:${r.kind}` });
    } catch {
      setSaid({ words: 'Sync did not turn on.', mark: 'on:failed' });
    } finally {
      setSecret('');
      setBusy(false);
    }
  };

  return (
    <section className="set-grp" data-marker="dc-sync-tests-panel" data-a="sync-tests">
      <span className="eb">Sync (tests)</span>
      <div className="list">
        <div className="li"><span><span className="nm">Status</span><span className="sub" data-a="sync-status" data-x={view.status}>{STATUS[view.status]}</span></span></div>
        {view.notes.map((n, i) => <div key={i} className="li"><span className="sub" data-a="sync-note" data-x={n.kind}>{noteWords(n)}</span></div>)}
        {view.status === 'off' && (
          <div className="li">
            <span>
              <label className="nm" htmlFor="sync-tests-secret">Passphrase to turn sync on</label>
              <input id="sync-tests-secret" type="password" autoComplete="off" data-a="sync-secret" value={secret} onChange={e => setSecret(e.target.value)} />
            </span>
            <button type="button" className="btn" data-a="sync-on" disabled={busy || secret === ''} onClick={() => void turnOn()}>Turn sync on</button>
          </div>
        )}
        {view.status !== 'off' && (
          <div className="li">
            <button type="button" className="btn" data-a="sync-count" disabled={busy} onClick={() => void drive('count')}>Count my Drive files</button>
            <button type="button" className="btn" data-a="sync-wipe-drive" disabled={busy} onClick={() => void drive('delete')}>Delete my Drive files</button>
          </div>
        )}
        {files !== undefined && <div className="li"><span className="sub" data-a="sync-files" data-x={files}>Files in Drive: {files}</span></div>}
        {said !== undefined && <div className="li"><span className="sub" data-a="sync-said" data-x={said.mark}>{said.words}</span></div>}
        <span hidden data-a="sync-busy" data-x={busy ? 'yes' : 'no'} />
      </div>
    </section>
  );
}

export default SyncTests;
