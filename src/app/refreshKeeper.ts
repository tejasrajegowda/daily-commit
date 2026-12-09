import type { RefreshTokenKeeper } from '../device/drive.ts';
import type { Envelope } from '../vault/cipher.ts';
import { openRefreshToken, sealRefreshToken } from '../sync/keys/refreshToken.ts';

// Where the PC keeps its sign-in refresh token while the record is open (design §9.3). On a full device it is sealed
// under the master key M (sync/keys/refreshToken.ts) into the device row `sync_refresh`, as `{ purpose: envelope }`.
// A token given before M is held (sync being turned on, a join not yet finished) waits in memory only and is sealed
// into the row the moment M is held; nothing reaches the row unsealed. A lock drops M's way in and anything waiting.
// A row that doesn't open (another vault's master key, damaged) reads as no token: the device signs in again. A device
// without the words has no M: its token is the one in its own copy (vault/dataCopy.ts, version 2), and a new one waits
// in memory, owed, until the device confirms it into its copy with its own unlock (appSync.confirmNewKey).

/** The device row the sealed tokens live in, as text. */
export interface SealedTokenRow {
  read(): Promise<string | undefined>;
  write(value: string): Promise<void>;
  clear(): Promise<void>;
}

export interface HeldRefresh {
  /** the keeper the drive transport uses while this session lasts */
  keeper(): RefreshTokenKeeper;
  /**
   * What this session holds: M's HKDF import (an unlock, sync turned on, a join finished), and a token waiting is sealed
   * into the row; or, on a device without the words, the tokens its copy holds by purpose.
   */
  keys(base: CryptoKey | undefined, fromCopy?: ReadonlyMap<string, string>): Promise<void>;
  /** a token given that only a device copy can hold now (nothing to seal it under), until confirmed into the copy */
  owed(): string | undefined;
  /** the lock: M's way in and any token waiting are dropped */
  drop(): void;
}

const isEnvelope = (v: unknown): v is Envelope => typeof v === 'object' && v !== null && !Array.isArray(v)
  && typeof (v as Envelope).v === 'number' && typeof (v as Envelope).k === 'string'
  && typeof (v as Envelope).iv === 'string' && typeof (v as Envelope).ct === 'string';

export function heldRefresh(row: SealedTokenRow, purpose = 'drive'): HeldRefresh {
  let base: CryptoKey | undefined;
  let waiting: string | undefined;
  let copy: ReadonlyMap<string, string> | undefined;

  const all = async (): Promise<Record<string, unknown>> => {
    const text = await row.read();
    if (text === undefined) return {};
    try {
      const parsed: unknown = JSON.parse(text);
      return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
    } catch {
      return {};
    }
  };
  const seal = async (key: CryptoKey, token: string): Promise<void> => {
    const env = await sealRefreshToken(token, purpose, key);
    await row.write(JSON.stringify({ ...(await all()), [purpose]: env }));
  };

  const keeper: RefreshTokenKeeper = {
    async read() {
      if (waiting !== undefined) return waiting;
      const key = base;
      if (key === undefined) return copy?.get(purpose);
      const env = (await all())[purpose];
      if (!isEnvelope(env)) return undefined;
      try {
        return await openRefreshToken(env, purpose, key);
      } catch {
        return undefined;
      }
    },
    async keep(token) {
      const key = base;
      if (key === undefined) {
        waiting = token;
        return;
      }
      await seal(key, token);
      waiting = undefined;
    },
    async clear() {
      waiting = undefined;
      // a copy's token is not offered again this session (the copy itself changes only with the device's own unlock)
      if (copy?.has(purpose)) copy = new Map([...copy].filter(([p]) => p !== purpose));
      const rest = await all();
      delete rest[purpose];
      if (Object.keys(rest).length === 0) await row.clear();
      else await row.write(JSON.stringify(rest));
    },
  };

  return {
    keeper: () => keeper,
    async keys(next, fromCopy) {
      base = next;
      copy = fromCopy;
      if (waiting !== undefined && copy?.get(purpose) === waiting) waiting = undefined;   // confirmed into the copy
      const token = waiting;
      if (next === undefined || token === undefined) return;
      await seal(next, token);
      if (waiting === token) waiting = undefined;
    },
    owed: () => (base === undefined && copy !== undefined ? waiting : undefined),
    drop() {
      base = undefined;
      copy = undefined;
      waiting = undefined;
    },
  };
}
