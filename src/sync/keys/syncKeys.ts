import type { Result } from '../../record/results.ts';
import { CipherError, type Secret } from '../../vault/cipher.ts';
import { toBase64url } from '../../vault/encoding.ts';
import { ID_BYTES, KEY_BYTES } from '../../vault/gcm.ts';
import { importMaster, openSigningKey, openSyncKey, VK_ALG, wrapSigningKey, wrapSyncKey } from '../../vault/keys.ts';
import type { Random } from '../../vault/random.ts';
import type { StoredSigningKey, StoredSyncKey, StoredVault } from '../../vault/stored.ts';
import { withRawMasterKey, type Unopened, type VaultRowsIn } from '../../vault/vault.ts';
import { PURPOSES } from '../../vault/purposes.ts';

// The sync key S and the vault signing key VK, kept in the vault row under the master key M.
// S seals every file this vault puts into Drive. Every version of it is kept, so a file sealed
// under an older one still opens; new files use the current one. VK signs device certificates and
// the removed list. Its private half opens only under M, so only a full device can sign with it;
// its public half is plain, so any device can check a signature. Both are made when sync is first
// turned on, which needs the passphrase or the recovery code once, the only door to M. Every
// change to the vault row moves its generation on by one.
//
// Which version new files are sealed under is not this module's to say (R3-2): it is the newest version no removed
// device can hold (removal.ts, currentS), and opening the keys never picks one. A set of keys seals only once that
// choice is passed through sealingKeys; every writer of the format refuses a set without one, so no file is ever
// sealed under a version simply because it is the newest (a version a removed device made or was given can be).

/** The keys sync uses while the vault is open. None of them can be read back out. */
export interface SyncKeys {
  /** every version of S, by id */
  readonly s: ReadonlyMap<string, CryptoKey>;
  /** the id of the version new files are sealed under, chosen by currentS through sealingKeys; absent = this set only reads */
  readonly current?: string;
  readonly vkPub: CryptoKey;
  /** full devices only: a device without M never holds it */
  readonly vkPriv?: CryptoKey;
}

const SIG = { name: 'ECDSA', hash: 'SHA-256' } as const;
const PROBE = new TextEncoder().encode(PURPOSES.vkProbe);

/** Whether sync has been turned on for this vault: it holds S and VK. */
export function syncIsOn(vault: StoredVault): boolean {
  return vault.keys.s !== undefined || vault.keys.v !== undefined;
}

const newId = (random: Random): string => toBase64url(random(ID_BYTES));
const damaged = () => new CipherError('damaged');

/** VK's public half from the row: exactly an EC P-256 public key, with no private part. */
async function importVkPub(pub: unknown): Promise<CryptoKey> {
  if (typeof pub !== 'object' || pub === null) throw damaged();
  const { kty, crv, x, y, ...rest } = pub as Record<string, unknown>;
  if (kty !== 'EC' || crv !== 'P-256' || typeof x !== 'string' || typeof y !== 'string' || Object.keys(rest).length > 0) throw damaged();
  try {
    return await crypto.subtle.importKey('jwk', { kty, crv, x, y }, VK_ALG, true, ['verify']);
  } catch {
    throw damaged();
  }
}

/** The row's sync keys, checked for shape: at least one S version, no id used twice or shared with W, R or VK. */
function syncWraps(vault: StoredVault): { readonly s: readonly StoredSyncKey[]; readonly v: StoredSigningKey } {
  const { s, v } = vault.keys;
  if (s === undefined || v === undefined) throw new Error('sync is not on for this vault');
  if (!Array.isArray(s) || s.length === 0 || typeof v !== 'object' || v === null) throw damaged();
  const ids = [vault.keys.w.id, vault.keys.r.id, v.id, ...s.map(x => x.id)];
  if (ids.some(id => typeof id !== 'string' || id === '') || new Set(ids).size !== ids.length) throw damaged();
  if (s.some(x => typeof x.made_at !== 'number' || !Number.isFinite(x.made_at))) throw damaged();
  return { s, v };
}

/**
 * Opens every version of S and both halves of VK under M. Rejects with a CipherError: 'other-vault'
 * if the row names another master key, 'newer-app' for an envelope this app can't read, and
 * 'damaged' for anything else, including a master key that isn't this vault's and a public half
 * that isn't the private half's own.
 */
export async function openSyncKeys(master: CryptoKey, vault: StoredVault): Promise<SyncKeys> {
  const wraps = syncWraps(vault);
  const opened = await Promise.all(wraps.s.map(async x => [x.id, await openSyncKey(master, vault.kid, x.id, x.wrap)] as const));
  const vkPriv = await openSigningKey(master, vault.kid, wraps.v.id, wraps.v.wrap);
  const vkPub = await importVkPub(wraps.v.pub);
  const sig = await crypto.subtle.sign(SIG, vkPriv, PROBE);
  if (!(await crypto.subtle.verify(SIG, vkPub, sig, PROBE))) throw damaged();
  return { s: new Map(opened), vkPub, vkPriv };
}

/**
 * The same keys, sealing under `sId`: the version currentS chose (removal.ts). Throws for undefined (no version is safe:
 * a full device makes another first, planRekey) and a TypeError for a version not held.
 */
export function sealingKeys<K extends Pick<SyncKeys, 's'>>(keys: K, sId: string | undefined): K & { readonly current: string } {
  if (sId === undefined) throw new Error('no sync key version is safe to seal under: a full device makes another first (planRekey)');
  if (!keys.s.has(sId)) throw new TypeError('that sync key version is not held');
  return { ...keys, current: sId };
}

