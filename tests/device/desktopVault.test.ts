// The PC's VaultPlugin (Task 7.2): the Tauri vault commands behind the same door as the phone's plugin. The shared
// contract suite runs against the phone's stand-in and the PC's, and the names the page calls are the ones the shell
// declares, handles and allows.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { desktopVault, VAULT_COMMANDS } from '../../src/device/desktop/vault.ts';
import { fakePlugin } from '../vault/fakePlugin.ts';
import { b64, pluginContract } from '../vault/pluginContract.ts';
import { fakeDesktopBackend } from './fakeDesktopBackend.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');

pluginContract('the phone\'s stand-in', () => {
  const f = fakePlugin();
  return { plugin: f.plugin, restart: f.restart, cancelNext: f.cancelNext };
});

pluginContract('the PC', () => {
  const backend = fakeDesktopBackend();
  const plugin = desktopVault(backend.invoke);
  return { plugin, restart: () => { backend.restart(); return desktopVault(backend.invoke); }, cancelNext: backend.cancelNext };
});

test('each call goes to its command with the arguments the Rust side reads', async () => {
  const backend = fakeDesktopBackend();
  const vault = desktopVault(backend.invoke);
  await vault.status();
  await vault.enrol('phone-lock', b64(1));
  await vault.enrol('phone-lock', 'Q0FOQVJZ', undefined, 'data');
  await vault.unwrap('phone-lock');
  await vault.verifyCode('123456');
  await vault.remove('phone-lock');
  assert.deepEqual(backend.calls, [
    { cmd: 'vault_status', args: undefined },
    { cmd: 'vault_enrol', args: { mode: 'phone-lock', secret: b64(1) } },
    { cmd: 'vault_enrol', args: { mode: 'phone-lock', secret: 'Q0FOQVJZ', flavour: 'data' } },
    { cmd: 'vault_unwrap', args: { mode: 'phone-lock' } },
    { cmd: 'vault_verify_code', args: { code: '123456' } },
    { cmd: 'vault_remove', args: { mode: 'phone-lock' } },
  ]);
});

test('status says what can be enrolled: phone-lock where Windows Hello is set up, nothing where it isn\'t', async () => {
  assert.deepEqual((await desktopVault(fakeDesktopBackend().invoke).status()).enrollable, ['phone-lock']);
  const none = desktopVault(fakeDesktopBackend({ supported: false }).invoke);
  assert.deepEqual((await none.status()).enrollable, []);
  await assert.rejects(none.enrol('phone-lock', b64(1)), /not-supported/);
});

test('the PC makes no own-code or fingerprint copy (only Windows Hello, as phone-lock)', async () => {
  const vault = desktopVault(fakeDesktopBackend().invoke);
  await assert.rejects(vault.enrol('own-code', b64(1), '123456'), /mode-not-offered/);
  await assert.rejects(vault.enrol('fingerprint', b64(1)), /mode-not-offered/);
  assert.equal((await vault.unwrap('fingerprint')).kind, 'Missing');
});

test('an answer the Rust side never sends is refused, never passed on', async () => {
  const lying = desktopVault(async <T>(cmd: string): Promise<T> =>
    (cmd === 'vault_status' ? { modes: ['own-code', 'nonsense'], flavours: {}, enrollable: [] } : { kind: 'Key', masterKey: 42 }) as T);
  await assert.rejects(lying.status(), /status/);
  await assert.rejects(lying.unwrap('phone-lock'), /answer/);
  const odd = desktopVault(async <T>(): Promise<T> => ({ kind: 'Unlocked' }) as T);
  await assert.rejects(odd.unwrap('phone-lock'), /answer/);
  await assert.rejects(odd.verifyCode('123456'), /answer/);
});

test('every vault command the page calls is declared, handled and allowed by the shell (the full list: desktopDrive.test.ts)', () => {
  assert.deepEqual([...VAULT_COMMANDS], ['vault_status', 'vault_enrol', 'vault_unwrap', 'vault_verify_code', 'vault_remove']);
  const declared = [...(/const COMMANDS: &\[&str\] = &\[([^\]]*)\]/.exec(read('desktop/src-tauri/build.rs'))?.[1] ?? '').matchAll(/"([^"]+)"/g)].map(m => m[1]);
  const handled = (/generate_handler!\[([^\]]*)\]/.exec(read('desktop/src-tauri/src/main.rs'))?.[1] ?? '').split(',').map(s => s.trim()).filter(Boolean);
  const cap = JSON.parse(read('desktop/src-tauri/capabilities/main.json')) as { permissions: string[] };
  for (const c of VAULT_COMMANDS) {
    assert.ok(declared.includes(c), c);
    assert.ok(handled.includes(c), c);
    assert.ok(cap.permissions.includes(`allow-${c.replaceAll('_', '-')}`), c);
  }
});
