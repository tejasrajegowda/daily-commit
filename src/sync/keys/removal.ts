import type { ChangeRow } from '../../record/rows.ts';
import { toBase64url } from '../../vault/encoding.ts';
import { ID_BYTES, KEY_BYTES } from '../../vault/gcm.ts';
import { systemRandom, type Random } from '../../vault/random.ts';
import type { StoredSyncKey, StoredVault } from '../../vault/stored.ts';
import type { DeviceKeys } from '../../vault/ecKeys.ts';
import type { Hlc } from '../merge/hlc.ts';
import { parseName, type FileKind } from '../format/names.ts';
import { isRemoved, mergeRemoved, signRemoved, writeRemovedFile, type OriginLine, type RemovedEntry } from '../format/removed.ts';
import { splitIntoSegments } from '../format/segment.ts';
import { sealSkey, type SkeyInfo } from '../format/skey.ts';
import { currentCerts, type Certificate, type SignedBlob } from './cert.ts';
import { addReceivedSyncKey, openSyncKeys, type SyncKeys } from './syncKeys.ts';

// Removing a device (design §3.5, R2-1, R2-4, R2-6, R2-7). A full device marks another removed; the plan below is
// everything that takes, worked out and sealed before anything is written, for the engine to carry out in order:
//
//   1. store the new vault row (it holds S′) and the removed list on this device (keepRemoved, append-only);
//   2. upload the relay segments under S′, then this device's manifest naming them (relay before delete);
//   3. upload the removed list and the skey file (S′ boxed to every device that remains);
//   4. delete the removed device's files: its manifest, segments, relay segments, vault file and skey files. Its
//      certificate file stays: a relayed line is judged by its origin's certificate (§3.6), so a device joining later
//      needs it to accept the removed device's lines.
//
// From then on no device reads the removed device's own files (segment.ts refuses a removed writer whole): every
// line of it the remover accepted reaches everyone through the relays, judged up to its line watermark, and nothing
// it publishes after its removal is taken, however it numbers it. New files are sealed under S′, which the removed
// device never receives.
//
// The current S (design §3.2, corrected here): a version of S is safe only when no removed device can hold it. A
// removed device holds every version made before it was removed (a joiner is given every version), every version
// it was given a box of, and every version it made itself. So a version is current only if, for every removed
// device, it was made after that device's removal and its skey file names that device neither as writer nor as
// recipient. A version with no skey file (the first, made at sync-on) is safe only while nobody has been removed.
// "Made after the removal" is causal, never a comparison of clocks (R3-3): the skey file's signed `after` lists the
// removed devices its writer knew of when it made the version. A version made before a removal (even by a device
// whose clock ran ahead, and handed to a later joiner in its join answer) can't list that removal, so it isn't safe.
// When no version is safe (two full devices each removed a device while apart, and each S′ went to the device the
// other removed), the next full device online makes another (planRekey).

export type { OriginLine } from '../format/removed.ts';

/** What a full device holds when it plans a removal. */
export interface RemovalState {
  /** this vault's tag */
  readonly tag: string;
  /** this device's vault row */
  readonly row: StoredVault;
  /** M's AES import (`importMaster(raw).master`): S′ is wrapped under it */
  readonly master: CryptoKey;
  /** the row's sync keys, opened under M: VK's private half signs the removed list */
  readonly sync: SyncKeys;
  /** this device: its current certificate and its own keys (the skey file is signed with them) */
  readonly me: { readonly cert: Certificate; readonly keys: DeviceKeys };
  /** every certificate held, already checked against VK */
  readonly certs: readonly Certificate[];
  /** every device already removed, as this device knows it (unionRemoved) */
  readonly removed: readonly RemovedEntry[];
  /** by name id, the highest manifest sequence this device accepted: applied whole, never only seen (R6-2) */
  readonly seen: Readonly<Record<string, number>>;
  /** every line this device holds whose origin is the device being removed or one removed before (originLines) */
  readonly lines: readonly OriginLine[];
  /** the refs this device holds a wipe for: their words lines are never relayed */
  readonly wiped: ReadonlySet<string>;
  /** every file name in the folder */
  readonly folder: readonly string[];
  /** the order clock's reading the removal is stamped with */
  readonly clock: Hlc;
  /** wall time, ms */
  readonly now: number;
  readonly random?: Random;
}

