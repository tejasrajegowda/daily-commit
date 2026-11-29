import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { readFileSync } from 'node:fs';
import {
  consentMarkOf, consentPoll, consentStart, consentWatch, earlyLeaves, flowProblems, googleOnTop, HAND_OFF_LIMIT_S, keptAccount, pageFlow, type FlowResult,
} from '../../scripts/android/checks/socketRuns.ts';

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

// ---- the consent step across the hand-off: started once, then read over fresh devtools connections ----

/** A page whose authorize waits until the test answers it, as it does while Google's screen is up. */
function handOffPage() {
  const calls: unknown[] = [];
  const listeners: { plugin: string; event: string; cb: (d: unknown) => void }[] = [];
  let answer: (v: unknown) => void = () => {};
  let fail: (e: unknown) => void = () => {};
  const nativePromise = (plugin: string, method: string, o: Record<string, unknown>) => {
    calls.push([plugin, method, o.interactive ?? o.on]);
    if (method === 'dry') return Promise.resolve({});
    return new Promise((resolve, reject) => { answer = resolve; fail = reject; });
  };
  const addListener = (plugin: string, event: string, cb: (d: unknown) => void) => { listeners.push({ plugin, event, cb }); return {}; };
  const clock = { now: 1_000_000 };
  const context: Record<string, unknown> = { Capacitor: { nativePromise, addListener }, Date: { now: () => clock.now } };
  const emit = (plugin: string, event: string) => { for (const l of listeners) if (l.plugin === plugin && l.event === event) l.cb({}); };
  return { calls, context, clock, emit, answer: (v: unknown) => answer(v), fail: (e: unknown) => fail(e) };
}
const plainOf = (v: unknown) => JSON.parse(JSON.stringify(v ?? null)) as unknown;
const tick = () => new Promise(r => setTimeout(r, 0));

test('consentStart answers at once while authorize waits on the screen; consentPoll reads where it stands', async () => {
  const page = handOffPage();
  assert.equal(await runInNewContext(consentStart(), page.context), 'started');
  await tick();
  assert.deepEqual(page.calls, [['DriveSync', 'dry', false], ['DriveSync', 'authorize', true]]);
  assert.deepEqual(plainOf(await runInNewContext(consentPoll(), page.context)), { state: 'asking', kind: null, account: null, leftAfter: [] });
  // a second start while one is asking asks nothing more
  assert.equal(await runInNewContext(consentStart(), page.context), 'busy');
  await tick();
  assert.equal(page.calls.length, 2);
  page.answer({ kind: 'ready', account: 'someone@example.com' });
  await tick();
  assert.deepEqual(plainOf(await runInNewContext(consentPoll(), page.context)), { state: 'done', kind: 'ready', account: 'someone@example.com', leftAfter: [] });
});

test('consentPoll: a page without the mark (reloaded or recreated) answers null; a refusal and a leave are recorded', async () => {
  assert.equal(plainOf(await runInNewContext(consentPoll(), handOffPage().context)), null);
  const page = handOffPage();
  await runInNewContext(consentStart(), page.context);
  await tick();
  page.clock.now += 12_500;
  page.emit('Shell', 'leave');
  page.fail(Object.assign(new Error('x'), { code: 'offline' }));
  await tick();
  assert.deepEqual(plainOf(await runInNewContext(consentPoll(), page.context)), { state: 'done', kind: 'rejected offline', account: null, leftAfter: [12] });
  // an account is handed on only with ready
  const other = handOffPage();
  await runInNewContext(consentStart(), other.context);
  await tick();
  other.answer({ kind: 'auth', account: 'someone@example.com' });
  await tick();
  assert.deepEqual(plainOf(await runInNewContext(consentPoll(), other.context)), { state: 'done', kind: 'auth', account: null, leftAfter: [] });
});

test('earlyLeaves: a leave before the app\'s own 5-minute hand-off limit is a lock caused by the hand-off; one at the limit is the design', () => {
  assert.deepEqual(earlyLeaves([]), []);
  assert.deepEqual(earlyLeaves([0, 12, 299]), [0, 12, 299]);
  assert.deepEqual(earlyLeaves([300, 301]), []);
  assert.equal(HAND_OFF_LIMIT_S, 300);
  // the same limit as the app's own LockWatch
  const java = readFileSync('android/app/src/main/java/app/dailycommit/shell/LockWatch.java', 'utf8');
  const limit = /HAND_OFF_LIMIT_MS = (\d+) \* (\d+) \* (\d+)L;/.exec(java);
  assert.ok(limit, 'LockWatch.HAND_OFF_LIMIT_MS is written as a * b * cL');
  assert.equal(Number(limit[1]) * Number(limit[2]) * Number(limit[3]), HAND_OFF_LIMIT_S * 1000);
});

