import { useEffect, useRef, useState } from 'react';
import { resultWords, useApp, useHeld, useModel, useNav, useSaveAtLeave } from '../app/context.ts';
import { copyNote, copyWords } from './copy.ts';
import type { NotYetRecord } from '../record/model.ts';
import { restoreNotYet, saveNotYet, setNotYetSecret, trashNotYet } from '../record/ops/words.ts';
import { I } from '../ui/icons.tsx';
import { BACK_POCKET_WORDS as W, HIDDEN_LINE, copyOffered, dayOf, inTrash, writtenAt } from './diaryView.ts';

// Back Pocket (D-49; once called Not yet): things being thought about, and private notes kept close at hand. Nothing
// here is tracked, counted, scheduled or brought up. Its words are locked under the words key like the diary, and a
// words-off device never holds them. Each line has a one-tap Copy; a Secret line shows dots until tapped (D-50 Q1).
// Words that couldn't be kept are held for the visit and come back in the field.

const HELD = 'notyet:new';
// __DC_TESTS__ is defined by Vite: true only in the tests app, false in every release
declare const __DC_TESTS__: boolean | undefined;
const TESTS_BUILD = typeof __DC_TESTS__ === 'boolean' && __DC_TESTS__;
/**
 * D-50 Q1: a Secret line offers Copy only once the tablet test shows the keyboard keeps no copy of a clip marked
 * sensitive. The tests app has it, so that test can be run there; the app gets it when the test has passed.
 */
const SECRET_COPY = TESTS_BUILD;
/** A shown Secret line goes back to dots after this long. */
const SHOWN_MS = 30_000;

type Said = { readonly title: string; readonly text: string };

