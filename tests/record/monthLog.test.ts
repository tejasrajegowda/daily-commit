import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import fc from 'fast-check';
import { BackupError } from '../../src/vault/cipher.ts';
import { OWN_LAST_AT, openRecord, type RecordCore } from '../../src/record/core.ts';
import type { RecordDb } from '../../src/record/db.ts';
import type { ChangeRow } from '../../src/record/rows.ts';
import { jsonBytes, parseJsonBytes } from '../../src/record/bytes.ts';
import { CHANGE_LINE_VERSION, openLine, sealLine } from '../../src/record/changes.ts';
import { closeSession, openSession } from '../../src/record/ops/session.ts';
import { setSetting } from '../../src/record/ops/settings.ts';
import { createHabit } from '../../src/record/ops/habits.ts';
import { saveEntry, trashEntry } from '../../src/record/ops/words.ts';
import { gunzip, gzip } from '../../src/record/backup/body.ts';
import { REPLACED } from '../../src/record/backup/copies.ts';
import { exportBackup } from '../../src/record/backup/export.ts';
import { FORMAT, LOG_FORMAT, LOG_FORMAT_VERSION, frame, readFrame, type BackupHeader } from '../../src/record/backup/format.ts';
import { LOG_ARCHIVE, LOG_DIR, MONTHS_A_LOCK, NO_CURSOR, digestOf, parseCursor, type LogRange } from '../../src/record/backup/monthLog.ts';
import { restore } from '../../src/record/backup/restore.ts';
import { LATEST } from '../../src/record/backup/snapshot.ts';
import { filledRecord, freshDb, openedRecord } from './helpers.ts';
import { PASS, changer, close, cursorOf, ids, idsIn, monthFiles, never, recoverable, reopen } from './logFiles.ts';
import { memoryFiles } from './memoryFiles.ts';
import { stubBackup } from './stubBackup.ts';
import { stubCipher } from './stubCipher.ts';
import { guarded, guardedBackup } from './txGuard.ts';
import type { testClock } from './fixtures.ts';

// The automatic copy carries the change-log lines not yet in a month file; each finished app month is
// sealed into its own file, named with its digest in the copy's header. The rule the tests attack: a
// restore of the phone's copy (latest plus the month files it names) brings back every line the
// newest written copy held, whatever failed in between.

const JAN = `${LOG_DIR}/2026-01.dclog`, FEB = `${LOG_DIR}/2026-02.dclog`;
const FEB_STARTS = Date.UTC(2026, 1, 1, 4);                 // the fixtures' day starts at 04:00 UTC
const MAR_STARTS = Date.UTC(2026, 2, 1, 4);

/** A January record locked once, then a change in February, not yet locked. */
async function intoFebruary() {
  const t = await filledRecord();                           // its clock ends 2026-01-06 20:00
  const m = memoryFiles();
  const change = changer(t.core);
  assert.equal(await close(t.core, m), 'written');
  const january = await ids(t.db);
  t.clock.set('2026-02-02T10:00:00Z');
  await change();
  return { ...t, m, change, january };
}

test('the first snapshot of a new app month seals January into its own file, and latest then holds only February\'s lines and names the file with its digest', async () => {
  const { core, db, clock, m, change, january } = await intoFebruary();
  clock.advance(3_600_000);                                 // the lock comes later than the change, so a cursor at "now" would be caught
  assert.equal(await close(core, m), 'written');
  assert.deepEqual(await idsIn(m.store.get(JAN), LOG_FORMAT), january);
  const feb = await ids(db, l => (l.at ?? 0) >= FEB_STARTS);
  assert.ok(feb.length > 0);
  assert.deepEqual(await idsIn(m.store.get(LATEST)), feb);
  assert.deepEqual(readFrame(m.store.get(LATEST) ?? new Uint8Array()).header.log_files, [{ name: '2026-01.dclog', sha256: await digestOf(m.store.get(JAN) ?? new Uint8Array()) }]);
  assert.deepEqual([...await recoverable(m)].sort(), await ids(db));
  await change();
  m.log.length = 0;
  assert.equal(await close(core, m), 'written');
  assert.deepEqual(m.log.filter(c => c.includes('.dclog') && !c.startsWith('list')), [], 'a month file is written once');
});

