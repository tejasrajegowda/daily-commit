import { lazy, Suspense, useEffect, useState, type ReactNode } from 'react';
import { displayOf, exportCopy, fingerprintOff, keptOf, lastCopyAt, modesNow, readNotifAsked, resultWords, saveDisplay, spaceUsed, useApp, useModel, useNav, useSay, type DeviceInfo, type DeviceMode, type Display, type ExportOutcome } from '../app/context.ts';
import { setSetting } from '../record/ops/settings.ts';
import { applyDisplay } from '../ui/display.ts';
import { I } from '../ui/icons.tsx';
import { useWide } from '../ui/useWide.ts';
import { changesFrom } from './whatChanged.ts';
import { CATEGORIES, checkinLines, dayLines, isSamsung, notVerifiedPath, notVerifiedWords, REMINDER_WORDS, SETTINGS_WORDS, sizeWords, whenWords, type Category, type Line } from './settingsWords.ts';

// Settings: every group stacked on a phone, a category list beside one panel on a laptop. Support
// is a screen of its own, reached from here, always in the same place.

// Ruling P10: the tests-only sync panel exists only in the tests app's bundle. Vite replaces __DC_TESTS__ with false
// in every release, so the branch and the panel's module are dropped from it (the release check looks for its mark);
// where nothing replaces it (Node's tests, the screen harness) it is undefined, read as false.
declare const __DC_TESTS__: boolean | undefined;
const TESTS_BUILD = typeof __DC_TESTS__ === 'boolean' && __DC_TESTS__;
const SyncTestsPanel = TESTS_BUILD ? lazy(() => import('./SyncTests.tsx')) : undefined;
const testsPanel = () => (SyncTestsPanel ? <Suspense fallback={null}><SyncTestsPanel /></Suspense> : null);

function Row({ line, end, onClick, a, x }: { readonly line: Line; readonly end?: ReactNode; readonly onClick?: () => void; readonly a?: string; readonly x?: string }) {
  const inner = <><span><span className="nm">{line.nm}</span><span className="sub">{line.sub}</span></span>{end}</>;
  return onClick
    ? <button type="button" className="li" data-a={a} data-x={x} onClick={onClick}>{inner}</button>
    : <div className="li">{inner}</div>;
}
const Toggle = ({ on }: { readonly on: boolean }) => <span className={`toggle${on ? ' on' : ''}`} role="presentation" />;
const Chev = () => <span className="end">{I.chev()}</span>;
const Note = ({ children }: { readonly children: ReactNode }) => <p className="meta" style={{ margin: '10px 4px 0' }}>{children}</p>;

// A write that fails outright (not a refusal the record itself returned) gets the same shape of
// words as a refusal, so a switch, the display or an export never goes silent on it.
const NOT_SAVED = { title: 'Not saved', text: "That couldn't be saved. What you wrote is still here." };

function SaveNote({ title, text }: { readonly title: string; readonly text: string }) {
  return <div className="panel note" data-a="save-note"><p className="eb">{title}</p><p className="body" style={{ margin: '8px 0 0' }}>{text}</p></div>;
}

