import { CipherError, type Secret } from './cipher.ts';
import { encodeDataCopy, openDataCopy, zeroDataCopy, type DataCopy, type WordsOffKeys } from './dataCopy.ts';
import { fromBase64url, toBase64url } from './encoding.ts';
import { sameBytes, KEY_BYTES } from './gcm.ts';
import { openKeys, type OpenKeys } from './keys.ts';
import { MAX_DATA_BYTES, type CopyFlavour, type DeviceMode, type PluginStatus, type VaultPlugin } from './plugin.ts';
import { withRawMasterKey, type Unopened, type VaultRowsIn } from './vault.ts';

// Opening the vault through the phone, and changing how. A new mode is made from the master key
// (after the passphrase or recovery code is typed again), opened back and compared, and only then
// is the previous mode's copy deleted. Any device copy that doesn't open this vault's W and R,
// for example one left from before a restore, is deleted, and the passphrase is asked for.
//
// A words-off device (design §3.3) never holds the master key: its copies hold its data payload
// (vault/dataCopy.ts: R, every S, the pinned VK, its device keys), made from what its join brought,
// and it offers no passphrase box. A device keeps one flavour of copy: enrolling one flavour deletes
// every copy of the other.

/** The fewest digits an own code may have. */
export const MIN_CODE_DIGITS = 6;

/** The unlock choices on offer: whatever device copies exist, never a setting. */
export async function offeredModes(plugin: VaultPlugin): Promise<readonly DeviceMode[]> {
  return (await plugin.status()).modes;
}

/** The modes that may stay beside a newly enrolled one: a fingerprint lives inside own-code mode. */
function keepsBeside(mode: DeviceMode, other: DeviceMode): boolean {
  if (mode === 'phone-lock') return false;
  return other !== 'phone-lock';
}

/** What a mode's copy holds; a phone that names no flavour holds master copies (copies made before flavours). */
const flavourOf = (status: PluginStatus, mode: DeviceMode): CopyFlavour => status.flavours?.[mode] ?? 'master';

/** After a new copy of one flavour opened back: the copies it replaces, and every copy of the other flavour. */
async function removeReplaced(plugin: VaultPlugin, before: PluginStatus, mode: DeviceMode, flavour: CopyFlavour): Promise<void> {
  for (const other of before.modes) {
    if (other !== mode && (!keepsBeside(mode, other) || flavourOf(before, other) !== flavour)) await plugin.remove(other);
  }
}

/**
 * Whether the unlock screen offers the passphrase box. A words-off device never does: the passphrase
 * opens the master key, which would bring the words key onto it. It is words-off if its record says so
 * (`wordsOff`, which outlasts its copies) or if any copy it holds is a data copy.
 */
export async function offersPassphrase(plugin: VaultPlugin, wordsOff: boolean): Promise<boolean> {
  if (wordsOff) return false;
  const status = await plugin.status();
  return status.modes.every(mode => flavourOf(status, mode) === 'master');
}

export type EnrolResult =
  | { readonly kind: 'Enrolled' }
  | Unopened
  /** an own code must be at least six digits, and only digits */
  | { readonly kind: 'CodeTooShort' }
  /** a fingerprint can be added only within own-code mode */
  | { readonly kind: 'NeedsOwnCode' }
  /**
   * the new copy didn't open back to the same key. A mode set up for the first time is left off; a
   * mode set up again keeps working as before, because the phone keeps its copy until the new one
   * opens back. A copy that opened to some other key is never kept, and a fingerprint goes with its code.
   */
  | { readonly kind: 'NotVerified' };

const codeOk = (code: string | undefined): code is string => code !== undefined && new RegExp(`^[0-9]{${MIN_CODE_DIGITS},}$`).test(code);

/**
 * Makes the device copy for a mode, verifies it opens to the master key, then deletes the copies
 * the mode replaces. Own-code mode needs the code; changing the code is enrolling it again.
 */
