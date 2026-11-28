import { utf8Bytes } from '../../vault/encoding.ts';
import type { Random } from '../../vault/random.ts';
import { PURPOSES } from '../../vault/purposes.ts';

// What names this vault's files in Drive (design §4.1). The vault tag is a short value derived from
// the vault id, not the id itself, so files of any other vault are ignored by name; a name id is a
// fresh random 128-bit id, used only in Drive names and headers, so a device's own id (uuid v7,
// whose first bits are the moment it was made) never appears there.

/** The context the vault tag is hashed under. */
export const VAULT_TAG_CONTEXT = PURPOSES.vaultTag;

const hex = (bytes: Uint8Array): string => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');

/** The vault's tag in file names: the first 20 hex characters (80 bits) of SHA-256(VAULT_TAG_CONTEXT + vault id). */
export async function vaultTag(vaultId: string): Promise<string> {
  if (typeof vaultId !== 'string' || vaultId === '') throw new TypeError('a vault tag needs a vault id');
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', utf8Bytes(VAULT_TAG_CONTEXT + vaultId)));
  return hex(digest.subarray(0, 10));
}

/** A new name id: 32 lowercase hex characters (128 random bits). */
export function newNameId(random: Random): string {
  return hex(random(16));
}

/** Whether a value is shaped like a vault tag. */
export const isVaultTag = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{20}$/.test(v);

/** Whether a value is shaped like a name id. */
export const isNameId = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{32}$/.test(v);
