import { test } from 'node:test';
import assert from 'node:assert/strict';
import { androidPortWith, type AppBridge, type Bridges, type NotificationSpec, type NotifyBridge, type NowSpec, type ShellBridge, type VaultBridge } from '../../src/device/androidPort.ts';
import { isQuotaFull } from '../../src/record/core.ts';

const tick = () => new Promise<void>(done => setImmediate(done));

/** Plugins that record every call and answer as Tasks 3b and 4b's do. Invented data only. */
function fakeBridges(o: { readonly allowed?: boolean; readonly exact?: string } = {}) {
  const calls: string[] = [];
  const listeners = new Map<string, () => void>();
  const files = new Map<string, string>();
  let painted: (() => void) | undefined;
  const handle = (event: string, cb: () => void) => {
    listeners.set(event, cb);
    return Promise.resolve({ remove: async () => { listeners.delete(event); } });
  };
  const vault: VaultBridge = {
    status: async () => { calls.push('status'); return { modes: ['own-code'], flavours: { 'own-code': 'data' }, codeKey: 'tee' }; },
    enrol: async o => { calls.push(`enrol ${JSON.stringify(o)}`); },
    unwrap: async o => { calls.push(`unwrap ${o.mode}`); return { kind: 'Cancelled' }; },
    verifyCode: async o => { calls.push(`verifyCode ${o.code}`); return { kind: 'WrongCode', triesLeft: 4 }; },
    remove: async o => { calls.push(`remove ${o.mode}`); },
  };
  const shell: ShellBridge = {
    addListener: (event, cb) => handle(event, cb),
    drawn: async () => { calls.push('drawn'); },
    writeFile: async o => {
      if (o.path === 'tmp/full') throw Object.assign(new Error('The phone is full.'), { code: 'full' });
      files.set(o.path, o.data);
    },
    readFile: async o => ({ data: files.get(o.path) ?? null }),
    renameFile: async o => {
      const data = files.get(o.from);
      if (data === undefined) throw Object.assign(new Error('no such file'), { code: 'io' });
      files.delete(o.from);
      files.set(o.to, data);
    },
    listFiles: async o => ({ names: [...files.keys()].filter(p => p.startsWith(`${o.dir}/`)).map(p => p.slice(o.dir.length + 1)).sort() }),
    removeFile: async o => { files.delete(o.path); },
    saveFile: async o => { calls.push(`saveFile ${o.name} ${o.data}`); return { saved: true }; },
    pickFile: async () => ({ kind: 'Picked', data: 'AQID' }),
    notificationsAllowed: async () => ({ allowed: o.allowed ?? true }),
    askNotifications: async () => ({ allowed: true }),
    sleep: async o => { calls.push(`sleep ${o.ms}`); },
    timing: async o => { calls.push(`timing ${o.label} ${o.ms}`); },
    info: async () => ({ manufacturer: 'Google', sdk: 33, screenLock: true }),
    copyText: async c => { calls.push(`copyText ${JSON.stringify(c)}`); return { copied: c.text !== 'refused' }; },
  };
  const app: AppBridge = {
    addListener: (event, cb) => handle(event, cb),
    minimizeApp: async () => { calls.push('minimize'); },
  };
  const notifyCalls: string[] = [];
  const scheduled: (NotificationSpec | NowSpec)[] = [];
  const notify: NotifyBridge = {
    getPending: async () => { notifyCalls.push('getPending'); return { notifications: [{ id: 1 }, { id: 2 }] }; },
    cancel: async c => { notifyCalls.push(`cancel ${c.notifications.map(n => n.id).join()}`); },
    checkExactNotificationSetting: async () => { notifyCalls.push('checkExact'); return { exact_alarm: o.exact ?? 'granted' }; },
    schedule: async s => { notifyCalls.push('schedule'); scheduled.push(...s.notifications); return {}; },
    getDeliveredNotifications: async () => ({ notifications: [] }),
    addListener: async () => ({ remove: async () => {} }),
  };
  const bridges: Bridges = { vault, shell, app, notify, afterPaint: then => { painted = then; }, persist: async () => true };
  return { bridges, calls, listeners, files, paint: () => painted?.(), notifyCalls, scheduled };
}

test('the vault\'s calls cross the bridge as one object each; the master key and a data payload stay text', async () => {
  const f = fakeBridges();
  const port = androidPortWith(f.bridges);
  await port.plugin.enrol('own-code', 'AAAA', '123456');
  await port.plugin.enrol('phone-lock', 'BBBB');
  await port.plugin.enrol('own-code', 'CCCC', '123456', 'data');
  // codeKey stays on the native side's report; what each copy holds comes across
  assert.deepEqual(await port.plugin.status(), { modes: ['own-code'], flavours: { 'own-code': 'data' } });
  assert.deepEqual(await port.plugin.unwrap('fingerprint'), { kind: 'Cancelled' });
  assert.deepEqual(await port.plugin.verifyCode('000000'), { kind: 'WrongCode', triesLeft: 4 });
  await port.plugin.remove('fingerprint');
  assert.deepEqual(f.calls, ['enrol {"mode":"own-code","secret":"AAAA","code":"123456"}', 'enrol {"mode":"phone-lock","secret":"BBBB"}',
    'enrol {"mode":"own-code","secret":"CCCC","code":"123456","flavour":"data"}',
    'status', 'unwrap fingerprint', 'verifyCode 000000', 'remove fingerprint']);
});

