import { fromBase64url, toBase64url } from '../../vault/encoding.ts';
import { DriveFailed, type DriveError, type DriveOptions, type DriveTransport } from '../drive.ts';
import type { Invoke } from './vault.ts';

// The PC's DriveTransport (Task 7.3): the same door as the phone's DriveSync plugin, over the Windows app's drive_*
// commands (desktop/src-tauri/src/main.rs → crates/drive_sync, the app's only network code). The Rust side holds the
// tokens in memory while the record is unlocked; the refresh token is kept sealed here between unlocks (the keeper
// the app hands in), given to the Rust side at the first authorize after an unlock, and dropped there at the lock
// (`release`). A sign-in (the system browser at Google's page) happens only when asked for interactively, and never
// once a lock came: an authorize a lock overtook ends there, refused, and what it had handed in or got is dropped. Every
// failure comes back as DriveFailed with one of the eight kinds, and an answer of the wrong shape is refused.

/** Every drive command the page calls; the shell declares, handles and allows exactly these (tests/device/desktopDrive.test.ts). */
export const DRIVE_COMMANDS = [
  'drive_status', 'drive_unlock', 'drive_lock', 'drive_authorize', 'drive_sign_in', 'drive_list', 'drive_generate_ids',
  'drive_create', 'drive_update', 'drive_read', 'drive_remove', 'drive_forget',
] as const;
type Command = (typeof DRIVE_COMMANDS)[number];

const KINDS: ReadonlySet<unknown> = new Set<DriveError>(['offline', 'auth', 'quota', 'missing', 'server', 'refused', 'inspected', 'proxy-password']);

/** The kind a refusal names (the Rust side rejects with the kind's word only); anything else is refused. */
function kindOf(e: unknown): DriveError {
  return KINDS.has(e) ? e as DriveError : 'refused';
}

const refused = (): never => { throw new DriveFailed('refused'); };
const isCount = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const record = (v: unknown): Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : {};

async function call<T>(invoke: Invoke, cmd: Command, args?: Record<string, unknown>): Promise<T> {
  try {
    return await (args === undefined ? invoke<T>(cmd) : invoke<T>(cmd, args));
  } catch (e) {
    throw new DriveFailed(kindOf(e));
  }
}

function bytesFrom(text: unknown): Uint8Array {
  if (typeof text !== 'string') return refused();
  try {
    return fromBase64url(text);
  } catch {
    return refused();
  }
}

/** The new refresh token an answer hands back to be kept, or none; a field of another shape is refused. */
function keepOf(answer: unknown): string | undefined {
  const keep = record(answer).keep;
  if (keep === undefined) return undefined;
  return typeof keep === 'string' && keep.length > 0 ? keep : refused();
}

export function desktopDrive(invoke: Invoke, options: DriveOptions = {}): DriveTransport {
  /** moved on at every lock, so an authorize that began before one stops at its next step */
  let locks = 0;
  /** Gives the Rust side the kept token when it holds none (the first call after an unlock). */
  const handIn = async (): Promise<void> => {
    const signedIn = record(await call<unknown>(invoke, 'drive_status')).signedIn;
    if (typeof signedIn !== 'boolean') refused();
    if (signedIn) return;
    const token = await options.tokens?.()?.read();
    if (token !== undefined) await call<void>(invoke, 'drive_unlock', { refresh: token });
  };
  const keep = async (token: string | undefined): Promise<void> => {
    if (token === undefined) return;
    const keeper = options.tokens?.();
    if (keeper === undefined) throw new DriveFailed('refused');
    await keeper.keep(token);
  };
  return {
    async authorize(interactive) {
      const began = locks;
      try {
        await handIn();
        if (locks !== began) {
          await call<void>(invoke, 'drive_lock');   // the token handed in may have landed after the lock's own drop
          return 'refused';
        }
        await keep(keepOf(await call<unknown>(invoke, 'drive_authorize')));
        return 'ready';
      } catch (e) {
        if (locks !== began) return 'refused';
        const kind = e instanceof DriveFailed ? e.kind : 'refused';
        if (kind !== 'auth' || !interactive) return kind;
      }
      try {
        const token = keepOf(await call<unknown>(invoke, 'drive_sign_in'));
        if (token === undefined || locks !== began) return 'refused';
        await keep(token);
        return 'ready';
      } catch (e) {
        return e instanceof DriveFailed ? e.kind : 'refused';
      }
    },
    async list() {
      const files = record(await call<unknown>(invoke, 'drive_list')).files;
      if (!Array.isArray(files)) return refused();
      return files.map((f: unknown) => {
        const { id, name, size } = record(f);
        if (typeof id !== 'string' || typeof name !== 'string' || !isCount(size)) return refused();
        return { id, name, size };
      });
    },
    async generateIds(count) {
      if (!isCount(count) || count < 1 || count > 1000) return refused();
      const ids = record(await call<unknown>(invoke, 'drive_generate_ids', { count })).ids;
      if (!Array.isArray(ids) || ids.length !== count || !ids.every(i => typeof i === 'string')) return refused();
      return ids as string[];
    },
    async create(id, name, bytes) {
      const result = record(await call<unknown>(invoke, 'drive_create', { id, name, bytes: toBase64url(bytes) })).result;
      return result === 'created' || result === 'exists' ? result : refused();
    },
    async update(id, bytes) {
      await call<void>(invoke, 'drive_update', { id, bytes: toBase64url(bytes) });
    },
    async read(id) {
      let got: unknown;
      try {
        got = await invoke<unknown>('drive_read', { id });
      } catch (e) {
        const kind = kindOf(e);
        if (kind === 'missing') return undefined;
        throw new DriveFailed(kind);
      }
      return bytesFrom(record(got).bytes);
    },
    async remove(id) {
      await call<void>(invoke, 'drive_remove', { id });
    },
    async forget() {
      await call<void>(invoke, 'drive_forget');
      await options.tokens?.()?.clear();
    },
    async release() {
      locks += 1;
      await call<void>(invoke, 'drive_lock');
    },
  };
}

/** The PC's Drive inside the Windows app, over Tauri's invoke (loaded only there). */
export async function tauriDrive(options: DriveOptions = {}): Promise<DriveTransport> {
  const { invoke } = await import('@tauri-apps/api/core');
  return desktopDrive(invoke, options);
}