export function BackPocket() {
  const { core, store, device } = useApp();
  const { go } = useNav();
  const held = useHeld();
  const model = useModel();
  const kept = held.get(HELD);
  const [adding, setAdding] = useState(false);
  const [addSecret, setAddSecret] = useState(false);
  const [newId, setNewId] = useState(() => core.newId());
  const [note, setNote] = useState<Said | undefined>(undefined);
  const [shown, setShown] = useState<string | undefined>(undefined);
  const field = useRef<HTMLInputElement>(null);
  useSaveAtLeave(field, () => void add());
  // a shown Secret line goes back to dots on its own
  useEffect(() => {
    if (shown === undefined) return;
    const t = setTimeout(() => setShown(undefined), SHOWN_MS);
    return () => clearTimeout(t);
  }, [shown]);
  if (!model) return null;
  const tz = model.settings.tz;
  const items = [...model.notyet.values()].filter(n => n.trashedAt === undefined).sort((a, b) => (a.id < b.id ? -1 : 1));
  const trashed = inTrash(model.notyet.values());
  const run = async (write: Parameters<typeof store.run>[0]) => {
    const result = await store.run(write);
    setNote(resultWords(result));
    return result.kind === 'Saved';
  };
  const add = async () => {
    const text = field.current?.value.trim() ?? '';
    if (!text) { held.drop(HELD); setAdding(false); setAddSecret(false); return; }
    const secret = addSecret;
    if (await held.keep(HELD, text, () => store.run(c => saveNotYet(c, { id: newId, text, ...(secret && { secret: true }) })))) {
      if (field.current) field.current.value = '';
      setNewId(core.newId());
      setAdding(false);
      setAddSecret(false);
    }
  };
  const copy = async (n: NotYetRecord) => {
    const answer = await copyWords({ unlocked: core.session !== undefined, clipboard: device.clipboard, text: n.text, sensitive: n.secret === true });
    setNote(copyNote(answer, device.clipboard?.clears ?? 'in-front', device.onWindows));
  };
  // words that weren't kept open the field again, even when the answer came after the screen did
  const open = adding || kept !== undefined;
  // the words for what is in the field and wasn't kept, or for the last copy, put away or bring back
  const said = kept?.note ?? note;
  return (
    <div className="ny">
      <button type="button" className="btn btn--text" data-a="nav" data-x="diary" style={{ paddingLeft: 0, gap: 4 }} onClick={() => go('diary')}>{I.back({ width: 18, height: 18 })}Diary</button>
      <p className="eb" style={{ marginTop: 18 }}>{W.title}</p>
      <p className="meta" style={{ margin: '8px 0 20px' }}>{W.intro}</p>
      {items.map(n => {
        const at = writtenAt(n.id);
        const hidden = n.secret === true && shown !== n.id;
        return (
          <div key={n.id} className="ny-item" data-a="ny-item" data-secret={n.secret === true ? 'on' : undefined}>
            <div className="ny-line">
              {n.secret === true
                ? <button type="button" className="ny-text serif" data-a="ny-show" aria-label={hidden ? `${W.secret}: ${W.show}` : W.hide} onClick={() => setShown(hidden ? n.id : undefined)}>
                    {hidden ? <span className="ny-dots" aria-hidden="true">{HIDDEN_LINE}</span> : n.text}
                  </button>
                : <div className="ny-text serif">{n.text}</div>}
              {copyOffered(n, SECRET_COPY) && device.clipboard && (
                <button type="button" className="btn btn--text ny-copy" data-a="ny-copy" aria-label={W.copy} title={W.copy} onClick={() => void copy(n)}>{I.copy()}</button>
              )}
            </div>
            <small className="ny-foot">
              <span>{at !== undefined ? `written ${dayOf(at, tz)}` : ''}</span>
              <span className="ny-acts">
                <button type="button" className="btn btn--text ny-act" data-a="ny-away" onClick={() => void run(c => trashNotYet(c, { id: n.id }))}>put it away</button>
                <label className="ny-secret">
                  <span>{W.secret}</span>
                  <button type="button" role="switch" aria-checked={n.secret === true} aria-label={W.secret} className={`toggle${n.secret === true ? ' on' : ''}`} data-a="ny-secret"
                    onClick={() => { setShown(undefined); void run(c => setNotYetSecret(c, { id: n.id, secret: n.secret !== true })); }} />
                </label>
              </span>
            </small>
          </div>
        );
      })}
      {open
        ? <form onSubmit={e => { e.preventDefault(); void add(); }} style={{ marginTop: 14 }}>
            <input ref={field} className="pass" data-a="ny-text" type={addSecret ? 'password' : 'text'}
              aria-label={addSecret ? W.secretField : W.field} placeholder={addSecret ? W.secretField : W.field}
              autoComplete="off" autoCorrect={addSecret ? 'off' : undefined} spellCheck={addSecret ? false : undefined}
              defaultValue={kept?.text} autoFocus
              onBlur={e => { if (!(e.relatedTarget instanceof HTMLElement && e.relatedTarget.dataset.a === 'ny-new-secret')) void add(); }} />
            <label className="ny-secret ny-secret--new">
              <span>{W.secret}</span>
              <button type="button" role="switch" aria-checked={addSecret} aria-label={W.secret} className={`toggle${addSecret ? ' on' : ''}`} data-a="ny-new-secret"
                onClick={() => { setAddSecret(!addSecret); field.current?.focus(); }} />
            </label>
            {addSecret && <p className="meta" style={{ margin: '4px 0 0' }}>{W.secretSay}</p>}
          </form>
        : <button type="button" className="btn btn--text" data-a="ny-add" style={{ paddingLeft: 0, marginTop: 14, gap: 6 }} onClick={() => setAdding(true)}>{I.plus()}{W.add}</button>}
      {trashed.length > 0 && (
        <>
          <p className="eb" style={{ margin: '26px 0 8px' }}>Put away</p>
          {trashed.map(({ item, goneAt }) => (
            <div key={item.id} className="ny-item" data-a="ny-trashed">
              <div className="serif" style={{ color: 'var(--ink-4)' }}>{item.secret === true ? <span className="ny-dots" aria-label={W.secret}>{HIDDEN_LINE}</span> : item.text}</div>
              <small>gone on {dayOf(goneAt, tz)} · <button type="button" className="btn btn--text ny-act" data-a="ny-back" onClick={() => void run(c => restoreNotYet(c, { id: item.id }))}>bring it back</button></small>
            </div>
          ))}
        </>
      )}
      {said && <div className="panel note" data-a="ny-note" role="status" style={{ marginTop: 16 }}><p className="eb">{said.title}</p><p className="body" style={{ margin: '8px 0 0' }}>{said.text}</p></div>}
    </div>
  );
}
