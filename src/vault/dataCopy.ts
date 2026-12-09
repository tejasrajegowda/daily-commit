import { CipherError } from './cipher.ts';
import { importDeviceKeys, type DeviceKeys } from './ecKeys.ts';
import { utf8Bytes } from './encoding.ts';
import { importAesKey, KEY_BYTES } from './gcm.ts';
import { VK_ALG, type DataKey } from './keys.ts';
import { MAX_DATA_BYTES } from './plugin.ts';

// A words-off device's own copy (design §3.3, §3.4 "keys at rest"). Its device unlock wraps this one
// payload instead of the master key M: the record key R, every version of the sync key S, the vault
// signing key's public half it pinned when it joined, and its own two device key pairs as PKCS #8.
// It never holds M or the words key W, so nothing on the device can ever open words. At unlock every
// key comes out as a key that can't be read back out, and every byte is zero-filled.
//
// The payload, big-endian, at most 4096 bytes:
//   u8 version (1)
//   str vault id · str R's id · R (32 bytes)
//   u8 n (1 to 255), then n times: str S's id · its made-at time (float64, a whole number of ms) · S (32 bytes)
//   VK's public half (65 bytes: 0x04 ‖ x ‖ y)
//   u16 length ‖ the signing key's PKCS #8 · u16 length ‖ the box key's PKCS #8
// where str is u8 length ‖ UTF-8, never empty. In version 1 nothing may follow. Version 2 (design §9.3: a words-off PC
// has no master key to seal its sign-in refresh token under, so its copy holds it) is the same with u8 2 first and a
// tail: u8 n (1 to 8), then n times: str purpose (a short lowercase word) · u16 length ‖ the token (UTF-8, 1 to 4096
// bytes), each purpose once. A copy without a token is written as version 1, so a phone's copy never changes.

export const DATA_COPY_V = 1;
export const DATA_COPY_V_TOKENS = 2;
const PURPOSE = /^[a-z]{1,32}$/;
const MAX_TOKENS = 8;
const MAX_TOKEN_BYTES = 4096;
const POINT_BYTES = 65;
const MAX_S = 255;

/** A words-off device's copy, as its parts. `B` is the byte type: any for encoding, ArrayBuffer-backed when decoded. */
export interface DataCopyOf<B extends Uint8Array> {
  readonly vaultId: string;
  readonly r: { readonly id: string; readonly key: B };
  /** every version of S this device holds, with when it was made */
  readonly s: readonly { readonly id: string; readonly madeAt: number; readonly key: B }[];
  /** VK's public half, pinned at the join: the uncompressed P-256 point */
  readonly vkPub: B;
  /** the device's signing and box private halves, PKCS #8, each carrying its public half */
  readonly device: { readonly sign: B; readonly box: B };
  /** a PC's sign-in refresh tokens, by purpose (version 2); absent on a phone */
  readonly refresh?: readonly { readonly purpose: string; readonly token: B }[];
}

export type DataCopy = DataCopyOf<Uint8Array>;

/** What a words-off device holds while unlocked. None of it can be read back out; it has no W and no backup key. */
export interface WordsOffKeys {
  readonly wordsOff: true;
  readonly vaultId: string;
  readonly r: DataKey;
  /** every version of S, by id */
  readonly s: ReadonlyMap<string, CryptoKey>;
  /** each version's id and when it was made: which one seals is the removal rule's to say (sync/keys/removal.ts currentS, R3-2) */
  readonly versions: readonly { readonly id: string; readonly made_at: number }[];
  /** checks the vault's signatures (certificates, the removed list) */
  readonly vkPub: CryptoKey;
  readonly device: DeviceKeys;
  /** a PC's sign-in refresh tokens by purpose, from a version-2 copy */
  readonly refresh?: ReadonlyMap<string, string>;
}

const damaged = () => new CipherError('damaged');