test('googleOnTop: only when Google Play services\' activity is the top resumed one', () => {
  const ours = '  topResumedActivity=ActivityRecord{e6b5ecc u0 app.dailycommit.tests/app.dailycommit.MainActivity} t8}';
  const google = '  topResumedActivity=ActivityRecord{1a2b3c u0 com.google.android.gms/.auth.api.identity.ui.AuthorizationActivity t8}';
  assert.equal(googleOnTop(ours), false);
  assert.equal(googleOnTop(google), true);
  assert.equal(googleOnTop(''), false);
  assert.equal(googleOnTop('  mResumedActivity: ActivityRecord{1 u0 com.google.android.gms/.Other t8}\n'), false);
  assert.equal(googleOnTop('  topResumedActivity=ActivityRecord{1 u0 com.google.android.gmsx/.A t8}'), false);
});

const ASKING = { state: 'asking', kind: null, account: null, leftAfter: [] } as const;

test('consentMarkOf: only the mark\'s exact shape is taken; anything else counts as no mark', () => {
  assert.deepEqual(consentMarkOf(ASKING), ASKING);
  assert.deepEqual(consentMarkOf({ state: 'done', kind: 'ready', account: 'a@example.com', leftAfter: [3, 301] }), { state: 'done', kind: 'ready', account: 'a@example.com', leftAfter: [3, 301] });
  for (const bad of [null, undefined, 'started', {}, { ...ASKING, state: 'other' }, { ...ASKING, kind: 1 }, { ...ASKING, account: {} },
    { ...ASKING, leftAfter: [-1] }, { ...ASKING, leftAfter: [0.5] }, { ...ASKING, leftAfter: ['0'] }, { ...ASKING, leftAfter: 0 }]) assert.equal(consentMarkOf(bad), null, JSON.stringify(bad));
});

test('consentWatch: announces only once the call waits with Google\'s screen on top, then hands back the answer', () => {
  const w = consentWatch('T1', 0);
  assert.deepEqual(w.next({ target: 'T1', marker: ASKING, googleOnTop: false }, 1_000), { action: 'wait' });
  assert.deepEqual(w.next({ target: 'T1', marker: ASKING, googleOnTop: true }, 2_000), { action: 'announce' });
  assert.deepEqual(w.next({ target: 'T1', marker: ASKING, googleOnTop: true }, 3_000), { action: 'wait' });   // once
  assert.deepEqual(w.next({ target: 'T1', marker: { state: 'done', kind: 'ready', account: 'a@example.com', leftAfter: [] }, googleOnTop: false }, 4_000),
    { action: 'done', kind: 'ready', account: 'a@example.com', leftAfter: [] });
});

test('consentWatch: a page that restarts before Google\'s screen is up is started again; after it, or past the restarts allowed, it fails', () => {
  assert.equal(consentWatch('T1', 0).next({ target: 'T2', marker: null, googleOnTop: false }, 1_000).action, 'restart');
  assert.equal(consentWatch('T1', 0).next({ target: 'T1', marker: null, googleOnTop: false }, 1_000).action, 'restart');   // reloaded in place
  assert.equal(consentWatch('T1', 0, 0).next({ target: 'T2', marker: null, googleOnTop: false }, 1_000).action, 'fail');
  const after = consentWatch('T1', 0);
  after.next({ target: 'T1', marker: ASKING, googleOnTop: true }, 1_000);
  const lost = after.next({ target: 'T2', marker: null, googleOnTop: true }, 2_000);
  assert.equal(lost.action, 'fail');
  assert.match((lost as { why: string }).why, /restarted while Google's screen was up/);
});

test('consentWatch: time limits: 60 s for the screen to come, 5 minutes for the owner, 15 s of an unreachable page', () => {
  const slow = consentWatch('T1', 0);
  assert.equal(slow.next({ target: 'T1', marker: ASKING, googleOnTop: false }, 59_000).action, 'wait');
  assert.match((slow.next({ target: 'T1', marker: ASKING, googleOnTop: false }, 61_000) as { why: string }).why, /did not come up/);
  const owner = consentWatch('T1', 0);
  owner.next({ target: 'T1', marker: ASKING, googleOnTop: true }, 10_000);
  assert.equal(owner.next({ target: 'T1', marker: ASKING, googleOnTop: true }, 309_000).action, 'wait');
  assert.match((owner.next({ target: 'T1', marker: ASKING, googleOnTop: true }, 311_000) as { why: string }).why, /5 minutes/);
  // the page briefly out of reach while Google's screen takes over is waited out, but not for ever
  const gone = consentWatch('T1', 0);
  assert.equal(gone.next({ target: undefined, marker: undefined, googleOnTop: true }, 1_000).action, 'wait');
  assert.equal(gone.next({ target: undefined, marker: undefined, googleOnTop: true }, 15_000).action, 'wait');
  assert.match((gone.next({ target: undefined, marker: undefined, googleOnTop: true }, 16_500) as { why: string }).why, /could not be reached/);
  // reaching it again starts the count afresh
  const back = consentWatch('T1', 0);
  back.next({ target: undefined, marker: undefined, googleOnTop: false }, 1_000);
  back.next({ target: 'T1', marker: ASKING, googleOnTop: false }, 10_000);
  assert.equal(back.next({ target: undefined, marker: undefined, googleOnTop: false }, 20_000).action, 'wait');
});
