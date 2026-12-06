import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { readFileSync } from 'node:fs';
import {
  CONSENT_COMMAND, CONSENT_OWNER_MS, consentStep, consentMarkOf, consentOutcome, proxyFlowProblems, type ConsentIo, type ConsentEnd, socketsArgs, PROXY_CLEAR, proxySetCommand, consentPoll, consentStart, consentWatch, earlyLeaves, flowProblems, googleOnTop, HAND_OFF_LIMIT_S, keptAccount, googleAccountsOf, accountForRun, ACCOUNTS_READ, pageFlow, topActivity, type FlowResult,
} from '../../scripts/android/checks/socketRuns.ts';

/**
 * The page's other ways out (review R4), as a page with every wall up answers them, or (open) as one without:
 * a frame's peer-connection constructors, a service worker and a worker from the app's own script, a WebSocket.
 */
function pageWays(open = false) {
  class Peer {
    createDataChannel() { return {}; }
    async createOffer() { return {}; }
    async setLocalDescription() {}
    close() {}
  }
  const peers = open ? { RTCPeerConnection: Peer, webkitRTCPeerConnection: Peer, RTCDataChannel: Peer } : {};
  // a window with a document whose elements make frames the way a browser's do: each frame a window of its own
  const windowWith = (): Record<string, unknown> => {
    const win: Record<string, unknown> = { length: 0, ...peers };
    const addFrame = (el: Record<string, unknown>) => {
      const child = windowWith();
      el.contentWindow = child;
      win[String(win.length)] = child;
      win.length = (win.length as number) + 1;
    };
    const element = (tag: string): Record<string, unknown> => {
      const el: Record<string, unknown> = { tag, contentWindow: null, remove() {} };
      if (tag === 'div') {
        Object.defineProperty(el, 'innerHTML', { set(html: string) { if (/<iframe/.test(html)) addFrame({}); } });
        el.attachShadow = () => ({ appendChild: (f: Record<string, unknown>) => { f.contentWindow = windowWith(); return f; } });
      }
      return el;
    };
    const body = {
      lastElementChild: null as unknown,
      appendChild: (el: Record<string, unknown>) => { if (el.tag === 'iframe') addFrame(el); body.lastElementChild = el; return el; },
      insertAdjacentHTML: (_at: string, html: string) => { if (/<iframe/.test(html)) addFrame({}); body.lastElementChild = { remove() {} }; },
    };
    win.document = { scripts: [{ src: '' }, { src: 'https://localhost/assets/index-a1.js' }], createElement: element, body };
    return win;
  };
  const g = windowWith();
  const refusal = (name: string) => Object.assign(new Error('refused'), { name });
  const navigator = { serviceWorker: { register: async () => { if (open) return {}; throw refusal('SecurityError'); } } };
  function Worker(this: unknown) { if (!open) throw refusal('SecurityError'); return { terminate() {} }; }
  function WebSocket(this: Record<string, unknown>) {
    const ws = this;
    setTimeout(() => { if (open) (ws.onopen as () => void)?.(); else (ws.onerror as () => void)?.(); }, 1);
    ws.close = () => {};
  }
  return Object.assign(g, { navigator, Worker, WebSocket, setTimeout });
}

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
  return { files, calls, context: Object.assign(pageWays(), { Capacitor: { nativePromise }, fetch, btoa, atob }) };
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
  const context: Record<string, unknown> = { Capacitor: { nativePromise, addListener }, performance: { now: () => clock.now } };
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

// R4: run a and b also try the page's other ways out; every one must be closed, and the counters see any packet.
test('the page\'s other ways out are tried in every run; with the walls up each is closed and passes', async () => {
  const r = await runFlow('off');
  assert.deepEqual(plainOf(r.ways), { top: 'undefined/undefined/undefined', frame: 'undefined/undefined/undefined', frameIndexed: 'undefined',
    frameNested: 'undefined', frameHtml: 'undefined', frameAdjacent: 'undefined', frameSrc: 'undefined', frameShadow: 'undefined', frameSrcdoc: 'undefined',
    frameLater: 'undefined', peer: 'absent', serviceWorker: 'refused SecurityError', worker: 'refused SecurityError', socket: 'failed' });
  assert.deepEqual(flowProblems('off', r), []);
});