/** Every key byte in a copy, filled with zeros. */
export function zeroDataCopy(copy: DataCopy): void {
  for (const b of [copy.r.key, ...copy.s.map(s => s.key), copy.vkPub, copy.device.sign, copy.device.box, ...(copy.refresh ?? []).map(r => r.token)]) b.fill(0);
}

/** Why a copy can't be what it says: a message, or nothing when its shape is right. */
function shapeProblem(copy: DataCopy): string | undefined {
  const ids = [copy.r.id, ...copy.s.map(s => s.id)];
  const textOk = (t: unknown) => typeof t === 'string' && t !== '' && utf8Bytes(t).length <= 0xff;
  if (!textOk(copy.vaultId) || !ids.every(textOk)) return 'an id is empty or too long';
  if (new Set(ids).size !== ids.length) return 'two keys share an id';
  if (copy.r.key.length !== KEY_BYTES || copy.s.some(s => s.key.length !== KEY_BYTES)) return 'a data key is 32 bytes';
  if (copy.s.length < 1 || copy.s.length > MAX_S) return 'a copy holds 1 to 255 sync key versions';
  if (copy.s.some(s => !Number.isSafeInteger(s.madeAt) || s.madeAt < 0)) return 'a made-at time is a whole number of ms';
  if (copy.vkPub.length !== POINT_BYTES || copy.vkPub[0] !== 0x04) return 'the vault key is a 65-byte P-256 point';
  for (const p of [copy.device.sign, copy.device.box]) if (p.length < 1 || p.length > 0xffff) return 'a device key is empty or too long';
  if (copy.refresh !== undefined) {
    const purposes = copy.refresh.map(r => r.purpose);
    if (copy.refresh.length < 1 || copy.refresh.length > MAX_TOKENS) return 'a copy holds 1 to 8 refresh tokens, or none';
    if (!purposes.every(p => typeof p === 'string' && PURPOSE.test(p)) || new Set(purposes).size !== purposes.length) return 'each purpose is a short lowercase word, once';
    if (copy.refresh.some(r => r.token.length < 1 || r.token.length > MAX_TOKEN_BYTES)) return 'a refresh token is 1 to 4096 bytes';
  }
  return undefined;
}

/**
 * The payload a words-off device's unlock wraps. Throws RangeError for a copy of the wrong shape, or one
 * longer than a device copy holds (4096 bytes). The copy's own bytes are left as they are.
 */
