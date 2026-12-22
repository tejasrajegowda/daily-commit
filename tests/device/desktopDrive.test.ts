// The PC's DriveTransport (Task 7.3): the Windows app's drive_* commands behind the same door as the phone's DriveSync
// plugin. Every failure comes back as DriveFailed with its kind, a refresh token kept sealed on the PC is handed to
// the Rust side at the first authorize after an unlock, a sign-in only ever happens when asked for interactively, and
// the commands the page calls are exactly the ones the shell declares, handles and allows.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLIPBOARD_COMMANDS } from '../../src/device/desktop/clipboard.ts';
import { DRIVE_COMMANDS, desktopDrive } from '../../src/device/desktop/drive.ts';
import { FILE_COMMANDS } from '../../src/device/desktop/files.ts';
import { LOCK_COMMANDS } from '../../src/device/desktop/lock.ts';
import { VAULT_COMMANDS } from '../../src/device/desktop/vault.ts';
import { DriveFailed, type RefreshTokenKeeper } from '../../src/device/drive.ts';
import { driveErrorOf } from '../../src/sync/engine/transport.ts';
import { toBase64url } from '../../src/vault/encoding.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');

type Answer = unknown | { readonly reject: unknown };
const rejectWith = (e: unknown) => ({ reject: e });

/** A stand-in for the Rust side: answers each command from a script, records every call. */
function backend(script: Record<string, Answer[]> = {}) {
  const calls: { cmd: string; args: Record<string, unknown> | undefined }[] = [];
  const invoke = async <T>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
    calls.push({ cmd, args });
    const queue = script[cmd];
    if (!queue || queue.length === 0) throw new Error(`no answer scripted for ${cmd}`);
    const a = queue.shift();
    if (typeof a === 'object' && a !== null && 'reject' in a) throw (a as { reject: unknown }).reject;
    return a as T;
  };
  return { invoke, calls, cmds: () => calls.map(c => c.cmd) };
}

/** A keeper holding one invented token, recording what it is asked to keep. */
function keeper(held?: string) {
  const kept: string[] = [];
  let cleared = 0;
  let token = held;
  const k: RefreshTokenKeeper = {
    read: async () => token,
    keep: async t => { kept.push(t); token = t; },
    clear: async () => { cleared += 1; token = undefined; },
  };
  return { k, kept, cleared: () => cleared };
}

test('the first authorize after an unlock hands the kept token to the Rust side, then asks it for a live token', async () => {
  const b = backend({ drive_status: [{ signedIn: false }], drive_unlock: [null], drive_authorize: [{}] });
  const kk = keeper('CANARY-RT-1');
  assert.equal(await desktopDrive(b.invoke, { tokens: () => kk.k }).authorize(false), 'ready');
  assert.deepEqual(b.calls, [
    { cmd: 'drive_status', args: undefined },
    { cmd: 'drive_unlock', args: { refresh: 'CANARY-RT-1' } },
    { cmd: 'drive_authorize', args: undefined },
  ]);
  assert.deepEqual(kk.kept, []);
});

test('a token already held on the Rust side is not handed in again', async () => {
  const b = backend({ drive_status: [{ signedIn: true }], drive_authorize: [{}] });
  assert.equal(await desktopDrive(b.invoke, { tokens: () => keeper('CANARY-RT-1').k }).authorize(false), 'ready');
  assert.deepEqual(b.cmds(), ['drive_status', 'drive_authorize']);
});

test('a refresh token Google replaced is kept in place of the old one', async () => {
  const b = backend({ drive_status: [{ signedIn: true }], drive_authorize: [{ keep: 'CANARY-RT-2' }] });
  const kk = keeper('CANARY-RT-1');
  assert.equal(await desktopDrive(b.invoke, { tokens: () => kk.k }).authorize(false), 'ready');
  assert.deepEqual(kk.kept, ['CANARY-RT-2']);
});

test('without a grant, a quiet authorize answers auth and never opens the browser', async () => {
  const b = backend({ drive_status: [{ signedIn: false }], drive_authorize: [rejectWith('auth')] });
  assert.equal(await desktopDrive(b.invoke, { tokens: () => keeper().k }).authorize(false), 'auth');
  assert.ok(!b.cmds().includes('drive_sign_in'));
});