test('a month file that fails to write keeps the last latest (it still holds those lines) and the cursor; the next lock writes both', async () => {
  const { core, db, m, change, january } = await intoFebruary();
  const before = m.store.get(LATEST);
  m.failOn('rename tmp/month.dclog');
  assert.equal(await close(core, m), 'failed');
  assert.deepEqual(m.store.get(LATEST), before);
  assert.equal(m.store.has(JAN), false);
  assert.deepEqual(await cursorOf(db), NO_CURSOR);
  m.failOn(undefined);
  await change();
  assert.equal(await close(core, m), 'written');
  assert.deepEqual(await idsIn(m.store.get(JAN), LOG_FORMAT), january);
  assert.deepEqual([...await recoverable(m)].sort(), await ids(db));
});

test('a listed month file that has gone is made again from the database at the next lock, with the same lines', async () => {
  const { core, db, m, change, january } = await intoFebruary();
  await close(core, m);
  m.store.delete(JAN);
  await change();
  assert.equal(await close(core, m), 'written');
  assert.deepEqual(await idsIn(m.store.get(JAN), LOG_FORMAT), january);
  assert.deepEqual([...await recoverable(m)].sort(), await ids(db));
});

test('a clock set back into the archived month: a new change\'s line is stamped after the cursor, so the next latest holds it', async () => {
  const { core, db, clock, m, change } = await intoFebruary();
  await close(core, m);
  clock.set('2026-01-20T10:00:00Z');
  await change();
  const newest = (await db.changes.orderBy('at').last())?.id;
  assert.equal(await close(core, m), 'written');
  assert.ok(newest && (await idsIn(m.store.get(LATEST))).includes(newest));
});

test('a restored line newer than every row still sets the floor: the next stamp comes after it', async () => {
  const { core, db, clock } = await filledRecord();
  const ahead = clock.now() + 30 * 86_400_000;
  await db.changes.add({ id: 'CANARY-line', at: ahead });   // only its time matters here
  await db.device.delete(OWN_LAST_AT);                      // a record from before the own clock: none until the next unlock
  await core.lock();
  await reopen(core);
  assert.equal(core.session?.lastWriteMs, ahead);
  await setSetting(core, 'wakePlan', 401);
  assert.ok(((await db.changes.orderBy('at').last())?.at ?? 0) > ahead);
});

test('a restore that lands between the lock and its writes wins: that lock writes no file and moves nothing', async () => {
  const { core, db, m } = await intoFebruary();
  const latest = m.store.get(LATEST);
  let once = false;
  const files = { ...m.files, list: async (dir: string) => {
    // the first listing happens while sealing, after the cursor row was read: a restore's new row lands here
    if (!once) { once = true; await db.device.put({ key: LOG_ARCHIVE, value: '{"gen":"CANARY-restore","before":null,"ranges":[]}' }); }
    return m.files.list(dir);
  } };
  assert.equal(await closeSession(core, { files, sleep: never, appVersion: '0.1.0' }), 'unchanged');
  assert.equal((await cursorOf(db)).gen, 'CANARY-restore');
  assert.deepEqual(monthFiles(m), []);
  assert.deepEqual(m.store.get(LATEST), latest);
});

test('a lock that runs out of time still writes the month files it finished, and moves the cursor past them', async () => {
  const { core, db, clock, m, change } = await intoFebruary();
  await core.lock();
  clock.set('2026-06-02T10:00:00Z');                         // January and February to file, then the snapshot
  let sealing = 0;
  const slow = { ...stubBackup(), sealBody: (body: Uint8Array, header: Uint8Array, iv: Uint8Array) => (++sealing <= 2 ? stubBackup().sealBody(body, header, iv) : new Promise<Uint8Array>(() => {})) };
  await openSession(core, guarded(stubCipher()), guardedBackup(slow));
  await setSetting(core, 'wakePlan', 500);
  let release: () => void = () => {};
  const gate = new Promise<void>(r => { release = r; });
  const sleep = () => gate;
  const closing = close(core, m, sleep);
  // waits for the snapshot's seal (the third), never past the lock's own end or 20 s, so a change here fails by name
  let ended = false;
  void closing.then(() => { ended = true; }, () => { ended = true; });
  for (const until = Date.now() + 20_000; sealing < 3 && !ended;) {
    if (Date.now() > until) assert.fail(`the snapshot's seal never came (seals: ${sealing})`);
    await new Promise(r => setTimeout(r, 5));
  }
  assert.equal(sealing, 3, 'the lock reached the snapshot before it ended');
  release();
  assert.equal(await closing, 'abandoned');
  assert.equal(monthFiles(m).length, 2);
  assert.equal((await cursorOf(db)).ranges.length, 2);
  await change();
  assert.equal(await close(core, m), 'written');
  assert.deepEqual([...await recoverable(m)].sort(), await ids(db));
});

