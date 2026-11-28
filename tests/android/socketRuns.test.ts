import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { consentFlow, flowProblems, keptAccount, pageFlow, type FlowResult } from '../../scripts/android/checks/socketRuns.ts';

/** A DriveSync behind Capacitor's bridge, held in memory, recording every call; the page's own fetch is refused. */
function fakePage(over: { authorize?: string; fetchAnswers?: boolean; failOn?: string } = {}) {
  const files = new Map<string, { name: string; bytes: string }>();
  const calls: string[] = [];
  let n = 0;
  const nativePromise = async (plugin: string, method: string, o: Record<string, unknown>) => {
    calls.push(`${plugin}.${method}`);
    if (plugin !== 'DriveSync') throw Object.assign(new Error('no'), { code: 'UNIMPLEMENTED' });
    if (method === over.failOn) throw Object.assign(new Error('Drive: offline'), { code: 'offline' });
    switch (method) {
      case 'dry': return {};
      case 'authorize': return over.authorize === undefined ? { kind: 'ready', account: 'someone@example.com' } : { kind: over.authorize };
      case 'generateIds': return { ids: Array.from({ length: o.count as number }, () => `id${++n}`) };
      case 'create': {
        if (files.has(o.id as string)) return { result: 'exists' };
        files.set(o.id as string, { name: o.name as string, bytes: o.bytes as string });
        return { result: 'created' };
      }
      case 'update': { const f = files.get(o.id as string); if (!f) throw Object.assign(new Error('x'), { code: 'missing' }); f.bytes = o.bytes as string; return {}; }
      case 'read': { const f = files.get(o.id as string); if (!f) throw Object.assign(new Error('x'), { code: 'missing' }); return { bytes: f.bytes }; }
      case 'list': return { files: [...files].map(([id, f]) => ({ id, name: f.name, size: 1 })) };
      case 'remove': files.delete(o.id as string); return {};
      case 'forget': return {};
      default: throw new Error(method);
    }
  };
  const fetch = async () => {
    if (over.fetchAnswers) return { status: 200 };
    throw new TypeError('Failed to fetch');
  };
  return { files, calls, context: { Capacitor: { nativePromise }, fetch, btoa, atob } };
}

const runFlow = async (mode: 'off' | 'dry' | 'live', page = fakePage()) =>
  (await runInNewContext(pageFlow(mode, '20261128T120000'), page.context)) as FlowResult;

test('off: only the page\'s own fetch, which must fail; DriveSync is not touched', async () => {
  const page = fakePage();
  const r = await runFlow('off', page);
  assert.match(r.fetch, /^failed TypeError/);
  assert.deepEqual(page.calls, []);
  assert.deepEqual(flowProblems('off', r), []);
  assert.match(flowProblems('off', await runFlow('off', fakePage({ fetchAnswers: true }))).join(), /fetch/);
});

test('dry and live: every DriveSync call once over, and every file it made is gone at the end', async () => {
  for (const mode of ['dry', 'live'] as const) {
    const page = fakePage();
    const r = await runFlow(mode, page);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.authorize, 'ready');
    assert.equal(page.files.size, 0);
    assert.deepEqual([...new Set(page.calls)].sort(), ['DriveSync.authorize', 'DriveSync.create', 'DriveSync.dry', 'DriveSync.forget',
      'DriveSync.generateIds', 'DriveSync.list', 'DriveSync.read', 'DriveSync.remove', 'DriveSync.update']);
    assert.equal(page.calls[0], 'DriveSync.dry');
    assert.deepEqual(flowProblems(mode, r), []);
    // the account Google gave never leaves the page
    assert.doesNotMatch(JSON.stringify(r), /@/);
  }
});

test('a kept account is named in authorize, as the app\'s adapter does; without one none is named', async () => {
  const named: unknown[] = [];
  for (const account of ['someone@example.com', undefined]) {
    const page = fakePage();
    const inner = page.context.Capacitor.nativePromise;
    page.context.Capacitor.nativePromise = async (p: string, m: string, o: Record<string, unknown>) => { if (m === 'authorize') named.push(o.account); return inner(p, m, o); };
    const r = (await runInNewContext(pageFlow('live', '20261128T120000', account), page.context)) as FlowResult;
    assert.equal(r.ok, true);
  }
  assert.deepEqual(named, ['someone@example.com', undefined]);
});

test('the consent step asks with the screen allowed and hands the account back to the script only', async () => {
  const asked: unknown[] = [];
  const page = fakePage();
  const inner = page.context.Capacitor.nativePromise;
  page.context.Capacitor.nativePromise = async (p: string, m: string, o: Record<string, unknown>) => { asked.push([m, o.interactive]); return inner(p, m, o); };
  const plain = (v: unknown) => JSON.parse(JSON.stringify(v)) as unknown;   // out of the sandbox's realm
  const r = plain(await runInNewContext(consentFlow(), page.context));
  assert.deepEqual(asked, [['dry', undefined], ['authorize', true]]);
  assert.deepEqual(r, { kind: 'ready', account: 'someone@example.com' });
  assert.deepEqual(plain(await runInNewContext(consentFlow(), fakePage({ authorize: 'auth' }).context)), { kind: 'auth', account: null });
});

test('a kept account is read only from exactly { account: string } with nothing odd in it', () => {
  assert.equal(keptAccount('{"account":"someone@example.com"}\n'), 'someone@example.com');
  for (const bad of [undefined, '', 'not json', '{}', '{"account":""}', '{"account":1}', '{"account":"a b"}', '{"account":"a\\"b"}',
    '{"account":"x","more":1}', '[]', 'null']) assert.equal(keptAccount(bad), undefined, String(bad));
});

test('the dry switch is turned on for the dry run and off for the live run', async () => {
  const seen: unknown[] = [];
  for (const mode of ['dry', 'live'] as const) {
    const page = fakePage();
    const inner = page.context.Capacitor.nativePromise;
    page.context.Capacitor.nativePromise = async (p: string, m: string, o: Record<string, unknown>) => { if (m === 'dry') seen.push(o.on); return inner(p, m, o); };
    await runFlow(mode, page);
  }
  assert.deepEqual(seen, [true, false]);
});

test('a refused authorize, a failed call or an answering fetch is a problem; the files made are still removed', async () => {
  const refusedPage = fakePage({ authorize: 'auth' });
  const auth = await runFlow('live', refusedPage);
  assert.equal(auth.authorize, 'auth');
  assert.deepEqual(refusedPage.calls, ['DriveSync.dry', 'DriveSync.authorize']);   // nothing is tried without a token
  assert.match(flowProblems('live', auth).join(), /authorize answered auth/);
  const page = fakePage({ failOn: 'update' });
  const failed = await runFlow('dry', page);
  assert.equal(failed.ok, false);
  assert.match(failed.problem, /offline/);
  assert.equal(page.files.size, 0);
  assert.match(flowProblems('dry', failed).join(), /offline/);
  assert.match(flowProblems('dry', await runFlow('dry', fakePage({ fetchAnswers: true }))).join(), /fetch/);
});
