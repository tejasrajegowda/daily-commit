// The promises every device copy store keeps, the phone's and the PC's alike, as one suite run against each
// (Task 7.2): one copy per mode; a new copy is kept only once it opened back; a restart drops a copy not opened back
// yet; a mode set up again keeps its old copy until then; a copy holds the master key or a data payload and opens to
// match; removing a mode that isn't there does nothing. Only the phone-lock mode is used here, the one both offer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { NativeOpen, VaultPlugin } from '../../src/vault/plugin.ts';

export interface ContractHarness {
  readonly plugin: VaultPlugin;
  /** the app's process started again: a plugin with only what the device saved */
  restart(): VaultPlugin;
  /** the next prompt is backed out of */
  cancelNext(): void;
}

/** base64url of n bytes of one value, as the vault hands a key across. */
export const b64 = (byte: number, n = 32) => Buffer.from(new Uint8Array(n).fill(byte)).toString('base64url');

const opened = (o: NativeOpen): string => (o.kind === 'Key' ? `Key ${o.masterKey}` : o.kind === 'Data' ? `Data ${o.payload}` : o.kind);

export function pluginContract(name: string, make: () => ContractHarness): void {
  test(`${name}: no copy yet, nothing opens`, async () => {
    const h = make();
    assert.deepEqual((await h.plugin.status()).modes, []);
    assert.equal((await h.plugin.unwrap('phone-lock')).kind, 'Missing');
  });

  test(`${name}: a master copy opens back to its key, and again after a restart`, async () => {
    const h = make();
    await h.plugin.enrol('phone-lock', b64(7));
    assert.equal(opened(await h.plugin.unwrap('phone-lock')), `Key ${b64(7)}`);
    const st = await h.plugin.status();
    assert.deepEqual(st.modes, ['phone-lock']);
    assert.equal(st.flavours?.['phone-lock'] ?? 'master', 'master');
    assert.equal(opened(await h.restart().unwrap('phone-lock')), `Key ${b64(7)}`);
  });

  test(`${name}: a data copy opens back to its payload`, async () => {
    const h = make();
    const payload = Buffer.from('CANARY-TEST payload').toString('base64url');
    await h.plugin.enrol('phone-lock', payload, undefined, 'data');
    assert.equal(opened(await h.plugin.unwrap('phone-lock')), `Data ${payload}`);
    assert.equal((await h.plugin.status()).flavours?.['phone-lock'], 'data');
  });

  test(`${name}: a copy not opened back is gone after a restart`, async () => {
    const h = make();
    await h.plugin.enrol('phone-lock', b64(5));
    const after = h.restart();
    assert.deepEqual((await after.status()).modes, []);
    assert.equal((await after.unwrap('phone-lock')).kind, 'Missing');
  });

  test(`${name}: a prompt backed out of answers Cancelled; a first set-up keeps nothing, a second keeps the old copy`, async () => {
    const h = make();
    h.cancelNext();
    await h.plugin.enrol('phone-lock', b64(3));
    assert.equal((await h.plugin.unwrap('phone-lock')).kind, 'Cancelled');
    assert.deepEqual((await h.plugin.status()).modes, []);

    await h.plugin.enrol('phone-lock', b64(3));
    await h.plugin.unwrap('phone-lock');
    h.cancelNext();
    await h.plugin.enrol('phone-lock', b64(4));
    assert.equal((await h.plugin.unwrap('phone-lock')).kind, 'Cancelled');
    assert.equal(opened(await h.plugin.unwrap('phone-lock')), `Key ${b64(3)}`);
  });

  test(`${name}: set up again, the old copy stays until the new one opens back`, async () => {
    const h = make();
    await h.plugin.enrol('phone-lock', b64(1));
    await h.plugin.unwrap('phone-lock');
    await h.plugin.enrol('phone-lock', b64(2));
    assert.equal(opened(await h.restart().unwrap('phone-lock')), `Key ${b64(1)}`);
    const again = make();
    await again.plugin.enrol('phone-lock', b64(1));
    await again.plugin.unwrap('phone-lock');
    await again.plugin.enrol('phone-lock', b64(2));
    assert.equal(opened(await again.plugin.unwrap('phone-lock')), `Key ${b64(2)}`);
    assert.equal(opened(await again.restart().unwrap('phone-lock')), `Key ${b64(2)}`);
  });

  test(`${name}: remove deletes the copy; removing a mode that isn't there does nothing`, async () => {
    const h = make();
    await h.plugin.remove('own-code');
    await h.plugin.enrol('phone-lock', b64(9));
    await h.plugin.unwrap('phone-lock');
    await h.plugin.remove('own-code');
    assert.deepEqual((await h.plugin.status()).modes, ['phone-lock']);
    await h.plugin.remove('phone-lock');
    assert.deepEqual((await h.plugin.status()).modes, []);
    assert.equal((await h.plugin.unwrap('phone-lock')).kind, 'Missing');
  });

  test(`${name}: with no own code, a code check finds no copy`, async () => {
    const h = make();
    assert.equal((await h.plugin.verifyCode('123456')).kind, 'Missing');
  });
}
