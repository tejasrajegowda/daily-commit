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
}

const KINDS: ReadonlySet<unknown> = new Set<DriveError>(['offline', 'auth', 'quota', 'missing', 'server', 'refused', 'inspected', 'proxy-password']);

/** The kind a Drive failure carries (an adapter's DriveFailed), or undefined for anything else, which is no Drive answer. */
export function driveErrorOf(e: unknown): DriveError | undefined {
  if (!(e instanceof Error) || e.name !== 'DriveFailed') return undefined;
  const kind = (e as Error & { kind?: unknown }).kind;
  return KINDS.has(kind) ? (kind as DriveError) : undefined;
}

/**
 * The same Drive, closed by `signal`: once it is aborted (the app locked) every call throws before it reaches Drive.
 * What sync hands work that runs outside a run's own steps (an approval spanning several screens, turning sync on, a
 * removal), so no call of theirs reaches Drive after a lock (R5-2).
 */
export function lockGated(drive: DriveTransport, signal: AbortSignal): DriveTransport {
  const open = (): void => {
    if (signal.aborted) throw new Error('the record locked: nothing more reaches Drive');
  };
  return {
    authorize: async interactive => { open(); return drive.authorize(interactive); },
    list: async () => { open(); return drive.list(); },
    generateIds: async count => { open(); return drive.generateIds(count); },
    create: async (id, name, bytes) => { open(); return drive.create(id, name, bytes); },
    update: async (id, bytes) => { open(); return drive.update(id, bytes); },
    read: async id => { open(); return drive.read(id); },
    remove: async id => { open(); return drive.remove(id); },
    forget: async () => { open(); return drive.forget(); },
  };
}
