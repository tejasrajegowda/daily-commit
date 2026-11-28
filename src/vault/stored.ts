import type { Envelope } from './cipher.ts';
import type { KdfSettings } from './kdf.ts';

// The two plain rows the lock owns, as stored. They are defined here, beside the keys they hold,
// and the record stores them as they are.

/** A portable copy of the master key, wrapped by the passphrase or by the recovery code. */
export interface StoredWrap {
  readonly method: 'passphrase' | 'recovery';
  /** the master key this copy opens */
  readonly kid: string;
  /** the vault's generation when this copy was made */
  readonly generation: number;
  readonly kdf: KdfSettings;
  readonly iv: string;
  /** the 32-byte master key, AES-GCM-locked under the KEK, with its tag */
  readonly ct: string;
  readonly created_at: number;
  readonly updated_at: number;
}

/** One version of the sync key S, wrapped under the master key; every version is kept. */
export interface StoredSyncKey {
  readonly id: string;
  readonly wrap: Envelope;
  /** when this version was made; a newer version is always later than every one before it */
  readonly made_at: number;
}

/** The vault signing key VK: its private half wrapped under the master key, its public half plain. */
export interface StoredSigningKey {
  readonly id: string;
  /** the private half as PKCS #8, AES-GCM-locked under the master key */
  readonly wrap: Envelope;
  /** the public half only: kty, crv, x, y */
  readonly pub: JsonWebKey;
}

/** The one vault row. That it exists means first run finished. */
export interface StoredVault {
  readonly key: 'main';
  readonly vault_id: string;
  readonly kid: string;
  /** goes up by one on any change to this row or to a copy of the master key */
  readonly generation: number;
  /**
   * The words key and the record key, each with its id, wrapped under the master key. Once sync
   * has been turned on, also every version of the sync key and the vault signing key.
   */
  readonly keys: {
    readonly w: { readonly id: string; readonly wrap: Envelope };
    readonly r: { readonly id: string; readonly wrap: Envelope };
    readonly s?: readonly StoredSyncKey[];
    readonly v?: StoredSigningKey;
  };
  /** the device the record was made on before sync: the only one whose version-1 change lines are accepted */
  readonly sync_origin?: string;
  readonly created_at: number;
  readonly updated_at: number;
}
