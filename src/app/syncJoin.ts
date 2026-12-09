import type { RecordCore } from '../record/core.ts';
import { uuidv7 } from '../record/ids.ts';
import { readDeviceId, readVaultRow, syncStore } from '../record/ops/sync.ts';
import { vaultRows } from '../record/ops/vault.ts';
import type { Result } from '../record/results.ts';
import { driveChannel, finishJoin, folderView, localIdentity, vaultTagsIn, type FinishJoinDeps, type FinishJoinResult } from '../sync/engine/joinOverDrive.ts';
import { driveErrorOf, type DriveError, type DriveTransport } from '../sync/engine/transport.ts';
import { Joiner, type JoinerState, type KeysAtRest, type LocalIdentity, type MasterDoor } from '../sync/keys/joinFlow.ts';
import { passphraseJoin, type PassphraseJoined } from '../sync/keys/passphraseJoin.ts';
import type { Secret } from '../vault/cipher.ts';
import { utf8Bytes } from '../vault/encoding.ts';
import type { RefreshTokenKeeper } from '../device/drive.ts';
import { joinEnrolment, type JoinEnrolment } from '../vault/devices.ts';
import type { DeviceMode, VaultPlugin } from '../vault/plugin.ts';
import type { Random } from '../vault/random.ts';
import { withRawMasterKey, type Unopened } from '../vault/vault.ts';
import { joinDeps } from './sync.ts';

// The joining device's side (design §3.4, §6.3; plan Task 6.2; ledger R5-9, R5-10): the join over the Drive folder by
// approval or by passphrase, then the join kept with the phone's own unlock set up from what it gave. The screens of
// step 6 drive it; until the design talk the tests panel does. A join is kept only while the record is locked (a new
// device has none open), so it runs from first run on the tests app; the app then shows the lock screen, where the
// lock machine opens the record with the new device copy alone (no copy of M is needed).
// - The device unlock is set up first (joinEnrolment: the chosen mode's copy made and opened back, no other copy
//   touched); if the record then doesn't keep the join it is undone, and once kept the copies it replaces go (R5-9).
// - The way to Drive is made only once a join is asked for here, with Google's screen the first time.

export { RECENT_REJOIN_MS } from './sync.ts';

/** Which device unlock a join sets up: phone lock, or an own code (six digits or more). */
export interface JoinHow {
  readonly mode: DeviceMode;
  readonly code?: string;
}

/** Why the folder couldn't be reached: no way to Drive here, Google's grant not given, or a Drive failure. */
export type JoinReach =
  | { readonly kind: 'NoDrive' }
  | { readonly kind: 'NotAuthorized'; readonly reason: DriveError }
  | { readonly kind: 'DriveFailed'; readonly reason: DriveError };

/** How keeping a join ended. */
export type JoinKept =
  | FinishJoinResult
  | JoinReach
  /** the join hasn't finished (no answer taken), or was kept already */
  | { readonly kind: 'NotJoined' };

/** One join by approval, as the screens follow it. */
export interface JoinSession {
  /** this request's id: its files carry it */
  joinId(): string;
  state(): JoinerState;
  /** the code to compare, once the approver has answered */
  code(): string | undefined;
  /** the last Drive failure a step met, cleared by the next step that reached Drive */
  failure(): DriveError | undefined;
  /** moves the join on as far as the folder allows */
  step(): Promise<JoinerState>;
  /** both codes were compared: "they match" was tapped here */
  confirm(): Promise<JoinerState>;
  /** once joined: the device unlock set up, the join kept, the copies it replaces removed */
  keep(): Promise<JoinKept>;
}

export interface AppJoin {
  /** the vaults (by tag) with files in the folder; Google's screen the first time */
  vaults(): Promise<readonly string[] | JoinReach>;
  /** asks to join the vault with this tag by approval; the device unlock `how` is set up once it is joined */
  start(tag: string, how: JoinHow): Promise<JoinSession | JoinReach>;
  /** joins from the folder alone with the passphrase or recovery code (a full device), then keeps it */
  byPassphrase(secret: Secret, how: JoinHow): Promise<JoinKept | Unopened | Exclude<Result<PassphraseJoined>, { readonly kind: 'Saved' }>>;
}

export interface AppJoinDeps {
  readonly core: RecordCore;
  /** the way to Drive, made on first use; undefined where there is none (a browser) */
  readonly drive: () => Promise<DriveTransport | undefined>;
  readonly plugin: VaultPlugin;
  readonly random: Random;
  /** a record of another vault: its locked export, saved before it is replaced (none from first run) */
  readonly exportLocked?: FinishJoinDeps['exportLocked'];
  /** the PC's refresh-token keeper (app/sync.ts tokens): a PC joining without the words puts its token into its first copy */
  readonly tokens?: () => RefreshTokenKeeper | undefined;
}

/** What the join gives the device unlock: a full device's M, or a words-off device's payload. */
function secretOf(atRest: KeysAtRest) {
  return atRest.kind === 'full' ? { kind: 'full' as const, master: atRest.master } : { kind: 'words-off' as const, copy: atRest.copy };
}

