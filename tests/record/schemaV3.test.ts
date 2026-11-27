import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import type { Secret } from '../../src/vault/cipher.ts';
import { openRecord } from '../../src/record/core.ts';
import { openDb, SCHEMA_VERSION, SCHEMAS, SYNCED, type RecordDb, type StorageDeps } from '../../src/record/db.ts';
import type { ChangeRow, RegisterRow } from '../../src/record/rows.ts';
import { openStorage } from '../../src/record/upgrade.ts';
import { openLine } from '../../src/record/changes.ts';
import { runMigrations } from '../../src/record/migrations.ts';
import { SEQ_BATCH, SEQ_NEXT, nextSeq, storingOrder } from '../../src/record/seq.ts';
import { readRegister, registerPut } from '../../src/record/registers.ts';
import { BODY_TABLES, bodyJson, gunzip, gzip, parseBody, type StoredRows } from '../../src/record/backup/body.ts';
import { frame, readFrame } from '../../src/record/backup/format.ts';
import { exportBackup } from '../../src/record/backup/export.ts';
import { checkBackup, restore } from '../../src/record/backup/restore.ts';
import { sealSnapshot } from '../../src/record/backup/snapshot.ts';
import { LOG_ARCHIVE, parseCursor } from '../../src/record/backup/monthLog.ts';
import { openSession } from '../../src/record/ops/session.ts';
import { logObservation } from '../../src/record/ops/observations.ts';
import { saveNotYet } from '../../src/record/ops/words.ts';
import { filledRecord, freshDb } from './helpers.ts';
import { testClock } from './fixtures.ts';
import { memoryFiles } from './memoryFiles.ts';
import { STUB_SECRETS, stubBackup } from './stubBackup.ts';
import { stubCipher } from './stubCipher.ts';
import { guarded, guardedBackup } from './txGuard.ts';
import { TEST_V2 } from './v2.ts';

const FIXTURES = join(import.meta.dirname, 'fixtures');
const PASS: Secret = { method: 'passphrase', text: STUB_SECRETS.passphrase };
const OPTS = { appVersion: '0.1.0', iv: new Uint8Array(12).fill(7) };
const ENV = { v: 1, k: 'k', iv: 'i', ct: 'c' };
const freshDeps = (): StorageDeps => ({ name: 'daily-commit-test', indexedDB: new IDBFactory(), IDBKeyRange });
const V2_SCHEMAS = SCHEMAS.filter(s => s.version <= 2);

/** A schema v2 database holding the given rows, closed again. */
async function loadV2(deps: StorageDeps, tables: Readonly<Record<string, readonly object[]>>): Promise<void> {
  const db = openDb(deps, V2_SCHEMAS);
  await db.transaction('rw', db.tables, async () => {
    for (const [name, rows] of Object.entries(tables)) await db.table(name).bulkAdd([...rows]);
  });
  db.close();
}

const v2Fixture = () => (JSON.parse(readFileSync(join(FIXTURES, 'db-v2.fixture.json'), 'utf8')) as { schema_version: number; tables: Record<string, Record<string, unknown>[]> });

/** The order lines are numbered in when they are stored together: by plain time, ties by id; a line with no plain time after every timed one. */
const expectedOrder = (lines: readonly ChangeRow[]): string[] => [
  ...lines.filter(l => l.at !== undefined).sort((a, b) => (a.at ?? 0) - (b.at ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).map(l => l.id),
  ...lines.filter(l => l.at === undefined).map(l => l.id).sort(),
];

const bySeq = async (db: RecordDb) => (await db.changes.toArray()).sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));

async function upgraded(tables: Readonly<Record<string, readonly object[]>>) {
  const deps = freshDeps();
  await loadV2(deps, tables);
  const m = memoryFiles();
  const opened = await openStorage(deps, m.files, () => Date.UTC(2026, 0, 10));
  if (opened.kind !== 'Ready') throw new Error(opened.kind);
  return { db: opened.db, deps, store: m.store };
}

const must = async (what: string, pending: Promise<{ readonly kind: string }>) => {
  const result = await pending;
  if (result.kind !== 'Saved') throw new Error(`${what}: ${result.kind}`);
};

test('schema 3 adds the registers table and an index on the storing sequence, nothing else', () => {
  assert.equal(SCHEMA_VERSION, 3);
  assert.deepEqual(SCHEMAS.map(s => s.version), [1, 2, 3]);
  assert.deepEqual(SCHEMAS[2]?.stores, { registers: 'ref', changes: 'id, at, [ref+at], seq' });
  // derived and local: never synced, never in a backup's body
  assert.equal((SYNCED as readonly string[]).includes('registers'), false);
  assert.equal((BODY_TABLES as readonly string[]).includes('registers'), false);
});