test(`at most ${MONTHS_A_LOCK} month files a lock: a backlog is filed over several locks, each of them written`, async () => {
  const { core, db, clock, m, change } = await intoFebruary();
  clock.set('2026-03-02T10:00:00Z'); await change();
  clock.set('2026-04-02T10:00:00Z'); await change();
  clock.set('2026-05-02T10:00:00Z'); await change();
  clock.set('2026-06-02T10:00:00Z'); await change();
  assert.equal(await close(core, m), 'written');
  assert.equal(monthFiles(m).length, MONTHS_A_LOCK);
  await change();
  assert.equal(await close(core, m), 'written');
  assert.deepEqual(monthFiles(m), ['2026-01', '2026-02', '2026-03', '2026-04', '2026-05'].map(n => `${LOG_DIR}/${n}.dclog`));
  assert.deepEqual([...await recoverable(m)].sort(), await ids(db));
});

test('a folder that can\'t be listed: latest carries every line and no month work is done', async () => {
  const { core, db, m } = await intoFebruary();
  m.failOn('list backup/log');
  assert.equal(await close(core, m), 'written');
  m.failOn(undefined);
  assert.deepEqual(await idsIn(m.store.get(LATEST)), await ids(db));
  assert.deepEqual(monthFiles(m), []);
});

test('a stray month file the cursor doesn\'t list is moved to log-replaced/, never deleted, and never stops a name being used', async () => {
  const { core, m } = await intoFebruary();
  m.store.set(JAN, Uint8Array.of(9, 9, 9));
  assert.equal(await close(core, m), 'written');
  assert.deepEqual(monthFiles(m), [`${LOG_DIR}/2026-01.2.dclog`]);
  const moved = [...m.store.keys()].filter(k => k.startsWith(`${REPLACED}/`));
  assert.equal(moved.length, 1);
  assert.match(moved[0] ?? '', /^log-replaced\/\d{13}\.2026-01\.dclog$/);
  assert.deepEqual([...m.store.get(moved[0] ?? '') ?? []], [9, 9, 9]);
});

test('a quiet write (usage lines only) is no change: the lock writes no backup; a quiet write that touches the record is refused', async () => {
  const { core, m } = await intoFebruary();
  await close(core, m);
  await reopen(core);
  const before = core.session?.lastWriteMs;
  const line = (s: NonNullable<RecordCore['session']>, at: number, device: string) => {
    const id = core.newId();
    return sealLine(s.cipher, id, 'r', { v: CHANGE_LINE_VERSION, kind: 'event', changed_at: at, device, event: { kind: 'opened' } }).then(r => ({ id, r }));
  };
  const result = await core.write({
    tables: ['changes'], quiet: true,
    async prepare(s, stamp) { return { puts: [{ table: 'changes', row: await line(s, stamp.updated_at, stamp.updated_by) }], apply: () => {}, value: undefined }; },
  });
  assert.equal(result.kind, 'Saved');
  assert.equal(core.session?.changed, false);
  assert.equal(core.session?.lastWriteMs, before);
  await assert.rejects(core.write({
    tables: ['changes', 'device'], quiet: true,
    async prepare(s, stamp) { return { puts: [{ table: 'changes', row: await line(s, stamp.updated_at, stamp.updated_by) }, { table: 'device', row: { key: 'CANARY', value: 1 } }], apply: () => {}, value: undefined }; },
  }), /quiet write/);
  assert.equal(await close(core, m), 'unchanged');
});

test('the manual export still carries every line, archived months included', async () => {
  const { core, db, m, change } = await intoFebruary();
  await close(core, m);
  await change();
  const made = await exportBackup(core, { appVersion: '0.1.0' });
  assert.equal(made.kind, 'Saved');
  if (made.kind === 'Saved') {
    assert.deepEqual(await idsIn(made.value.bytes), await ids(db));
    assert.equal(readFrame(made.value.bytes).header.log_files, undefined);
  }
});