/** A new S and the file that hands it to every device that remains. */
export interface Rekey {
  /** the vault row with S′ added (generation moved on): store it, then publish the vault file */
  readonly vaultRow: StoredVault;
  /** S′'s id: new files are sealed under it */
  readonly sId: string;
  /** the skey file */
  readonly skey: { readonly name: string; readonly bytes: Uint8Array };
  /** what the skey file says, as every reader will read it */
  readonly info: SkeyInfo;
}

export interface RemovalPlan extends Rekey {
  /** the new entry */
  readonly entry: RemovedEntry;
  /** every device removed after this one: keep it on this device (keepRemoved) */
  readonly entries: readonly RemovedEntry[];
  /** the list, signed with VK */
  readonly removed: SignedBlob;
  /** the list as the file `dc1.<tag>.removed` */
  readonly removedFile: Uint8Array;
  /** every removed device's lines this device holds, up to each one's line watermark, cut into relay segments */
  readonly relays: ChangeRow[][];
  /** the removed devices' file names to delete once the relays and this device's manifest are up */
  readonly deletes: string[];
}

export type RemovalRefusal =
  /** this device can't sign with VK or isn't words on: only a full device removes */
  | 'not-full'
  /** a device doesn't remove itself */
  | 'self'
  /** no certificate is held for that device */
  | 'unknown'
  /** it is on the removed list already */
  | 'already';

/** The files of a removed device that go: every kind but its certificate. */
const DELETED_KINDS: ReadonlySet<FileKind> = new Set<FileKind>(['manifest', 'seg', 'relay', 'vault', 'skey']);

type Version = Pick<StoredSyncKey, 'id' | 'made_at'>;

const later = (a: Version, b: Version): boolean => a.made_at !== b.made_at ? a.made_at > b.made_at : a.id > b.id;

function newest(versions: readonly Version[]): Version | undefined {
  let top: Version | undefined;
  for (const v of versions) if (!top || later(v, top)) top = v;
  return top;
}

function oldest(versions: readonly Version[]): Version | undefined {
  let low: Version | undefined;
  for (const v of versions) if (!low || later(low, v)) low = v;
  return low;
}

/** Whether a removed device can hold this version of S: made without knowing of its removal, or made by it, or given to it. */
function heldBy(info: SkeyInfo | undefined, r: RemovedEntry): boolean {
  if (!info || !info.after.includes(r.device)) return true;
  return [info.writer, ...info.recipients].some(h => h.device === r.device || h.nameId === r.nameId);
}

/**
 * The version of S new files are sealed under: the newest (made_at, id) that no removed device can hold, or undefined
 * when none is safe, and a full device must make another (planRekey) before it seals anything. With nobody removed it
 * is simply the newest.
 */
export function currentS(versions: readonly Version[], skeys: readonly SkeyInfo[], removed: readonly RemovedEntry[]): string | undefined {
  const info = new Map(skeys.map(k => [k.sId, k] as const));
  return newest(versions.filter(v => removed.every(r => !heldBy(info.get(v.id), r))))?.id;
}

const fullDevice = (state: Pick<RemovalState, 'sync' | 'me'>): boolean => state.sync.vkPriv !== undefined && state.me.cert.wordsOn;

/**
 * A new S for the devices that remain, given every removal known: S′ is made after every one of them (its skey file
 * names them in `after`) and timed after every version before it, wrapped under M into the vault row, and boxed in an skey file to
 * every device certified and not removed, this one aside (it holds S′ in its row). The skey file is sealed under the
 * vault's first S version, which every device of the vault holds. Refused 'not-full' on a device that isn't full.
 */
