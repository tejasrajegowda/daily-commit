import type { Result } from '../../record/results.ts';
import { sortedJson } from '../../vault/aad.ts';
import { CipherError, type Secret } from '../../vault/cipher.ts';
import type { KekSecret } from '../../vault/kdf.ts';
import { importMaster, openKeys, openSyncKey, SecretError, unwrapMaster } from '../../vault/keys.ts';
import { toBase64url } from '../../vault/encoding.ts';
import type { Random } from '../../vault/random.ts';
import { readCode } from '../../vault/recovery.ts';
import type { StoredSyncKey, StoredVault, StoredWrap } from '../../vault/stored.ts';
import type { Unopened } from '../../vault/vault.ts';
import type { Hlc } from '../merge/hlc.ts';
import { readCertFile } from '../format/certFile.ts';
import { fileName, isNameId, newNameId, parseName, vaultTag, type ParsedName } from '../format/names.ts';
import { isRemoved, mergeRemoved, readRemovedFile, verifyRemoved, type RemovedEntry } from '../format/removed.ts';
import { FileRefused } from '../format/sealed.ts';
import { laterCopies, readVaultFile, sameWrap, type ReadVaultFile, type VaultFileBody } from '../format/vaultFile.ts';
import { currentCerts, signCert, verifyCert, type Certificate, type SignedBlob } from './cert.ts';
import { devicePublicJwks, makeDeviceKeys, sealDeviceKeys } from './deviceKeys.ts';
import type { JoinResult, LocalIdentity } from './joinFlow.ts';
import { openSyncKeys, syncIsOn, type SyncKeys } from './syncKeys.ts';

// Joining by passphrase (or the recovery code) from the Drive folder alone (design §3.4, F1): the way back
// in for a full device when no enrolled device is at hand. The new device reads every vault file in the
// folder, takes the newest of each vault, and tries what was typed on it, exactly as a backup is
// restored: the copies of M are in the vault file's plain header. Under M it opens the vault row: W, R,
// every S version and VK. With S it reads the certificate files of that vault, each checked against VK,
// makes its own device keys and certifies itself with VK, whose private half only M opens, so only a
// full device can. It reads only: the caller stores the result, enrols its own unlock with M, and uploads
// its certificate and vault file. A words-off device never joins this way (the passphrase would bring M
// onto it, §3.3).
//
// A re-join (R2-9): a device whose own unlock is gone, holding its record of this same vault (same tag,
// same id, same VK), keeps its record, device id and name id and takes the serial above every
// certificate its device id has in the folder.
//
// Limits, said plainly: no other device vouches for what the folder holds, so there is no seen vector to
// hold the folder to (a joiner by approval gets the approver's, R2-19); the joiner starts with what it
// had (a re-join's own seen) or nothing.
//
// Which file, and what is taken from the vault's files (R3-5): when the record's own vault is in the folder it is the
// only one tried, so another vault the same passphrase opens (one a removed full device can make) never wins a
// re-join, not even with an old passphrase; a device with a record of a vault not in the folder may still join another. Within a vault the secret is tried on the newest file first,
// then the older ones. Once one opens, every other file of that vault is opened under the same M: the row is the
// newest file's, with every S version any of them holds that opens under M (a device that changed the passphrase
// apart may not have had a newer S yet), the copies of M are the latest by their sealed reading, and the removed
// lists of every file are read. A secret that opens only copies older than the latest joins nothing: it answers
// OLD_SECRET ("the passphrase was changed on another device; use the new one") instead of "wrong".
//
// The removed lists in the folder are read under S, each checked against VK (one that fails is left out), and joined
// with what a re-joining record kept: a removed device never re-joins under its old id (a removed full device that
// still knows the passphrase can join as a new device: the passphrase is the root of trust, by design). Removed
// devices' certificates are kept among the certificates handed on: their lines still arrive, through relays, and are
// judged by those certificates up to their watermarks (§3.5, §3.6).

/** The Drive folder as a joiner sees it: every file name, and a file's bytes by name. */
export interface FolderView {
  list(): Promise<readonly string[]>;
  read(name: string): Promise<Uint8Array | undefined>;
}