export function Settings() {
  const deps = useApp();
  const { core, store } = deps;
  const say = useSay();
  const W = say(SETTINGS_WORDS);
  const onPc = deps.device.onWindows === true;
  const model = useModel();
  const { nav, go } = useNav();
  const wide = useWide();
  const notVerified = notVerifiedPath(nav.variant);
  const [cat, setCat] = useState<Category>(notVerified ? 'privacy' : CATEGORIES.some(c => c[0] === nav.variant) ? nav.variant as Category : 'display');
  const [modes, setModes] = useState<readonly DeviceMode[] | undefined>(undefined);
  const [display, setDisplay] = useState<Display | undefined>(undefined);
  const [copyAt, setCopyAt] = useState<number | undefined>(undefined);
  const [space, setSpace] = useState<number | undefined>(undefined);
  const [info, setInfo] = useState<DeviceInfo | undefined>(undefined);
  const [kept, setKept] = useState<boolean | undefined>(undefined);
  const [notif, setNotif] = useState<'on' | 'off' | 'never'>('never');
  const [samsung, setSamsung] = useState(false);
  const [exported, setExported] = useState<ExportOutcome | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ readonly title: string; readonly text: string } | undefined>(undefined);

  useEffect(() => {
    let live = true;
    const reminders = deps.device.reminders;
    const notifNow = async (): Promise<'on' | 'off' | 'never'> => {
      if (!reminders) return 'never';
      if (await reminders.allowed()) return 'on';
      return (await readNotifAsked(deps)) ? 'off' : 'never';
    };
    void Promise.all([
      displayOf(deps), lastCopyAt(deps), spaceUsed(deps), modesNow(deps),
      deps.device.info?.().catch(() => undefined) ?? Promise.resolve(undefined), keptOf(deps), notifNow(),
    ]).then(([d, at, used, m, inf, k, n]) => {
      if (!live) return;
      setModes(m);
      setDisplay(d);
      setCopyAt(at);
      setSpace(used);
      setInfo(inf);
      setKept(k);
      setNotif(n);
      setSamsung(isSamsung(inf?.manufacturer));
    });
    return () => { live = false; };
  }, [deps]);

  if (!model) return null;
  const s = model.settings;
  const tz = s.tz;
  const flip = async (name: 'cuesOn' | 'paused', on: boolean) => {
    try {
      setNote(resultWords(await store.run(c => setSetting(c, name, on))));
    } catch {
      setNote(NOT_SAVED);
    }
  };
  const changeDisplay = (next: Display) => {
    const prev = display;
    setDisplay(next);
    applyDisplay(next);
    void saveDisplay(deps, next).catch(() => {
      setDisplay(prev);
      if (prev) applyDisplay(prev);
      setNote(NOT_SAVED);
    });
  };
  const exportNow = async () => {
    setBusy(true);
    try {
      setExported(await exportCopy(deps));
    } catch {
      setExported('Failed');
    } finally {
      setBusy(false);
    }
  };
  const turnFingerprintOff = async () => {
    try {
      await fingerprintOff(deps);
      setModes(await modesNow(deps));
    } catch {
      setNote(NOT_SAVED);
    }
  };

  const changes = say(changesFrom(deps.appVersion));
  const panels: Record<Category, () => ReactNode> = {
    day: () => {
      const checkins = checkinLines(model.cues.values());
      return (
        <>
          <div className="list">{dayLines(s).map(l => <Row key={l.nm} line={l} />)}</div>
          <p className="eb" style={{ margin: '22px 4px 10px' }}>Check-ins</p>
          <div className="list">
            {checkins.map(l => <Row key={l.nm} line={l} />)}
            <Row line={W.cues} a="cues" end={<Toggle on={s.cuesOn} />} onClick={() => void flip('cuesOn', !s.cuesOn)} />
            {deps.device.reminders && (notif === 'off'
              ? <Row line={REMINDER_WORDS.off} />
              : <Row line={REMINDER_WORDS.row} a="setup" end={<Chev />} onClick={() => go('reminders', notif === 'on' ? (samsung ? 'samsung' : 'lockscreen') : 'ask')} />)}
          </div>
          <Note>{checkins.length ? W.cuesNote : W.noCheckins}</Note>
        </>
      );
    },
    display: () => {
      const k = Math.round((display?.contrast ?? 1) * 100);
      return (
        <div className="list">
          <div className="li" style={{ display: 'block', padding: 16 }}>
            <div className="between"><span className="nm">{W.contrast.nm}</span><span className="meta" data-a="contrast-n">{k}</span></div>
            <input className="range" type="range" min={60} max={160} value={k} data-a="contrast" aria-label="Contrast" style={{ ['--pct' as string]: `${k - 60}%`, marginTop: 10 }}
              onChange={e => display && changeDisplay({ ...display, contrast: Number(e.target.value) / 100 })} />
            <span className="sub">{W.contrast.sub}</span>
          </div>
          <Row line={W.dim} a="dim" end={<Toggle on={display?.dim ?? false} />} onClick={() => display && changeDisplay({ ...display, dim: !display.dim })} />
        </div>
      );
    },
    privacy: () => {
      const own = modes?.includes('own-code') ?? false;
      const phone = modes?.includes('phone-lock') ?? false;
      const finger = modes?.includes('fingerprint') ?? false;
      const noLock = info?.screenLock === false;
      // said once the copies there are now are known, since what still opens it comes from them
      const unconfirmed = notVerified && modes ? say(notVerifiedWords(notVerified, modes)) : undefined;
      const choice = (k: 'phone' | 'own', on: boolean, line: Line) => (
        <button type="button" className={`li opt-li${on ? ' on' : ''}`} data-a="unlockmode" data-x={k} aria-pressed={on} onClick={on ? undefined : () => go('secret', k === 'own' ? 'owncode' : 'phone')}>
          <span><span className="nm">{line.nm}</span><span className="sub">{line.sub}</span></span><span className="radio" aria-hidden="true" /></button>
      );
      return (
        <>
          {deps.device.deviceModes && (
            <>
              <p className="eb" style={{ margin: '0 4px 10px' }}>{W.opensOn(wide)}</p>
              <div className="list">
                {noLock ? (
                  <div className="li opt-li off" aria-disabled="true" data-a="unlockmode" data-x="phone">
                    <span><span className="nm">{W.noLock.phoneLock.nm}</span><span className="sub">{W.noLock.phoneLock.sub}</span></span><span className="radio" aria-hidden="true" /></div>
                ) : choice('phone', phone, W.phoneLock)}
                {!onPc && choice('own', own, W.ownCode)}
                {own && noLock && (
                  <div className="li off" aria-disabled="true">
                    <span><span className="nm">{W.noLock.finger.nm}</span><span className="sub">{W.noLock.finger.sub}</span></span>
                  </div>
                )}
                {own && !noLock && <Row line={W.finger} a="biotoggle" end={<Toggle on={finger} />}
                  onClick={() => (finger ? void turnFingerprintOff() : go('secret', 'finger'))} />}
                {own && <Row line={W.changeCode} a="changecode" end={<Chev />} onClick={() => go('secret', 'changecode')} />}
              </div>
              {unconfirmed && <div className="panel note" data-a="notverified" data-x={notVerified} style={{ marginTop: 12 }}><p className="eb">{unconfirmed.title}</p><p className="body" style={{ margin: '8px 0 0' }}>{unconfirmed.text}</p></div>}
            </>
          )}
          <Note>{noLock && !own ? W.noLock.note : deps.device.deviceModes ? W.passAlways : W.passOnly}</Note>
          <div className="list" style={{ marginTop: 22 }}>
            <Row line={onPc ? W.locksPc : W.locks} />
            <Row line={W.changePass} a="changepass" end={<Chev />} onClick={() => go('secret', 'pass')} />
            <Row line={W.checkCode} a="checkcode" end={<Chev />} onClick={() => go('secret', 'check')} />
            <Row line={W.newCode} a="newcode" end={<Chev />} onClick={() => go('secret', 'newcode')} />
          </div>
        </>
      );
    },
    data: () => (
      <>
        <div className="list">
          <Row line={W.auto(copyAt === undefined ? undefined : whenWords(copyAt, core.now(), tz))} />
          {!onPc && <Row line={W.android} />}
          <Row line={W.export} a="export" end={<Chev />} onClick={busy ? undefined : () => void exportNow()} />
          <Row line={W.restore} a="restore" end={<Chev />} onClick={() => go('restore')} />
          <Row line={W.space(space === undefined ? undefined : sizeWords(space), kept)} />
        </div>
        {exported && <Note><span data-a="exported">{W.exported[exported]}</span></Note>}
        <Note>{W.dataNote}</Note>
      </>
    ),
    pause: () => (
      <>
        <div className="list"><Row line={W.pause} a="pause" end={<Toggle on={s.paused === true} />} onClick={() => void flip('paused', s.paused !== true)} /></div>
        <Note>{W.pauseNote}</Note>
      </>
    ),
    support: () => <div className="list"><Row line={W.supportRow} a="support" end={<Chev />} onClick={() => go('support')} /></div>,
    about: () => (
      <>
        <div className="list"><Row line={W.about(deps.appVersion)} /></div>
        {changes.length > 0 && (   // a version with no line shows nothing here, not a heading over an empty list
          <>
            <p className="eb" style={{ margin: '22px 4px 10px' }}>{W.changed}</p>
            <div className="list changes" data-a="changes">{changes.map(c => <Row key={c.version} line={{ nm: c.version, sub: c.line }} />)}</div>
          </>
        )}
        <p className="eb" style={{ margin: '22px 4px 10px' }}>What the lock can't do</p>
        <div className="list">{[...W.cant, ...(onPc ? [W.engineCheck] : [])].map(l => <Row key={l.nm} line={l} />)}</div>
        <Note>{W.aboutNote}</Note>
      </>
    ),
  };

  if (!wide) {
    return (
      <div className="scr settings">
        <main className="col">
          <div className="between"><h1 className="t-l">Settings</h1><button type="button" className="btn btn--text" data-a="done" onClick={() => go('plan')}>Done</button></div>
          <div style={{ marginTop: 18 }}>
            {CATEGORIES.map(([k, label]) => <div key={k} className="set-grp" data-cat={k}><span className="eb">{label}</span>{panels[k]()}</div>)}
          </div>
          {note && <div style={{ marginTop: 16 }}><SaveNote {...note} /></div>}
          {testsPanel()}
        </main>
      </div>
    );
  }
  return (
    <div className="scr settings" style={{ gridTemplateColumns: '240px minmax(0,640px)', justifyContent: 'center' }}>
      <aside className="col">
        <h1 className="t-l" style={{ margin: '0 0 18px 4px' }}>Settings</h1>
        {CATEGORIES.map(([k, label]) => (
          <button key={k} type="button" className={`li${cat === k ? ' on' : ''}`} data-a="setcat" data-x={k} style={{ borderRadius: 12, boxShadow: 'none', minHeight: 44 }}
            onClick={() => (k === 'support' ? go('support') : setCat(k))}><span className="nm">{label}</span></button>
        ))}
      </aside>
      <main className="col" style={{ paddingTop: 56 }} data-cat={cat}>
        <p className="eb" style={{ margin: '0 4px 12px' }}>{CATEGORIES.find(c => c[0] === cat)?.[1]}</p>
        {panels[cat]()}
        {note && <div style={{ marginTop: 16 }}><SaveNote {...note} /></div>}
        {testsPanel()}
      </main>
    </div>
  );
}
