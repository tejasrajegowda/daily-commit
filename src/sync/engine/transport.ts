// The Drive the sync engine talks to (P6): exactly device/drive.ts's DriveTransport, declared here because sync/ may
// not import device/ (P1: the engine is handed its Drive, never reaches for it). A test holds the two equal at type
// level, so they cannot drift apart. Each platform's adapter (device/) throws its DriveFailed for every failure; the
// engine reads only the kind it carries.

/** One file in the app's Drive folder, as a listing gives it. */
export interface DriveFile { readonly id: string; readonly name: string; readonly size: number }

/**
 * Why a Drive call failed: no connection, the grant is gone, Drive is full, no such file, Google's side, anything
 * else, the network showed a certificate that isn't Google's (it inspects secure traffic: nothing was sent, D-52a), or
 * the network's proxy asked for a password, which the app never gives (nothing was sent; Ruling 5 Dec 2026).
 */
export type DriveError = 'offline' | 'auth' | 'quota' | 'missing' | 'server' | 'refused' | 'inspected' | 'proxy-password';

export interface DriveTransport {
  /** Gets a token for the app folder. Interactive may show Google's consent screen; otherwise it never does. */
  authorize(interactive: boolean): Promise<'ready' | DriveError>;
  /** Every file of the app folder, every page of the listing. */
  list(): Promise<readonly DriveFile[]>;
  generateIds(count: number): Promise<readonly string[]>;
  /** Creates the file under an id from generateIds; a retried create whose first try landed answers exists. */
  create(id: string, name: string, bytes: Uint8Array): Promise<'created' | 'exists'>;
  update(id: string, bytes: Uint8Array): Promise<void>;
  /** The file's bytes, or undefined when Drive no longer has it. */
  read(id: string): Promise<Uint8Array | undefined>;
  /** Deletes the file for good (never the trash); one already gone is done. */
  remove(id: string): Promise<void>;
  /** Drops the token and the grant asked for on this device. Google's grant itself is never revoked. */
  forget(): Promise<void>;
  /**
   * The record locked: every token held in memory goes, never waiting on the network (D-4). Only where the app holds
   * its own tokens (the PC); on the phone Play services holds them. The next authorize gets them again.
   */
  release?(): Promise<void>;
}

const KINDS: ReadonlySet<unknown> = new Set<DriveError>(['offline', 'auth', 'quota', 'missing', 'server', 'refused', 'inspected', 'proxy-password']);

/** The kind a Drive failure carries (an adapter's DriveFailed), or undefined for anything else, which is no Drive answer. */
export function driveErrorOf(e: unknown): DriveError | undefined {
  if (!(e instanceof Error) || e.name !== 'DriveFailed') return undefined;
  const kind = (e as Error & { kind?: unknown }).kind;
  return KINDS.has(kind) ? (kind as DriveError) : undefined;
}

/**
 * The same Drive, closed by `signal`: once it is aborted (the app locked) every call throws before it reaches Drive,
 * and a call already under way rejects at that moment, without waiting for Drive's answer (R6-5). What sync hands
 * every run and the work that runs outside a run's own steps (an approval spanning several screens, turning sync on, a
 * removal), so no call of theirs reaches Drive after a lock (R5-2), and nothing waiting on a call keeps the run, and
 * the keys its steps hold, in memory past the lock (D-4). What Drive answers later is dropped; a create or update it
 * still carries out is one the next run meets as it would after a lost connection (an id made beforehand answers
 * exists, an update in place is written again).
 */
export function lockGated(drive: DriveTransport, signal: AbortSignal): DriveTransport {
  const locked = (): Error => new Error('the record locked: nothing more reaches Drive');
  const gate = <T>(call: () => Promise<T>): Promise<T> => {
    if (signal.aborted) return Promise.reject(locked());
    return new Promise<T>((resolve, reject) => {
      const onAbort = (): void => reject(locked());
      signal.addEventListener('abort', onAbort, { once: true });
      const done = (): void => signal.removeEventListener('abort', onAbort);
      let pending: Promise<T>;
      try {
        pending = call();
      } catch (e) {
        done();
        reject(e);
        return;
      }
      pending.then(v => { done(); resolve(v); }, (e: unknown) => { done(); reject(e); });
    });
  };
  return {
    authorize: interactive => gate(() => drive.authorize(interactive)),
    list: () => gate(() => drive.list()),
    generateIds: count => gate(() => drive.generateIds(count)),
    create: (id, name, bytes) => gate(() => drive.create(id, name, bytes)),
    update: (id, bytes) => gate(() => drive.update(id, bytes)),
    read: id => gate(() => drive.read(id)),
    remove: id => gate(() => drive.remove(id)),
    forget: () => gate(() => drive.forget()),
  };
}