/** A record with January and February filed, locked in March. */
async function intoMarch() {
  const t = await intoFebruary();
  await close(t.core, t.m);
  t.clock.set('2026-03-03T10:00:00Z');
  await t.change();
  assert.equal(await close(t.core, t.m), 'written');
  return t;
}

async function restoreLines(db: RecordDb, core: RecordCore) {
  await openSession(core, guarded(stubCipher()), guardedBackup(stubBackup()));
  const s = core.session;
  assert.ok(s);
  return Promise.all((await db.changes.toArray()).map(row => openLine(s.cipher, row)));
}

test('restoring the phone\'s own copy joins the month files it names, keeps them, and carries on from them; a changed one and a stray are left out, moved aside, and counted', async () => {
  const { db, clock, m } = await intoMarch();
  const all = await ids(db);
  m.store.set(`${LOG_DIR}/2025-12.dclog`, Uint8Array.of(1, 2, 3));            // a stray the copy doesn't name
  const b = freshDb();
  const bCore = openRecord({ db: b, now: clock.now });
  assert.deepEqual(await restore(bCore, { file: m.store.get(LATEST) ?? new Uint8Array(), secret: PASS, backupCipher: guardedBackup(stubBackup()), log: { files: m.files, months: true } }), { kind: 'Restored' });
  assert.deepEqual(await ids(b), all);
  assert.deepEqual(monthFiles(m), [JAN, FEB]);                                   // kept, not cleared
  assert.equal([...m.store.keys()].filter(k => k.startsWith(`${REPLACED}/`)).length, 1);
  const cursor = await cursorOf(b);
  assert.deepEqual(cursor.ranges.map(r => r.name), ['2026-01.dclog', '2026-02.dclog']);
  await rangesMatchFiles(b, m);
  // the lines before the cursor are exactly the files' lines; the copy's own come after them
  const filed = new Set([...await idsIn(m.store.get(JAN), LOG_FORMAT), ...await idsIn(m.store.get(FEB), LOG_FORMAT)]);
  assert.deepEqual(await ids(b, l => (l.seq ?? 0) < (cursor.before ?? 0)), [...filed].sort());
  const lines = await restoreLines(b, bCore);
  assert.deepEqual(lines.filter(l => l.kind === 'restore').map(l => [l.detail?.months, l.detail?.months_missing]), [[2, 0]]);
  // the next lock carries on: no month filed again, latest small
  m.log.length = 0;
  assert.equal(await close(bCore, m), 'written');
  assert.deepEqual(m.log.filter(c => c.includes('.dclog') && !c.startsWith('list')), []);
  assert.deepEqual([...await recoverable(m)].sort(), await ids(b));
});

test('a month file changed on the phone fails its digest: it is not joined, counted missing, and moved aside', async () => {
  const { clock, m } = await intoMarch();
  const feb = m.store.get(FEB) ?? new Uint8Array();
  m.store.set(FEB, Uint8Array.from(feb, (x, i) => (i === feb.length - 1 ? x ^ 1 : x)));
  const b = freshDb();
  const bCore = openRecord({ db: b, now: clock.now });
  assert.deepEqual(await restore(bCore, { file: m.store.get(LATEST) ?? new Uint8Array(), secret: PASS, backupCipher: guardedBackup(stubBackup()), log: { files: m.files, months: true } }), { kind: 'Restored' });
  assert.deepEqual(monthFiles(m), [JAN]);
  const lines = await restoreLines(b, bCore);
  assert.deepEqual(lines.filter(l => l.kind === 'restore').map(l => [l.detail?.months, l.detail?.months_missing]), [[1, 1]]);
});

test('restoring any other file moves every month file aside (never deleted), starts the cursor over, and the next lock files the restored record\'s months again', async () => {
  const { core, clock, m } = await intoMarch();
  await reopen(core);
  const made = await exportBackup(core, { appVersion: '0.1.0' });
  if (made.kind !== 'Saved') throw new Error(made.kind);
  const b = freshDb();
  const bCore = openRecord({ db: b, now: clock.now });
  assert.deepEqual(await restore(bCore, { file: made.value.bytes, secret: PASS, backupCipher: guardedBackup(stubBackup()), log: { files: m.files, months: false } }), { kind: 'Restored' });
  assert.deepEqual(monthFiles(m), []);
  assert.equal([...m.store.keys()].filter(k => k.startsWith(`${REPLACED}/`)).length, 2);
  assert.deepEqual((await cursorOf(b)).ranges, []);
  await restoreLines(b, bCore);
  assert.equal(await close(bCore, m), 'written');
  assert.deepEqual(monthFiles(m), [JAN, FEB]);
  assert.deepEqual([...await recoverable(m)].sort(), await ids(b));
});

