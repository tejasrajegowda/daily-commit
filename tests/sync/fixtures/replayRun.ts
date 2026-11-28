// One seed of the "rows = replay of the log" proof (tests/sync/replay.test.ts), run in a worker thread so the seeds
// run side by side: writes the seed's three-year record, replays every line of it into an empty record through
// `apply`, and reports what it found as plain data: every row that differs, both open models, what the generator
// did, and sizes and timings. It judges nothing; the test does, by design §5.1's exceptions. Invented data only.
import { parentPort, workerData } from 'node:worker_threads';
import assert from 'node:assert/strict';
import type { Envelope, RowCipher } from '../../../src/vault/cipher.ts';
import { SYNCED, type SyncedTable } from '../../../src/record/db.ts';
import { openRecord, type RecordCore } from '../../../src/record/core.ts';
import { refOf } from '../../../src/record/changes.ts';
import { openParts, plainOf } from '../../../src/record/payload.ts';
import { openRegister } from '../../../src/record/registers.ts';
import type { ApplyOptions } from '../../../src/record/apply.ts';
import type { ChangeRow } from '../../../src/record/rows.ts';
import type { Model } from '../../../src/record/model.ts';
import { VAULT, WRAPPERS, testClock } from '../../record/fixtures.ts';
import { stubBackup } from '../../record/stubBackup.ts';
import { guardedBackup } from '../../record/txGuard.ts';
import { longRunDb, quickCipher, threeYears, type Device, type Tally } from './threeYears.ts';

/** A stored row as it reads: its plain fields, its stamps, and its locked values opened. */
export interface ReadRow {
  readonly plain: Readonly<Record<string, unknown>>;
  readonly updated_at: unknown;
  readonly updated_by: unknown;
  readonly deleted_at: unknown;
  readonly r?: Readonly<Record<string, unknown>>;
  readonly w?: Readonly<Record<string, unknown>>;
}

/** One row that differs: the stored row (`a`) and the replayed one (`b`), and whether any line is about it. */
export interface Difference {
  readonly ref: string;
  readonly table: SyncedTable;
  readonly a?: ReadRow;
  readonly b?: ReadRow;
  readonly logged: boolean;
}

export interface ReplayJob {
  readonly seed: number;
  readonly preLogDays: number;
  readonly days: number;
}

export interface ReplayReport {
  readonly diffs: readonly Difference[];
  /** both open models, the stored record's and the replay's */
  readonly models: { readonly stored: Model; readonly replayed: Model };
  readonly tally: Tally;
  /** stored rows by table */
  readonly rowsByTable: Readonly<Record<string, number>>;
  readonly lines: number;
  /** the largest merge register: its sealed size, and how many versions and covered bases it keeps (R1 N5) */
  readonly register: { readonly table: string; readonly bytes: number; readonly heads: number; readonly covered: number };
  readonly madeMs: number;
  readonly replayedMs: number;
}

/** Every row of every synced table, by ref, read with the record's own keys. */
async function readRows(core: RecordCore): Promise<Map<string, ReadRow>> {
  const cipher: RowCipher = core.session!.cipher;
  const out = new Map<string, ReadRow>();
  for (const table of SYNCED) {
    for (const row of (await core.db.table(table).toArray()) as Record<string, unknown>[]) {
      const plain = plainOf(table, row);
      const opened = row.deleted_at === undefined
        ? await openParts(cipher, table, plain, { r: row.r as Envelope | undefined, w: row.w as Envelope | undefined })
        : {};
      out.set(refOf(table, plain), {
        plain, updated_at: row.updated_at, updated_by: row.updated_by, deleted_at: row.deleted_at,
        ...(opened.r && { r: opened.r }), ...(opened.w && { w: opened.w }),
      });
    }
  }
  return out;
}

/** Every row that differs between the stored record and the replay. */
async function differences(stored: RecordCore, replayed: RecordCore, a: Map<string, ReadRow>): Promise<Difference[]> {
  const b = await readRows(replayed);
  const logged = new Set((await stored.db.changes.toArray()).flatMap(r => (r.ref !== undefined ? [r.ref] : [])));
  const out: Difference[] = [];
  for (const ref of new Set([...a.keys(), ...b.keys()])) {
    const x = a.get(ref), y = b.get(ref);
    let same = x !== undefined && y !== undefined;
    if (same) {
      try { assert.deepEqual(y, x); } catch { same = false; }
    }
    if (!same) out.push({ ref, table: ref.slice(0, ref.indexOf('|')) as SyncedTable, ...(x && { a: x }), ...(y && { b: y }), logged: logged.has(ref) });
  }
  return out;
}