export function appJoin(deps: AppJoinDeps): AppJoin {
  const { core } = deps;

  /** The folder, authorized (interactive: Google's account picker and consent screen the first time). */
  async function reach(): Promise<DriveTransport | JoinReach> {
    const drive = await deps.drive();
    if (drive === undefined) return { kind: 'NoDrive' };
    const auth = await drive.authorize(true);
    return auth === 'ready' ? drive : { kind: 'NotAuthorized', reason: auth };
  }

  /**
   * The device id a join that isn't a re-join asks under: this record's own when it has one (a record of the same
   * vault, e.g. a restore, which took a new id then, design §5.7: keepJoin keeps it only under that id), else a new one.
   */
  async function deviceIdForJoin(): Promise<string> {
    return (await readDeviceId(core.db)) ?? uuidv7(core.now());
  }

  /** What this record knows of itself for a re-join, or undefined (an empty record, or one sync was never on in). */
  async function local(): Promise<LocalIdentity | undefined> {
    const row = await readVaultRow(core.db);
    const device = await readDeviceId(core.db);
    if (row === undefined || device === undefined) return undefined;
    return localIdentity(syncStore(core), device, row);
  }

  /**
   * A words-off PC's first copy with the refresh token its sign-in for this join gave (design §9.3): it has no master
   * key to seal it under, so its copy holds it. A full device seals its token under M once it is opened (app/sync.ts).
   */
  async function withToken(secret: ReturnType<typeof secretOf>): Promise<ReturnType<typeof secretOf>> {
    if (secret.kind !== 'words-off') return secret;
    const token = await deps.tokens?.()?.read().catch(() => undefined);
    return token === undefined ? secret : { ...secret, copy: { ...secret.copy, refresh: [{ purpose: 'drive', token: utf8Bytes(token) }] } };
  }

  /** The join kept with the device unlock `how` (finishJoin), the enrolment undone if not, settled if so. */
  async function keepWith(drive: DriveTransport, how: JoinHow, result: Parameters<typeof finishJoin>[1]): Promise<FinishJoinResult> {
    const enrolment: JoinEnrolment = joinEnrolment(deps.plugin, how.mode, how.code);
    const base = await joinDeps(core, drive, async atRest => enrolment.enrol(await withToken(secretOf(atRest))), deps.exportLocked);
    const kept = await finishJoin({ ...base, unenrol: () => enrolment.undo() }, result);
    if (kept.kind === 'Joined') await enrolment.settle();
    return kept;
  }

  const failed = (e: unknown): JoinReach => {
    const reason = driveErrorOf(e);
    if (reason === undefined) throw e;
    return { kind: 'DriveFailed', reason };
  };

  return {
    async vaults() {
      const drive = await reach();
      if ('kind' in drive) return drive;
      try {
        return await vaultTagsIn(drive);
      } catch (e) {
        return failed(e);
      }
    },

    async start(tag, how) {
      const drive = await reach();
      if ('kind' in drive) return drive;
      const me = await local();
      const id = await deviceIdForJoin();
      const joiner = new Joiner({
        channel: driveChannel(drive), clock: core.now, random: deps.random, newDeviceId: () => id,
        ...(me !== undefined ? { local: me } : {}),
      });
      try {
        await joiner.start(tag);
      } catch (e) {
        return failed(e);
      }
      let failure: DriveError | undefined;
      let kept = false;
      /** a step that met a Drive failure leaves the join where it was, and says why */
      const guarded = async (move: () => Promise<JoinerState>): Promise<JoinerState> => {
        try {
          const s = await move();
          failure = undefined;
          return s;
        } catch (e) {
          const kind = driveErrorOf(e);
          if (kind === undefined) throw e;
          failure = kind;
          return joiner.state();
        }
      };
      return {
        joinId: () => joiner.joinId(),
        state: () => joiner.state(),
        code: () => joiner.code(),
        failure: () => failure,
        step: () => guarded(() => joiner.step()),
        confirm: () => joiner.confirm(),
        async keep() {
          const result = joiner.result();
          if (kept || joiner.state().kind !== 'joined' || result === undefined) return { kind: 'NotJoined' };
          kept = true;
          try {
            return await keepWith(drive, how, result);
          } catch (e) {
            return failed(e);
          }
        },
      };
    },

    async byPassphrase(secret, how) {
      const drive = await reach();
      if ('kind' in drive) return drive;
      const me = await local();
      const id = await deviceIdForJoin();
      let joined: Result<PassphraseJoined> | Unopened;
      try {
        joined = await passphraseJoin(folderView(drive), secret, deps.random, { newDeviceId: () => id, ...(me !== undefined ? { local: me } : {}) });
      } catch (e) {
        return failed(e);
      }
      if (joined.kind !== 'Saved') return joined;
      try {
        return await keepWith(drive, how, joined.value);
      } catch (e) {
        return failed(e);
      }
    },
  };
}

/**
 * The door to M for one approval (design §3.4: "the passphrase asked again"): what was typed opens the copy of M kept
 * in this record, and the job's bytes are zero-filled afterwards. The tests panel uses it; the device's own unlock as
 * the door comes with the screens.
 */
export function passphraseDoor(core: RecordCore, secret: Secret): MasterDoor {
  return async job => {
    const rows = await vaultRows(core);
    if (!rows) return { kind: 'Refused', reason: 'damaged' };
    return withRawMasterKey(rows, secret, job);
  };
}
