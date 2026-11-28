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

// ---- file names (design §4.1): flat, in the app folder, each saying what it is ----
//
//   dc1.<tag>.<nameId>.manifest | .vault | .cert
//   dc1.<tag>.<nameId>.seg.<n> | .relay.<n>        n: six digits, from 000001, never restarting
//   dc1.<tag>.<nameId>.skey.<sId>                   sId: the id of the S version it carries
//   dc1.<tag>.removed
//   dc1.<tag>.join.<joinId>.req | .ape | .rev | .ans
//
// Any other name, including a near-miss, is not ours and is ignored. A name is only ever written
// from parts that read back to the same name, so one name means one set of parts.

export type FileKind = 'manifest' | 'seg' | 'relay' | 'vault' | 'cert' | 'removed' | 'join' | 'skey';
export type JoinPart = 'req' | 'ape' | 'rev' | 'ans';

export interface ParsedName {
  readonly tag: string;
  readonly kind: FileKind;
  readonly nameId?: string;
  /** seg and relay: the file's number, 1 to 999,999 */
  readonly n?: number;
  readonly joinId?: string;
  readonly part?: JoinPart;
  /** skey: the S version the file carries */
  readonly sId?: string;
}

const PREFIX = 'dc1';
const MAX_N = 999_999;
const JOIN_PARTS: readonly string[] = ['req', 'ape', 'rev', 'ans'];

/** Whether a value is shaped like a join id: 32 lowercase hex characters. */
export const isJoinId = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{32}$/.test(v);

/** Whether a value is shaped like an S version's id: 16 bytes as base64url, 22 characters. */
export const isSyncKeyId = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{22}$/.test(v);

/** Whether a value is a segment or relay number. */
export const isFileNumber = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= MAX_N;

const SIMPLE: readonly FileKind[] = ['manifest', 'vault', 'cert'];
const NUMBERED: readonly FileKind[] = ['seg', 'relay'];

/** Exactly these parts are present, and no others. */
function only(p: ParsedName, keys: readonly (keyof ParsedName)[]): boolean {
  return Object.keys(p).every(k => keys.includes(k as keyof ParsedName) && p[k as keyof ParsedName] !== undefined)
    && keys.every(k => p[k] !== undefined);
}

/** A file's name from its parts. Throws a TypeError for parts that don't make a valid name. */
export function fileName(p: ParsedName): string {
  const name = nameOf(p);
  if (name === undefined) throw new TypeError(`not the parts of a sync file name: ${p.kind}`);
  return name;
}

function nameOf(p: ParsedName): string | undefined {
  if (!isVaultTag(p.tag)) return undefined;
  const head = `${PREFIX}.${p.tag}`;
  if (p.kind === 'removed') return only(p, ['tag', 'kind']) ? `${head}.removed` : undefined;
  if (p.kind === 'join') {
    return only(p, ['tag', 'kind', 'joinId', 'part']) && isJoinId(p.joinId) && JOIN_PARTS.includes(p.part as string)
      ? `${head}.join.${p.joinId}.${p.part}` : undefined;
  }
  if (!isNameId(p.nameId)) return undefined;
  if (SIMPLE.includes(p.kind)) return only(p, ['tag', 'kind', 'nameId']) ? `${head}.${p.nameId}.${p.kind}` : undefined;
  if (NUMBERED.includes(p.kind)) {
    return only(p, ['tag', 'kind', 'nameId', 'n']) && isFileNumber(p.n)
      ? `${head}.${p.nameId}.${p.kind}.${String(p.n).padStart(6, '0')}` : undefined;
  }
  if (p.kind === 'skey') return only(p, ['tag', 'kind', 'nameId', 'sId']) && isSyncKeyId(p.sId) ? `${head}.${p.nameId}.skey.${p.sId}` : undefined;
  return undefined;
}

/** A file name's parts, or undefined for any name that isn't exactly one of ours. */
export function parseName(name: string): ParsedName | undefined {
  if (typeof name !== 'string') return undefined;
  const [prefix, tag, a, b, c, ...rest] = name.split('.');
  if (prefix !== PREFIX || tag === undefined || a === undefined || rest.length > 0) return undefined;
  let p: ParsedName | undefined;
  if (b === undefined) p = a === 'removed' ? { tag, kind: 'removed' } : undefined;
  else if (a === 'join') p = c === undefined ? undefined : { tag, kind: 'join', joinId: b, part: c as JoinPart };
  else if (c === undefined) p = SIMPLE.includes(b as FileKind) ? { tag, kind: b as FileKind, nameId: a } : undefined;
  else if (NUMBERED.includes(b as FileKind)) p = /^\d{6}$/.test(c) ? { tag, kind: b as FileKind, nameId: a, n: Number(c) } : undefined;
  else if (b === 'skey') p = { tag, kind: 'skey', nameId: a, sId: c };
  // the parts must write back to exactly this name: anything looser is a near-miss
  return p !== undefined && nameOf(p) === name ? p : undefined;
}
