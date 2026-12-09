import { fromBase64url, toBase64url } from '../vault/encoding.ts';

// The one door between the sync engine and Google Drive. The engine knows only DriveTransport; on
// Android it is the DriveSync plugin (the app's only native network code), adapted here. Bytes cross
// the bridge as base64url, every failure comes back as DriveFailed with one of seven kinds, and an
// answer of the wrong shape is refused rather than passed on.
// The same plugin hears the phone's network changes while asked (D-52a): capacitorNetwork, below.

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

export class DriveFailed extends Error {
  readonly kind: DriveError;
  constructor(kind: DriveError) {
    super(`Drive: ${kind}`);
    this.name = 'DriveFailed';
    this.kind = kind;
  }
}

/** The only scope the app asks for: its own hidden folder in the user's Drive. */
export const APPDATA_SCOPE = 'https://www.googleapis.com/auth/drive.appdata';

/** The DriveSync plugin's calls as the bridge carries them (android/.../sync/DriveSync.java). Failures reject with the kind as code. */
export interface DriveSyncPlugin {
  authorize(o: { interactive: boolean; scopes: string[]; account?: string }): Promise<
    { readonly kind: 'ready'; readonly account: string | null } | { readonly kind: 'auth' | 'offline' | 'refused' }>;
  list(): Promise<{ readonly files: readonly { readonly id: string; readonly name: string; readonly size: number }[] }>;
  generateIds(o: { count: number }): Promise<{ readonly ids: readonly string[] }>;
  create(o: { id: string; name: string; bytes: string }): Promise<{ readonly result: 'created' | 'exists' }>;
  update(o: { id: string; bytes: string }): Promise<void>;
  read(o: { id: string }): Promise<{ readonly bytes: string }>;
  remove(o: { id: string }): Promise<void>;
  forget(): Promise<void>;
  /** D-52a: on, the plugin tells "network" each time the phone's default network changes; off, it stops */
  watchNetwork(o: { on: boolean }): Promise<void>;
  addListener(event: 'network', listener: (e: { readonly network?: unknown }) => void): Promise<{ remove(): Promise<void> }>;
}

/**
 * Hears the phone's network changes (D-52a): `watch` calls back with each new network's key (a digest that names
 * nothing; the first is the network the phone is on) until the way to stop it is called.
 */
export interface NetworkWatch {
  watch(onChange: (network: string) => void): () => void;
}

const NETWORK_KEY = /^[0-9a-f]{32}$/;

/** The Android NetworkWatch over the DriveSync plugin: listening first, then asking, so the first network is heard. */
export function capacitorNetwork(plugin: Pick<DriveSyncPlugin, 'watchNetwork' | 'addListener'>): NetworkWatch {
  return {
    watch(onChange) {
      let stopped = false;
      const handle = plugin.addListener('network', e => {
        const key = typeof e === 'object' && e !== null ? e.network : undefined;
        if (!stopped && typeof key === 'string' && NETWORK_KEY.test(key)) onChange(key);
      });
      void handle.then(() => (stopped ? undefined : plugin.watchNetwork({ on: true }))).catch(() => {});
      return () => {
        if (stopped) return;
        stopped = true;
        void handle.then(h => h.remove()).catch(() => {});
        void plugin.watchNetwork({ on: false }).catch(() => {});
      };
    },
  };
}

/**
 * The refresh token of a device that holds its own (the PC, design §9.3), kept sealed on that device: opened only while
 * the record is unlocked, sealed again when Google gives a new one, dropped when sync forgets the account here.
 */
export interface RefreshTokenKeeper {
  read(): Promise<string | undefined>;
  keep(token: string): Promise<void>;
  clear(): Promise<void>;
}

export interface DriveOptions {
  /** The account Google gave with an earlier grant, so a later authorize names it and no chooser appears. */
  readonly account?: string | null;
  /** Told the account each time Google gives one with a grant, so the caller can keep it. */
  readonly onAccount?: (account: string) => void;
  /** The PC: where its refresh token is kept sealed; undefined while the record is locked (no keys to open it). */
  readonly tokens?: () => RefreshTokenKeeper | undefined;
}

const KINDS: ReadonlySet<string> = new Set<DriveError>(['offline', 'auth', 'quota', 'missing', 'server', 'refused', 'inspected', 'proxy-password']);

/** The kind a rejection carries; a code outside the eight (or none) is refused. */
function kindOf(e: unknown): DriveError {
  const code = typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : undefined;
  return typeof code === 'string' && KINDS.has(code) ? (code as DriveError) : 'refused';
}

const refused = (): never => { throw new DriveFailed('refused'); };
const isCount = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;

/** Runs one plugin call; any rejection becomes DriveFailed with its kind. */
async function call<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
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

/** The Android DriveTransport over the DriveSync plugin. */
export function capacitorDrive(plugin: DriveSyncPlugin, options: DriveOptions = {}): DriveTransport {
  let account = options.account ?? null;
  return {
    async authorize(interactive) {
      let answer: unknown;
      try {
        answer = await plugin.authorize({ interactive, scopes: [APPDATA_SCOPE], ...(account !== null && { account }) });
      } catch (e) {
        return kindOf(e);
      }
      const a = (typeof answer === 'object' && answer !== null ? answer : {}) as { kind?: unknown; account?: unknown };
      if (a.kind === 'ready') {
        if (a.account !== null && typeof a.account !== 'string') return 'refused';
        if (typeof a.account === 'string') {
          account = a.account;
          options.onAccount?.(a.account);
        }
        return 'ready';
      }
      return a.kind === 'auth' || a.kind === 'offline' ? a.kind : 'refused';
    },
    async list() {
      const got = await call(() => plugin.list());
      const files: unknown = (got as { files?: unknown } | undefined)?.files;
      if (!Array.isArray(files)) return refused();
      return files.map((f: unknown) => {
        const { id, name, size } = (typeof f === 'object' && f !== null ? f : {}) as { id?: unknown; name?: unknown; size?: unknown };
        if (typeof id !== 'string' || typeof name !== 'string' || !isCount(size)) return refused();
        return { id, name, size };
      });
    },
    async generateIds(count) {
      if (!isCount(count) || count < 1 || count > 1000) return refused();
      const ids: unknown = (await call(() => plugin.generateIds({ count })) as { ids?: unknown } | undefined)?.ids;
      if (!Array.isArray(ids) || ids.length !== count || !ids.every(i => typeof i === 'string')) return refused();
      return ids as string[];
    },
    async create(id, name, bytes) {
      const result: unknown = (await call(() => plugin.create({ id, name, bytes: toBase64url(bytes) })) as { result?: unknown } | undefined)?.result;
      return result === 'created' || result === 'exists' ? result : refused();
    },
    async update(id, bytes) {
      await call(() => plugin.update({ id, bytes: toBase64url(bytes) }));
    },
    async read(id) {
      let got: { bytes?: unknown } | undefined;
      try {
        got = await plugin.read({ id });
      } catch (e) {
        const kind = kindOf(e);
        if (kind === 'missing') return undefined;
        throw new DriveFailed(kind);
      }
      return bytesFrom(got?.bytes);
    },
    async remove(id) {
      await call(() => plugin.remove({ id }));
    },
    async forget() {
      account = null;
      await call(() => plugin.forget());
    },
  };
}