export interface PassphraseJoinIds {
  /** a new device id (uuid v7), for a device that isn't re-joining; asked for only once what was typed has opened the vault */
  readonly newDeviceId: () => string;
  /** what this device's record knows, when it has one: a join under this vault's tag is a re-join */
  readonly local?: LocalIdentity;
}

/** A finished passphrase join: what a join by approval gives, plus the copies of M the vault file held. */
export interface PassphraseJoined extends JoinResult {
  /** the passphrase copy and the recovery-code copy, to store as this device's own */
  readonly wraps: readonly StoredWrap[];
  /** the reading of when those copies last changed (the vault file's `at`), for adoptWraps later */
  readonly wrapsAt: Hlc;
}

export const NO_VAULT = 'no vault file in the folder';
export const NOT_SYNCED = 'the vault in the folder has no sync keys';
export const OTHER_VAULT = 'the folder\'s vault is not this device\'s vault';
export const STALE = 'the folder\'s vault row is older than this device\'s';
export const WORDS_OFF_DEVICE = 'a device without words joins only by approval';
export const IDENTITY = 'another device holds this name id';
export const REMOVED_DEVICE = 'this device was removed: it can join again only as a new device';
export const OLD_SECRET = 'this opens older copies of the vault only: the passphrase or code was changed on another device; use the new one';

interface Candidate {
  readonly name: ParsedName;
  readonly read: ReadVaultFile;
}

type Failure = 'wrong' | 'newer' | 'damaged';
type Attempt = { readonly raw: Uint8Array<ArrayBuffer>; readonly base: CryptoKey; readonly body: VaultFileBody } | Failure;

/** A vault the secret opened: M, the newest file's row with every S version found, the latest copies, every list. */
interface OpenedVault {
  readonly tag: string;
  readonly raw: Uint8Array<ArrayBuffer>;
  readonly row: StoredVault;
  readonly latest: VaultFileBody;
  readonly removed: readonly SignedBlob[];
  /** what was typed opens the latest copies, not only older ones */
  readonly current: boolean;
}

/** The worse of two failures: damaged, then needs a newer app, then wrong. */
const worse = (a: Failure, b: Failure): Failure => (a === 'damaged' || b === 'damaged' ? 'damaged' : a === 'newer' || b === 'newer' ? 'newer' : 'wrong');

const jwkText = (k: JsonWebKey | undefined): string => (k ? sortedJson({ kty: k.kty, crv: k.crv, x: k.x, y: k.y }) : '');
const blobKey = (b: SignedBlob): string => `${toBase64url(b.body)}.${toBase64url(b.sig)}`;
const invalid = (reason: string): Result<never> => ({ kind: 'Invalid', reason });

/** What was typed as the secret a copy of M opens under, or undefined for text that is no recovery code. */
function kekOf(secret: Secret): KekSecret | undefined {
  if (secret.method === 'passphrase') return { passphrase: secret.text };
  const read = readCode(secret.text);
  return read.ok ? { code: read.bytes } : undefined;
}

/** M from a vault file's copy, and its body opened under M; or why not. */
async function attempt(c: Candidate, secret: Secret): Promise<Attempt> {
  const wrap = c.read.header.wraps.find(w => w.method === secret.method);
  const kek = kekOf(secret);
  if (!wrap || !kek) return 'wrong';
  let raw: Uint8Array<ArrayBuffer>;
  try {
    raw = await unwrapMaster(wrap, kek);
  } catch (e) {
    if (e instanceof SecretError) return 'wrong';
    if (e instanceof CipherError) return e.failure === 'newer-app' ? 'newer' : 'damaged';
    throw e;
  } finally {
    if ('code' in kek) kek.code.fill(0);
  }
  try {
    const { base } = await importMaster(raw.slice());
    return { raw, base, body: await c.read.open(base) };
  } catch (e) {
    raw.fill(0);
    if (e instanceof FileRefused || e instanceof CipherError) return 'damaged';
    throw e;
  }
}

/** Every vault file in the folder whose header reads and agrees with its name, and whether one needed a newer app. */
async function vaultFiles(folder: FolderView, names: readonly ParsedName[]): Promise<{ readonly files: Candidate[]; readonly newer: boolean }> {
  const files: Candidate[] = [];
  let newer = false;
  for (const p of names) {
    if (p.kind !== 'vault' || p.nameId === undefined) continue;
    const bytes = await folder.read(fileName(p));
    if (!bytes) continue;
    try {
      const read = await readVaultFile(bytes);
      if (read.header.tag === p.tag && read.header.name === p.nameId) files.push({ name: p, read });
    } catch (e) {
      if (!(e instanceof FileRefused)) throw e;
      if (e.reason === 'version') newer = true;
    }
  }
  return { files, newer };
}