test('a month file is never taken for a backup, nor a backup for a month file', async () => {
  const { core, m } = await intoFebruary();
  await close(core, m);
  const damaged = (e: unknown) => e instanceof BackupError && e.reason === 'damaged';
  assert.throws(() => readFrame(m.store.get(JAN) ?? new Uint8Array()), damaged);
  assert.throws(() => readFrame(m.store.get(LATEST) ?? new Uint8Array(), LOG_FORMAT), damaged);
  assert.equal(readFrame(m.store.get(JAN) ?? new Uint8Array(), LOG_FORMAT).header.exported_at, 0);   // no time in a month file's plain header
});

// The archive by storing sequence (sync design §5.5 step 6, F8): a line received from another device can
// carry any time, one inside a month already sealed included. It is stored after every line before it, so
// it is in latest until it is filed, and nothing already sealed is sealed again.

/** Another device of the same vault, its clock at `iso`: the lines one new habit of its makes, as they travel. */
async function linesFrom(iso: string, id: string): Promise<{ readonly rows: ChangeRow[]; readonly device: string }> {
  const d = await openedRecord(iso);
  const from = (await d.db.changes.orderBy('seq').last())?.seq ?? 0;
  const made = await createHabit(d.core, { id, name: 'CANARY-TEST read', kind: 'tri', days: [0, 1, 2, 3, 4, 5, 6], asked: 'evening', target: {}, tier: 'log' });
  assert.equal(made.kind, 'Saved');
  const rows = (await d.db.changes.toArray()).filter(r => (r.seq ?? 0) > from).sort((x, y) => (x.seq ?? 0) - (y.seq ?? 0));
  return { rows: rows.map(({ seq: _seq, ...row }) => row), device: d.core.session?.deviceId ?? '' };
}

/** Applies received lines on an open record; every one must be stored. */
async function receive(core: RecordCore, from: { readonly rows: readonly ChangeRow[]; readonly device: string }): Promise<void> {
  const result = await core.apply(from.rows, { originOf: () => ({ wordsOn: true }), expect: { kind: 'relay' }, originDevice: from.device });
  assert.equal(result.kind, 'Saved');
  if (result.kind === 'Saved') assert.deepEqual(result.value, { kind: 'applied', stored: from.rows.length, skipped: 0, refused: 0 });
}

/** The timed lines whose storing number lies in a cursor range: what the range says its file holds. */
const inRange = async (db: RecordDb, r: LogRange) =>
  ids(db, l => l.at !== undefined && l.seq !== undefined && r.from <= l.seq && l.seq < r.before);

/** Each listed range holds exactly the lines of its file (the ones still stored: a wipe takes some away). */
async function rangesMatchFiles(db: RecordDb, m: ReturnType<typeof memoryFiles>): Promise<void> {
  const stored = new Set(await ids(db));
  for (const r of (await cursorOf(db)).ranges) {
    const held = (await idsIn(m.store.get(`${LOG_DIR}/${r.name}`), LOG_FORMAT)).filter(id => stored.has(id));
    assert.deepEqual(await inRange(db, r), held, `${r.name} and its range`);
  }
}

