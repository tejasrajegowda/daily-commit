import { sortedJson } from '../../vault/aad.ts';
import { toBase64url } from '../../vault/encoding.ts';
import { readCertFile } from '../format/certFile.ts';
import { readManifest, type Manifest, type ManifestRefusal } from '../format/manifest.ts';
import { parseName, type ParsedName } from '../format/names.ts';
import { isRemoved, lineWatermarks, readRemovedFile, unionRemoved, type RemovedEntry } from '../format/removed.ts';
import { readSegment, segmentAuthority, type HeldAuthority, type SegmentKind } from '../format/segment.ts';
import { openSkey, type SyncKeyVersion } from '../format/skey.ts';
import { adoptWraps } from '../format/vaultFile.ts';
import { certDisputes, currentCerts, type Certificate, type SignedBlob } from '../keys/cert.ts';
import type { SyncKeys } from '../keys/syncKeys.ts';
import type { EngineCtx, PeerState, SyncState } from './state.ts';
import type { UnreadManifest } from '../../record/ops/sync.ts';
import { statusOf, type RunEnd, type SyncNote, type SyncNotes, type SyncStatus } from './status.ts';
import { driveErrorOf, type DriveFile } from './transport.ts';

// Pull (design §3.6, §4.2, §5.5, §6.1, §6.2; plan Task 5.2): what the other devices put in Drive, read only as far as
// it is trusted, and applied once. In order, each step kept on the device as it finishes:
// 1. the whole folder is listed and only this vault's names are kept (parseName, by tag; R2-20);
// 2. certificates: each file's certificate checked against VK (readCertFile), the highest serial per device counting
//    (currentCerts); two approvals of one device that disagree are said once (K6);
// 3. removed lists: every file named `removed` (two removers may each have written one), each checked against VK,
//    joined with the list kept here, which only grows (unionRemoved, keepRemoved). A removed device's files are not
//    read at all; a device that finds itself on the list stops and says so once;
// 4. skey files: a new S boxed to this device is opened and handed to the app to keep (`receiveKey`);
// 5. each other device's manifest: by the Drive id kept once it was found, by name the first time (or when that file
//    is gone), and among files of one name the highest validly signed sequence. A device whose manifest can't be
//    opened at all (a newer format, or no file of it opens under an S held here) is kept as unread until one of its
//    manifests is read: a removal of it says its last changes never reached here (C-5). A sequence below the one held is a
//    rollback (F20): refused, nothing in it applied, said once. A refusal from a device whose certificate serial rose
//    since its last manifest read is a re-join in progress: waited for, not reported;
// 6. its files not yet applied, in number order per kind: each digest checked against the signed manifest before the
//    file is opened (readSegment), then applied with what the segment may hold (segmentAuthority: an own segment only
//    its writer's lines, a relay only certified origins', each judged by its own certificate) and the vault's origin
//    for version-1 lines. The cursor moves past a file only once it is applied, or refused whole (said once: it can
//    never become readable); a file not there, or under an S not held yet, is read again next time. Lines a newer app
//    wrote stop that device only (`update-app`), keeping what came before; lines about a table with no rules here wait
//    (0.3.0 ask A1), never pausing sync;
//    the forward rule (Task 6.3): a file in a newer format (a header version above this app's) is never damage and is
//    never passed over: a newer segment, relay or manifest stops that device in place, as a newer line does; a newer
//    certificate or skey file says `update-app`; a newer removed list stops the pull before step 4 (a removal this
//    app can't read must not let a removed device's lines in), and says `sendNothing`: the run seals and sends nothing
//    either (R6-1), since the S held here may be one the device removed there holds;
// 7. on a full device, the other devices' vault files: newer copies of M adopted (adoptWraps), said once; a vault file in
//    a newer format says `update-app` and adopts nothing (R6-3).
// A lock aborts the run between steps: nothing new starts, and every finished step is already kept.

/** What one pull is handed, beyond what every run of the engine is. */
export interface PullCtx extends EngineCtx {
  /** the vault's origin device (the vault row's `sync_origin`): the only device whose version-1 lines are accepted */
  readonly originDevice: string;
  /** what this unlock has said already: each note at most once */
  readonly notes: SyncNotes;
  /** full devices only: M's HKDF import, held while unlocked, to adopt copies of M from another device's vault file */
  readonly master?: CryptoKey;
  /**
   * Keeps a version of S another device boxed to this one (a full device under M, a words-off one in its copy), fills
   * the raw bytes with zeros, and gives back the keys held now. Without it a boxed version is left for later.
   */
  readonly receiveKey?: (version: SyncKeyVersion) => Promise<SyncKeys>;
  /**
   * A device without `receiveKey` (one without the words, R5-6) is handed a copy of a version boxed to it, to hold in
   * memory until it confirms it into its own copy (one prompt of its own unlock); it zero-fills the copy itself.
   */
  readonly keyWaits?: (version: SyncKeyVersion) => void;
}