/** The removed lists of this vault in the folder, each checked against VK; any that fails is left out. */
async function removedLists(folder: FolderView, names: readonly ParsedName[], tag: string, sync: SyncKeys): Promise<{ entries: RemovedEntry[]; blob: SignedBlob }[]> {
  const out: { entries: RemovedEntry[]; blob: SignedBlob }[] = [];
  for (const p of names) {
    if (p.kind !== 'removed' || p.tag !== tag) continue;
    const bytes = await folder.read(fileName(p));
    if (!bytes) continue;
    const read = await readRemovedFile(bytes, { tag, s: sync, vkPub: sync.vkPub });
    if ('entries' in read) out.push(read);
  }
  return out;
}

/** The certificates of this vault in the folder, each checked against VK; any that fails is left out. */
async function folderCerts(folder: FolderView, names: readonly ParsedName[], tag: string, sync: SyncKeys, vaultId: string): Promise<{ cert: Certificate; blob: SignedBlob }[]> {
  const out: { cert: Certificate; blob: SignedBlob }[] = [];
  for (const p of names) {
    if (p.kind !== 'cert' || p.tag !== tag || p.nameId === undefined) continue;
    const bytes = await folder.read(fileName(p));
    if (!bytes) continue;
    const read = await readCertFile(bytes, { tag, nameIdFromFile: p.nameId, s: sync, vkPub: sync.vkPub, vaultId });
    if ('cert' in read) out.push(read);
  }
  return out;
}

/** Newest first, by what the plain header shows: the higher generation, then the larger name id. */
const newestFirst = (a: Candidate, b: Candidate): number =>
  b.read.header.generation - a.read.header.generation || (a.read.header.name < b.read.header.name ? 1 : a.read.header.name > b.read.header.name ? -1 : 0);

/** One vault's files tried with the secret, newest first; then every other file of it opened under the same M. */
async function openVault(files: readonly Candidate[], secret: Secret): Promise<OpenedVault | Failure> {
  const sorted = [...files].sort(newestFirst);
  const tried = new Set<string>();
  let failure: Failure = 'wrong';
  let got: { readonly c: Candidate; readonly raw: Uint8Array<ArrayBuffer>; readonly base: CryptoKey; readonly body: VaultFileBody } | undefined;
  for (const c of sorted) {
    const wrap = c.read.header.wraps.find(w => w.method === secret.method);
    const seen = wrap ? sortedJson(wrap) : '';
    if (tried.has(seen)) continue;                         // the same copy fails the same way: one slow stretch per copy
    tried.add(seen);
    const a = await attempt(c, secret);
    if (typeof a === 'object') {
      got = { c, ...a };
      break;
    }
    failure = worse(failure, a);
  }
  if (!got) return failure;
  const { row: first } = got.body;
  const bodies: { readonly c: Candidate; readonly body: VaultFileBody }[] = [{ c: got.c, body: got.body }];
  for (const c of sorted) {
    if (c === got.c) continue;
    try {
      const body = await c.read.open(got.base);
      if (body.row.vault_id === first.vault_id && body.row.kid === first.kid) bodies.push({ c, body });
    } catch (e) {
      if (!(e instanceof FileRefused)) throw e;          // not under this M, or damaged: not this vault's to use
    }
  }
  bodies.sort((a, b) => newestFirst(a.c, b.c));
  const newest = bodies[0]!.body;
  const latest = bodies.reduce((top, b) => (laterCopies(b.body, top) ? b.body : top), newest);
  const used = got.c.read.header.wraps.find(w => w.method === secret.method)!;
  const latestCopy = latest.wraps.find(w => w.method === secret.method);
  return {
    tag: got.c.read.header.tag, raw: got.raw, row: await withEveryS(got.raw, newest.row, bodies.map(b => b.body.row)), latest,
    removed: bodies.flatMap(b => b.body.removed), current: latestCopy !== undefined && sameWrap(latestCopy, used),
  };
}