test('lines received with times inside a month already sealed: the next lock\'s latest holds them though nothing changed here, no month file is sealed again, and the next month\'s file takes them', async () => {
  const { core, db, clock, m, change } = await intoFebruary();
  assert.equal(await close(core, m), 'written');              // January filed
  const jan = m.store.get(JAN);
  const late = await linesFrom('2026-01-03T10:00:00Z', 'h-late');         // offline since January
  const ahead = await linesFrom('2026-09-10T10:00:00Z', 'h-ahead');       // a device whose clock runs months ahead
  await reopen(core);
  await receive(core, late);
  await receive(core, ahead);
  assert.equal(core.session?.changed, false);
  const received = [...late.rows, ...ahead.rows].map(r => r.id).sort();
  m.log.length = 0;
  assert.equal(await close(core, m), 'written', 'received lines alone make a new latest');
  assert.deepEqual(m.log.filter(c => c.includes('.dclog') && !c.startsWith('list')), [], 'nothing is sealed again');
  assert.deepEqual(m.store.get(JAN), jan);
  const latest = new Set(await idsIn(m.store.get(LATEST)));
  for (const id of received) assert.ok(latest.has(id), `received line ${id} is in latest`);
  assert.deepEqual([...await recoverable(m)].sort(), await ids(db));
  await rangesMatchFiles(db, m);
  // a lock with nothing new after them writes nothing
  await reopen(core);
  assert.equal(await close(core, m), 'unchanged');
  // in March, February's file takes them: they were stored in February, whatever their own times
  clock.set('2026-03-03T10:00:00Z');
  await change();
  assert.equal(await close(core, m), 'written');
  assert.deepEqual(m.store.get(JAN), jan);
  assert.deepEqual(monthFiles(m), [JAN, FEB]);
  const feb = new Set(await idsIn(m.store.get(FEB), LOG_FORMAT));
  for (const id of received) assert.ok(feb.has(id), `received line ${id} is in February's file`);
  const after = new Set(await idsIn(m.store.get(LATEST)));
  for (const id of received) assert.ok(!after.has(id), `received line ${id} left latest once filed`);
  assert.deepEqual([...await recoverable(m)].sort(), await ids(db));
  await rangesMatchFiles(db, m);
});

test('restoring the phone\'s copy after received lines: each file\'s lines take one run of storing numbers, every other line comes after them, and the next lock files nothing again', async () => {
  const { core, db, clock, m } = await intoFebruary();
  assert.equal(await close(core, m), 'written');
  await reopen(core);
  await receive(core, await linesFrom('2026-01-03T10:00:00Z', 'h-late'));
  assert.equal(await close(core, m), 'written');
  const b = freshDb();
  const bCore = openRecord({ db: b, now: clock.now });
  assert.deepEqual(await restore(bCore, { file: m.store.get(LATEST) ?? new Uint8Array(), secret: PASS, backupCipher: guardedBackup(stubBackup()), log: { files: m.files, months: true } }), { kind: 'Restored' });
  assert.deepEqual(await ids(b), await ids(db));
  const cursor = await cursorOf(b);
  assert.deepEqual(cursor.ranges.map(r => r.name), ['2026-01.dclog']);
  await rangesMatchFiles(b, m);
  const janIds = new Set(await idsIn(m.store.get(JAN), LOG_FORMAT));
  for (const l of await b.changes.toArray()) {
    assert.ok(typeof l.seq === 'number');
    assert.equal(janIds.has(l.id), (l.seq ?? 0) < (cursor.before ?? 0), `${l.id}: in January's file exactly when before the cursor`);
  }
  await restoreLines(b, bCore);
  m.log.length = 0;
  assert.equal(await close(bCore, m), 'written');
  assert.deepEqual(m.log.filter(c => c.includes('.dclog') && !c.startsWith('list')), []);
  assert.deepEqual([...await recoverable(m)].sort(), await ids(b));
});

/** Opens a month file or a backup with the stand-in, lets a test change its lines and header, and seals it again. */
async function resealed(file: Uint8Array | undefined, format: BackupHeader['format'], edit: (lines: Record<string, unknown>[], header: Record<string, unknown>) => void): Promise<Uint8Array> {
  if (!file) throw new Error('no such file');
  const f = readFrame(file, format);
  const opened = await stubBackup().openBody(f.headerBytes, f.iv, f.ct, f.header.wrappers, PASS);
  const body = structuredClone(parseJsonBytes(await gunzip(opened.body))) as { changes?: Record<string, unknown>[]; tables?: { changes: Record<string, unknown>[] } };
  const header = structuredClone(f.header) as unknown as Record<string, unknown>;
  edit(body.changes ?? body.tables?.changes ?? [], header);
  const head = jsonBytes(header);
  return frame(head, await stubBackup().sealBody(await gzip(jsonBytes(body)), head, f.iv));
}

