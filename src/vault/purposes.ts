// Every key-derivation purpose and domain-separation context the app uses, in one list (0.3.0 ask A9): an HKDF info,
// a context hashed or sealed in front of what it protects, a probe sealed to check a key. Two uses of one string
// would let a value made for one purpose pass for another, so a new one is added here, never written where it is
// used, and tests/vault/purposes.test.ts holds every one distinct and checks no other file writes one. RESERVED
// holds strings planned for later work, so nothing else takes them first.

export const PURPOSES = {
  /** HKDF info: the backup key from the master key (vault/keys.ts) */
  backup: 'dc/backup/v1',
  /** HKDF info: the key that wraps the master key under the recovery code (vault/kdf.ts) */
  recovery: 'dc/recovery/v1',
  /** HKDF info: the key that seals a device's own keys at rest, from the master key (sync/keys/deviceKeys.ts) */
  devkeys: 'dc/devkeys/v1',
  /** a probe sealed to check opened device keys belong together (vault/ecKeys.ts) */
  devkeysProbe: 'dc/devkeys/probe/v1',
  /** the context a device certificate is signed under (sync/keys/cert.ts) */
  cert: 'dc/cert/v1',
  /** a probe signed to check the vault signing key's halves belong together (sync/keys/syncKeys.ts) */
  vkProbe: 'dc/vk/probe/v1',
  /** hashed in front of the vault id for the vault's tag in file names (sync/format/names.ts) */
  vaultTag: 'dc/vaulttag/v1|',
  /** HKDF info: the join key from the one-time pairs (sync/keys/join.ts) */
  join: 'dc/join/v1',
  /** hashed in front of the transcript for the matching code (sync/keys/join.ts) */
  joinCode: 'dc/join/v1/code',
  /** hashed in front of the new device's commitment (sync/keys/join.ts) */
  joinCommit: 'dc/join/v1/commit',
  /** sealed with the new device's id under the join key (sync/keys/join.ts) */
  joinId: 'dc/join/v1/id',
  /** sealed with the approver's answer under the join key (sync/keys/join.ts) */
  joinAnswer: 'dc/join/v1/answer',
  /** a probe sealed to check a joining device's keys are the vault row's (sync/keys/joinFlow.ts) */
  joinProbe: 'dc/join/v1/probe',
  /** HKDF info: the device's own unlock code key, derived in the Java plugin (VaultCore.java) */
  ownCode: 'dc/owncode/v1',
  /** HKDF info: the key that seals the vault row in the vault file, from the master key (sync/format/vaultFile.ts) */
  vaultFile: 'dc/vaultfile/v1',
  /** the context the removed list is signed under with the vault signing key (sync/format/removed.ts) */
  removed: 'dc/removed/v1',
  /** HKDF info: the key that boxes a new sync key to one remaining device (sync/format/skey.ts) */
  skey: 'dc/skey/v1',
  /** HKDF info: the PC's wrapping key from Windows Hello's signature, derived in Rust (desktop/src-tauri/crates/hello_keys) */
  winhello: 'dc/winhello/v1',
  /** hashed (SHA-256) into the fixed challenge Windows Hello signs, in Rust (desktop/src-tauri/crates/hello_keys) */
  winhelloChallenge: 'dc/winhello/challenge/v1',
  /** HKDF info: the key that seals the PC's sign-in refresh token at rest on a full device, from the master key (sync/keys/refreshToken.ts) */
  refresh: 'dc/refresh/v1',
} as const;

/** Kept for work to come: nothing else may use these. */
export const RESERVED = {
  /** calendar event ids made from the app's own ids */
  calId: 'dc/calid/v1',
  /** the sealed marker on a calendar event the app wrote */
  calMark: 'dc/calmark/v1',
} as const;