test('the v2 fixture opens as v3: every line numbered by plain time (ties by id), the counter past them, a raw copy kept, every line still opens', async () => {
  const fixture = v2Fixture();
  assert.equal(fixture.schema_version, 2);
  const lines = fixture.tables.changes as unknown as ChangeRow[];
  assert.ok(new Set(lines.map(l => l.at)).size < lines.length, 'the fixture has lines that share a time');
  const { db, store } = await upgraded(fixture.tables);
  assert.equal(db.verno, 3);
  assert.equal(store.size, 1);                                       // the pre-upgrade copy
  const numbered = await bySeq(db);
  assert.deepEqual(numbered.map(l => l.seq), lines.map((_, i) => i + 1));
  assert.deepEqual(numbered.map(l => l.id), expectedOrder(lines));
  // only `seq` was added: everything else is as stored
  assert.deepEqual(numbered.map(({ seq: _, ...rest }) => rest).sort((a, b) => (a.id < b.id ? -1 : 1)), [...lines].sort((a, b) => (a.id < b.id ? -1 : 1)));
  assert.equal((await db.device.get(SEQ_NEXT))?.value, lines.length + 1);
  assert.equal(await db.registers.count(), 0);
  const core = openRecord({ db, now: () => Date.UTC(2026, 0, 10) });
  await core.unlock(guarded(stubCipher()));
  const cipher = core.session?.cipher;
  if (!cipher) throw new Error('not open');
  for (const row of numbered) await openLine(cipher, row);
  db.close();
});

test('the upgrade numbers lines with no plain time after every timed line, and works through more lines than one batch', async () => {
  const many: ChangeRow[] = [];
  for (let i = 0; i < SEQ_BATCH * 2 + 7; i++) many.push({ id: `l-${String(1000 - i).padStart(4, '0')}`, at: 1_000 + (i % 5), ref: `habits|h-${i % 3}`, r: ENV });
  many.push({ id: 'e-2', r: ENV }, { id: 'e-1', r: ENV });           // usage events: no plain time, no ref
  const { db } = await upgraded({ changes: many });
  const numbered = await bySeq(db);
  assert.deepEqual(numbered.map(l => l.id), expectedOrder(many));
  assert.deepEqual(numbered.map(l => l.seq), many.map((_, i) => i + 1));
  assert.deepEqual(numbered.slice(-2).map(l => l.id), ['e-1', 'e-2']);
  assert.equal(await db.changes.where('seq').aboveOrEqual(1).count(), many.length);   // every line is on the index
  assert.equal((await db.device.get(SEQ_NEXT))?.value, many.length + 1);
  db.close();
});

test('the upgrade turns the month files\' cursor from plain times into storing numbers: each file keeps exactly its lines, and the copy\'s lines start at the first line in no file', async () => {
  const JAN = Date.UTC(2026, 0, 1, 4), FEB = Date.UTC(2026, 1, 1, 4), MAR = Date.UTC(2026, 2, 1, 4);
  const lines: ChangeRow[] = [
    { id: 'j-3', at: JAN + 30, r: ENV }, { id: 'j-1', at: JAN + 10, r: ENV }, { id: 'j-2', at: JAN + 10, r: ENV },
    { id: 'f-1', at: FEB + 5, r: ENV }, { id: 'f-2', at: MAR - 1, r: ENV },
    { id: 'm-1', at: MAR, r: ENV }, { id: 'u-1', r: ENV },
  ];
  const old = {
    gen: 'g-1', before: MAR,
    ranges: [{ name: '2026-01.dclog', from: JAN + 10, before: JAN + 31, sha256: 'x' }, { name: '2026-02.dclog', from: FEB + 5, before: MAR, sha256: 'y' }],
    rewrite: ['2026-02.dclog'], retired: ['2025-12.dclog'], unremoved: [],
  };
  const { db } = await upgraded({ changes: lines, device: [{ key: LOG_ARCHIVE, value: JSON.stringify(old) }] });
  const seqOf = new Map((await db.changes.toArray()).map(l => [l.id, l.seq]));
  assert.deepEqual(['j-1', 'j-2', 'j-3', 'f-1', 'f-2', 'm-1', 'u-1'].map(id => seqOf.get(id)), [1, 2, 3, 4, 5, 6, 7]);
  const raw = (await db.device.get(LOG_ARCHIVE))?.value;
  assert.equal(JSON.parse(String(raw)).by, 'seq');
  assert.deepEqual(parseCursor(raw), {
    gen: 'g-1', before: 6,
    ranges: [{ name: '2026-01.dclog', from: 1, before: 4, sha256: 'x' }, { name: '2026-02.dclog', from: 4, before: 6, sha256: 'y' }],
    rewrite: ['2026-02.dclog'], retired: ['2025-12.dclog'], unremoved: [],
  });
  db.close();
});

