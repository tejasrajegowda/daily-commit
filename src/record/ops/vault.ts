import type { Put, RecordCore } from '../core.ts';
import type { VaultRow, WrapperRow } from '../rows.ts';
import { invalid, type Result } from '../results.ts';
import { heldAtRow, readWordsOff } from './sync.ts';

// The vault's own plain rows: read before unlock, so the lock has something to open, and changed
// only when the passphrase or the recovery code is replaced. Nothing here sees a key.

export interface VaultRows {
  readonly vault: VaultRow;
  readonly passphrase: WrapperRow;
  readonly recovery: WrapperRow;
}

/** The vault row and both copies of the master key, read with nothing decrypted; undefined before first run. */
export async function vaultRows(core: RecordCore): Promise<VaultRows | undefined> {
  const { db } = core;
  const [vault, passphrase, recovery] = await db.transaction('r', [db.vault, db.wrappers], () =>
    Promise.all([db.vault.get('main'), db.wrappers.get('passphrase'), db.wrappers.get('recovery')]));
  if (!vault) return undefined;
  if (!passphrase || !recovery) throw new Error('the vault is incomplete');
  return { vault, passphrase, recovery };
}

/**
 * The vault row alone, read with nothing decrypted: what a device copy opens against (its copy holds M or the
 * words-off payload, so no copy of M is needed: a full device joined by approval holds none until its first adoption,
 * and a words-off device never does). Undefined before first run.
 */
export async function vaultRowOnly(core: RecordCore): Promise<{ readonly vault: VaultRow } | undefined> {
  const vault = await core.db.vault.get('main');
  return vault ? { vault } : undefined;
}

/**
 * Whether the passphrase box can open this record (R5-10): both copies of M are here, and the record doesn't say the
 * device holds no words (the passphrase would bring the words key onto it, design §3.3).
 */
export async function passphraseOpensHere(core: RecordCore): Promise<boolean> {
  const { db } = core;
  if (await readWordsOff(db)) return false;
  const [p, r] = await Promise.all([db.wrappers.get('passphrase'), db.wrappers.get('recovery')]);
  return p !== undefined && r !== undefined;
}

/**
 * Stores a new copy of the master key in place of the old one, and moves the vault to the copy's
 * generation, in one write. The copy has already been opened and checked when it was made. The
 * record must be open; the write marks the session changed, so the next lock takes a snapshot.
 */
export function replaceWrapper(core: RecordCore, wrap: WrapperRow): Promise<Result<void>> {
  return core.write({
    tables: ['wrappers', 'vault', 'device'],
    async prepare(_session, stamp, clock) {
      const vault = await core.db.vault.get('main');
      if (!vault) return invalid('no vault');
      if (wrap.kid !== vault.kid) return invalid('a copy of another master key');
      if (wrap.generation !== vault.generation + 1) return invalid('not the next generation');
      const row: WrapperRow = { ...wrap, updated_at: stamp.updated_at };
      const next: VaultRow = { ...vault, generation: wrap.generation, updated_at: stamp.updated_at };
      const puts: Put[] = [{ table: 'wrappers', row }, { table: 'vault', row: next }];
      // with sync on, the copies of M changed here now: a fresh reading, so this device's vault file goes up again and
      // no other device's older copies are adopted over it (ledger 3.4 note (b))
      if (vault.keys.s !== undefined) puts.push({ table: 'device', row: heldAtRow(vault.vault_id, clock.next()) });
      return {
        puts,
        check: async () => ((await core.db.vault.get('main'))?.generation === vault.generation ? undefined : invalid('the vault changed meanwhile')),
        apply: () => {},
        value: undefined,
      };
    },
  });
}