/** The row with every S version the other rows of the vault hold that opens under M and takes no id the row uses. */
async function withEveryS(raw: Uint8Array<ArrayBuffer>, row: StoredVault, rows: readonly StoredVault[]): Promise<StoredVault> {
  const own = row.keys.s ?? [];
  const taken = new Set([row.keys.w.id, row.keys.r.id, ...(row.keys.v ? [row.keys.v.id] : []), ...own.map(s => s.id)]);
  const extra: StoredSyncKey[] = [];
  const { master } = await importMaster(raw.slice());
  for (const other of rows) {
    for (const s of other.keys.s ?? []) {
      if (taken.has(s.id)) continue;
      try {
        await openSyncKey(master, row.kid, s.id, s.wrap);
      } catch {
        continue;                                          // a wrap that doesn't open under M is not taken
      }
      taken.add(s.id);
      extra.push(s);
    }
  }
  if (extra.length === 0 || row.keys.s === undefined) return row;
  extra.sort((a, b) => (a.id < b.id ? -1 : 1));
  return { ...row, keys: { ...row.keys, s: [...own, ...extra] } };
}

/**
 * Joins this device to the vault in the folder whose files open with what was typed. Answers `WrongSecret`
 * when it opens none (nothing is made: no device id, no keys), `Invalid` OLD_SECRET when it opens only copies
 * older than a vault's latest, `Refused` 'newer-app' when the only files it could have tried need a newer app,
 * `Refused` 'damaged' when it opened a copy of M but not the file with it, and `Invalid` (with one of the
 * reasons above) when the vault can't be joined this way. The record's own vault, when in the folder, is the
 * only one tried; when the passphrase opens two other vaults (a vault left behind beside the one in use), the one whose copies changed
 * last is joined.
 */
export async function passphraseJoin(folder: FolderView, secret: Secret, random: Random, ids: PassphraseJoinIds): Promise<Result<PassphraseJoined> | Unopened> {
  const names = (await folder.list()).map(parseName).filter((p): p is ParsedName => p !== undefined);
  const { files, newer } = await vaultFiles(folder, names);
  if (files.length === 0) return newer ? { kind: 'Refused', reason: 'newer-app' } : invalid(NO_VAULT);
  const localTag = ids.local ? await vaultTag(ids.local.vaultId) : undefined;
  // a record's own vault in the folder is the only one tried: what was typed (an old passphrase too) never joins
  // another vault it happens to open, which anyone who knows it can make
  const all = [...new Set(files.map(f => f.read.header.tag))].sort();
  const tags = localTag !== undefined && all.includes(localTag) ? [localTag] : all;

  let failure: Failure = newer ? 'newer' : 'wrong';
  let old = false;
  const opened: OpenedVault[] = [];
  for (const tag of tags) {
    const got = await openVault(files.filter(f => f.read.header.tag === tag), secret);
    if (typeof got === 'string') { failure = worse(failure, got); continue; }
    if (!got.current) { old = true; got.raw.fill(0); continue; }
    opened.push(got);
  }
  const chosen = opened.reduce<OpenedVault | undefined>((top, o) => (!top || laterCopies(o.latest, top.latest) || (!laterCopies(top.latest, o.latest) && o.tag < top.tag) ? o : top), undefined);
  for (const o of opened) if (o !== chosen) o.raw.fill(0);
  if (!chosen) {
    if (old) return invalid(OLD_SECRET);
    return failure === 'wrong' ? { kind: 'WrongSecret' } : { kind: 'Refused', reason: failure === 'newer' ? 'newer-app' : 'damaged' };
  }

  const { raw } = chosen;
  let done = false;
  try {
    const result = await finish(folder, names, chosen, random, ids);
    done = result.kind === 'Saved';
    return result;
  } catch (e) {
    if (e instanceof CipherError) return { kind: 'Refused', reason: e.failure };
    throw e;
  } finally {
    // on success M's bytes go to the caller in the result (wipeJoinResult zero-fills them)
    if (!done) raw.fill(0);
  }
}