export async function planRekey(state: Omit<RemovalState, 'lines' | 'wiped' | 'folder' | 'seen'>, removed: readonly RemovedEntry[] = state.removed): Promise<Rekey | { readonly refused: 'not-full' }> {
  if (!fullDevice(state)) return { refused: 'not-full' };
  const random = state.random ?? systemRandom;
  const versions = state.row.keys.s ?? [];
  const first = oldest(versions);
  if (!first) throw new TypeError('sync is not on for this vault');
  // the time only orders versions; whether one is safe is `after`'s to say, so a removal's clock reading plays no part
  const madeAt = Math.max(state.now, state.clock.t + 1, ...versions.map(v => v.made_at + 1));
  const after = [...new Set(removed.map(r => r.device))].sort();
  const id = toBase64url(random(ID_BYTES));
  const raw = random(KEY_BYTES);
  try {
    const vaultRow = await addReceivedSyncKey(state.master, state.row, { id, madeAt, key: raw.slice() }, random, state.now);
    // the row must hold the new version under M before anything hands it out
    const opened = await openSyncKeys(state.master, vaultRow);
    if (!opened.s.has(id)) throw new Error('the new sync key did not open');
    const recipients = [...currentCerts(state.certs).values()]
      .filter(c => c.device !== state.me.cert.device && !isRemoved(removed, { device: c.device, nameId: c.nameId }));
    const skey = await sealSkey({ id, madeAt, key: raw }, recipients, state.me, { tag: state.tag, s: state.sync, sId: first.id }, after, random);
    const info: SkeyInfo = {
      sId: id, madeAt, writer: { device: state.me.cert.device, nameId: state.me.cert.nameId },
      recipients: recipients.map(c => ({ device: c.device, nameId: c.nameId })).sort((a, b) => (a.nameId < b.nameId ? -1 : 1)),
      after,
    };
    return { vaultRow, sId: id, skey, info };
  } finally {
    raw.fill(0);
  }
}

/**
 * Everything removing `target` (a device id) takes, worked out on this full device: its entry on the removed list
 * (watermark = the highest manifest sequence accepted from it, line watermark = the clock time of the last of its
 * lines held here, removed at the order clock's reading), the list signed with VK, a new S for the rest, the relay
 * segments of every removed device's lines held here (words lines of a wiped ref left out), and the files to delete.
 * Writes nothing. Refused: 'not-full', 'self', 'unknown' (no certificate for it), 'already'.
 */
export async function planRemoval(target: string, state: RemovalState): Promise<RemovalPlan | { readonly refused: RemovalRefusal }> {
  if (!fullDevice(state)) return { refused: 'not-full' };
  if (target === state.me.cert.device) return { refused: 'self' };
  const cert = currentCerts(state.certs).get(target);
  if (!cert) return { refused: 'unknown' };
  if (isRemoved(state.removed, { device: target })) return { refused: 'already' };
  const vkPriv = state.sync.vkPriv;
  if (!vkPriv) return { refused: 'not-full' };

  const own = state.lines.filter(l => l.device === target);
  const entry: RemovedEntry = {
    device: target, nameId: cert.nameId, watermark: state.seen[cert.nameId] ?? 0,
    lineWatermark: Math.max(0, ...own.map(l => l.t)), at: [state.clock.t, state.clock.c],
  };
  const entries = mergeRemoved(state.removed, [entry]);
  const removed = await signRemoved(entries, vkPriv);
  const first = oldest(state.row.keys.s ?? []);
  if (!first) throw new TypeError('sync is not on for this vault');
  const removedFile = await writeRemovedFile(removed, state.tag, state.sync, first.id);

  const rekey = await planRekey(state, entries);
  if ('refused' in rekey) return rekey;

  const byDevice = new Map(entries.map(e => [e.device, e] as const));
  const relayed = state.lines.filter(l => {
    const e = byDevice.get(l.device);
    const wipedWords = l.row.w !== undefined && l.row.ref !== undefined && state.wiped.has(l.row.ref);
    return e !== undefined && l.t <= e.lineWatermark && !wipedWords;
  }).map(l => l.row);
  const relays = relayed.length > 0 ? await splitIntoSegments(relayed) : [];

  const gone = new Set(entries.map(e => e.nameId));
  const deletes = state.folder.filter(name => {
    const p = parseName(name);
    return p !== undefined && p.tag === state.tag && p.nameId !== undefined && gone.has(p.nameId) && DELETED_KINDS.has(p.kind);
  }).sort();
  return { ...rekey, entry, entries, removed, removedFile, relays, deletes };
}
