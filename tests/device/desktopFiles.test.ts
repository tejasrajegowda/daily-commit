// The PC's private files and its clipboard (src/device/desktop/{files,clipboard,port}.ts): the record's own files through
// the Windows app's commands, as the phone keeps them, and a copy that is always cleared. What the commands do with a
// name or a copy is tested on the Rust side (desktop/src-tauri/src/files.rs, tests/clipboard.rs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLIPBOARD_COMMANDS, desktopClipboard } from '../../src/device/desktop/clipboard.ts';
import { desktopFiles, FILE_COMMANDS } from '../../src/device/desktop/files.ts';
import { desktopPort } from '../../src/device/desktop/port.ts';
import type { Invoke } from '../../src/device/desktop/vault.ts';
import { isQuotaFull } from '../../src/record/core.ts';
import { toBase64url } from '../../src/vault/encoding.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

/** The Windows app's side, with its files in memory: what it is asked, and answers as files.rs gives them. */
function shell(refuse?: string) {
  const kept = new Map<string, string>();
  const calls: { readonly cmd: string; readonly args: Record<string, unknown> | undefined }[] = [];
  const invoke = (async (cmd: string, args?: Record<string, unknown>) => {
    calls.push({ cmd, args });
    if (refuse !== undefined) throw refuse;
    const a = args as { path: string; data: string; from: string; to: string; dir: string };
    switch (cmd) {
      case 'files_write': kept.set(a.path, a.data); return null;
      case 'files_read': return kept.get(a.path) ?? null;
      case 'files_rename': {
        const held = kept.get(a.from);
        if (held === undefined) throw 'io';
        kept.delete(a.from);
        kept.set(a.to, held);
        return null;
      }
      case 'files_list': return [...kept.keys()].filter(p => p.startsWith(`${a.dir}/`)).map(p => p.slice(a.dir.length + 1)).sort();
      case 'files_remove': kept.delete(a.path); return null;
      default: throw new Error(`not a command: ${cmd}`);
    }
  }) as Invoke;
  return { invoke, calls, kept };
}

test('files: written, moved, listed, read back whole and removed, each through its own command', async () => {
  const s = shell();
  const files = desktopFiles(s.invoke);
  const bytes = Uint8Array.from({ length: 300 }, (_, i) => i % 256);
  await files.write('tmp/snapshot.dcbak', bytes);
  await files.rename('tmp/snapshot.dcbak', 'safety/1790000000000.dcbak');
  assert.deepEqual(await files.list('safety'), ['1790000000000.dcbak']);
  assert.deepEqual(await files.read('safety/1790000000000.dcbak'), bytes);
  await files.remove('safety/1790000000000.dcbak');
  assert.equal(await files.read('safety/1790000000000.dcbak'), undefined, 'none is no file, not an empty one');
  assert.deepEqual(s.calls.slice(0, 3), [
    { cmd: 'files_write', args: { path: 'tmp/snapshot.dcbak', data: toBase64url(bytes) } },
    { cmd: 'files_rename', args: { from: 'tmp/snapshot.dcbak', to: 'safety/1790000000000.dcbak' } },
    { cmd: 'files_list', args: { dir: 'safety' } },
  ]);
  assert.deepEqual([...new Set(s.calls.map(c => c.cmd))].sort(), [...FILE_COMMANDS].sort(), 'every command is used, and no other');
});

test('files: a full disk is the error the record knows as "no space"; any other refusal is a failure, and never says a path', async () => {
  const full = desktopFiles(shell('full').invoke);
  await assert.rejects(full.write('backup/latest.dcbak', Uint8Array.of(1)), (e: unknown) => isQuotaFull(e));
  for (const refusal of ['io', 'path', 'C:\\CANARY\\files\\backup']) {
    const files = desktopFiles(shell(refusal).invoke);
    for (const call of [
      () => files.write('backup/latest.dcbak', Uint8Array.of(1)), () => files.read('backup/latest.dcbak'), () => files.rename('a', 'b'),
      () => files.list('safety'), () => files.remove('backup/latest.dcbak'),
    ]) {
      await assert.rejects(call(), (e: unknown) => e instanceof Error && !isQuotaFull(e) && !e.message.includes('CANARY'));
    }
  }
});

