import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DevicePort } from '../../src/app/context.ts';
import { browserPort } from '../../src/device/browser.ts';
import { devicePort, driveTransport, networkWatch, platformOf } from '../../src/device/index.ts';

const phoneShaped = (): DevicePort => ({
  ...browserPort(),
  deviceModes: true,
  pickFile: async () => ({ kind: 'Cancelled' }),
  sleep: async () => {},
  onBack: () => () => {},
  leaveApp: () => {},
});

test('only a page inside the Android app gets the phone\'s port', async () => {
  assert.equal(platformOf({}), 'web');
  assert.equal(platformOf({ Capacitor: {} }), 'web');
  assert.equal(platformOf({ Capacitor: { getPlatform: () => 'web' } }), 'web');
  assert.equal(platformOf({ Capacitor: { getPlatform: () => 'android' } }), 'android');
  assert.equal((await devicePort()).deviceModes, false);      // Node has no bridge: the browser's port, and Capacitor never loads
  let loads = 0;
  const load = async () => { loads += 1; return phoneShaped(); };
  assert.equal((await devicePort({ Capacitor: { getPlatform: () => 'web' } }, load)).deviceModes, false);
  assert.equal(loads, 0);                                     // a browser never loads the phone port
  const phone = await devicePort({ Capacitor: { getPlatform: () => 'android' } }, load);
  assert.equal(loads, 1);                                     // a stub that always returns the browser port never loads it
  assert.equal(phone.deviceModes, true);
  assert.equal(typeof phone.pickFile, 'function');
  assert.equal(typeof phone.sleep, 'function');
  assert.equal(typeof phone.onBack, 'function');
  assert.equal(typeof phone.leaveApp, 'function');
});

test('a page inside the Windows app (Tauri\'s bridge on the page) gets the PC\'s port, loaded only there', async () => {
  const tauri = { __TAURI_INTERNALS__: {} };
  assert.equal(platformOf(tauri), 'windows');
  assert.equal(platformOf({ ...tauri, Capacitor: { getPlatform: () => 'android' } }), 'android');
  let phones = 0;
  let pcs = 0;
  const loadPhone = async () => { phones += 1; return phoneShaped(); };
  const loadPc = async () => { pcs += 1; return { ...browserPort(), deviceModes: true }; };
  assert.equal((await devicePort({}, loadPhone, loadPc)).deviceModes, false);
  assert.deepEqual([phones, pcs], [0, 0]);                    // a browser loads neither
  assert.equal((await devicePort(tauri, loadPhone, loadPc)).deviceModes, true);
  assert.deepEqual([phones, pcs], [0, 1]);
  // the PC's Drive is its own network part (Task 7.3), never the phone's; no network watch on the PC (no phone network callback)
  const pcDrive = { pc: true } as unknown as Awaited<ReturnType<typeof driveTransport>> & object;
  const seen: unknown[] = [];
  const opts = { account: null };
  assert.equal(await driveTransport(tauri, opts, async () => { throw new Error('loaded'); }, async o => { seen.push(o); return pcDrive; }), pcDrive);
  assert.deepEqual(seen, [opts]);
  assert.equal(await driveTransport({}, {}, async () => { throw new Error('loaded'); }, async () => { throw new Error('loaded'); }), undefined);
  assert.equal(await networkWatch(tauri, async () => { throw new Error('loaded'); }), undefined);
});