test('the upgrade leaves a device with no month files without a cursor', async () => {
  const { db } = await upgraded({ changes: [{ id: 'a', at: 5, r: ENV }] });
  assert.equal(await db.device.get(LOG_ARCHIVE), undefined);
  db.close();
});

test('an empty v2 log upgrades to an empty v3 log, and the first line stored is number 1', async () => {
  const { db } = await upgraded({});
  assert.equal(await db.changes.count(), 0);
  assert.equal(await nextSeq(db), 1);
  db.close();
});

test('storingOrder is the upgrade\'s order, as a pure function', () => {
  const lines: ChangeRow[] = [{ id: 'b', at: 5, r: ENV }, { id: 'z', r: ENV }, { id: 'a', at: 5, r: ENV }, { id: 'c', at: 1, r: ENV }, { id: 'y', r: ENV }];
  assert.deepEqual(storingOrder(lines).map(l => l.id), ['c', 'a', 'b', 'y', 'z']);
});

test('after the upgrade, each new line takes the next number, and two writes in one session follow on', async () => {
  const { db } = await upgraded(v2Fixture().tables);
  const before = await db.changes.count();
  const clock = testClock('2026-01-07T20:00:00Z');
  const core = openRecord({ db, now: clock.now });
  await openSession(core, guarded(stubCipher()), guardedBackup(stubBackup()));
  await must('log', logObservation(core, { habitId: 'h-walk', date: '2026-01-07', value: 'did' }));
  clock.set('2026-01-07T20:05:00Z');
  await must('later', saveNotYet(core, { id: 'n-next', text: 'CANARY-TEST next' }));
  const added = (await bySeq(db)).slice(before);
  assert.ok(added.length >= 2, 'both writes stored lines');
  assert.deepEqual(added.map(l => l.seq), added.map((_, i) => before + 1 + i));
  assert.equal((await db.device.get(SEQ_NEXT))?.value, before + added.length + 1);
  db.close();
});

test('the counter is kept on disk: it carries on after a restart, and never goes back when the newest line is gone', async () => {
  const deps = freshDeps();
  const first = await openStorage(deps, memoryFiles().files, () => Date.UTC(2026, 0, 5));
  if (first.kind !== 'Ready') throw new Error(first.kind);
  const t = await filledRecord(first.db);
  const n = await t.db.changes.count();
  assert.equal((await t.db.device.get(SEQ_NEXT))?.value, n + 1);
  // the newest line goes (a wipe removes words lines), then the app restarts
  const newest = (await bySeq(t.db)).at(-1);
  if (!newest) throw new Error('no lines');
  await t.db.changes.delete(newest.id);
  t.db.close();
  const again = await openStorage(deps, memoryFiles().files, () => Date.UTC(2026, 0, 8));
  if (again.kind !== 'Ready') throw new Error(again.kind);
  const clock = testClock('2026-01-08T20:00:00Z');
  const core = openRecord({ db: again.db, now: clock.now });
  await openSession(core, guarded(stubCipher()), guardedBackup(stubBackup()));
  await must('log', logObservation(core, { habitId: 'h-walk', date: '2026-01-08', value: 'did' }));
  const latest = (await bySeq(again.db)).at(-1);
  assert.equal(latest?.seq, n + 1);                                  // not n: a number is never given twice
  again.db.close();
});

test('a migration batch\'s line is numbered in its own transaction', async () => {
  const t = await filledRecord();
  const n = await t.db.changes.count();
  const cipher = t.core.session?.cipher;
  if (!cipher) throw new Error('not open');
  assert.ok((await runMigrations(t.core, cipher, [TEST_V2])) > 0);
  const latest = (await bySeq(t.db)).at(-1);
  assert.equal(latest?.seq, n + 1);
  assert.equal((await t.db.device.get(SEQ_NEXT))?.value, n + 2);
});

