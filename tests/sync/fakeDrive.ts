import { DriveFailed, type DriveError, type DriveFile, type DriveTransport } from '../../src/device/drive.ts';

// A stand-in for the app's Drive folder that answers as Drive did in Task 0's spikes (ruling 0.5, spike 0.2):
// - names are not unique: two files may carry one name, and a listing shows both;
// - a file is created only under an id `generateIds` gave; a create under an id already used answers `exists` (Drive's
//   409 `fileIdInUse`, which the real adapter turns into `exists`), even when that file was deleted since;
// - a delete is final (app data can't be trashed): the file is gone for good, and a delete of a file already gone is
//   done (Drive's 404 `notFound`, which the real adapter turns into done);
// - a new file is listed at once, as in the real Drive; "invisible to list for k calls" is a fault a test chooses.
// Faults a test arms: a call failing before it does anything (`offline`, `quota`, `auth`, `server`, ...), a reply lost
// after the write happened (the caller sees `offline`, Drive holds the change), and a Drive that is full.
// Bytes are copied in and out, so nothing the caller holds can change what the folder holds.

export type DriveCall = 'authorize' | 'list' | 'generateIds' | 'create' | 'update' | 'read' | 'remove' | 'forget';

/** A fault armed for one call of a kind. */
export interface Fault {
  readonly call: DriveCall;
  readonly kind: DriveError;
  /** `before` (default): the call does nothing and fails; `after`: the call happens, then its reply is lost */
  readonly when?: 'before' | 'after';
  /** how many matching calls pass first (default 0: the next one fails) */
  readonly skip?: number;
}

interface Held {
  readonly id: string;
  readonly name: string;
  bytes: Uint8Array;
  /** how many more listings leave it out */
  hiddenFor: number;
}

export class FakeDrive implements DriveTransport {
  /** every call made, in order */
  readonly calls: DriveCall[] = [];
  /** runs before each call is answered (after it is counted): a test can lock, abort or look at the folder here */
  onCall?: (call: DriveCall, index: number) => void | Promise<void>;
  /** the most bytes the folder holds; a create or update past it answers `quota` */
  quotaBytes = Number.POSITIVE_INFINITY;
  /** how many listings leave out each file created from now on (default 0: listed at once, as Drive does) */
  hideNewFor = 0;

  private readonly held = new Map<string, Held>();
  private readonly issued = new Set<string>();
  /** ids a file was ever created under: never usable again, even after a delete */
  private readonly used = new Set<string>();
  private readonly faults: { fault: Fault; skip: number }[] = [];
  private nextId = 1;

  /** Arms a fault for the next matching call (after `skip` of them pass). */
  fail(fault: Fault): void {
    this.faults.push({ fault, skip: fault.skip ?? 0 });
  }

  /** The files held now, by id: a copy, for a test to look at. */
  files(): Map<string, { readonly name: string; readonly bytes: Uint8Array }> {
    return new Map([...this.held.values()].map(h => [h.id, { name: h.name, bytes: h.bytes.slice() }]));
  }

  /** Replaces a held file's bytes behind the caller's back (a test playing a damaged or foreign file). */
  overwrite(id: string, bytes: Uint8Array): void {
    const h = this.held.get(id);
    if (h === undefined) throw new Error(`no file ${id}`);
    h.bytes = bytes.slice();
  }

  /** Leaves a held file out of the next `listings` listings while it still exists (a listing that lags or is cut short). */
  hide(id: string, listings: number): void {
    const h = this.held.get(id);
    if (h === undefined) throw new Error(`no file ${id}`);
    h.hiddenFor = listings;
  }

  /** Puts a file straight into the folder, as another writer would (a test playing another device). */
  plant(name: string, bytes: Uint8Array): string {
    const id = this.mint();
    this.used.add(id);
    this.held.set(id, { id, name, bytes: bytes.slice(), hiddenFor: 0 });
    return id;
  }

  private mint(): string {
    const id = `fakeDriveFile${String(this.nextId++).padStart(6, '0')}`;
    this.issued.add(id);
    return id;
  }

  private bytesHeld(except?: string): number {
    let total = 0;
    for (const h of this.held.values()) if (h.id !== except) total += h.bytes.length;
    return total;
  }

  /** Counts the call, runs the hook, and takes the fault armed for it, if any. Throws for a fault before the call. */
  private async enter(call: DriveCall): Promise<'after' | undefined> {
    this.calls.push(call);
    await this.onCall?.(call, this.calls.length - 1);
    const at = this.faults.findIndex(f => f.fault.call === call);
    const armed = this.faults[at];
    if (armed === undefined) return undefined;
    if (armed.skip > 0) {
      armed.skip--;
      return undefined;
    }
    this.faults.splice(at, 1);
    if ((armed.fault.when ?? 'before') === 'before') throw new DriveFailed(armed.fault.kind);
    return 'after';
  }

  /** The reply of a call whose fault said `after`: the change happened, the caller hears `offline`. */
  private leave<T>(after: 'after' | undefined, value: T): T {
    if (after === 'after') throw new DriveFailed('offline');
    return value;
  }

  async authorize(_interactive: boolean): Promise<'ready' | DriveError> {
    try {
      return this.leave(await this.enter('authorize'), 'ready');
    } catch (e) {
      if (e instanceof DriveFailed) return e.kind;
      throw e;
    }
  }

  async list(): Promise<readonly DriveFile[]> {
    const after = await this.enter('list');
    const out: DriveFile[] = [];
    for (const h of this.held.values()) {
      if (h.hiddenFor > 0) {
        h.hiddenFor--;
        continue;
      }
      out.push({ id: h.id, name: h.name, size: h.bytes.length });
    }
    return this.leave(after, out);
  }

  async generateIds(count: number): Promise<readonly string[]> {
    const after = await this.enter('generateIds');
    if (!Number.isSafeInteger(count) || count < 1 || count > 1000) throw new DriveFailed('refused');
    return this.leave(after, Array.from({ length: count }, () => this.mint()));
  }

  async create(id: string, name: string, bytes: Uint8Array): Promise<'created' | 'exists'> {
    const after = await this.enter('create');
    if (!this.issued.has(id)) throw new DriveFailed('refused');
    if (this.used.has(id)) return this.leave(after, 'exists');
    if (this.bytesHeld() + bytes.length > this.quotaBytes) throw new DriveFailed('quota');
    this.used.add(id);
    this.held.set(id, { id, name, bytes: bytes.slice(), hiddenFor: this.hideNewFor });
    return this.leave(after, 'created');
  }

  async update(id: string, bytes: Uint8Array): Promise<void> {
    const after = await this.enter('update');
    const h = this.held.get(id);
    if (h === undefined) throw new DriveFailed('missing');
    if (this.bytesHeld(id) + bytes.length > this.quotaBytes) throw new DriveFailed('quota');
    h.bytes = bytes.slice();
    return this.leave(after, undefined);
  }

  async read(id: string): Promise<Uint8Array | undefined> {
    const after = await this.enter('read');
    return this.leave(after, this.held.get(id)?.bytes.slice());
  }

  async remove(id: string): Promise<void> {
    const after = await this.enter('remove');
    this.held.delete(id);
    return this.leave(after, undefined);
  }

  async forget(): Promise<void> {
    return this.leave(await this.enter('forget'), undefined);
  }
}