export async function enrolMode(rows: VaultRowsIn, auth: Secret, plugin: VaultPlugin, mode: DeviceMode, code?: string): Promise<EnrolResult> {
  if (mode === 'own-code' && !codeOk(code)) return { kind: 'CodeTooShort' };
  const status = await plugin.status();
  const before = status.modes;
  if (mode === 'fingerprint' && !(before.includes('own-code') && flavourOf(status, 'own-code') === 'master')) return { kind: 'NeedsOwnCode' };
  const again = before.includes(mode) && flavourOf(status, mode) === 'master';   // set up again: the phone keeps the old copy until the new one opens back
  const done = await withRawMasterKey(rows, auth, (raw): Promise<EnrolResult> => masterInto(plugin, status, mode, raw, code, again, true));
  return done.kind === 'Done' ? done.value : done;
}

export type DataEnrolResult = Exclude<EnrolResult, Unopened>;

/**
 * A words-off device's copy for a mode (design §3.3): the data payload from its join (or from its own copy
 * opened again), made, opened back and compared byte for byte, then the copies it replaces deleted, every
 * master copy among them. Every key byte in `copy` is zero-filled whatever happens.
 */
export async function enrolData(plugin: VaultPlugin, mode: DeviceMode, copy: DataCopy, code?: string, replace = true): Promise<DataEnrolResult> {
  let payload: Uint8Array<ArrayBuffer> | undefined;
  try {
    if (mode === 'own-code' && !codeOk(code)) return { kind: 'CodeTooShort' };
    // the payload is made before the first await: whoever handed `copy` may zero-fill it at a lock meanwhile (R6-4), and
    // what is kept is then still the copy as handed, never zeros
    payload = encodeDataCopy(copy);
    const status = await plugin.status();
    if (mode === 'fingerprint' && !(status.modes.includes('own-code') && flavourOf(status, 'own-code') === 'data')) return { kind: 'NeedsOwnCode' };
    const again = status.modes.includes(mode) && flavourOf(status, mode) === 'data';
    await plugin.enrol(mode, toBase64url(payload), mode === 'own-code' ? code : undefined, 'data');
    const back = mode === 'own-code' ? await plugin.verifyCode(code ?? '') : await plugin.unwrap(mode);
    if (back.kind !== 'Data') {
      // backed out of, never took, or handed back a master key: a copy that isn't this payload is never kept
      if (!again || back.kind === 'Key') {
        await plugin.remove(mode);
        if (mode === 'own-code' && back.kind === 'Key') await plugin.remove('fingerprint');
      }
      return { kind: 'NotVerified' };
    }
    const bytes = payloadBytes(back.payload);
    const same = bytes !== undefined && sameBytes(bytes, payload);
    bytes?.fill(0);
    if (!same) {
      await plugin.remove(mode);
      if (mode === 'own-code') await plugin.remove('fingerprint');
      return { kind: 'NotVerified' };
    }
    if (replace) await removeReplaced(plugin, status, mode, 'data');
    return { kind: 'Enrolled' };
  } finally {
    payload?.fill(0);
    zeroDataCopy(copy);
  }
}

/** What a finished join hands the device unlock: a full device's raw M, or a words-off device's payload. */
export type JoinSecret =
  | { readonly kind: 'full'; readonly master: Uint8Array<ArrayBuffer> }
  | { readonly kind: 'words-off'; readonly copy: DataCopy };

/**
 * The device unlock a finished join sets up (design §3.4; ledger R5-9), in three moves the join drives:
 * - `enrol`: the chosen mode's copy made from what the join gave, opened back and compared; no other copy is touched
 *   yet. True once it opened back. Every key byte handed in is zero-filled whatever happens.
 * - `undo`: the record did not keep the join, so the device unlock goes back to what it was: the new copy is removed,
 *   and the copies of other modes, never touched, open as before. The phone keeps one copy per mode, so a copy this
 *   mode held before was replaced when the new one opened back and can't be put back: the new copy goes all the same,
 *   since it holds keys whose certificate the record doesn't keep.
 * - `settle`: the join is kept, so the copies the new one replaces go (a phone-lock copy stands alone, and a device
 *   keeps one flavour of copy).
 */