/** Everything after M opened the row: the row's keys, the identity, the certificates, the device keys. */
async function finish(folder: FolderView, names: readonly ParsedName[], v: OpenedVault, random: Random, ids: PassphraseJoinIds): Promise<Result<PassphraseJoined>> {
  const { tag, row, raw } = v;
  if (!syncIsOn(row) || row.sync_origin === undefined || row.keys.v === undefined) return invalid(NOT_SYNCED);
  // W and R, every S version and both halves of VK must open under M: a row that doesn't is refused here
  await openKeys(raw.slice(), row);
  const { master, base } = await importMaster(raw.slice());
  const sync = await openSyncKeys(master, row);
  const vkPriv = sync.vkPriv;
  if (!vkPriv) return invalid(NOT_SYNCED);

  const { local } = ids;
  const rejoin = local !== undefined && (await vaultTag(local.vaultId)) === tag;
  if (rejoin && local) {
    if (local.vaultId !== row.vault_id) return invalid(OTHER_VAULT);
    if (local.vkPub !== undefined && jwkText(local.vkPub) !== jwkText(row.keys.v.pub)) return invalid(OTHER_VAULT);
    if (row.generation < local.generation) return invalid(STALE);
    if (local.wordsOn === false) return invalid(WORDS_OFF_DEVICE);
  }
  const deviceId = rejoin && local ? local.deviceId : ids.newDeviceId();
  const nameId = rejoin && local ? local.nameId : newNameId(random);
  if (deviceId === '' || !isNameId(nameId)) throw new TypeError('passphrase join: a malformed device id or name id');

  // the folder's lists and the lists inside the vault's files (R3-6), each checked against VK
  const folderRemoved = await removedLists(folder, names, tag, sync);
  const lists = [...folderRemoved];
  const seenBlobs = new Set(lists.map(l => blobKey(l.blob)));
  for (const blob of v.removed) {
    if (seenBlobs.has(blobKey(blob))) continue;
    const entries = await verifyRemoved(blob, sync.vkPub);
    if (!Array.isArray(entries)) continue;
    seenBlobs.add(blobKey(blob));
    lists.push({ entries, blob });
  }
  const removedEntries = mergeRemoved(rejoin ? local?.removed ?? [] : [], ...lists.map(f => f.entries));
  if (isRemoved(removedEntries, { device: deviceId, nameId })) return invalid(REMOVED_DEVICE);

  const found = await folderCerts(folder, names, tag, sync, row.vault_id);
  if (found.some(f => (f.cert.nameId === nameId) !== (f.cert.device === deviceId))) return invalid(IDENTITY);
  const prior = currentCerts(found.map(f => f.cert)).get(deviceId);
  if (prior && !prior.wordsOn) return invalid(WORDS_OFF_DEVICE);
  const serial = Math.max(0, ...found.filter(f => f.cert.device === deviceId).map(f => f.cert.serial)) + 1;

  const made = await makeDeviceKeys();
  const pub = await devicePublicJwks(made.keys);
  const cert: Certificate = { device: deviceId, nameId, signPub: pub.sign, boxPub: pub.box, wordsOn: true, vaultId: row.vault_id, serial };
  const certBlob = await signCert(cert, vkPriv);
  const back = await verifyCert(certBlob, sync.vkPub, row.vault_id);
  if ('refused' in back) throw new Error('a certificate signed here did not verify');
  const devkeys = await sealDeviceKeys({ sign: made.pkcs8.sign, box: made.pkcs8.box }, base);

  const all = [...found, { cert: back, blob: certBlob }];
  const certs = currentCerts(all.map(f => f.cert));
  const blobOf = new Map(all.map(f => [sortedJson(f.cert), f.blob] as const));
  const certBlobs = [...certs.values()].map(x => blobOf.get(sortedJson(x))).filter((b): b is SignedBlob => b !== undefined);
  return {
    kind: 'Saved',
    value: {
      rejoin, vaultId: row.vault_id, origin: row.sync_origin, deviceId, nameId, wordsOn: true, vaultRow: row,
      vkPub: sync.vkPub, device: made.keys, cert: back, certBlob, certs, certBlobs,
      removed: lists.map(f => f.blob), removedEntries,
      seen: rejoin && local ? { ...local.seen } : {}, atRest: { kind: 'full', master: raw, devkeys },
      wraps: v.latest.wraps, wrapsAt: v.latest.at,
    },
  };
}