test('the private files go as base64url and come back as bytes; a full phone is the error the record knows', async () => {
  const f = fakeBridges();
  const { files } = androidPortWith(f.bridges);
  await files.write('tmp/a.dcbak', new Uint8Array([1, 2, 3]));
  assert.equal(f.files.get('tmp/a.dcbak'), 'AQID');
  await files.rename('tmp/a.dcbak', 'backup/latest.dcbak');
  assert.deepEqual([...(await files.read('backup/latest.dcbak')) ?? []], [1, 2, 3]);
  assert.equal(await files.read('backup/none.dcbak'), undefined);
  assert.deepEqual(await files.list('backup'), ['latest.dcbak']);
  await assert.rejects(files.write('tmp/full', new Uint8Array([1])), e => isQuotaFull(e));
  await assert.rejects(files.rename('tmp/none', 'tmp/other'), e => !isQuotaFull(e));
});

test('the cover stays up until resume has finished and a frame has been drawn', async () => {
  const f = fakeBridges();
  const port = androidPortWith(f.bridges);
  let release: () => void = () => {};
  const pending = new Promise<void>(done => { release = done; });
  port.onResume(() => pending);
  await tick();
  f.listeners.get('resume')?.();
  f.paint();
  await tick();
  assert.equal(f.calls.includes('drawn'), false);             // the resume work is still going: the cover stays
  release();
  await pending;
  await tick();
  assert.equal(f.calls.includes('drawn'), false);             // the work has finished, and no frame has been drawn yet
  f.paint();
  await tick();
  assert.equal(f.calls.includes('drawn'), true);
});

test('a resume that fails still lifts the cover, only after that failure and a frame', async () => {
  const f = fakeBridges();
  const port = androidPortWith(f.bridges);
  let reject: (e: unknown) => void = () => {};
  const pending = new Promise<void>((_done, no) => { reject = no; });
  port.onResume(() => pending);
  await tick();
  f.listeners.get('resume')?.();
  f.paint();
  await tick();
  assert.equal(f.calls.includes('drawn'), false);
  reject(new Error('CANARY-TEST resume failed'));
  await pending.catch(() => {});
  await tick();
  assert.equal(f.calls.includes('drawn'), false);
  f.paint();
  await tick();
  assert.equal(f.calls.includes('drawn'), true);
});

test('leave and resume come from the Shell; after resume the cover goes only once a frame has been drawn (C9)', async () => {
  const f = fakeBridges();
  const port = androidPortWith(f.bridges);
  let left = 0;
  let back = 0;
  const stopLeave = port.onLeave(() => { left++; });
  port.onResume(() => { back++; });
  await tick();
  f.listeners.get('leave')?.();
  f.listeners.get('resume')?.();
  assert.equal(left, 1);
  assert.equal(back, 1);
  assert.ok(!f.calls.includes('drawn'));                     // nothing drawn yet: the cover stays
  f.paint();
  await tick();
  assert.ok(f.calls.includes('drawn'));
  stopLeave();
  await tick();
  assert.equal(f.listeners.has('leave'), false);
});

test('save as and the picker hand over bytes, never a path', async () => {
  const f = fakeBridges();
  const port = androidPortWith(f.bridges);
  assert.equal(await port.saveFile?.('backup-2026-01-05.dcbak', new Uint8Array([1, 2, 3])), true);
  assert.ok(f.calls.includes('saveFile backup-2026-01-05.dcbak AQID'));
  const picked = await port.pickFile?.();
  assert.equal(picked?.kind, 'Picked');
  if (picked?.kind === 'Picked') assert.deepEqual([...picked.bytes], [1, 2, 3]);
});

test('the uptime sleep is held to what the Shell takes; timing is whole numbers only', async () => {
  const f = fakeBridges();
  const port = androidPortWith(f.bridges);
  await port.sleep?.(-5);
  await port.sleep?.(70_000);
  await port.sleep?.(12.6);
  port.timing?.('unlock', 1840.4);
  await tick();
  assert.deepEqual(f.calls, ['sleep 0', 'sleep 60000', 'sleep 13', 'timing unlock 1840']);
});

test('Back comes from @capacitor/app, and leaving is Home, never finishing the activity', async () => {
  const f = fakeBridges();
  const port = androidPortWith(f.bridges);
  let pressed = 0;
  port.onBack?.(() => { pressed++; });
  await tick();
  f.listeners.get('backButton')?.();
  port.leaveApp?.();
  await tick();
  assert.equal(pressed, 1);
  assert.deepEqual(f.calls, ['minimize']);
});

test('the phone holds device copies, and says what it is', async () => {
  const port = androidPortWith(fakeBridges().bridges);
  assert.equal(port.deviceModes, true);
  assert.equal(await port.persist?.(), true);
  assert.deepEqual(await port.info?.(), { manufacturer: 'Google', sdk: 33, screenLock: true });
});