test('a phone\'s copy made before the archive went by storing number (its month files of format 1, no line numbered) restores: every line numbered, file by file, and the next lock files nothing again', async () => {
  const { db, clock, m } = await intoMarch();
  const all = await ids(db);
  const strip = (lines: Record<string, unknown>[]) => { for (const l of lines) delete l.seq; };
  const named: { name: string; sha256: string }[] = [];
  for (const path of [JAN, FEB]) {
    const old = await resealed(m.store.get(path), LOG_FORMAT, (lines, header) => { strip(lines); header.format_version = 1; header.schema_version = 2; });
    m.store.set(path, old);
    named.push({ name: path.slice(LOG_DIR.length + 1), sha256: await digestOf(old) });
  }
  const latest = await resealed(m.store.get(LATEST), FORMAT, (lines, header) => { strip(lines); header.schema_version = 2; header.log_files = named; });
  assert.equal(readFrame(m.store.get(JAN) ?? new Uint8Array(), LOG_FORMAT).header.format_version, 1);
  const b = freshDb();
  const bCore = openRecord({ db: b, now: clock.now });
  assert.deepEqual(await restore(bCore, { file: latest, secret: PASS, backupCipher: guardedBackup(stubBackup()), log: { files: m.files, months: true } }), { kind: 'Restored' });
  assert.deepEqual(await ids(b), all);
  assert.deepEqual((await b.changes.toArray()).map(l => l.seq).sort((x, y) => (x ?? 0) - (y ?? 0)), all.map((_, i) => i + 1));
  assert.deepEqual((await cursorOf(b)).ranges.map(r => r.name), ['2026-01.dclog', '2026-02.dclog']);
  await rangesMatchFiles(b, m);
  await restoreLines(b, bCore);
  m.log.length = 0;
  assert.equal(await close(bCore, m), 'written');
  assert.deepEqual(m.log.filter(c => c.includes('.dclog') && !c.startsWith('list')), []);
  assert.deepEqual([...await recoverable(m)].sort(), await ids(b));
});

test('month files are sealed as log format 2; format 1 still reads, a later one needs a newer app', async () => {
  const { core, m } = await intoFebruary();
  await close(core, m);
  assert.equal(LOG_FORMAT_VERSION, 2);
  assert.equal(readFrame(m.store.get(JAN) ?? new Uint8Array(), LOG_FORMAT).header.format_version, 2);
  const at = async (v: number) => resealed(m.store.get(JAN), LOG_FORMAT, (_, header) => { header.format_version = v; });
  assert.equal(readFrame(await at(1), LOG_FORMAT).header.format_version, 1);
  const later = await at(3);
  assert.throws(() => readFrame(later, LOG_FORMAT), (e: unknown) => e instanceof BackupError && e.reason === 'newer-app');
  // a backup's own format is unchanged: version 1
  assert.equal(readFrame(m.store.get(LATEST) ?? new Uint8Array()).header.format_version, 1);
});

test('a cursor kept by plain time, found after the upgrade, is not trusted: no range kept, every file it named replaced once a latest no longer names it, and every line still recoverable', async () => {
  const old = { gen: 'g-old', before: MAR_STARTS, ranges: [{ name: '2026-01.dclog', from: 0, before: FEB_STARTS, sha256: 'x' }, { name: '2026-02.dclog', from: FEB_STARTS, before: MAR_STARTS, sha256: 'y' }], rewrite: ['2026-02.dclog'], retired: [], unremoved: ['2025-12.dclog'] };
  assert.deepEqual(parseCursor(JSON.stringify(old)), { gen: 'g-old', before: null, ranges: [], rewrite: [], retired: ['2026-01.dclog', '2026-02.dclog', '2025-12.dclog'], unremoved: [] });
  const { core, db, m, change } = await intoMarch();
  const kept = await cursorOf(db);
  await db.device.put({ key: LOG_ARCHIVE, value: JSON.stringify({ ...old, ranges: kept.ranges.map((r, i) => ({ ...r, from: i === 0 ? 0 : FEB_STARTS, before: i === 0 ? FEB_STARTS : MAR_STARTS })), unremoved: [] }) });
  await change();
  assert.equal(await close(core, m), 'written');
  assert.deepEqual(monthFiles(m), ['2026-01.2.dclog', '2026-02.2.dclog'].map(n => `${LOG_DIR}/${n}`));
  assert.deepEqual([...await recoverable(m)].sort(), await ids(db));
  await rangesMatchFiles(db, m);
});

