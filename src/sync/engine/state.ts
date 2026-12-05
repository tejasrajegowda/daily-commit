import type { ChangeRow } from '../../record/rows.ts';
import type { SyncStoreImpl } from '../../record/ops/sync.ts';
import type { DeviceKeys } from '../../vault/ecKeys.ts';
import type { Certificate } from '../keys/cert.ts';
import type { SyncKeys } from '../keys/syncKeys.ts';
import type { DriveTransport } from './transport.ts';

// What the sync engine works with (plan Task 5.1). Where sync stands is kept by the record (record/ops/sync.ts reads
// and checks it), so its shape is declared there and named here; the engine reaches storage only through the store it
// is handed (P1).

export type { PeerState, PendingFile, SyncState } from '../../record/ops/sync.ts';

/** Storage as the engine sees it: the record's sync store. */
export type SyncStore = SyncStoreImpl;

/** Everything one run of the engine is handed. */
export interface EngineCtx {
  readonly drive: DriveTransport;
  readonly store: SyncStore;
  /** S and VK, with the version new files are sealed under chosen (sealingKeys) */
  readonly keys: SyncKeys;
  /** this device's signing and box keys */
  readonly me: DeviceKeys;
  /** this device's current certificate: its device id, name id and serial go in its manifest */
  readonly cert: Certificate;
  readonly now: () => number;
  /** aborted when the app locks: the run stops at once, keeping every step it finished, and starts nothing new */
  readonly signal?: AbortSignal;
  /** how own lines are cut into segments; splitIntoSegments unless a test cuts them smaller */
  readonly split?: (rows: readonly ChangeRow[]) => Promise<ChangeRow[][]>;
  /** turning sync on: the first manifest goes up even when there is no line to name yet (plan Task 5.3) */
  readonly announce?: boolean;
}
