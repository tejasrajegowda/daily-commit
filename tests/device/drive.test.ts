import { test } from 'node:test';
import assert from 'node:assert/strict';
import { APPDATA_SCOPE, DriveFailed, capacitorDrive, capacitorNetwork, type DriveError, type DriveSyncPlugin } from '../../src/device/drive.ts';
import { toBase64url } from '../../src/vault/encoding.ts';
import { driveTransport } from '../../src/device/index.ts';

// The DriveSync plugin as the bridge carries it (Task 4.2's shapes), stood in by a plain object.
// A failed call rejects with the kind as its code, as Capacitor does with call.reject(message, code).
const rejectWith = (code: string) => Promise.reject(Object.assign(new Error(`Drive: ${code}`), { code }));
const KINDS: readonly DriveError[] = ['offline', 'auth', 'quota', 'missing', 'server', 'refused', 'inspected', 'proxy-password'];

interface Calls { readonly log: [string, unknown][] }
function fakePlugin(over: Partial<DriveSyncPlugin> = {}): DriveSyncPlugin & Calls {
  const log: [string, unknown][] = [];
  const rec = <T>(name: string, o: unknown, v: T) => { log.push([name, o]); return Promise.resolve(v); };
  return {
    log,
    authorize: o => rec('authorize', o, { kind: 'ready' as const, account: 'tester@example.com' }),
    list: () => rec('list', undefined, { files: [{ id: 'f1', name: 'dc1.a.m.1', size: 4096 }] }),
    generateIds: o => rec('generateIds', o, { ids: Array.from({ length: o.count }, (_, i) => `id${i}`) }),
    create: o => rec('create', o, { result: 'created' as const }),
    update: o => rec('update', o, undefined),
    read: o => rec('read', o, { bytes: toBase64url(new Uint8Array([1, 2, 3])) }),
    remove: o => rec('remove', o, undefined),
    forget: () => rec('forget', undefined, undefined),
    watchNetwork: o => rec('watchNetwork', o, undefined),
    addListener: () => Promise.resolve({ remove: async () => {} }),
    ...over,
  };
}

test('authorize asks for exactly the app folder scope, passes the account Google gave back, and answers ready', async () => {
  const p = fakePlugin();
  const seen: string[] = [];
  const drive = capacitorDrive(p, { onAccount: a => seen.push(a) });
  assert.equal(await drive.authorize(false), 'ready');
  assert.deepEqual(p.log[0], ['authorize', { interactive: false, scopes: [APPDATA_SCOPE] }]);
  assert.equal(APPDATA_SCOPE, 'https://www.googleapis.com/auth/drive.appdata');
  assert.equal(await drive.authorize(true), 'ready');
  assert.deepEqual(p.log[1], ['authorize', { interactive: true, scopes: [APPDATA_SCOPE], account: 'tester@example.com' }]);
  assert.deepEqual(seen, ['tester@example.com', 'tester@example.com']);
});

test('a remembered account is passed from the first authorize', async () => {
  const p = fakePlugin();
  await capacitorDrive(p, { account: 'tester@example.com' }).authorize(false);
  assert.deepEqual(p.log[0], ['authorize', { interactive: false, scopes: [APPDATA_SCOPE], account: 'tester@example.com' }]);
});

test('authorize answers a kind instead of throwing: a resolved kind, a rejected kind, or anything else as refused', async () => {
  for (const kind of ['auth', 'offline', 'refused'] as const) {
    assert.equal(await capacitorDrive(fakePlugin({ authorize: () => Promise.resolve({ kind }) })).authorize(true), kind);
  }
  for (const kind of KINDS) assert.equal(await capacitorDrive(fakePlugin({ authorize: () => rejectWith(kind) })).authorize(false), kind);
  for (const odd of [
    () => rejectWith('exists'),
    () => rejectWith('nonsense'),
    () => Promise.reject(new Error('no code')),
    () => Promise.resolve({ kind: 'ready', account: 7 } as never),
    () => Promise.resolve({ kind: 'weird' } as never),
    () => Promise.resolve(undefined as never),
  ]) assert.equal(await capacitorDrive(fakePlugin({ authorize: odd })).authorize(false), 'refused');
});