export function encodeDataCopy(copy: DataCopy): Uint8Array<ArrayBuffer> {
  const problem = shapeProblem(copy);
  if (problem) throw new RangeError(problem);
  const text = (t: string) => { const b = utf8Bytes(t); return [Uint8Array.of(b.length), b]; };
  const u16 = (n: number) => Uint8Array.of(n >> 8, n & 0xff);
  const f64 = (n: number) => { const b = new Uint8Array(8); new DataView(b.buffer).setFloat64(0, n); return b; };
  const parts: Uint8Array[] = [
    Uint8Array.of(copy.refresh !== undefined ? DATA_COPY_V_TOKENS : DATA_COPY_V), ...text(copy.vaultId), ...text(copy.r.id), copy.r.key, Uint8Array.of(copy.s.length),
    ...copy.s.flatMap(s => [...text(s.id), f64(s.madeAt), s.key]),
    copy.vkPub, u16(copy.device.sign.length), copy.device.sign, u16(copy.device.box.length), copy.device.box,
    ...(copy.refresh === undefined ? [] : [Uint8Array.of(copy.refresh.length), ...copy.refresh.flatMap(r => [...text(r.purpose), u16(r.token.length), r.token])]),
  ];
  const length = parts.reduce((n, p) => n + p.length, 0);
  if (length > MAX_DATA_BYTES) throw new RangeError(`a data copy holds at most ${MAX_DATA_BYTES} bytes, this one is ${length}`);
  const out = new Uint8Array(length);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/**
 * A payload's parts, as fresh bytes the caller zero-fills (zeroDataCopy). Rejects with CipherError:
 * 'newer-app' for a later version, 'damaged' for anything that isn't one whole payload of the right shape.
 * The payload itself is left as it is.
 */
export function decodeDataCopy(bytes: Uint8Array): DataCopyOf<Uint8Array<ArrayBuffer>> {
  if (bytes.length < 1 || bytes.length > MAX_DATA_BYTES) throw damaged();
  const version = bytes[0]!;
  if (version > DATA_COPY_V_TOKENS) throw new CipherError('newer-app');
  if (version !== DATA_COPY_V && version !== DATA_COPY_V_TOKENS) throw damaged();
  const made: Uint8Array<ArrayBuffer>[] = [];
  let at = 1;
  const take = (n: number): Uint8Array<ArrayBuffer> => {
    if (n < 0 || at + n > bytes.length) throw damaged();
    const b = bytes.slice(at, at + n);
    at += n;
    made.push(b);
    return b;
  };
  const u8 = () => take(1)[0]!;
  const u16 = () => { const b = take(2); return (b[0]! << 8) | b[1]!; };
  const text = () => {
    const b = take(u8());
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(b);
    } catch {
      throw damaged();
    }
  };
  try {
    const vaultId = text();
    const r = { id: text(), key: take(KEY_BYTES) };
    const s = Array.from({ length: u8() }, () => {
      const id = text();
      const time = take(8);
      return { id, madeAt: new DataView(time.buffer).getFloat64(0), key: take(KEY_BYTES) };
    });
    const vkPub = take(POINT_BYTES);
    const sign = take(u16()), box = take(u16());
    const refresh = version === DATA_COPY_V_TOKENS
      ? Array.from({ length: u8() }, () => ({ purpose: text(), token: take(u16()) }))
      : undefined;
    const copy = { vaultId, r, s, vkPub, device: { sign, box }, ...(refresh !== undefined ? { refresh } : {}) };
    if (at !== bytes.length || shapeProblem(copy) !== undefined) throw damaged();
    return copy;
  } catch (e) {
    for (const b of made) b.fill(0);
    throw e instanceof CipherError ? e : damaged();
  }
}

/**
 * Opens a words-off device's copy for this vault: R, every S, the pinned VK and the device keys, none
 * of them readable. The payload and every decoded byte are zero-filled whatever happens. Rejects with
 * CipherError('other-vault') for a copy made for another vault or holding another record key, and
 * CipherError('damaged') (or 'newer-app') for anything else that doesn't open.
 */
export async function openDataCopy(bytes: Uint8Array, vault: { readonly vault_id: string; readonly keys: { readonly r: { readonly id: string } } }): Promise<WordsOffKeys> {
  let copy: DataCopyOf<Uint8Array<ArrayBuffer>>;
  try {
    copy = decodeDataCopy(bytes);
  } finally {
    bytes.fill(0);
  }
  try {
    if (copy.vaultId !== vault.vault_id || copy.r.id !== vault.keys.r.id) throw new CipherError('other-vault');
    const r = { id: copy.r.id, key: await importAesKey(copy.r.key, ['encrypt', 'decrypt']) };
    const s = new Map<string, CryptoKey>();
    for (const v of copy.s) s.set(v.id, await importAesKey(v.key, ['encrypt', 'decrypt']));
    let vkPub: CryptoKey;
    try {
      vkPub = await crypto.subtle.importKey('raw', copy.vkPub, VK_ALG, true, ['verify']);
    } catch {
      throw damaged();
    }
    const device = await importDeviceKeys(copy.device);
    let refresh: Map<string, string> | undefined;
    if (copy.refresh !== undefined) {
      refresh = new Map();
      for (const t of copy.refresh) {
        try {
          refresh.set(t.purpose, new TextDecoder('utf-8', { fatal: true }).decode(t.token));
        } catch {
          throw damaged();
        }
      }
    }
    return {
      wordsOff: true, vaultId: copy.vaultId, r, s, versions: copy.s.map(v => ({ id: v.id, made_at: v.madeAt })), vkPub, device,
      ...(refresh !== undefined ? { refresh } : {}),
    };
  } finally {
    zeroDataCopy(copy);
  }
}