/** The version a writer seals under and its key. Throws a TypeError for a set with no sealing version chosen (sealingKeys). */
export function sealingVersion(keys: Pick<SyncKeys, 's' | 'current'>): { readonly id: string; readonly key: CryptoKey } {
  if (keys.current === undefined) throw new TypeError('no sealing version chosen: pass the keys through sealingKeys(currentS(...))');
  const key = keys.s.get(keys.current);
  if (!key) throw new TypeError('the sealing version is not held');
  return { id: keys.current, key };
}

/**
 * Turns sync on: makes the first S and VK, wrapped under M, and names this device as the vault's
 * origin (the one whose version-1 change lines are accepted). M is met only inside
 * withRawMasterKey, after the passphrase or the recovery code is typed again. The new row is opened
 * back under M before it is returned, so a row that wouldn't open is never stored. The record
 * stores the row; this writes nothing.
 */
export async function enableSync(rows: VaultRowsIn, auth: Secret, deviceId: string, random: Random, now: number): Promise<Result<StoredVault> | Unopened> {
  if (syncIsOn(rows.vault) || rows.vault.sync_origin !== undefined) return { kind: 'Invalid', reason: 'sync is already on' };
  if (deviceId === '') return { kind: 'Invalid', reason: 'no device id' };
  const done = await withRawMasterKey(rows, auth, async raw => syncRowUnder((await importMaster(raw)).master, rows.vault, deviceId, random, now));
  return done.kind === 'Done' ? { kind: 'Saved', value: done.value } : done;
}

/**
 * enableSync's row, made under M's AES import already held (turning sync on opens M once for the row, the device keys
 * and the certificate, plan Task 5.3): the first S and VK wrapped under M, this device named the origin, one
 * generation on, opened back before it is returned. Rejects if sync is already on for the row.
 */
export async function syncRowUnder(master: CryptoKey, vault: StoredVault, deviceId: string, random: Random, now: number): Promise<StoredVault> {
  if (syncIsOn(vault) || vault.sync_origin !== undefined) throw new Error('sync is already on');
  if (deviceId === '') throw new TypeError('no device id');
  const { kid } = vault;
  const sId = newId(random), vId = newId(random);
  const s: StoredSyncKey = { id: sId, wrap: await wrapSyncKey(master, kid, sId, random(KEY_BYTES), random), made_at: now };
  const vk = await crypto.subtle.generateKey(VK_ALG, true, ['sign', 'verify']);
  const { x, y } = await crypto.subtle.exportKey('jwk', vk.publicKey);
  const v: StoredSigningKey = { id: vId, wrap: await wrapSigningKey(master, kid, vId, vk.privateKey, random), pub: { kty: 'EC', crv: 'P-256', x, y } };
  const next: StoredVault = {
    ...vault,
    generation: vault.generation + 1,
    keys: { ...vault.keys, s: [s], v },
    sync_origin: deviceId,
    updated_at: now,
  };
  await openSyncKeys(master, next);
  return next;
}

/**
 * A new version of S (S′), wrapped under M beside every older one, which all stay readable. It is
 * made later than every version before it, even when the wall clock is behind. Rejects if sync is
 * off, or with a CipherError if M doesn't open the row's keys.
 */
export async function addSyncKey(master: CryptoKey, vault: StoredVault, random: Random, now: number): Promise<StoredVault> {
  const { s } = syncWraps(vault);
  await openSyncKeys(master, vault);
  const id = newId(random);
  const made = Math.max(now, ...s.map(x => x.made_at + 1));
  const added: StoredSyncKey = { id, wrap: await wrapSyncKey(master, vault.kid, id, random(KEY_BYTES), random), made_at: made };
  const next: StoredVault = { ...vault, generation: vault.generation + 1, keys: { ...vault.keys, s: [...s, added] }, updated_at: now };
  await openSyncKeys(master, next);
  return next;
}

/**
 * A version of S made elsewhere (an S′ another full device boxed to this one, design §3.2), wrapped under M beside
 * the row's own and kept with the time it was made there. The raw bytes are zero-filled. A version the row already
 * holds by that id gives the row back unchanged. Rejects if sync is off, for a key that isn't 32 bytes or an id that
 * is W's, R's or VK's, or with a CipherError if M doesn't open the row's keys.
 */
export async function addReceivedSyncKey(master: CryptoKey, vault: StoredVault, version: { readonly id: string; readonly madeAt: number; readonly key: Uint8Array<ArrayBuffer> }, random: Random, now: number): Promise<StoredVault> {
  try {
    const { s } = syncWraps(vault);
    if (s.some(x => x.id === version.id)) return vault;
    if (version.key.length !== KEY_BYTES || typeof version.id !== 'string' || version.id === '' || !Number.isSafeInteger(version.madeAt) || version.madeAt < 0) {
      throw new TypeError('not a sync key version');
    }
    await openSyncKeys(master, vault);
    const added: StoredSyncKey = { id: version.id, wrap: await wrapSyncKey(master, vault.kid, version.id, version.key.slice(), random), made_at: version.madeAt };
    const next: StoredVault = { ...vault, generation: vault.generation + 1, keys: { ...vault.keys, s: [...s, added] }, updated_at: now };
    await openSyncKeys(master, next);
    return next;
  } finally {
    version.key.fill(0);
  }
}