test('files: an answer of another shape is never taken for a file or for an empty folder', async () => {
  for (const answer of [undefined, 7, {}, ['CANARY']]) {
    await assert.rejects(desktopFiles((async () => answer) as Invoke).read('backup/latest.dcbak'), String(answer));
  }
  for (const answer of [undefined, null, 'CANARY', [7]]) {
    await assert.rejects(desktopFiles((async () => answer) as Invoke).list('safety'), String(answer));
  }
});

test('clipboard: the words and how long they may stay go to the shell, which always clears them', async () => {
  const calls: unknown[] = [];
  const clip = desktopClipboard((async (cmd: string, args?: Record<string, unknown>) => { calls.push([cmd, args]); return true; }) as Invoke);
  assert.equal(clip.clears, 'always');
  assert.equal(await clip.copy('CANARY-TEST', { sensitive: false, clearAfterMs: 60_000 }), true);
  assert.deepEqual(calls, [['clipboard_copy', { text: 'CANARY-TEST', clearAfterMs: 60_000 }]]);
});

test('clipboard: anything but a yes is "not copied"', async () => {
  for (const answer of [false, null, undefined, 'true', 1]) {
    assert.equal(await desktopClipboard((async () => answer) as Invoke).copy('CANARY-TEST', { sensitive: true, clearAfterMs: 1 }), false);
  }
  assert.equal(await desktopClipboard((async () => { throw 'gone'; }) as Invoke).copy('CANARY-TEST', { sensitive: true, clearAfterMs: 1 }), false);
});

test('the shell has the commands, and its names for the refusals are the ones the page reads', () => {
  const main = readFileSync(join(ROOT, 'desktop/src-tauri/src/main.rs'), 'utf8');
  for (const name of [...FILE_COMMANDS, ...CLIPBOARD_COMMANDS]) assert.match(main, new RegExp(`fn ${name}\\(`));
  const files = readFileSync(join(ROOT, 'desktop/src-tauri/src/files.rs'), 'utf8');
  assert.deepEqual([...files.matchAll(/Fail::\w+ => "(\w+)"/g)].map(m => m[1]), ['path', 'full', 'io']);
});

test('the PC\'s port keeps its files on the disk, asks for the storage to be kept, and says whether Windows Hello is set up', async () => {
  const s = shell();
  const enrollable: string[] = [];
  const page = globalThis as { window?: unknown; document?: unknown };
  const before = { window: page.window, document: page.document };
  const window = Object.assign(new EventTarget(), {
    __TAURI_INTERNALS__: { invoke: (cmd: string, args?: Record<string, unknown>) => (cmd === 'vault_status' ? Promise.resolve({ modes: [], flavours: {}, enrollable }) : cmd === 'lock_ready' ? Promise.resolve(null) : s.invoke(cmd, args)) },
  });
  Object.assign(page, { window, document: new EventTarget() });
  let asked = 0;
  const storage = Object.getOwnPropertyDescriptor(navigator, 'storage');
  Object.defineProperty(navigator, 'storage', { configurable: true, value: { persist: async () => { asked += 1; return true; } } });
  try {
    const port = desktopPort();
    assert.equal(port.onWindows, true);
    await port.files.write('backup/latest.dcbak', Uint8Array.of(1, 2));
    assert.deepEqual([...s.kept.keys()], ['backup/latest.dcbak'], 'on the disk, not in the page\'s storage');
    assert.equal(port.clipboard?.clears, 'always');
    assert.equal(await port.persist?.(), true);
    assert.equal(asked, 1);
    assert.equal((await port.info?.())?.screenLock, false);
    enrollable.push('phone-lock');
    assert.equal((await port.info?.())?.screenLock, true);
  } finally {
    Object.assign(page, before);
    if (storage) Object.defineProperty(navigator, 'storage', storage);
    else delete (navigator as { storage?: unknown }).storage;
  }
});