export interface JoinEnrolment {
  enrol(secret: JoinSecret): Promise<boolean>;
  undo(): Promise<void>;
  settle(): Promise<void>;
}

export function joinEnrolment(plugin: VaultPlugin, mode: DeviceMode, code?: string): JoinEnrolment {
  let made: CopyFlavour | undefined;
  return {
    async enrol(secret) {
      made = undefined;
      const flavour: CopyFlavour = secret.kind === 'full' ? 'master' : 'data';
      const r = secret.kind === 'full'
        ? await enrolMaster(plugin, mode, secret.master, code, false)
        : await enrolData(plugin, mode, secret.copy, code, false);
      if (r.kind !== 'Enrolled') return false;
      made = flavour;
      return true;
    },
    async undo() {
      if (made === undefined) return;
      made = undefined;
      await plugin.remove(mode);
      if (mode === 'own-code') await plugin.remove('fingerprint');
    },
    async settle() {
      if (made === undefined) return;
      await removeReplaced(plugin, await plugin.status(), mode, made);
    },
  };
}

/**
 * A copy of the master key for a mode from its raw bytes (a full device's join, design §3.4: the answer carries M),
 * opened back and compared; `replace` removes the copies it replaces once it opened back. The bytes are zero-filled.
 */
async function enrolMaster(plugin: VaultPlugin, mode: DeviceMode, raw: Uint8Array<ArrayBuffer>, code: string | undefined, replace: boolean): Promise<DataEnrolResult> {
  try {
    if (mode === 'own-code' && !codeOk(code)) return { kind: 'CodeTooShort' };
    const status = await plugin.status();
    if (mode === 'fingerprint' && !(status.modes.includes('own-code') && flavourOf(status, 'own-code') === 'master')) return { kind: 'NeedsOwnCode' };
    const again = status.modes.includes(mode) && flavourOf(status, mode) === 'master';
    return await masterInto(plugin, status, mode, raw, code, again, replace);
  } finally {
    raw.fill(0);
  }
}

/** Makes a mode's master copy from `raw`, opens it back and compares (enrolMode and a join share it). */
async function masterInto(plugin: VaultPlugin, status: PluginStatus, mode: DeviceMode, raw: Uint8Array, code: string | undefined, again: boolean, replace: boolean): Promise<DataEnrolResult> {
  await plugin.enrol(mode, toBase64url(raw), mode === 'own-code' ? code : undefined);
  const back = mode === 'own-code' ? await plugin.verifyCode(code ?? '') : await plugin.unwrap(mode);
  if (back.kind !== 'Key') {
    // backed out of, or the new copy never took: the phone dropped it, and a mode set up again still opens as before
    if (!again) await plugin.remove(mode);
    return { kind: 'NotVerified' };
  }
  const bytes = masterBytes(back.masterKey);
  const same = bytes !== undefined && sameBytes(bytes, raw);
  bytes?.fill(0);
  if (!same) {
    // a copy that opens to some other key is never kept, and the fingerprint can't stay without its code
    await plugin.remove(mode);
    if (mode === 'own-code') await plugin.remove('fingerprint');
    return { kind: 'NotVerified' };
  }
  if (replace) await removeReplaced(plugin, status, mode, 'master');
  return { kind: 'Enrolled' };
}

export type DeviceUnlock =
  /** a full device's copy gives the open vault; a words-off device's gives its data keys, with no W and no backup key */
  | { readonly kind: 'Unlocked'; readonly keys: OpenKeys | WordsOffKeys }
  | { readonly kind: 'Cancelled' }
  | { readonly kind: 'WrongCode'; readonly triesLeft: number }
  /** the copy is gone; these are the choices left (none: use the passphrase) */
  | { readonly kind: 'CopyGone'; readonly offered: readonly DeviceMode[] };