test('a ready answer without an account keeps the account already held', async () => {
  const p = fakePlugin({ authorize: o => { p.log.push(['authorize', o]); return Promise.resolve({ kind: 'ready', account: null }); } });
  const drive = capacitorDrive(p, { account: 'tester@example.com' });
  await drive.authorize(false);
  await drive.authorize(false);
  assert.deepEqual(p.log[1], ['authorize', { interactive: false, scopes: [APPDATA_SCOPE], account: 'tester@example.com' }]);
});

test('bytes cross the bridge as base64url both ways', async () => {
  const p = fakePlugin();
  const drive = capacitorDrive(p);
  const bytes = new Uint8Array([0, 250, 251, 252, 253, 254, 255]);
  assert.equal(await drive.create('id0', 'dc1.a.s.1', bytes), 'created');
  assert.deepEqual(p.log.at(-1), ['create', { id: 'id0', name: 'dc1.a.s.1', bytes: toBase64url(bytes) }]);
  await drive.update('id0', bytes);
  assert.deepEqual(p.log.at(-1), ['update', { id: 'id0', bytes: toBase64url(bytes) }]);
  assert.deepEqual(await drive.read('id0'), new Uint8Array([1, 2, 3]));
  assert.deepEqual(p.log.at(-1), ['read', { id: 'id0' }]);
});

test('create answers exists when Drive already has the id (a retried create)', async () => {
  assert.equal(await capacitorDrive(fakePlugin({ create: () => Promise.resolve({ result: 'exists' }) })).create('id0', 'n', new Uint8Array(1)), 'exists');
});

test('list, generateIds, remove and forget pass straight through', async () => {
  const p = fakePlugin();
  const drive = capacitorDrive(p);
  assert.deepEqual(await drive.list(), [{ id: 'f1', name: 'dc1.a.m.1', size: 4096 }]);
  assert.deepEqual(await drive.generateIds(3), ['id0', 'id1', 'id2']);
  assert.deepEqual(p.log.at(-1), ['generateIds', { count: 3 }]);
  await drive.remove('f1');
  assert.deepEqual(p.log.at(-1), ['remove', { id: 'f1' }]);
  await drive.forget();
  assert.deepEqual(p.log.at(-1), ['forget', undefined]);
});

test('forget also drops the account held, so the next authorize names none', async () => {
  const p = fakePlugin();
  const drive = capacitorDrive(p, { account: 'tester@example.com' });
  await drive.forget();
  await drive.authorize(false);
  assert.deepEqual(p.log.at(-1), ['authorize', { interactive: false, scopes: [APPDATA_SCOPE] }]);
});

test('every plugin failure becomes DriveFailed with its kind; a code outside the six is refused', async () => {
  const calls: [string, (d: ReturnType<typeof capacitorDrive>) => Promise<unknown>][] = [
    ['list', d => d.list()],
    ['generateIds', d => d.generateIds(2)],
    ['create', d => d.create('id0', 'n', new Uint8Array(1))],
    ['update', d => d.update('id0', new Uint8Array(1))],
    ['read', d => d.read('id0')],
    ['remove', d => d.remove('id0')],
    ['forget', d => d.forget()],
  ];
  for (const [name, run] of calls) {
    for (const code of [...KINDS, 'exists', 'something-else', undefined]) {
      if (name === 'read' && code === 'missing') continue;                // read answers undefined for that (below)
      const drive = capacitorDrive(fakePlugin({ [name]: () => (code === undefined ? Promise.reject(new Error('x')) : rejectWith(code)) }));
      await assert.rejects(run(drive), (e: unknown) => {
        assert.ok(e instanceof DriveFailed, `${name} ${code}`);
        assert.equal(e.kind, KINDS.includes(code as DriveError) ? code : 'refused', `${name} ${code}`);
        return true;
      });
    }
  }
});

test('read answers undefined for a file Drive no longer has', async () => {
  assert.equal(await capacitorDrive(fakePlugin({ read: () => rejectWith('missing') })).read('gone'), undefined);
});

