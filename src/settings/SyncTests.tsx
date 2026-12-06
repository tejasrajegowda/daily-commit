import { CheckTag } from '../ui/CheckTag.tsx';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  CONFIRM_KEY_WORDS, LOST_DEVICE_STEPS, noteWords, passphraseDoor, removeResultWords, removeWords, STATUS_WORDS, SURE_LOST_WORDS, useApp,
  type ApprovalHandle, type AppSync, type DeviceListed, type SyncView,
} from '../app/context.ts';
import { countDriveFiles, deleteDriveFiles, forceDeleteLine, modelDigests, sweepWithTestClock } from './syncTestsActions.ts';

// "Sync (tests)" (Ruling P10): a plain panel in Settings that drives sync on the emulator and the tablet's Tests user
// before the real screens exist (they wait for the design talk). It is compiled only into the tests app: Settings
// loads it only when Vite's __DC_TESTS__ is true, and the release check refuses a release bundle that carries its
// mark. It shows the calm status and the notes as words the design talk will replace, and turns sync on with the
// passphrase. Task 6.1's emulator check drives "Count my Drive files" and "Delete my Drive files" (counts only). The
// two-device pass (Task 6.2) drives the rest: approving a join (the code, words on or off, "it is really lost" for a
// recent re-join), the devices list and removing one with the D-53 words, the lost-device steps, a device without the
// words confirming a new sync key, and the test actions (a record digest, a forced delete line, a test-clock sweep).
// Every answer is also marked for the check (data-x) and shown as words for the tablet's screen reads; nothing of the
// record is shown, only counts, digests, kinds and the join code both screens show anyway.

const OFF: SyncView = { status: 'off', notes: [] };
const noSync = { subscribe: () => () => {}, view: () => OFF };

const RESULT: Readonly<Record<string, string>> = {
  On: 'Sync is on.',
  NotAuthorized: 'Google did not give access. Sync stays off.',
  NotOn: 'Could not reach Google Drive. Sync stays off; try again.',
  JoinInstead: 'This vault already syncs from another device: join it instead.',
  WrongSecret: 'That passphrase did not open the vault.',
  NoDrive: 'There is no way to Google Drive here.',
};

/** How often a join on screen is moved on while the page is in front. */
const STEP_MS = 2_000;

type Said = { readonly words: string; readonly mark: string } | undefined;

function Said({ a, said }: { readonly a: string; readonly said: Said }) {
  return said === undefined ? null : <div className="li"><span><span className="sub" data-a={a} data-x={said.mark}>{said.words}</span><CheckTag a={a} x={said.mark} /></span></div>;
}

