import { removeResultWords, type AppSync, type DeviceListed } from '../app/context.ts';
import type { RecordCore } from '../record/core.ts';
import type { Model } from '../record/model.ts';
import { sweepTrash, TRASH_MS } from '../record/ops/words.ts';
import { invalid, type Result } from '../record/results.ts';

// The tests panel's Drive actions (Task 6.1, Ruling P10): compiled into the tests app only, because only SyncTests.tsx
// imports this file and Settings loads that panel only in the tests build. Each runs as one job between sync's runs,
// over the way to Drive the next lock closes (AppSync.withDrive). They answer a count, 'Off' (sync isn't on, or the
// record is locked) or a Drive failure's kind: never names or contents.

/** How many files the app folder holds now (every file, of any vault). */
export async function countDriveFiles(sync: Pick<AppSync, 'withDrive'>): Promise<number | string> {
  return sync.withDrive(async drive => (await drive.list()).length);
}

/**
 * "Delete my Drive files": every file of the app folder, as a lost folder would leave it; answers how many were
 * deleted. The next unlock puts this device's own files up again (recover.ts) and returns to in step.
 */
export async function deleteDriveFiles(sync: Pick<AppSync, 'withDrive'>): Promise<number | string> {
  return sync.withDrive(async (drive, signal) => {
    let deleted = 0;
    for (const f of await drive.list()) {
      if (signal.aborted) break;
      await drive.remove(f.id);
      deleted++;
    }
    return deleted;
  });
}

/** What the panel shows after its Remove: the words and the check's mark, or the same device asked again with the line. */
export type PanelRemoved = { readonly ask: DeviceListed } | { readonly words: string; readonly mark: string };

/**
 * The panel's Remove: a `Behind` answer asks again with the line (C-1); otherwise the words for how it ended and the
 * mark the two-device check reads (`removed:<kind>`, with the reason for a refusal or one that changed nothing). A throw
 * is said as not finished, never left unhandled (the R6 note).
 */
export async function removeFromPanel(sync: Pick<AppSync, 'remove'>, d: DeviceListed): Promise<PanelRemoved> {
  try {
    const r = await sync.remove(d.device, { behindShown: d.behind });
    if (r.kind === 'Behind') return { ask: { ...d, behind: true } };
    return { words: removeResultWords(r), mark: `removed:${r.kind === 'Refused' || r.kind === 'NotStarted' ? `${r.kind}:${r.reason}` : r.kind}` };
  } catch {
    return { words: 'That did not finish.', mark: 'removed:failed' };
  }
}

// ---- the two-device pass's test actions (plan Task 6.2 Steps 2 and 3), tests app only ----

/**
 * Step 3's raw-line test action: a delete line about the first page this record holds, written as any row change is
 * (one record-key line under this device's id), with none of the screens' refusals in the way. On a device without
 * the words the screens never offer it; forced here, a full device must refuse the line and say so once (design §3.6,
 * WORDS_AUTHORITY). Answers the page's id, or Invalid when there is none.
 */
export function forceDeleteLine(core: RecordCore): Promise<Result<string>> {
  return core.write({
    tables: ['entries'],
    async prepare(_session, stamp) {
      const row = (await core.db.entries.toArray()).filter(r => r.deleted_at === undefined).sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0))[0];
      if (row === undefined) return invalid('no page here');
      return {
        puts: [{ table: 'entries', row: { ...row, deleted_at: stamp.updated_at, updated_at: stamp.updated_at, updated_by: stamp.updated_by } }],
        apply: () => {},
        value: row.id,
      };
    },
  });
}

/** Step 2's "swept (test clock)": the trash swept as it will stand once its 7 days are over (every item in it now). */
export function sweepWithTestClock(core: RecordCore): Promise<Result<number>> {
  return sweepTrash(core, core.now() + TRASH_MS);
}

/** A value made comparable: maps as entries sorted by key, objects with sorted keys. */
function canonical(v: unknown): unknown {
  if (v instanceof Map) return [...v.entries()].sort(([x], [y]) => (String(x) < String(y) ? -1 : String(x) > String(y) ? 1 : 0)).map(([k, x]) => [k, canonical(x)]);
  if (Array.isArray(v)) return v.map(canonical);
  if (v !== null && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map(k => [k, canonical((v as Record<string, unknown>)[k])]));
  return v;
}

const strip = <T extends object>(x: T, keys: readonly string[]): T => Object.fromEntries(Object.entries(x).filter(([k]) => !keys.includes(k))) as T;

/** What a device without the words holds of a record (design §3.3, §5.4): every record-key value, no words. */
function recordKeyPart(model: Model): Model {
  return {
    ...model,
    settings: strip(model.settings, ['contact', 'badNightNote']),
    days: new Map([...model.days].map(([k, v]) => [k, strip(v, ['intent', 'remark', 'badNightNote'])] as const)),
    entries: new Map([...model.entries].map(([k, e]) => [k, { ...strip(e, ['trashedAt']), body: '' }] as const)),
    notyet: new Map(),
    reviews: new Map([...model.reviews].map(([k, r]) => [k, { ...strip(r, ['closedAt']), answers: {} }] as const)),
    cues: new Map([...model.cues].map(([k, c]) => [k, c.private ? { ...c, text: '' } : c] as const)),
  };
}

// The digest is of the record itself. A model's countLog is that device's own log of change lines (which device wrote
// each, in what order): two devices holding one record keep different logs by design (a restored device keeps lines
// of its old writer that never go to Drive), so it is left out.
async function digestOf(model: Model): Promise<string> {
  const { countLog: _ownLog, ...record } = model;
  const bytes = new TextEncoder().encode(JSON.stringify(canonical(record)));
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(hash.slice(0, 4), b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Step 2's comparison: two short digests of the open record, the whole of it and its record-key part, so the check
 * can tell two devices hold the same record (a full device's `full` equals another full device's; a device without the
 * words has `recordKey` equal to a full device's) without anything of the record being shown or printed.
 */
export async function modelDigests(model: Model): Promise<{ readonly full: string; readonly recordKey: string }> {
  return { full: await digestOf(model), recordKey: await digestOf(recordKeyPart(model)) };
}