test('the cursor and the copy\'s cut never read the plain-time index: the archive goes by storing number only', () => {
  for (const name of ['monthLog.ts', 'cursor.ts', 'export.ts', 'snapshot.ts', 'restore.ts']) {
    const src = readFileSync(join(import.meta.dirname, '..', '..', 'src', 'record', 'backup', name), 'utf8');
    assert.ok(!/where\(\s*['"]at['"]\s*\)/.test(src), `${name} reads lines by plain time`);
    assert.ok(!/orderBy\(\s*['"]at['"]\s*\)/.test(src), `${name} orders lines by plain time`);
  }
});

const FAILS = ['', 'write tmp/month.dclog', 'rename tmp/month.dclog', 'write tmp/snapshot.dcbak', 'rename tmp/snapshot.dcbak', 'remove backup/log'] as const;

/** Words lines still stored about a page, a Not yet item or a reminder deleted for good: always none. */
async function wipedWords(db: RecordDb): Promise<number> {
  const refs = new Set([
    ...(await db.entries.toArray()).filter(r => r.deleted_at !== undefined).map(r => `entries|${r.id}`),
    ...(await db.notyet.toArray()).filter(r => r.deleted_at !== undefined).map(r => `notyet|${r.id}`),
    ...(await db.cues.toArray()).filter(r => r.deleted_at !== undefined).map(r => `cues|${r.id}`),
  ]);
  return (await db.changes.toArray()).filter(l => l.w !== undefined && l.ref !== undefined && refs.has(l.ref)).length;
}

test('property: over a year of locks, with clock steps both ways, a changed day boundary, pages trashed and wiped, any file write failing, locks out of time and restores of the phone\'s copy, that copy always brings back every line of the newest copy written, and no wiped words come back', async () => {
  const step = fc.record({
    days: fc.integer({ min: -3, max: 40 }), change: fc.boolean(), fail: fc.constantFrom(...FAILS), late: fc.boolean(),
    restore: fc.integer({ min: 0, max: 9 }), boundary: fc.integer({ min: 0, max: 14 }), trash: fc.integer({ min: 0, max: 2 }),
  });
  await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 8, maxLength: 20 }), async steps => {
    const t = await filledRecord();
    const m = memoryFiles();
    let core = t.core;
    let change = changer(core);
    const clock: ReturnType<typeof testClock> = t.clock;
    assert.equal(await close(core, m), 'written');
    let held = new Set(await ids(t.db));                    // the lines of the newest copy written
    let db = t.db;
    const wiped = new Set<string>();                         // lines the trash wiped: only a wipe removes a line
    for (const s of steps) {
      clock.advance(s.days * 86_400_000);
      const before = await ids(db);
      if (s.change) await change();
      else await reopen(core);
      const now = new Set(await ids(db));
      for (const id of before) if (!now.has(id)) wiped.add(id);
      if (s.boundary === 0) await setSetting(core, 'boundary', 180 + (clock.now() % 120));
      if (s.trash === 0) {
        const id = core.newId();
        assert.equal((await saveEntry(core, { id, body: 'CANARY-TEST' })).kind, 'Saved');
        assert.equal((await trashEntry(core, { id })).kind, 'Saved');
      }
      assert.equal(await wipedWords(db), 0);
      m.failOn(s.fail === '' ? undefined : s.fail);
      const outcome = await close(core, m, s.late ? async () => {} : never);
      m.failOn(undefined);
      if (outcome === 'written') {
        held = new Set(await ids(db));
        // a latest just written holds no wiped line, nor does any file set aside
        for (const id of await idsIn(m.store.get(LATEST))) assert.ok(!wiped.has(id), 'latest holds a wiped line');
        for (const [path, bytes] of m.store) {
          if (path.startsWith(`${REPLACED}/`)) for (const id of await idsIn(bytes, LOG_FORMAT).catch(() => [])) assert.ok(!wiped.has(id), `${path} holds a wiped line`);
        }
      }
      const back = await recoverable(m);
      for (const id of held) assert.ok(back.has(id), `line ${id} of the newest copy can't be restored`);
      if (s.restore === 0) {
        const b = freshDb();
        const bCore = openRecord({ db: b, now: clock.now });
        const result = await restore(bCore, { file: m.store.get(LATEST) ?? new Uint8Array(), secret: PASS, backupCipher: guardedBackup(stubBackup()), log: { files: m.files, months: true } });
        assert.deepEqual(result, { kind: 'Restored' });
        assert.equal(await wipedWords(b), 0, 'wiped words came back');
        const restored = new Set(await ids(b));
        for (const id of held) assert.ok(restored.has(id), `line ${id} didn't come back`);
        await reopen(bCore);
        await bCore.lock();
        core = bCore;
        db = b;
        change = changer(core);
        held = restored;
      }
    }
  }), { numRuns: 10 });
});