test('a frame with the constructors, a peer connection made, a service worker or worker started, a WebSocket opened: each is a problem', async () => {
  const page = fakePage();
  const r = (await runInNewContext(pageFlow('off', '20261128T120000'), Object.assign(page.context, pageWays(true)))) as FlowResult;
  assert.equal(r.ways.frame, 'function/function/function');
  assert.equal(r.ways.peer, 'made');
  const problems = flowProblems('off', r).join('\n');
  for (const way of ['top', 'frame', 'frameIndexed', 'frameLater', 'frameHtml', 'frameAdjacent', 'frameSrc', 'frameNested', 'frameShadow', 'frameSrcdoc',
    'peer', 'serviceWorker', 'worker', 'socket']) assert.match(problems, new RegExp(`\\b${way}\\b`), way);
  // and a result without the ways at all is not a pass
  assert.match(flowProblems('off', { ...r, ways: {} }).join('\n'), /top/);
});

test('consentWatch: a page that restarts after the app left during the hand-off fails; the leave is not lost with the page', () => {
  const w = consentWatch('t1', 0);
  assert.deepEqual(w.next({ target: 't1', marker: { ...ASKING, leftAfter: [12] }, googleOnTop: false }, 1_000), { action: 'wait' });
  const next = w.next({ target: 't2', marker: null, googleOnTop: false }, 2_000);
  assert.equal(next.action, 'fail');
  assert.match((next as { why: string }).why, /left .*12 s/);
  // a leave at the hand-off limit is the design, and a restart then is still a restart
  const later = consentWatch('t1', 0);
  later.next({ target: 't1', marker: { ...ASKING, leftAfter: [HAND_OFF_LIMIT_S] }, googleOnTop: false }, 1_000);
  assert.equal(later.next({ target: 't2', marker: null, googleOnTop: false }, 2_000).action, 'restart');
});

test('consentStart times leaves on the page\'s monotonic clock, not the wall clock', () => {
  assert.match(consentStart(), /performance\.now\(\)/);
  assert.doesNotMatch(consentStart(), /Date\.now\(\)/);
});

test('topActivity: the top resumed component, for the log when Google\'s screen is announced', () => {
  assert.equal(topActivity('  topResumedActivity=ActivityRecord{1a2b u0 com.google.android.gms/.auth.api.identity.ui.AuthorizationActivity t12}'),
    'com.google.android.gms/.auth.api.identity.ui.AuthorizationActivity');
  assert.equal(topActivity('nothing'), undefined);
  // the record's closing brace right after the name is not part of it
  assert.equal(topActivity('  topResumedActivity=ActivityRecord{2c3d u0 com.google.android.gms/.auth.api.credentials.authorization.ui.AuthorizationActivity}'),
    'com.google.android.gms/.auth.api.credentials.authorization.ui.AuthorizationActivity');
});