export type DeviceAuth = { readonly mode: 'phone-lock' | 'fingerprint' } | { readonly mode: 'own-code'; readonly code: string };

/** Deletes every device copy: after a restore, and whenever one is found opening the wrong vault. */
export async function forgetDevice(plugin: VaultPlugin): Promise<void> {
  let failure: unknown;
  for (const mode of await offeredModes(plugin)) {
    try {
      await plugin.remove(mode);
    } catch (e) {
      failure ??= e;                                     // the other copies are still deleted
    }
  }
  if (failure !== undefined) throw failure;
}

/** Opens the vault with a device copy. */
export async function unlockWithDevice(rows: Pick<VaultRowsIn, 'vault'>, plugin: VaultPlugin, auth: DeviceAuth): Promise<DeviceUnlock> {
  const back = auth.mode === 'own-code' ? await plugin.verifyCode(auth.code) : await plugin.unwrap(auth.mode);
  if (back.kind === 'Cancelled') return back;
  if (back.kind === 'WrongCode' && back.triesLeft > 0) return back;
  // the fifth wrong code: the code goes, and the fingerprint that lives inside it, whatever the phone did
  if (back.kind === 'WrongCode') return gone(plugin, ['own-code', 'fingerprint']);
  if (back.kind === 'Data') {
    // a words-off device's copy: one made for another vault, holding another R, or damaged counts as missing
    const payload = payloadBytes(back.payload);
    if (!payload) return gone(plugin, [auth.mode]);
    try {
      return { kind: 'Unlocked', keys: await openDataCopy(payload, rows.vault) };
    } catch (e) {
      if (e instanceof CipherError) return gone(plugin, [auth.mode]);
      throw e;
    }
  }
  if (back.kind !== 'Key') return gone(plugin, [auth.mode]);
  // A copy that can't open this vault's W and R counts as missing. Only that copy goes: another
  // copy may have been made for this vault since, and every copy is checked the same way when used.
  const raw = masterBytes(back.masterKey);
  if (!raw) return gone(plugin, [auth.mode]);
  try {
    return { kind: 'Unlocked', keys: await openKeys(raw, rows.vault) };
  } catch (e) {
    if (e instanceof CipherError) return gone(plugin, [auth.mode]);
    throw e;
  }
}

/**
 * Deletes these copies and says which choices are left. A delete the phone refuses doesn't change
 * the answer: the copy can never open this vault, and the passphrase is what is asked for.
 */
async function gone(plugin: VaultPlugin, modes: readonly DeviceMode[]): Promise<DeviceUnlock> {
  for (const mode of modes) {
    try {
      await plugin.remove(mode);
    } catch {
      // the copy stays on the phone, refused again each time it is tried; the native plugin reports it (U5)
    }
  }
  return { kind: 'CopyGone', offered: (await offeredModes(plugin)).filter(mode => !modes.includes(mode)) };
}

/** A data payload handed back as text, or undefined if it isn't 1 to 4096 bytes of base64url. */
function payloadBytes(text: string): Uint8Array<ArrayBuffer> | undefined {
  try {
    const bytes = fromBase64url(text);
    if (bytes.length >= 1 && bytes.length <= MAX_DATA_BYTES) return bytes;
    bytes.fill(0);
  } catch {
    // not base64url: treated as no payload at all
  }
  return undefined;
}

/** A master key handed back as text, or undefined if it isn't 32 bytes of base64url. */
function masterBytes(text: string): Uint8Array<ArrayBuffer> | undefined {
  try {
    const bytes = fromBase64url(text);
    if (bytes.length === KEY_BYTES) return bytes;
    bytes.fill(0);
  } catch {
    // not base64url: treated as no key at all
  }
  return undefined;
}