test('handing over cancels what was there, then schedules each alarm silent, titled Daily Commit, on the app\'s channel', async () => {
  const f = fakeBridges();
  const port = androidPortWith(f.bridges);
  assert.equal(await port.reminders?.replace([{ id: 29460120, atMs: Date.parse('2026-01-05T10:00:00Z'), body: 'Walk' }]), 'scheduled');
  assert.deepEqual(f.notifyCalls, ['getPending', 'cancel 1,2', 'checkExact', 'schedule']);
  assert.deepEqual(f.scheduled, [{
    id: 29460120, title: 'Daily Commit', body: 'Walk', channelId: 'default', autoCancel: true, isExactNotification: true,
    schedule: { at: new Date('2026-01-05T10:00:00Z'), allowWhileIdle: true },
  }]);
});

test('F-C1: notifications not allowed: nothing is scheduled, so the plugin never asks Android\'s question itself', async () => {
  const f = fakeBridges({ allowed: false });
  const port = androidPortWith(f.bridges);
  assert.equal(await port.reminders?.replace([{ id: 1, atMs: 1, body: '' }]), 'not-allowed');
  assert.ok(!f.notifyCalls.includes('schedule'));
  assert.ok(f.notifyCalls.includes('cancel 1,2'));                         // what was handed before still goes
});

test('F-C2: exact alarms not allowed: inexact ones, and the settings screen is never asked for', async () => {
  const f = fakeBridges({ exact: 'denied' });
  await androidPortWith(f.bridges).reminders?.replace([{ id: 1, atMs: 1, body: 'Walk' }]);
  assert.equal((f.scheduled[0] as NotificationSpec | undefined)?.isExactNotification, false);
});

test('D-52a: one notification shown at once, titled Daily Commit on the app\'s channel; never Android\'s question', async () => {
  const f = fakeBridges();
  assert.equal(await androidPortWith(f.bridges).reminders?.showNow?.(1, 'CANARY-TEST notice'), 'shown');
  assert.deepEqual(f.notifyCalls, ['schedule']);
  assert.deepEqual(f.scheduled, [{ id: 1, title: 'Daily Commit', body: 'CANARY-TEST notice', channelId: 'default', autoCancel: true }]);
  const off = fakeBridges({ allowed: false });
  assert.equal(await androidPortWith(off.bridges).reminders?.showNow?.(1, 'CANARY-TEST notice'), 'not-allowed');
  assert.deepEqual(off.notifyCalls, []);
});

test('an empty schedule only cancels', async () => {
  const f = fakeBridges();
  assert.equal(await androidPortWith(f.bridges).reminders?.replace([]), 'scheduled');
  assert.deepEqual(f.notifyCalls, ['getPending', 'cancel 1,2']);
});

test("Back Pocket's copy crosses as one call that also hands the phone the clear; the phone clears even with the app left", async () => {
  const f = fakeBridges();
  const { clipboard } = androidPortWith(f.bridges);
  assert.ok(clipboard);
  assert.equal(clipboard.clears, 'always');
  assert.equal(await clipboard.copy('CANARY-TEST', { sensitive: true, clearAfterMs: 60_000 }), true);
  assert.equal(await clipboard.copy('refused', { sensitive: false, clearAfterMs: 60_000 }), false);
  assert.deepEqual(f.calls, [
    'copyText {"text":"CANARY-TEST","sensitive":true,"clearAfterMs":60000}',
    'copyText {"text":"refused","sensitive":false,"clearAfterMs":60000}',
  ]);
});

test('in a browser the copy is cleared after its time only if the page is still in front; a refused write copies nothing', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { pageClipboard } = await import('../../src/device/browser.ts');
  const writes: string[] = [];
  let front = true;
  let refuse = false;
  const board = pageClipboard({ clipboard: { writeText: async (s: string) => { if (refuse) throw new Error('denied'); writes.push(s); } } }, () => front);
  assert.ok(board);
  assert.equal(board.clears, 'in-front');
  assert.equal(await board.copy('CANARY-TEST one', { sensitive: false, clearAfterMs: 60_000 }), true);
  assert.equal(await board.copy('CANARY-TEST two', { sensitive: true, clearAfterMs: 60_000 }), true);
  t.mock.timers.tick(60_000);
  await tick();
  assert.deepEqual(writes, ['CANARY-TEST one', 'CANARY-TEST two', ''], 'one clear, after the last copy');
  front = false;
  await board.copy('CANARY-TEST three', { sensitive: false, clearAfterMs: 60_000 });
  t.mock.timers.tick(60_000);
  await tick();
  assert.deepEqual(writes.slice(3), ['CANARY-TEST three'], 'a page in the background can\'t clear it, so it doesn\'t try');
  refuse = true;
  assert.equal(await board.copy('CANARY-TEST four', { sensitive: false, clearAfterMs: 60_000 }), false);
  assert.equal(pageClipboard({}), undefined, 'no clipboard, no copy button');
});