test('consentOutcome: consent given is a success whether or not Google names the account; anything else fails (6.1 fix)', () => {
  const kept = consentOutcome('ready', 'someone@example.com');
  assert.equal(kept.code, 0);
  assert.equal(kept.keep, 'someone@example.com');
  assert.doesNotMatch(kept.line, /someone/, 'the account is never printed');
  const unnamed = consentOutcome('ready', null);
  assert.equal(unnamed.code, 0, 'ready with no account to keep: consent was given');
  assert.equal(unnamed.keep, undefined);
  assert.match(unnamed.line, /later runs name the emulator's one Google account/);
  assert.doesNotMatch(unnamed.line, /lets Google pick/, 'with no account named, Play services forgets the choice at the next pm clear (6 Dec 2026)');
  const odd = consentOutcome('ready', 'a b');
  assert.equal(odd.code, 0, 'an account the file cannot hold is not kept, and consent still counts');
  assert.equal(odd.keep, undefined);
  for (const kind of ['auth', 'offline', 'refused', 'nothing']) {
    const r = consentOutcome(kind, null);
    assert.equal(r.code, 1, kind);
    assert.equal(r.keep, undefined, kind);
    assert.match(r.line, new RegExp(`answered ${kind}`), kind);
  }
});

test('socketsArgs: the three runs, the consent step, or one proxy run (6.1); anything else is a usage error', () => {
  assert.deepEqual(socketsArgs([]), { kind: 'runs' });
  assert.deepEqual(socketsArgs(['--consent']), { kind: 'consent', ownerWaitMs: CONSENT_OWNER_MS });
  for (const mode of ['plain', 'inspect', 'password'] as const) assert.deepEqual(socketsArgs(['--proxy', mode]), { kind: 'proxy', mode });
  for (const bad of [['--proxy'], ['--proxy', 'socks'], ['--consent', '--proxy', 'plain'], ['x']]) assert.equal(socketsArgs(bad), undefined, bad.join(' '));
});

test('socketsArgs: --owner-wait S shortens the wait for the owner (whole seconds, 1 to 300), for a run that only proves the step reaches Google\'s screen', () => {
  assert.equal(CONSENT_OWNER_MS, 300_000);
  assert.deepEqual(socketsArgs(['--consent', '--owner-wait', '20']), { kind: 'consent', ownerWaitMs: 20_000 });
  assert.deepEqual(socketsArgs(['--consent', '--owner-wait', '300']), { kind: 'consent', ownerWaitMs: 300_000 });
  for (const bad of [['--consent', '--owner-wait'], ['--consent', '--owner-wait', '0'], ['--consent', '--owner-wait', '301'], ['--consent', '--owner-wait', '2.5'],
    ['--consent', '--owner-wait', 'x'], ['--owner-wait', '20'], ['--consent', '--owner-wait', '20', '--owner-wait', '20']]) assert.equal(socketsArgs(bad), undefined, bad.join(' '));
});

test('consentWatch: the owner\'s wait is its own limit, and running out of it is a timeout (the owner\'s step still to do), not a failure', () => {
  const w = consentWatch('T1', 0, 2, 20_000);
  w.next({ target: 'T1', marker: ASKING, googleOnTop: true }, 10_000);
  assert.equal(w.next({ target: 'T1', marker: ASKING, googleOnTop: true }, 29_000).action, 'wait');
  const out = w.next({ target: 'T1', marker: ASKING, googleOnTop: true }, 31_000);
  assert.equal(out.action, 'timeout');
  assert.match((out as { why: string }).why, /20 s/);
  // the default stays five minutes
  const d = consentWatch('T1', 0);
  d.next({ target: 'T1', marker: ASKING, googleOnTop: true }, 0);
  assert.equal(d.next({ target: 'T1', marker: ASKING, googleOnTop: true }, 301_000).action, 'timeout');
});

test('the owner\'s command is the one consent step, for the tests build', () => {
  assert.equal(CONSENT_COMMAND, 'DC_TESTS_BUILD=1 node scripts/android/checks/run.ts sockets --consent');
});

/** A consent step's emulator, as the step sees it: what it was asked, in order. */
function consentIo(o: { installed?: boolean; install?: { ok: boolean; why: string }; end?: ConsentEnd; boots?: boolean; stops?: boolean } = {}) {
  const calls: string[] = [];
  const lines: string[] = [];
  const kept: string[] = [];
  let installed = o.installed ?? false;
  const io: ConsentIo = {
    boot: async () => { calls.push('boot (window shown)'); return o.boots ?? true; },
    prepare: () => { calls.push('prepare'); },
    installed: () => { calls.push('installed?'); return installed; },
    install: () => { calls.push('install'); const r = o.install ?? { ok: true, why: '' }; if (r.ok) installed = true; return r; },
    settle: () => { calls.push('settle'); },
    follow: async ownerMs => { calls.push(`follow ${ownerMs}`); return o.end ?? { action: 'timeout', why: 'no answer on Google\'s screen within 20 s' }; },
    keep: account => { kept.push(account); },
    stopApp: () => { calls.push('stop app'); },
    stop: async () => { calls.push('stop emulator'); return o.stops ?? true; },
    say: line => { lines.push(line); },
  };
  return { io, calls, lines, kept };
}

test('consentStep: an emulator without the tests app gets the current tests build installed, then the step goes on to Google\'s screen (6 Dec 2026 fix)', async () => {
  const e = consentIo({ installed: false });
  const code = await consentStep({ ownerWaitMs: 20_000 }, e.io);
  assert.deepEqual(e.calls, ['boot (window shown)', 'prepare', 'installed?', 'install', 'installed?', 'settle', 'follow 20000', 'stop app', 'stop emulator']);
  assert.match(e.lines.join('\n'), /installing the current tests build/);
  // a wait that runs out is the owner's step still to do: exit 3, with the command to run again; never a 1
  assert.equal(code, 3);
  assert.match(e.lines.join('\n'), /consent: waiting for the owner ran out: no answer on Google's screen within 20 s/);
  assert.ok(e.lines.some(l => l.includes(CONSENT_COMMAND)), 'the owner is told the command');
  assert.doesNotMatch(e.lines.join('\n'), /run the socket checks once first/);
});

test('consentStep: an app already there is not installed again; consent given keeps the account and exits 0', async () => {
  const e = consentIo({ installed: true, end: { action: 'done', kind: 'ready', account: 'someone@example.com', leftAfter: [] } });
  assert.equal(await consentStep({ ownerWaitMs: CONSENT_OWNER_MS }, e.io), 0);
  assert.ok(!e.calls.includes('install'));
  assert.deepEqual(e.kept, ['someone@example.com']);
  assert.doesNotMatch(e.lines.join('\n'), /someone/, 'the account is never printed');
});

test('consentStep: an install that fails, a boot that fails or a stop that fails ends with 1 and says why; the emulator is always stopped once booted', async () => {
  const bad = consentIo({ installed: false, install: { ok: false, why: 'This APK\'s version code is 1, not 2.' } });
  assert.equal(await consentStep({ ownerWaitMs: 20_000 }, bad.io), 1);
  assert.ok(!bad.calls.some(c => c.startsWith('follow')), 'Google is never asked without the app');
  assert.equal(bad.calls.at(-1), 'stop emulator');
  assert.match(bad.lines.join('\n'), /consent: FAIL .*could not be installed.*version code/);
  const noBoot = consentIo({ boots: false });
  assert.equal(await consentStep({ ownerWaitMs: 20_000 }, noBoot.io), 1);
  assert.ok(!noBoot.calls.includes('stop emulator'));
  const noStop = consentIo({ installed: true, end: { action: 'done', kind: 'ready', account: null, leftAfter: [] }, stops: false });
  assert.equal(await consentStep({ ownerWaitMs: 20_000 }, noStop.io), 1);
  const refused = consentIo({ installed: true, end: { action: 'fail', why: 'Google\'s screen did not come up within 60 s' } });
  assert.equal(await consentStep({ ownerWaitMs: 20_000 }, refused.io), 1);
  assert.match(refused.lines.join('\n'), /did not come up/);
});

test('the emulator global proxy points at the relay through the host alias, and is cleared after', () => {
  assert.equal(proxySetCommand(18780), 'settings put global http_proxy 10.0.2.2:18780');
  assert.throws(() => proxySetCommand(0));
  assert.throws(() => proxySetCommand(70000));
  assert.match(PROXY_CLEAR, /settings put global http_proxy :0/);
});

const flowOf = (over: Partial<FlowResult>): FlowResult => ({ ok: false, fetch: 'failed TypeError', authorize: 'ready', steps: ['dry', 'authorize'], problem: '', ways: {}, ...over });

test('proxyFlowProblems: an inspecting relay must stop the first Drive call as inspected, a password relay as proxy-password', () => {
  assert.deepEqual(proxyFlowProblems('inspect', flowOf({ problem: 'rejected inspected' })), []);
  assert.deepEqual(proxyFlowProblems('password', flowOf({ problem: 'rejected proxy-password' })), []);
  assert.ok(proxyFlowProblems('inspect', flowOf({ problem: 'rejected offline' })).some(p => /inspected/.test(p)), 'offline is not the calm inspected status');
  assert.ok(proxyFlowProblems('password', flowOf({ problem: 'rejected offline' })).some(p => /proxy-password/.test(p)));
  assert.ok(proxyFlowProblems('inspect', flowOf({ ok: true, problem: '', steps: ['dry', 'authorize', 'generateIds'] })).length > 0, 'a call that went through is a fail');
  assert.ok(proxyFlowProblems('inspect', flowOf({ authorize: 'auth', steps: ['dry'] })).some(p => /authorize/.test(p)), 'no token: the owner consent step first');
  assert.ok(proxyFlowProblems('inspect', flowOf({ fetch: 'answered 200', problem: 'rejected inspected' })).some(p => /fetch/.test(p)), 'the page own fetch must still fail');
});

// 6 Dec 2026, token after consent: Google names no account with a drive.appdata-only grant, and a reset of the tests
// app (pm clear, as the sync check's first run does) makes Play services forget which account the app chose. A silent
// authorize naming no account then answers auth although Google still holds the grant; naming the emulator's one
// Google account gets the token (proven on the emulator). So the live runs name it.
const DUMPSYS_ACCOUNT = [
  'User UserInfo{0:Owner:c13} isRunning:true',
  '  Accounts: 2',
  '    Account {name=canary-owner@example.test, type=com.google}',
  '    Account {name=CANARY-other, type=com.example.other}',
  '',
  '  AccountId, Action_type, timestamp, UID, TableName, Key',
  '    Account {name=canary-owner@example.test, type=com.google}',
  'User UserInfo{10:Tests:410} isRunning:false',
  '  Accounts: 1',
  '    Account {name=canary-tests@example.test, type=com.google}',
].join('\n');

test('googleAccountsOf: the Google accounts of one Android user from dumpsys account, each once; other users and types are left out', () => {
  assert.equal(ACCOUNTS_READ, 'dumpsys account');
  assert.deepEqual(googleAccountsOf(DUMPSYS_ACCOUNT), ['canary-owner@example.test']);
  assert.deepEqual(googleAccountsOf(DUMPSYS_ACCOUNT, 10), ['canary-tests@example.test']);
  assert.deepEqual(googleAccountsOf(DUMPSYS_ACCOUNT.replace(/\n {4}Account \{name=canary-owner@example\.test, type=com\.google\}/g, '')), []);
  assert.deepEqual(googleAccountsOf(''), []);
  const two = DUMPSYS_ACCOUNT.replace('  Accounts: 2', '  Accounts: 3\n    Account {name=canary-second@example.test, type=com.google}');
  assert.deepEqual(googleAccountsOf(two), ['canary-second@example.test', 'canary-owner@example.test']);
  assert.deepEqual(googleAccountsOf(DUMPSYS_ACCOUNT.replaceAll('canary-owner@example.test', 'a b')), [], 'a name the page cannot be handed safely is not taken');
  assert.deepEqual(googleAccountsOf(DUMPSYS_ACCOUNT.replaceAll('\n', '\r\n')), ['canary-owner@example.test'], 'adb on Windows may hand back CRLF lines');
});

test('accountForRun: the kept account first, else the emulator\'s one Google account on user 0, else none; the account is never in the line', () => {
  const kept = accountForRun('{"account":"canary-kept@example.test"}', ['canary-owner@example.test']);
  assert.equal(kept.account, 'canary-kept@example.test');
  assert.match(kept.line, /kept by the consent step/);
  const device = accountForRun(undefined, ['canary-owner@example.test']);
  assert.equal(device.account, 'canary-owner@example.test');
  assert.match(device.line, /the emulator's one Google account/);
  for (const accounts of [[], ['canary-a@example.test', 'canary-b@example.test']]) {
    const none = accountForRun('not json', accounts);
    assert.equal(none.account, undefined, String(accounts.length));
    assert.match(none.line, new RegExp(`${accounts.length} Google account`), String(accounts.length));
  }
  for (const r of [kept, device]) assert.doesNotMatch(r.line, /canary|@/i, 'never printed');
});