test('an interactive authorize without a grant signs in, and the new refresh token is kept sealed', async () => {
  const b = backend({ drive_status: [{ signedIn: false }], drive_authorize: [rejectWith('auth')], drive_sign_in: [{ keep: 'CANARY-RT-NEW' }] });
  const kk = keeper();
  assert.equal(await desktopDrive(b.invoke, { tokens: () => kk.k }).authorize(true), 'ready');
  assert.deepEqual(b.cmds(), ['drive_status', 'drive_authorize', 'drive_sign_in']);
  assert.deepEqual(kk.kept, ['CANARY-RT-NEW']);
});

test('an interactive authorize signs in only for auth: offline, inspected and the rest are answered as they are', async () => {
  for (const kind of ['offline', 'inspected', 'proxy-password', 'server', 'refused'] as const) {
    const b = backend({ drive_status: [{ signedIn: true }], drive_authorize: [rejectWith(kind)] });
    assert.equal(await desktopDrive(b.invoke).authorize(true), kind);
    assert.ok(!b.cmds().includes('drive_sign_in'), kind);
  }
  const denied = backend({ drive_status: [{ signedIn: false }], drive_authorize: [rejectWith('auth')], drive_sign_in: [rejectWith('auth')] });
  assert.equal(await desktopDrive(denied.invoke).authorize(true), 'auth');
});

test('a sign-in whose token can not be kept is not ready', async () => {
  const b = backend({ drive_status: [{ signedIn: false }], drive_authorize: [rejectWith('auth')], drive_sign_in: [{ keep: 'CANARY-RT-NEW' }] });
  const broken: RefreshTokenKeeper = { read: async () => undefined, keep: async () => { throw new Error('locked'); }, clear: async () => {} };
  assert.equal(await desktopDrive(b.invoke, { tokens: () => broken }).authorize(true), 'refused');
});

test('every call carries its arguments as the Rust side reads them, bytes as base64url', async () => {
  const bytes = Uint8Array.of(0, 1, 2, 250, 255);
  const b = backend({
    drive_list: [{ files: [{ id: 'a1', name: 'dc1.x', size: 12 }] }],
    drive_generate_ids: [{ ids: ['a1', 'a2'] }],
    drive_create: [{ result: 'created' }, { result: 'exists' }],
    drive_update: [null],
    drive_read: [{ bytes: toBase64url(bytes) }],
    drive_remove: [null],
    drive_forget: [null],
    drive_lock: [null],
  });
  const kk = keeper('CANARY-RT-1');
  const d = desktopDrive(b.invoke, { tokens: () => kk.k });
  assert.deepEqual(await d.list(), [{ id: 'a1', name: 'dc1.x', size: 12 }]);
  assert.deepEqual(await d.generateIds(2), ['a1', 'a2']);
  assert.equal(await d.create('a1', 'dc1.x', bytes), 'created');
  assert.equal(await d.create('a1', 'dc1.x', bytes), 'exists');
  await d.update('a1', bytes);
  assert.deepEqual(await d.read('a1'), bytes);
  await d.remove('a1');
  await d.forget();
  await d.release?.();
  assert.deepEqual(b.calls.map(c => [c.cmd, c.args]), [
    ['drive_list', undefined],
    ['drive_generate_ids', { count: 2 }],
    ['drive_create', { id: 'a1', name: 'dc1.x', bytes: toBase64url(bytes) }],
    ['drive_create', { id: 'a1', name: 'dc1.x', bytes: toBase64url(bytes) }],
    ['drive_update', { id: 'a1', bytes: toBase64url(bytes) }],
    ['drive_read', { id: 'a1' }],
    ['drive_remove', { id: 'a1' }],
    ['drive_forget', undefined],
    ['drive_lock', undefined],
  ]);
  // forget drops the token kept here too (Google's grant itself is never revoked)
  assert.equal(kk.cleared(), 1);
});

test('every failure is DriveFailed with the kind the Rust side named; anything else is refused', async () => {
  for (const kind of ['offline', 'auth', 'quota', 'missing', 'server', 'refused', 'inspected', 'proxy-password'] as const) {
    const d = desktopDrive(backend({ drive_list: [rejectWith(kind)] }).invoke);
    await assert.rejects(d.list(), (e: unknown) => e instanceof DriveFailed && e.kind === kind && driveErrorOf(e) === kind);
  }
  for (const odd of ['nonsense', 42, new Error('boom'), undefined]) {
    const d = desktopDrive(backend({ drive_update: [rejectWith(odd)] }).invoke);
    await assert.rejects(d.update('a1', Uint8Array.of(1)), (e: unknown) => e instanceof DriveFailed && e.kind === 'refused');
  }
});