test('a register is read back by its ref, and a register put is never logged', async () => {
  const t = await filledRecord();
  const n = await t.db.changes.count();
  const row: RegisterRow = { ref: 'habits|h-walk', r: ENV };
  const outcome = await t.core.commit(['registers'], [registerPut(row)]);
  assert.equal(outcome, 'committed');
  assert.deepEqual(await readRegister(t.db, 'habits|h-walk'), row);
  assert.equal(await readRegister(t.db, 'habits|h-none'), undefined);
  assert.equal(await t.db.changes.count(), n);
});

test('the export and the snapshot carry no registers table', async () => {
  const t = await filledRecord();
  await t.db.registers.put({ ref: 'habits|h-walk', r: ENV });
  const exported = await exportBackup(t.core, OPTS);
  if (exported.kind !== 'Saved') throw new Error(exported.kind);
  const session = t.core.session;
  if (!session) throw new Error('not open');
  const snap = await sealSnapshot(t.db, session, memoryFiles().files, t.clock.now(), OPTS);
  if (!snap) throw new Error('no snapshot');
  for (const bytes of [exported.value.bytes, snap.bytes]) {
    const checked = await checkBackup(bytes, PASS, stubBackup());
    assert.equal(checked.header.schema_version, 3);
    assert.deepEqual(Object.keys(checked.tables), [...BODY_TABLES]);
  }
});

/** Restores a backup into a database that already numbered other lines and holds a register. */
async function restoredInto(file: Uint8Array) {
  const target = freshDb();
  await target.device.put({ key: SEQ_NEXT, value: 500 });
  await target.registers.put({ ref: 'habits|h-old', r: ENV });
  const core = openRecord({ db: target, now: testClock('2026-01-09T20:00:00Z').now });
  const result = await restore(core, { file, secret: PASS, backupCipher: guardedBackup(stubBackup()) });
  assert.deepEqual(result, { kind: 'Restored' });
  return target;
}

/** A backup's body with its lines edited, sealed again with the stand-in. */
async function relined(file: Uint8Array, edit: (lines: ChangeRow[]) => ChangeRow[]): Promise<Uint8Array> {
  const f = readFrame(file);
  const opened = await stubBackup().openBody(f.headerBytes, f.iv, f.ct, f.header.wrappers, PASS);
  const tables = structuredClone(parseBody(await gunzip(opened.body), f.header.schema_version)) as unknown as Record<string, object[]>;
  tables.changes = edit(tables.changes as ChangeRow[]);
  return frame(f.headerBytes, await stubBackup().sealBody(await gzip(bodyJson(tables as unknown as StoredRows, f.header.schema_version)), f.headerBytes, f.iv));
}

const withoutSeq = ({ seq: _, ...rest }: ChangeRow): ChangeRow => rest;

test('a restore keeps the numbers a schema 3 backup gives its lines, sets the counter past them, and leaves no register behind', async () => {
  const t = await filledRecord();
  const exported = await exportBackup(t.core, OPTS);
  if (exported.kind !== 'Saved') throw new Error(exported.kind);
  const lines = await bySeq(t.db);
  const target = await restoredInto(exported.value.bytes);
  assert.deepEqual(await bySeq(target), lines);                      // exactly as the backup holds them
  assert.equal((await target.device.get(SEQ_NEXT))?.value, lines.length + 1);
  assert.equal(await target.registers.count(), 0);
});

test('a restore numbers every line afresh in storing order when any line has no number, or two share one', async () => {
  const t = await filledRecord();
  const exported = await exportBackup(t.core, OPTS);
  if (exported.kind !== 'Saved') throw new Error(exported.kind);
  const lines = (await t.db.changes.toArray()).map(withoutSeq);
  const edits: [string, (ls: ChangeRow[]) => ChangeRow[]][] = [
    ['a backup from before schema 3', ls => ls.map(withoutSeq)],
    ['older month lines joined to a newer tail', ls => ls.map((l, i) => (i % 2 === 0 ? withoutSeq(l) : l))],
    ['two lines with one number', ls => ls.map(l => ({ ...l, seq: 7 }))],
    ['a number that is not a count', ls => ls.map((l, i) => ({ ...l, seq: i === 0 ? 0.5 : i + 1 }))],
  ];
  for (const [what, edit] of edits) {
    const target = await restoredInto(await relined(exported.value.bytes, edit));
    const numbered = await bySeq(target);
    assert.deepEqual(numbered.map(l => l.id), expectedOrder(lines), what);
    assert.deepEqual(numbered.map(l => l.seq), lines.map((_, i) => i + 1), what);
    assert.equal((await target.device.get(SEQ_NEXT))?.value, lines.length + 1, what);
    assert.equal(await target.registers.count(), 0, what);
  }
});