export interface PullResult {
  /** read through, stopped by a lock, or the Drive failure that stopped it */
  readonly end: RunEnd;
  /** the calm status after it */
  readonly status: SyncStatus;
  /** what this pull said, each note once per unlock */
  readonly notes: readonly SyncNote[];
  /** this device's keys or vault row changed (a new S, adopted copies of M): a full device's vault file goes up again */
  readonly vaultChanged: boolean;
  /**
   * a removed list this app can't read (a newer format, R6-1): nothing of this device may be sealed or sent until the
   * update, because a device removed there may still hold the S it would seal under. Absent otherwise: a newer
   * segment, manifest, certificate or skey file stops reading only, and this device's own lines still go up.
   */
  readonly sendNothing?: true;
}

/** Thrown between steps once the run is aborted (or the record locked under it). */
class Stopped extends Error {}

interface Seen {
  updateApp: boolean;
  behind: boolean;
  vaultChanged: boolean;
  off: boolean;
  sendNothing: boolean;
}

/** Pulls what the other devices published. Throws only for a fault that is no Drive answer. */
export async function pull(ctx: PullCtx): Promise<PullResult> {
  const seen: Seen = { updateApp: false, behind: false, vaultChanged: false, off: false, sendNothing: false };
  let end: RunEnd;
  try {
    end = await run(ctx, seen);
  } catch (e) {
    if (e instanceof Stopped || ctx.signal?.aborted === true) {
      end = 'stopped';
    } else {
      const kind = driveErrorOf(e);
      if (kind === undefined) throw e;
      end = kind;
    }
  }
  const status = seen.off ? 'off' : statusOf(end, seen);
  return { end, status, notes: ctx.notes.take(), vaultChanged: seen.vaultChanged, ...(seen.sendNothing && !seen.off ? { sendNothing: true as const } : {}) };
}

type Listed = DriveFile & { readonly p: ParsedName };

const KINDS: readonly SegmentKind[] = ['seg', 'relay'];