test('an answer of the wrong shape is refused, never passed on', async () => {
  const bad: Partial<DriveSyncPlugin>[] = [
    { list: () => Promise.resolve({ files: [{ id: 'f1', name: 'n' }] } as never) },
    { list: () => Promise.resolve({ files: [{ id: 1, name: 'n', size: 1 }] } as never) },
    { list: () => Promise.resolve({ files: [{ id: 'f1', name: 'n', size: -1 }] }) },
    { list: () => Promise.resolve({ files: [{ id: 'f1', name: 'n', size: 1.5 }] }) },
    { list: () => Promise.resolve({} as never) },
    { generateIds: () => Promise.resolve({ ids: ['only-one'] }) },
    { generateIds: () => Promise.resolve({ ids: ['a', 7] } as never) },
    { create: () => Promise.resolve({ result: 'maybe' } as never) },
    { read: () => Promise.resolve({ bytes: 7 } as never) },
    { read: () => Promise.resolve({ bytes: 'not base64url!' }) },
  ];
  for (const over of bad) {
    const drive = capacitorDrive(fakePlugin(over));
    const run = over.list ? drive.list() : over.generateIds ? drive.generateIds(2) : over.create ? drive.create('i', 'n', new Uint8Array(1)) : drive.read('i');
    await assert.rejects(run, (e: unknown) => e instanceof DriveFailed && e.kind === 'refused', Object.keys(over)[0]);
  }
});

test('generateIds takes a count from 1 to 1000 and asks the plugin nothing otherwise', async () => {
  for (const count of [0, -1, 1001, 1.5, Number.NaN]) {
    const p = fakePlugin();
    await assert.rejects(capacitorDrive(p).generateIds(count), (e: unknown) => e instanceof DriveFailed && e.kind === 'refused', String(count));
    assert.equal(p.log.length, 0);
  }
});

test('only the Android app gets a Drive transport; a browser gets none and never loads Capacitor', async () => {
  let loads = 0;
  const load = async () => { loads += 1; return capacitorDrive(fakePlugin()); };
  assert.equal(await driveTransport({}, undefined, load), undefined);
  assert.equal(await driveTransport({ Capacitor: { getPlatform: () => 'web' } }, undefined, load), undefined);
  assert.equal(loads, 0);
  assert.ok(await driveTransport({ Capacitor: { getPlatform: () => 'android' } }, undefined, load));
  assert.equal(loads, 1);
  assert.equal(await driveTransport(), undefined);            // Node has no bridge
});

// D-52a: the phone's network changes, heard through the same plugin while asked.
function fakeNetworkPlugin() {
  const calls: string[] = [];
  let listener: ((e: { readonly network?: unknown }) => void) | undefined;
  return {
    calls,
    say: (e: { readonly network?: unknown }) => listener?.(e),
    plugin: {
      watchNetwork: async (o: { on: boolean }) => { calls.push(`watch ${o.on}`); },
      addListener: async (_event: 'network', cb: (e: { readonly network?: unknown }) => void) => {
        calls.push('listen');
        listener = cb;
        return { remove: async () => { calls.push('unlisten'); listener = undefined; } };
      },
    },
  };
}

test('the network watch listens first, then asks; only a well-formed key is passed on; stopping ends both', async () => {
  const f = fakeNetworkPlugin();
  const heard: string[] = [];
  const stop = capacitorNetwork(f.plugin).watch(k => heard.push(k));
  await new Promise(res => setTimeout(res, 0));
  assert.deepEqual(f.calls, ['listen', 'watch true']);
  f.say({ network: '0123456789abcdef0123456789abcdef' });
  for (const odd of [{}, { network: 7 }, { network: 'home-wifi' }, { network: '0123456789ABCDEF0123456789ABCDEF' }]) f.say(odd);
  assert.deepEqual(heard, ['0123456789abcdef0123456789abcdef']);
  stop();
  stop();
  await new Promise(res => setTimeout(res, 0));
  assert.deepEqual(f.calls, ['listen', 'watch true', 'watch false', 'unlisten']);
  f.say({ network: 'fedcba9876543210fedcba9876543210' });
  assert.equal(heard.length, 1, 'nothing heard after the stop');
});

test('a watch stopped before the plugin answered never starts', async () => {
  const f = fakeNetworkPlugin();
  const stop = capacitorNetwork(f.plugin).watch(() => {});
  stop();
  await new Promise(res => setTimeout(res, 0));
  assert.ok(!f.calls.includes('watch true'), f.calls.join(' '));
});
