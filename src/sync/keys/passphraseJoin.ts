import type { Result } from '../../record/results.ts';
import { sortedJson } from '../../vault/aad.ts';
import { CipherError, type Secret } from '../../vault/cipher.ts';
import type { KekSecret } from '../../vault/kdf.ts';
import { importMaster, openKeys, SecretError, unwrapMaster } from '../../vault/keys.ts';
import type { Random } from '../../vault/random.ts';
import { readCode } from '../../vault/recovery.ts';
import type { StoredVault, StoredWrap } from '../../vault/stored.ts';
import type { Unopened } from '../../vault/vault.ts';
import type { Hlc } from '../merge/hlc.ts';
import { readCertFile } from '../format/certFile.ts';
import { fileName, isNameId, newNameId, parseName, vaultTag, type ParsedName } from '../format/names.ts';
import { isRemoved, mergeRemoved, readRemovedFile, type RemovedEntry } from '../format/removed.ts';
import { FileRefused } from '../format/sealed.ts';
import { newestVaultFile, readVaultFile, type ReadVaultFile, type VaultFileHeader } from '../format/vaultFile.ts';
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

interface Candidate {
  readonly name: ParsedName;
  readonly read: ReadVaultFile;
}

type Attempt = { readonly raw: Uint8Array<ArrayBuffer>; readonly row: StoredVault } | 'wrong' | 'newer' | 'damaged';

const jwkText = (k: JsonWebKey | undefined): string => (k ? sortedJson({ kty: k.kty, crv: k.crv, x: k.x, y: k.y }) : '');
const invalid = (reason: string): Result<never> => ({ kind: 'Invalid', reason });

/** What was typed as the secret a copy of M opens under, or undefined for text that is no recovery code. */
function kekOf(secret: Secret): KekSecret | undefined {
  if (secret.method === 'passphrase') return { passphrase: secret.text };
  const read = readCode(secret.text);
  return read.ok ? { code: read.bytes } : undefined;
}

/** M from a vault file's copy, and its row opened under M; or why not. */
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
    return { raw, row: await c.read.open(base) };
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

/**
 * Joins this device to the vault in the folder whose newest vault file opens with what was typed. Answers
 * `WrongSecret` when it opens none (nothing is made: no device id, no keys), `Refused` 'newer-app' when
 * the only files it could have tried need a newer app, `Refused` 'damaged' when it opened a copy of M
 * but not the row with it, and `Invalid` (with one of the reasons above) when the vault can't be joined
 * this way. When the passphrase opens two vaults' files (a vault left behind beside the one in use), the
 * one whose newest file changed its copies last is joined.
 */
export async function passphraseJoin(folder: FolderView, secret: Secret, random: Random, ids: PassphraseJoinIds): Promise<Result<PassphraseJoined> | Unopened> {
  const names = (await folder.list()).map(parseName).filter((p): p is ParsedName => p !== undefined);
  const { files, newer } = await vaultFiles(folder, names);
  const newest: Candidate[] = [];
  for (const tag of new Set(files.map(f => f.read.header.tag))) {
    const top = newestVaultFile(files.map(f => f.read.header), tag);
    const c = files.find(f => f.read.header === top);
    if (c) newest.push(c);
  }
  if (newest.length === 0) return newer ? { kind: 'Refused', reason: 'newer-app' } : invalid(NO_VAULT);
  // the vault whose copies changed last first, so the first that opens is the one joined
  newest.sort((a, b) => laterFirst(a.read.header, b.read.header));

  let opened: { readonly c: Candidate; readonly raw: Uint8Array<ArrayBuffer>; readonly row: StoredVault } | undefined;
  let failure: 'wrong' | 'newer' | 'damaged' = newer ? 'newer' : 'wrong';
  for (const c of newest) {
    const tried = await attempt(c, secret);
    if (typeof tried === 'object') {
      opened = { c, ...tried };
      break;
    }
    if (tried === 'damaged' || (tried === 'newer' && failure === 'wrong')) failure = tried;
  }
  if (!opened) return failure === 'wrong' ? { kind: 'WrongSecret' } : { kind: 'Refused', reason: failure === 'newer' ? 'newer-app' : 'damaged' };

  const { raw } = opened;
  let done = false;
  try {
    const result = await finish(folder, names, opened.c, opened.row, raw, random, ids);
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

function laterFirst(a: VaultFileHeader, b: VaultFileHeader): number {
  if (a.at[0] !== b.at[0]) return b.at[0] - a.at[0];
  if (a.at[1] !== b.at[1]) return b.at[1] - a.at[1];
  return a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0;
}

/** Everything after M opened the row: the row's keys, the identity, the certificates, the device keys. */
async function finish(folder: FolderView, names: readonly ParsedName[], c: Candidate, row: StoredVault, raw: Uint8Array<ArrayBuffer>,
  random: Random, ids: PassphraseJoinIds): Promise<Result<PassphraseJoined>> {
  const { tag } = c.read.header;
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

  const folderRemoved = await removedLists(folder, names, tag, sync);
  const removedEntries = mergeRemoved(rejoin ? local?.removed ?? [] : [], ...folderRemoved.map(f => f.entries));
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
      removed: folderRemoved.map(f => f.blob), removedEntries,
      seen: rejoin && local ? { ...local.seen } : {}, atRest: { kind: 'full', master: raw, devkeys },
      wraps: c.read.header.wraps, wrapsAt: { t: c.read.header.at[0], c: c.read.header.at[1] },
    },
  };
}