/** An empty record of the same vault on another device: the vault, its wrappers and a device id, nothing else. */
async function emptyRecord(nowIso: string): Promise<RecordCore> {
  const db = await longRunDb('daily-commit-replay');
  await db.vault.put(VAULT);
  await db.wrappers.bulkPut([...WRAPPERS]);
  await db.device.put({ key: 'device_id', value: 'replay-device' });
  const clock = testClock(nowIso);
  const core = openRecord({ db, now: clock.now });
  await core.unlock(quickCipher(), guardedBackup(stubBackup()));
  return core;
}

/** A device's lines in the order it stored them, as they travel: without its own storing number. */
async function linesInOrder(core: RecordCore): Promise<ChangeRow[]> {
  const rows = (await core.db.changes.toArray()).sort((x, y) => (x.seq ?? 0) - (y.seq ?? 0));
  return rows.map(({ seq: _seq, ...row }) => row);
}

/** Replays every line of `from` into a new empty record, in segments, as sync would; every line must be stored. */
async function replay(from: Device): Promise<RecordCore> {
  const core = await emptyRecord(new Date(from.clock.now()).toISOString());
  const lines = await linesInOrder(from.core);
  const origin = from.core.session!.deviceId;
  const opts: ApplyOptions = { originOf: d => (d === origin ? { wordsOn: true } : undefined), expect: { kind: 'own', device: origin }, originDevice: origin };
  const SEGMENT = 400;
  for (let i = 0; i < lines.length; i += SEGMENT) {
    const part = lines.slice(i, i + SEGMENT);
    const result = await core.apply(part, opts);
    if (result.kind !== 'Saved') throw new Error(`apply: ${result.kind}`);
    assert.deepEqual(result.value, { kind: 'applied', stored: part.length, skipped: 0, refused: 0 }, `segment at line ${i}`);
  }
  return core;
}

async function largestRegister(core: RecordCore): Promise<ReplayReport['register']> {
  let top = { table: '', bytes: 0, heads: 0, covered: 0 };
  for (const row of await core.db.registers.toArray()) {
    const bytes = (row.r?.ct.length ?? 0) + (row.w?.ct.length ?? 0);
    if (bytes <= top.bytes) continue;
    const halves = await openRegister(core.session!.cipher, row);
    let heads = 0, covered = 0;
    for (const half of [halves.r, halves.w]) {
      for (const reg of Object.values(half?.fields ?? {})) { heads += reg.heads.length; covered += reg.covered.length; }
    }
    top = { table: row.ref.slice(0, row.ref.indexOf('|')), bytes, heads, covered };
  }
  return top;
}

export async function replayRun(job: ReplayJob): Promise<ReplayReport> {
  const started = Date.now();
  const { device, tally } = await threeYears(job.seed, { preLogDays: job.preLogDays, days: job.days });
  const made = Date.now();
  const replayed = await replay(device);
  const stored = await readRows(device.core);
  const diffs = await differences(device.core, replayed, stored);
  const rowsByTable: Record<string, number> = {};
  for (const ref of stored.keys()) { const t = ref.slice(0, ref.indexOf('|')); rowsByTable[t] = (rowsByTable[t] ?? 0) + 1; }
  return {
    diffs, models: { stored: device.core.session!.model, replayed: replayed.session!.model }, tally, rowsByTable,
    lines: await device.core.db.changes.count(), register: await largestRegister(device.core),
    madeMs: made - started, replayedMs: Date.now() - made,
  };
}

// as a worker: run the job it was started with and post the report, or the failure as text
if (parentPort && workerData !== null && typeof workerData === 'object') {
  const port = parentPort;
  replayRun(workerData as ReplayJob).then(
    report => port.postMessage({ report }),
    (e: unknown) => port.postMessage({ failed: e instanceof Error ? e.stack ?? e.message : String(e) }),
  );
}