export function SyncTests() {
  const { sync, core } = useApp();
  const source: Pick<AppSync, 'subscribe' | 'view'> = sync ?? noSync;
  const view = useSyncExternalStore(source.subscribe, source.view);
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<Said>(undefined);
  const [files, setFiles] = useState<string | undefined>(undefined);
  const wordsOff = core.session?.wordsOff === true;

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
        <div className="li"><span><span className="nm">Status</span><span className="sub" data-a="sync-status" data-x={view.status}>{STATUS_WORDS[view.status]}</span><CheckTag a="sync-status" x={view.status} /></span></div>
        <div className="li"><span><span className="sub" data-a="sync-kind" data-x={wordsOff ? 'words-off' : 'full'}>{wordsOff ? 'This device holds no words.' : 'This device holds the words.'}</span><CheckTag a="sync-kind" x={wordsOff ? 'words-off' : 'full'} /></span></div>
        {view.notes.map((n, i) => <div key={i} className="li"><span><span className="sub" data-a="sync-note" data-x={n.kind}>{noteWords(n)}</span><CheckTag a="sync-note" x={n.kind} /></span></div>)}
        {view.status === 'off' && !wordsOff && (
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
        {files !== undefined && <div className="li"><span><span className="sub" data-a="sync-files" data-x={files}>Files in Drive: {files}</span><CheckTag a="sync-files" x={files} /></span></div>}
        <Said a="sync-said" said={said} />
        <span hidden data-a="sync-busy" data-x={busy ? 'yes' : 'no'} />
      </div>
      {sync && view.status !== 'off' && !wordsOff && <Approve sync={sync} />}
      {sync && view.status !== 'off' && <Devices sync={sync} canRemove={!wordsOff} />}
      {sync && wordsOff && view.notes.some(n => n.kind === 'new-key-waits') && <ConfirmKey sync={sync} />}
      <TestActions wordsOff={wordsOff} />
      <LostSteps />
    </section>
  );
}

/** The approving side of a join: the request taken, the code, words on or off, and the yes (or "they don't match"). */
function Approve({ sync }: { readonly sync: AppSync }) {
  const { core } = useApp();
  const [handle, setHandle] = useState<ApprovalHandle | undefined>(undefined);
  const [, redraw] = useState(0);
  const [sure, setSure] = useState(false);
  const [said, setSaid] = useState<Said>(undefined);
  const field = useRef<HTMLInputElement>(null);
  const stepping = useRef(false);

  // moved on every STEP_MS while it is shown and the page is in front; dropped at lock (the handle says 'dropped')
  useEffect(() => {
    if (handle === undefined) return undefined;
    const tick = async () => {
      if (stepping.current || document.visibilityState !== 'visible') return;
      stepping.current = true;
      try {
        const st = await handle.step();
        if (st === 'Off') setHandle(undefined);
      } catch {
        // a Drive failure: the next tick tries again
      } finally {
        stepping.current = false;
        redraw(n => n + 1);
      }
    };
    void tick();
    const t = setInterval(() => void tick(), STEP_MS);
    return () => clearInterval(t);
  }, [handle]);

  const start = async () => {
    setSaid(undefined);
    setSure(false);
    // the passphrase is read from its field only at the yes, through the door, and the field is emptied then
    const h = await sync.approving(job => {
      const text = field.current?.value ?? '';
      if (field.current) field.current.value = '';
      return passphraseDoor(core, { method: 'passphrase', text })(job);
    });
    if (h === undefined) setSaid({ words: 'Approving needs sync on and this device unlocked.', mark: 'approve:off' });
    setHandle(h);
  };

  const yes = async (wordsOn: boolean) => {
    if (handle === undefined) return;
    const r = await handle.approve({ wordsOn, sure });
    if (r === 'NeedsSure') setSaid({ words: SURE_LOST_WORDS, mark: 'approve:needs-sure' });
    else if (r === 'Off') setSaid({ words: 'The approval ended at the lock.', mark: 'approve:off' });
    else if (r.kind === 'approved') setSaid({ words: `Approved, words ${r.wordsOn ? 'on' : 'off'}.`, mark: `approved:${r.wordsOn ? 'on' : 'off'}` });
    else if (r.kind === 'code') setSaid({ words: 'Not approved: check the passphrase.', mark: 'approve:door' });
    else setSaid({ words: `Not approved (${r.kind}).`, mark: `approve:${r.kind}${r.kind === 'refused' ? `:${r.reason}` : ''}` });
    redraw(n => n + 1);
  };

  const no = async () => {
    if (handle === undefined) return;
    await handle.refuse();
    setSaid({ words: 'Refused: the request is gone.', mark: 'approve:declined' });
    redraw(n => n + 1);
  };

  const st = handle?.state();
  const code = handle?.code();
  const replaces = handle?.replaces();
  return (
    <div className="list" data-a="approve">
      <div className="li"><span className="nm">Approve a device</span></div>
      {handle === undefined
        ? <div className="li"><button type="button" className="btn" data-a="approve-start" onClick={() => void start()}>Look for a device asking to join</button></div>
        : <div className="li"><CheckTag a="approve-state" x={st?.kind} /><span className="sub" data-a="approve-state" data-x={st?.kind}>{st?.kind === 'waiting' ? 'Waiting for the other device.' : st?.kind === 'code' ? 'Compare the codes.' : st?.kind === 'idle' ? 'No device is asking.' : `State: ${st?.kind ?? ''}`}</span></div>}
      {code !== undefined && <div className="li"><span><span className="nm" data-a="approve-code" data-x={code}>Code: {code}</span><CheckTag a="approve-code" x={code} /></span></div>}
      {code !== undefined && replaces !== undefined && <div className="li"><CheckTag a="approve-replaces" x={replaces.wordsOn ? 'full' : 'words-off'} /><span className="sub" data-a="approve-replaces" data-x={replaces.wordsOn ? 'full' : 'words-off'}>This joins again a device this vault knows ({replaces.wordsOn ? 'words on' : 'words off'}); it keeps that kind.</span></div>}
      {code !== undefined && handle?.recent() === true && (
        <div className="li">
          <CheckTag a="approve-recent" x="yes" />
          <label className="sub"><input type="checkbox" data-a="approve-sure" checked={sure} onChange={e => setSure(e.target.checked)} /> {SURE_LOST_WORDS}</label>
        </div>
      )}
      {code !== undefined && (
        <div className="li">
          <span>
            <label className="nm" htmlFor="approve-secret">Passphrase to approve</label>
            <input id="approve-secret" ref={field} type="password" autoComplete="off" data-a="approve-secret" />
          </span>
        </div>
      )}
      {code !== undefined && (
        <div className="li">
          <button type="button" className="btn" data-a="approve-on" onClick={() => void yes(true)}>They match: approve, words on</button>
          <button type="button" className="btn" data-a="approve-off" onClick={() => void yes(false)}>They match: approve, words off</button>
          <button type="button" className="btn" data-a="approve-refuse" onClick={() => void no()}>They don't match</button>
        </div>
      )}
      <Said a="approve-said" said={said} />
    </div>
  );
}

/** The devices list (D-53): each device's kind, and removing one, with what removing it does and does not do. */
function Devices({ sync, canRemove }: { readonly sync: AppSync; readonly canRemove: boolean }) {
  const [list, setList] = useState<readonly DeviceListed[] | undefined>(undefined);
  const [asking, setAsking] = useState<DeviceListed | undefined>(undefined);
  const [said, setSaid] = useState<Said>(undefined);
  const [busy, setBusy] = useState(false);

  const show = async () => {
    setBusy(true);
    try {
      const r = await sync.devices();
      if (Array.isArray(r)) setList(r);
      else setSaid({ words: `The devices could not be listed (${String(r)}).`, mark: `devices:${String(r)}` });
    } finally {
      setBusy(false);
    }
  };

  const remove = async (d: DeviceListed) => {
    setBusy(true);
    setSaid(undefined);
    try {
      const r = await sync.remove(d.device, { behindShown: d.behind });
      if (r.kind === 'Behind') {
        // C-1: its last changes never reached here and the ask didn't say so yet: asked again, with the line
        setAsking({ ...d, behind: true });
        return;
      }
      setSaid({ words: removeResultWords(r), mark: `removed:${r.kind === 'Refused' ? `Refused:${r.reason}` : r.kind}` });
      setAsking(undefined);
      await show();
    } finally {
      setBusy(false);
    }
  };

  const kind = (d: DeviceListed) => (d.me ? 'me' : d.removed ? 'removed' : d.wordsOn ? 'full' : 'words-off');
  return (
    <div className="list" data-a="devices">
      <div className="li"><span className="nm">Devices</span><button type="button" className="btn" data-a="devices-show" disabled={busy} onClick={() => void show()}>Show devices</button></div>
      {list?.map((d, i) => (
        <div key={d.device} className="li">
          <CheckTag a="device-row" x={kind(d)} />
          <span className="sub" data-a="device-row" data-x={kind(d)}>{d.me ? 'This device' : `Device ${i + 1}`}: {d.wordsOn ? 'holds the words' : 'no words'}{d.removed ? ', removed' : ''}</span>
          {canRemove && !d.me && !d.removed && <button type="button" className="btn" data-a="device-remove" data-x={String(i)} disabled={busy} onClick={() => setAsking(d)}>Remove</button>}
        </div>
      ))}
      {asking !== undefined && (
        <div className="li" data-a="remove-ask" data-x={asking.wordsOn ? 'full' : 'words-off'}>
          <CheckTag a="remove-ask" x={asking.wordsOn ? 'full' : 'words-off'} />
          {asking.behind && <CheckTag a="remove-behind" x="yes" />}
          <span>{removeWords(asking.wordsOn, asking.behind).map((w, i) => <span key={i} className="sub" data-a="remove-words" style={{ display: 'block' }}>{w}</span>)}</span>
          <button type="button" className="btn" data-a="remove-confirm" disabled={busy} onClick={() => void remove(asking)}>Remove it</button>
          <button type="button" className="btn" data-a="remove-keep" disabled={busy} onClick={() => setAsking(undefined)}>Keep it</button>
        </div>
      )}
      <Said a="remove-said" said={said} />
    </div>
  );
}

/** R5-6: a device without the words keeps the new sync key by confirming it with its own unlock. */
function ConfirmKey({ sync }: { readonly sync: AppSync }) {
  const field = useRef<HTMLInputElement>(null);
  const [said, setSaid] = useState<Said>(undefined);
  const confirm = async (mode: 'own-code' | 'phone-lock') => {
    const code = field.current?.value ?? '';
    if (field.current) field.current.value = '';
    const r = await sync.confirmNewKey(mode === 'own-code' ? { mode, code } : { mode });
    setSaid({ words: r.kind === 'Confirmed' ? 'Confirmed: this device keeps the new key.' : `Not confirmed (${r.kind === 'NotConfirmed' ? r.why : r.kind}).`, mark: `confirm:${r.kind}` });
  };
  return (
    <div className="list" data-a="confirm-key">
      <div className="li"><span className="sub">{CONFIRM_KEY_WORDS}</span></div>
      <div className="li">
        <span>
          <label className="nm" htmlFor="confirm-code">This device's own code</label>
          <input id="confirm-code" ref={field} type="password" inputMode="numeric" autoComplete="off" data-a="confirm-code" />
        </span>
        <button type="button" className="btn" data-a="confirm-own-code" onClick={() => void confirm('own-code')}>Confirm with the code</button>
        <button type="button" className="btn" data-a="confirm-phone-lock" onClick={() => void confirm('phone-lock')}>Confirm with the phone's lock</button>
      </div>
      <Said a="confirm-said" said={said} />
    </div>
  );
}

/** The two-device pass's test actions: a digest of the record, a forced delete line, a test-clock sweep. */
function TestActions({ wordsOff }: { readonly wordsOff: boolean }) {
  const { core, store, sync } = useApp();
  const [digest, setDigest] = useState<string | undefined>(undefined);
  const [said, setSaid] = useState<Said>(undefined);
  const showDigest = async () => {
    const model = core.session?.model;
    if (model === undefined) return;
    const d = await modelDigests(model);
    setDigest(`${d.full}|${d.recordKey}`);
  };
  const act = async (which: 'force' | 'sweep') => {
    setSaid(undefined);
    const r = which === 'force' ? await forceDeleteLine(core) : await sweepWithTestClock(core);
    store.changed();
    sync?.wrote();
    setSaid({ words: r.kind === 'Saved' ? (which === 'force' ? 'A delete line was written.' : `Swept ${String(r.value)} item(s).`) : `Not done (${r.kind}).`, mark: `${which}:${r.kind}` });
  };
  return (
    <div className="list" data-a="test-actions">
      <div className="li"><span className="nm">Test actions</span></div>
      <div className="li">
        <button type="button" className="btn" data-a="digest" onClick={() => void showDigest()}>Show the record digest</button>
        {wordsOff
          ? <button type="button" className="btn" data-a="force-delete" onClick={() => void act('force')}>Force a delete line (test)</button>
          : <button type="button" className="btn" data-a="sweep-test-clock" onClick={() => void act('sweep')}>Sweep the trash as in 7 days (test)</button>}
      </div>
      {digest !== undefined && <div className="li"><span><span className="sub" data-a="sync-digest" data-x={digest}>Digest: {digest.replace('|', ' / ')}</span><CheckTag a="sync-digest" x={digest} /></span></div>}
      <Said a="test-said" said={said} />
    </div>
  );
}

/** D-53: the steps after a device is lost or stolen (design §8.1). */
function LostSteps() {
  return (
    <div className="list" data-a="lost-steps">
      <div className="li"><span className="nm">If a device is lost or stolen</span></div>
      <ol className="sub" style={{ margin: '4px 16px 8px', paddingLeft: 18 }}>
        {LOST_DEVICE_STEPS.map((s, i) => <li key={i}>{s}</li>)}
      </ol>
    </div>
  );
}

export default SyncTests;
