import { useState, useSyncExternalStore } from 'react';
import { useApp, type AppSync, type SyncView } from '../app/context.ts';

// "Sync (tests)" (Ruling P10): a plain panel in Settings that drives sync on the emulator and the tablet's Tests user
// before the real screens exist (they wait for the design talk). It is compiled only into the tests app: Settings
// loads it only when Vite's __DC_TESTS__ is true, and the release check refuses a release bundle that carries its
// mark. It shows the calm status and the notes as words the design talk will replace, and turns sync on with the
// passphrase. Joining, approving, codes, words on or off and removing come with their flows (Task 5.4).

const OFF: SyncView = { status: 'off', notes: [] };
const noSync = { subscribe: () => () => {}, view: () => OFF };

const STATUS: Readonly<Record<SyncView['status'], string>> = {
  'in-step': 'In step',
  'catching-up': 'Will catch up',
  offline: 'Will catch up when online',
  'needs-account': 'Needs the Google account again',
  'quota-full': 'Google Drive is full',
  'update-app': 'Update the app to keep syncing',
  off: 'Off',
};

const RESULT: Readonly<Record<string, string>> = {
  On: 'Sync is on.',
  NotAuthorized: 'Google did not give access. Sync stays off.',
  NotOn: 'Could not reach Google Drive. Sync stays off; try again.',
  JoinInstead: 'This vault already syncs from another device: join it instead.',
  WrongSecret: 'That passphrase did not open the vault.',
  NoDrive: 'There is no way to Google Drive here.',
};

function noteWords(n: SyncView['notes'][number]): string {
  switch (n.kind) {
    case 'refused': return `Some changes from device ${n.device.slice(0, 8)} were not taken.`;
    case 'disputed': return `Device ${n.device.slice(0, 8)} has two approvals: join it again.`;
    case 'waiting-for-update': return 'Some changes wait for this app to be updated.';
    case 'refused-after-update': return 'The update did not take some of the changes that waited.';
    case 'passphrase-changed': return 'The passphrase was changed on another device: use the new one here too.';
    case 'removed-here': return 'This device was removed on another device. It no longer syncs.';
    case 'new-key-waits': return 'Another device made a new sync key. New changes wait until this device is confirmed again.';
  }
}

export function SyncTests() {
  const { sync } = useApp();
  const source: Pick<AppSync, 'subscribe' | 'view'> = sync ?? noSync;
  const view = useSyncExternalStore(source.subscribe, source.view);
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<string | undefined>(undefined);

  const turnOn = async () => {
    if (!sync || busy) return;
    setBusy(true);
    try {
      const r = await sync.turnOn({ method: 'passphrase', text: secret });
      setSaid(RESULT[r.kind] ?? 'Sync did not turn on.');
    } catch {
      setSaid('Sync did not turn on.');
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
              <label className="nm" htmlFor="sync-tests-secret">Passphrase</label>
              <input id="sync-tests-secret" type="password" autoComplete="off" data-a="sync-secret" value={secret} onChange={e => setSecret(e.target.value)} />
            </span>
            <button type="button" className="btn" data-a="sync-on" disabled={busy || secret === ''} onClick={() => void turnOn()}>Turn sync on</button>
          </div>
        )}
        {said !== undefined && <div className="li"><span className="sub" data-a="sync-said">{said}</span></div>}
      </div>
    </section>
  );
}

export default SyncTests;