test('a file Drive no longer has reads as undefined; another failure of a read is thrown', async () => {
  const d = desktopDrive(backend({ drive_read: [rejectWith('missing'), rejectWith('offline')] }).invoke);
  assert.equal(await d.read('a1'), undefined);
  await assert.rejects(d.read('a1'), (e: unknown) => e instanceof DriveFailed && e.kind === 'offline');
});

test('an answer of the wrong shape is refused, never passed on', async () => {
  const d = desktopDrive(backend({
    drive_list: [{ files: [{ id: 'a1', name: 'n', size: -1 }] }, { files: 'x' }],
    drive_generate_ids: [{ ids: ['a1'] }],
    drive_create: [{ result: 'made' }],
    drive_read: [{ bytes: 7 }],
    drive_status: [{ signedIn: 'yes' }],
    drive_authorize: [{ keep: 5 }],
  }).invoke);
  const refused = (e: unknown) => e instanceof DriveFailed && e.kind === 'refused';
  await assert.rejects(d.list(), refused);
  await assert.rejects(d.list(), refused);
  await assert.rejects(d.generateIds(2), refused);
  await assert.rejects(d.create('a1', 'n', Uint8Array.of(1)), refused);
  await assert.rejects(d.read('a1'), refused);
  assert.equal(await d.authorize(false), 'refused');
  await assert.rejects(d.generateIds(0), refused);
});

test('the commands the page calls are the ones the shell declares, handles and allows, and no others', () => {
  assert.deepEqual([...DRIVE_COMMANDS], [
    'drive_status', 'drive_unlock', 'drive_lock', 'drive_authorize', 'drive_sign_in', 'drive_list', 'drive_generate_ids',
    'drive_create', 'drive_update', 'drive_read', 'drive_remove', 'drive_forget',
  ]);
  const all = [...VAULT_COMMANDS, ...DRIVE_COMMANDS, ...LOCK_COMMANDS, ...FILE_COMMANDS, ...CLIPBOARD_COMMANDS];
  const declared = [...(/const COMMANDS: &\[&str\] = &\[([^\]]*)\]/.exec(read('desktop/src-tauri/build.rs'))?.[1] ?? '').matchAll(/"([^"]+)"/g)].map(m => m[1]);
  assert.deepEqual(declared, all);
  const handled = (/generate_handler!\[([^\]]*)\]/.exec(read('desktop/src-tauri/src/main.rs'))?.[1] ?? '').split(',').map(s => s.trim()).filter(Boolean);
  assert.deepEqual(handled, all);
  const cap = JSON.parse(read('desktop/src-tauri/capabilities/main.json')) as { permissions: string[] };
  assert.deepEqual(cap.permissions, all.map(c => `allow-${c.replaceAll('_', '-')}`));
});

test('a lock while the kept token is being handed in: the Rust side is told to drop it again, and nothing more is asked', async () => {
  const b = backend({ drive_status: [{ signedIn: false }], drive_unlock: [null], drive_lock: [null, null] });
  const d = desktopDrive(b.invoke, { tokens: () => ({ ...keeper().k, read: async () => { await d.release?.(); return 'CANARY-RT-1'; } }) });
  assert.equal(await d.authorize(true), 'refused');
  assert.deepEqual(b.cmds(), ['drive_status', 'drive_lock', 'drive_unlock', 'drive_lock']);
});

test('a lock during an interactive authorize never opens the browser afterwards', async () => {
  let d!: ReturnType<typeof desktopDrive>;
  const cmds: string[] = [];
  const invoke = async <T>(cmd: string): Promise<T> => {
    cmds.push(cmd);
    if (cmd === 'drive_status') return { signedIn: true } as T;
    if (cmd === 'drive_authorize') { await d.release?.(); throw 'auth'; }
    return null as T;
  };
  d = desktopDrive(invoke, { tokens: () => keeper().k });
  assert.equal(await d.authorize(true), 'refused');
  assert.ok(!cmds.includes('drive_sign_in'));
});

test('a sign-in answered after a lock: its token is not kept', async () => {
  let d!: ReturnType<typeof desktopDrive>;
  const invoke = async <T>(cmd: string): Promise<T> => {
    if (cmd === 'drive_status') return { signedIn: false } as T;
    if (cmd === 'drive_authorize') throw 'auth';
    if (cmd === 'drive_sign_in') { await d.release?.(); return { keep: 'CANARY-RT-LATE' } as T; }
    return null as T;
  };
  const kk = keeper();
  d = desktopDrive(invoke, { tokens: () => kk.k });
  assert.equal(await d.authorize(true), 'refused');
  assert.deepEqual(kk.kept, []);
});