async function run(ctx: PullCtx, seen: Seen): Promise<RunEnd> {
  const { drive, store, notes } = ctx;
  const live = (): void => {
    if (ctx.signal?.aborted === true) throw new Stopped();
  };
  live();
  const found = await store.state();
  if (found === undefined) {
    seen.off = true;
    return 'done';
  }
  if (ctx.cert.nameId !== found.nameId) throw new TypeError('the certificate is for another name id');
  let state: SyncState = found;
  const { tag, nameId, vaultId } = state;
  const read = async (id: string): Promise<Uint8Array | undefined> => {
    live();
    const bytes = await drive.read(id);
    live();
    return bytes;
  };

  // 1. the folder, this vault's names only, in one order every run
  const listed = await drive.list();
  live();
  const files: Listed[] = listed.flatMap(f => {
    const p = parseName(f.name);
    return p !== undefined && p.tag === tag ? [{ ...f, p }] : [];
  }).sort((a, b) => (a.name !== b.name ? (a.name < b.name ? -1 : 1) : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const ofKind = (kind: ParsedName['kind']): Listed[] => files.filter(f => f.p.kind === kind);
  let keys = ctx.keys;

  // 2. certificates, each checked against VK; a file sealed under an S not yet held is read again once one arrives
  const certs: Certificate[] = [ctx.cert];
  const certBlobs = new Map<Certificate, SignedBlob>();
  const notYet: Listed[] = [];
  const readCerts = async (from: readonly Listed[]): Promise<void> => {
    for (const f of from) {
      const bytes = await read(f.id);
      if (bytes === undefined) continue;
      const r = await readCertFile(bytes, { tag, nameIdFromFile: f.p.nameId!, s: keys, vkPub: keys.vkPub, vaultId });
      if (!('refused' in r)) {
        certs.push(r.cert);
        certBlobs.set(r.cert, r.blob);
      } else if (r.refused === 'key') notYet.push(f);
      else if (r.refused === 'version') seen.updateApp = true;   // a newer app's certificate: never shown as catching up
    }
  };
  await readCerts(ofKind('cert'));
  /** the current certificate holding each name id; none for a name id two devices claim */
  const certByName = (n: string): Certificate | undefined => {
    let out: Certificate | undefined;
    for (const c of currentCerts(certs).values()) {
      if (c.nameId !== n) continue;
      if (out !== undefined) return undefined;
      out = c;
    }
    return out;
  };

  // 3. removed lists: VK-signed only, joined with the one kept here, which only grows
  const blobs: SignedBlob[] = [];
  let newerRemoved = false;
  for (const f of ofKind('removed')) {
    const bytes = await read(f.id);
    if (bytes === undefined) continue;
    const r = await readRemovedFile(bytes, { tag, s: keys, vkPub: keys.vkPub });
    if (!('refused' in r)) blobs.push(r.blob);
    else if (r.refused === 'version') newerRemoved = true;
  }
  const local = await store.removed();
  let removed: RemovedEntry[] = await unionRemoved(blobs, keys.vkPub, local);
  if (sortedJson(removed) !== sortedJson(local)) {
    live();
    removed = await store.keepRemoved(removed);
  }
  // the lists as signed, for this device's vault file (K10), and the removed devices' certificates as signed: their
  // lines travel on in relays, judged by them, and a full device puts them up again after a Drive loss (recover.ts)
  if (blobs.length > 0) await store.keepRemovedBlobs(blobs.map(kept));
  const removedCerts = [...certBlobs].filter(([c]) => isRemoved(removed, { device: c.device })).map(([, b]) => kept(b));
  if (removedCerts.length > 0) await store.keepRemovedCerts(removedCerts);
  if (isRemoved(removed, { device: ctx.cert.device }) || isRemoved(removed, { nameId })) {
    notes.once({ kind: 'removed-here' });
    seen.off = true;
    return 'done';
  }
  // a removed list a newer app wrote may name a removal this app can't read: nothing more is read or applied until the
  // update, so no line of a device removed there is taken here meanwhile (what the readable lists say is kept above);
  // and nothing of this device is sealed or sent either (R6-1): the S it holds may be one that removed device holds,
  // and this device may itself be the one removed there
  if (newerRemoved) {
    seen.updateApp = true;
    seen.sendNothing = true;
    return 'done';
  }

  // 4. a new S boxed to this device; and what every skey file says (who holds each version), which currentS needs
  const infos = new Set((await store.skeys()).map(i => `${i.sId}|${i.writer.nameId}`));
  for (const f of ofKind('skey')) {
    const sId = f.p.sId!;
    if (keys.s.has(sId) && infos.has(`${sId}|${f.p.nameId!}`)) continue;
    const bytes = await read(f.id);
    if (bytes === undefined) continue;
    const r = await openSkey(bytes, { tag, nameIdFromFile: f.p.nameId!, sIdFromFile: sId, s: keys, certByName, removed, now: ctx.now() },
      { device: ctx.cert.device, nameId, keys: ctx.me });
    if ('refused' in r) {
      if (r.refused === 'version') seen.updateApp = true;   // a newer app's skey file: read again after the update
      continue;   // 'time' and 'key' are read again next time
    }
    live();
    await store.keepSkeys([r.info]);
    infos.add(`${sId}|${f.p.nameId!}`);
    // given to other devices only, or held already: nothing to keep
    if (r.key === undefined || keys.s.has(sId)) {
      r.key?.key.fill(0);
      continue;
    }
    if (ctx.receiveKey === undefined || ctx.signal?.aborted === true) {
      if (ctx.receiveKey === undefined && ctx.signal?.aborted !== true) ctx.keyWaits?.({ id: r.key.id, madeAt: r.key.madeAt, key: r.key.key.slice() });
      r.key.key.fill(0);
      live();
      // a device without the words can't keep a new S yet (its copy is re-made with one confirmation, a later step):
      // it says so, so files under the new S waiting are never shown only as catching up (R5-6)
      if (ctx.receiveKey === undefined) notes.once({ kind: 'new-key-waits' });
      continue;
    }
    keys = await ctx.receiveKey(r.key);
    seen.vaultChanged = true;
  }
  if (notYet.length > 0 && keys !== ctx.keys) await readCerts(notYet.splice(0));
  for (const device of certDisputes(certs)) notes.once({ kind: 'disputed', device });

  // 5–6. every other device's manifest, then its files not yet applied
  const held: HeldAuthority = { certs, watermarks: lineWatermarks(removed) };
  // a manifest of it read: its place, and no longer unread (C-5)
  const keepPeer = async (peerName: string, p: PeerState): Promise<void> => {
    live();
    const before = state.peers[peerName];
    const next: SyncState = { ...withUnread(state, peerName, undefined), peers: { ...state.peers, [peerName]: p }, listed: before?.seq === p.seq ? state.listed : false };
    await store.save(next);
    state = next;
  };
  /** C-5: its manifest could not be opened here: kept, so a removal of it says its newest changes never reached here */
  const keepUnread = async (peerName: string, why: UnreadManifest): Promise<void> => {
    if (state.unread?.[peerName] === why) return;
    live();
    const next = withUnread(state, peerName, why);
    await store.save(next);
    state = next;
  };

  const joinSeen = await store.joinSeen();
  const pullPeer = async (peerName: string, cert: Certificate): Promise<void> => {
    const peer = state.peers[peerName];
    // the seen vector a join by approval was answered with: no manifest below it, in step only once it is reached (R2-19)
    const floor = joinSeen[peerName];
    let best: { readonly m: Manifest; readonly id: string } | undefined;
    const refusals: ManifestRefusal[] = [];
    /** reads one file as this device's manifest; false when Drive no longer has it */
    const tryRead = async (id: string): Promise<boolean> => {
      const bytes = await read(id);
      if (bytes === undefined) return false;
      const lastSeq = peer?.seq ?? floor;
      const m = await readManifest(bytes, { tag, nameIdFromFile: peerName, certByName, s: keys, lastSeq: lastSeq === undefined ? undefined : Math.max(lastSeq, floor ?? 0) });
      if ('refused' in m) refusals.push(m.refused);
      else if (best === undefined || m.seq > best.m.seq || (m.seq === best.m.seq && id > best.id)) best = { m, id };
      return true;
    };
    // by the id kept once found (a fresh listing may lag), and every other file of that name listed: a newer app may
    // write its manifest to a file of its own beside the one kept here, which still opens (R6-6)
    const keptId = peer?.manifestId;
    if (keptId !== undefined) await tryRead(keptId);
    for (const f of ofKind('manifest').filter(f => f.p.nameId === peerName && f.id !== keptId)) await tryRead(f.id);
    if (refusals.includes('version')) {
      // a newer app's manifest, whatever else of that name still opens: nothing of this device until the update, its
      // place kept, no fault said (never applied past the newer file); kept as unread (C-5)
      seen.updateApp = true;
      await keepUnread(peerName, 'version');
      return;
    }
    if (best === undefined) {
      if (refusals.length === 0) return;   // no manifest yet
      const rejoining = peer !== undefined && cert.serial > peer.serial && refusals.every(r => r === 'signature' || r === 'cert');
      // below the seen vector this device joined with: the folder hasn't caught up with what its approver had read
      const belowJoin = peer === undefined && floor !== undefined && refusals.every(r => r === 'rollback');
      if (refusals.includes('key') || rejoining || belowJoin) {
        seen.behind = true;   // under an S not held yet, or signed with the keys it had before a re-join: waited for
        // C-5: under an S not held, its newest changes can't reach here yet (one that opens with an unread sibling is
        // read as before: a stale file under an S never held must not say "behind" for good)
        if (refusals.includes('key')) await keepUnread(peerName, 'key');
        return;
      }
      notes.refusedOnce({ device: cert.device });
      return;
    }
    const { m, id } = best;
    let p: PeerState = {
      manifestId: id, seq: Math.max(m.seq, peer?.seq ?? 0), serial: m.serial, applied: peer?.applied ?? { seg: 0, relay: 0 },
      ...(peer?.through !== undefined ? { through: peer.through } : {}),
    };
    if (peer === undefined || peer.manifestId !== p.manifestId || peer.seq !== p.seq || peer.serial !== p.serial || state.unread?.[peerName] !== undefined) {
      await keepPeer(peerName, p);
    }
    for (const kind of KINDS) {
      const authority = segmentAuthority(kind, m.device, held);
      const due = m.entries.filter(e => e.kind === kind && e.n > p.applied[kind]).sort((a, b) => a.n - b.n);
      for (const entry of due) {
        const passed = (): PeerState => ({ ...p, applied: { ...p.applied, [kind]: entry.n } });
        if ('refused' in authority) {
          // refused whole: its writer's kind never changes, so it never becomes readable; said once, passed
          notes.refusedOnce({ device: m.device });
          await keepPeer(peerName, (p = passed()));
          continue;
        }
        const bytes = await read(entry.fileId);
        if (bytes === undefined) {
          seen.behind = true;   // not there (replaced by a rewrite since that manifest): its newer manifest comes next time
          return;
        }
        const rows = await readSegment(bytes, entry, keys, { tag, nameId: peerName });
        if ('refused' in rows) {
          if (rows.refused === 'key') {
            seen.behind = true;   // under an S this device doesn't hold yet
            return;
          }
          if (rows.refused === 'version') {
            // a newer app's file, as a newer app's line below: the cursor stays here and it is read again after the update,
            // never passed over (passed, its lines would be missed for good)
            seen.updateApp = true;
            return;
          }
          notes.refusedOnce({ device: m.device });
          await keepPeer(peerName, (p = passed()));
          continue;
        }
        live();
        const r = await store.apply(rows, { ...authority, originDevice: ctx.originDevice });
        if (r.kind === 'Locked') throw new Stopped();
        if (r.kind === 'QuotaFull') {
          seen.behind = true;   // this device's storage is full: nothing more is applied now
          throw new LocalFull();
        }
        if (r.kind !== 'Saved') throw new Error(`received lines were not applied: ${r.kind}`);
        const out = r.value;
        if (out.refused > 0) notes.refusedOnce({ device: m.device });
        if (out.kind === 'stopped') {
          // a newer app wrote it: what came before is kept, the cursor stays here, this device's other files wait
          seen.updateApp = true;
          return;
        }
        await keepPeer(peerName, (p = passed()));
      }
    }
    // every file this manifest names is applied (or passed): applied through its sequence, what a removal takes (R6-2)
    if (p.through !== m.seq) await keepPeer(peerName, (p = { ...p, through: m.seq }));
  };

  const peerNames = new Set([...ofKind('manifest').map(f => f.p.nameId!), ...Object.keys(state.peers)]);
  try {
    for (const peerName of [...peerNames].sort()) {
      if (peerName === nameId || isRemoved(removed, { nameId: peerName })) continue;
      const cert = certByName(peerName);
      if (cert === undefined) {
        seen.behind = true;   // its certificate isn't there yet (listed late, or mid-join)
        continue;
      }
      if (held.watermarks.has(cert.device)) continue;   // removed: its own files are never read
      await pullPeer(peerName, cert);
    }
  } catch (e) {
    if (!(e instanceof LocalFull)) throw e;
    return 'done';
  }

  // 7. a full device adopts newer copies of M from the other devices' vault files
  if (ctx.master !== undefined) {
    let { row, held: copies } = await store.copies();
    for (const f of ofKind('vault')) {
      if (f.p.nameId === nameId) continue;
      const bytes = await read(f.id);
      if (bytes === undefined) continue;
      const r = await adoptWraps(row, ctx.master, bytes, copies, { removed, now: ctx.now() });
      if ('refused' in r) {
        // a newer app's vault file may carry a passphrase change or a copy of M this app can't read: said, never passed
        // over in silence, and read again after the update (R6-3); not of this master key, a removed writer, or ahead of
        // this clock: passed
        if (r.refused === 'version') seen.updateApp = true;
        continue;
      }
      const sameAt = r.at === undefined ? copies.at === undefined : copies.at !== undefined && r.at.t === copies.at.t && r.at.c === copies.at.c;
      if (!r.changed && sameAt) continue;
      live();
      const kept = await store.keepCopies({ wraps: r.wraps, at: r.at, generation: r.generation }, row.generation);
      if (kept.kind === 'Locked') throw new Stopped();
      if (kept.kind !== 'Saved') {
        seen.behind = true;   // the row changed meanwhile: read again next time
        break;
      }
      ({ row, held: copies } = await store.copies());
      if (r.changed) {
        if (r.first !== true) notes.once({ kind: 'passphrase-changed' });
        seen.vaultChanged = true;
      }
    }
  }

  // what waits for an update: one calm note, never a pause (0.3.0 asks A1, A3)
  if ((await store.waiting()) > 0) notes.once({ kind: 'waiting-for-update' });
  if (await store.takeRefusedAfterUpdate()) notes.once({ kind: 'refused-after-update' });
  return 'done';
}

const kept = (b: SignedBlob) => ({ body: toBase64url(b.body), sig: toBase64url(b.sig) });

/** `state` with `peerName`'s unread mark set to `why`, or dropped (C-5); no `unread` at all once none is left. */
function withUnread(state: SyncState, peerName: string, why: UnreadManifest | undefined): SyncState {
  const rest = Object.entries(state.unread ?? {}).filter(([n]) => n !== peerName);
  const marks = why === undefined ? rest : [...rest, [peerName, why] as const];
  const { unread: _dropped, ...base } = state;
  return marks.length > 0 ? { ...base, unread: Object.fromEntries(marks) } : base;
}

/** This device's own storage is full: the pull stops where it is, everything applied so far kept. */
class LocalFull extends Error {}
