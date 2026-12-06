import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { readFileSync } from 'node:fs';
import { CONSENT_COMMAND } from '../../scripts/android/checks/socketRuns.ts';
import {
  APPDATA_SCOPE, authorizeScopes, afterResetVerdict, bulkUploadProblem, consentVerdict, syncEndLine, leaks, panelClick, panelRead, panelReadOf, panelTurnOn, pkcs8Probe, pkcs8Verdict, scopeVerdict, syncCheckArgs, SYNC_STEPS,
} from '../../scripts/android/checks/sync.ts';

// Task 6.1: one emulator against the tests Drive. The check drives the tests panel (P10) through devtools and the
// screen; what it keeps and prints is counts, statuses, step names and timings only. These tests cover its pure parts:
// what it reads from the page, what it asks the page to do, the A8 scope verdict, the N3 key-export check (run here on
// Node's WebCrypto, on the emulator in its WebView), and the filter every printed line passes.

/** A page as the tests panel renders it: elements found by their data-a mark. */
function fakePanel(marks: Record<string, { x?: string; disabled?: boolean }>, notes: string[] = []) {
  const clicked: string[] = [];
  const el = (name: string, m: { x?: string; disabled?: boolean }) => ({
    disabled: m.disabled === true,
    getAttribute: (a: string) => (a === 'data-x' ? m.x ?? null : null),
    click: () => { clicked.push(name); },
  });
  const document = {
    querySelector: (sel: string) => {
      const name = /^\[data-a="([a-z-]+)"\]$/.exec(sel)?.[1];
      return name !== undefined && marks[name] !== undefined ? el(name, marks[name]!) : null;
    },
    querySelectorAll: (sel: string) => (sel === '[data-a="sync-note"]' ? notes.map(n => el('sync-note', { x: n })) : []),
  };
  return { context: { document }, clicked };
}

test('panelRead: the status, the notes\' kinds, the last answer, the file count and whether an action runs; nothing else', () => {
  const page = fakePanel({
    'sync-tests': {}, 'sync-status': { x: 'in-step' }, 'sync-said': { x: 'deleted:4' }, 'sync-files': { x: '0' }, 'sync-busy': { x: 'no' },
  }, ['refused']);
  const read = panelReadOf(runInNewContext(panelRead(), page.context));
  assert.deepEqual(read, { present: true, status: 'in-step', notes: ['refused'], said: 'deleted:4', files: '0', busy: false });
  const absent = panelReadOf(runInNewContext(panelRead(), fakePanel({}).context));
  assert.deepEqual(absent, { present: false, status: undefined, notes: [], said: undefined, files: undefined, busy: false });
  assert.equal(panelReadOf('nonsense'), undefined);
  assert.equal(panelReadOf({ present: true, status: 'in-step', notes: [3], busy: false }), undefined);
});

test('panelClick: clicks a mark that is there and enabled; says absent or disabled otherwise; only panel marks', () => {
  const page = fakePanel({ 'sync-count': {}, 'sync-wipe-drive': { disabled: true } });
  assert.equal(runInNewContext(panelClick('sync-count'), page.context), 'clicked');
  assert.equal(runInNewContext(panelClick('sync-wipe-drive'), page.context), 'disabled');
  assert.equal(runInNewContext(panelClick('sync-on'), page.context), 'absent');
  assert.deepEqual(page.clicked, ['sync-count']);
  assert.throws(() => panelClick('a"]; alert(1); ["'));
  assert.throws(() => panelClick('today'));
});

test('panelTurnOn: types the passphrase as React hears it (the native value setter and an input event), then presses Turn sync on', async () => {
  const typed: string[] = [];
  const events: string[] = [];
  const clicked: string[] = [];
  class HTMLInputElement {
    set value(v: string) { typed.push(v); }
    get value() { return typed.at(-1) ?? ''; }
    dispatchEvent(e: { type: string; bubbles: boolean }) { events.push(`${e.type}:${e.bubbles}`); return true; }
  }
  class Event { type: string; bubbles: boolean; constructor(t: string, o: { bubbles: boolean }) { this.type = t; this.bubbles = o.bubbles; } }
  const input = new HTMLInputElement();
  const button = { disabled: false, click: () => { clicked.push('sync-on'); } };
  const document = { querySelector: (s: string) => (s === '[data-a="sync-secret"]' ? input : s === '[data-a="sync-on"]' ? button : null) };
  const r = await runInNewContext(panelTurnOn('CANARY-TEST passphrase'), { document, HTMLInputElement, Event, setTimeout });
  assert.equal(r, 'pressed');
  assert.deepEqual(typed, ['CANARY-TEST passphrase']);
  assert.deepEqual(events, ['input:true']);
  assert.deepEqual(clicked, ['sync-on']);
  // the expression carries the passphrase only as a JSON string literal
  assert.throws(() => panelTurnOn(''));
  assert.match(panelTurnOn('a"b'), /"a\\"b"/);
});

test('authorizeScopes: asks DriveSync without a screen and returns only the kind and the scope names, never the account', async () => {
  const asked: unknown[] = [];
  const Capacitor = {
    nativePromise: async (plugin: string, method: string, o: unknown) => {
      asked.push([plugin, method, o]);
      return { kind: 'ready', account: 'someone@example.com', granted: [APPDATA_SCOPE] };
    },
  };
  const r = await runInNewContext(authorizeScopes(), { Capacitor });
  assert.deepEqual(JSON.parse(JSON.stringify(r)), { kind: 'ready', granted: [APPDATA_SCOPE] });
  assert.deepEqual(JSON.parse(JSON.stringify(asked)), [['DriveSync', 'authorize', { interactive: false, scopes: [APPDATA_SCOPE] }]]);
  assert.doesNotMatch(JSON.stringify(r), /example\.com/);
});

test('authorizeScopes(account): names the account in the silent ask when given, and still answers only the kind and the scope names', async () => {
  const asked: unknown[] = [];
  const Capacitor = {
    nativePromise: async (plugin: string, method: string, o: unknown) => {
      asked.push([plugin, method, o]);
      return { kind: 'ready', account: null, granted: [APPDATA_SCOPE] };
    },
  };
  const r = await runInNewContext(authorizeScopes('canary-owner@example.test'), { Capacitor });
  assert.deepEqual(JSON.parse(JSON.stringify(r)), { kind: 'ready', granted: [APPDATA_SCOPE] });
  assert.deepEqual(JSON.parse(JSON.stringify(asked)), [['DriveSync', 'authorize', { interactive: false, scopes: [APPDATA_SCOPE], account: 'canary-owner@example.test' }]]);
  assert.throws(() => authorizeScopes('a"b'), /account/);
});

test('afterResetVerdict: after the first run\'s pm clear, the named silent ask sets the app\'s account choice again; auth there is the owner\'s step (6 Dec 2026)', () => {
  const ok = afterResetVerdict({ kind: 'ready', granted: [APPDATA_SCOPE] });
  assert.deepEqual(ok.problems, []);
  assert.equal(ok.ownerNeeded, false);
  assert.match(ok.line, /set again after the reset/);
  const none = afterResetVerdict({ kind: 'auth' });
  assert.equal(none.ownerNeeded, true);
  assert.match(none.problems.join('\n'), /after the reset/);
  const odd = afterResetVerdict({ kind: 'offline' });
  assert.equal(odd.ownerNeeded, false);
  assert.match(odd.problems.join('\n'), /authorize answered offline/);
});

test('sync.ts: the first run\'s pm clear is followed by the named silent ask, inside firstRun (6 Dec 2026)', () => {
  const src = readFileSync(new URL('../../scripts/android/checks/sync.ts', import.meta.url), 'utf8');
  const start = src.indexOf('const firstRun = async');
  const body = src.slice(start, src.indexOf('say(`sync check (', start));
  const clear = body.indexOf('pm clear');
  const again = body.indexOf('await accountAgain(');
  assert.ok(start > 0 && clear > 0 && again > clear, 'the named ask comes after the pm clear, inside firstRun');
});

test('scopeVerdict (0.3.0 ask A8): the token holds the app-folder scope and nothing else', () => {
  assert.deepEqual(scopeVerdict({ kind: 'ready', granted: [APPDATA_SCOPE] }).problems, []);
  assert.match(scopeVerdict({ kind: 'ready', granted: [APPDATA_SCOPE] }).line, /1 scope: .*drive\.appdata/);
  assert.ok(scopeVerdict({ kind: 'ready', granted: [APPDATA_SCOPE, 'https://www.googleapis.com/auth/drive.file'] }).problems.length > 0, 'an earlier grant rode along');
  assert.ok(scopeVerdict({ kind: 'ready', granted: [] }).problems.length > 0);
  assert.ok(scopeVerdict({ kind: 'ready' }).problems.length > 0, 'Play services named no scopes');
  assert.ok(scopeVerdict({ kind: 'auth' }).problems.length > 0);
  assert.ok(scopeVerdict(undefined).problems.length > 0);
  // a scope name that isn't one is not printed as it is
  assert.doesNotMatch(scopeVerdict({ kind: 'ready', granted: ['someone@example.com'] }).line, /example/);
});

test('pkcs8Probe (ledger N3): a P-256 PKCS #8 export carries its public half at the fixed tail the app reads, for signing and for boxes', async () => {
  const r = await runInNewContext(pkcs8Probe(), { crypto: globalThis.crypto, Uint8Array });
  assert.deepEqual(pkcs8Verdict(r).problems, []);
  assert.match(pkcs8Verdict(r).line, /ECDSA tail yes, ECDH tail yes/);
  assert.ok(pkcs8Verdict({ ecdsa: false, ecdh: true }).problems.length > 0);
  assert.ok(pkcs8Verdict('threw').problems.length > 0);
});

test('leaks: a line that holds a secret, a canary, an address or a long run of hex is never printed', () => {
  const secrets = ['CANARY-L2 test passphrase', 'CANARY-L2-DIARY-7QX4M'];
  assert.equal(leaks('turn on: in-step after 12 s; 6 file(s) in Drive', secrets), false);
  assert.equal(leaks('typed CANARY-L2 test passphrase', secrets), true);
  assert.equal(leaks('a CANARY-BULK-3 page', secrets), true);
  assert.equal(leaks('account someone@example.com', secrets), true);
  assert.equal(leaks('id 0123456789abcdef0123456789abcdef0123', secrets), true);
});

test('syncCheckArgs: live by default, --dry for the stand-in Drive, a bulk size and the lock wait may be set', () => {
  assert.deepEqual(syncCheckArgs([]), { dry: false, bulk: 300, lockAfterMs: 4000 });
  assert.deepEqual(syncCheckArgs(['--dry']), { dry: true, bulk: 300, lockAfterMs: 4000 });
  assert.deepEqual(syncCheckArgs(['--dry', '--bulk', '300', '--lock-after', '1500']), { dry: true, bulk: 300, lockAfterMs: 1500 });
  for (const bad of [['--bulk'], ['--bulk', '0'], ['--bulk', 'x'], ['--lock-after', '-1'], ['--live']]) assert.equal(syncCheckArgs(bad), undefined, bad.join(' '));
});

test('the steps, in the plan\'s order', () => {
  assert.deepEqual(SYNC_STEPS, [
    'install', 'Google consent', 'first run (seed restored)', 'turn on', 'scopes', 'key export', 'count', 'delete my Drive files', 'lock and unlock: back in step',
    'large first upload: lock during it', 'unlock: resumed', 'tidy the test folder',
  ]);
});

test('pkcs8Probe: the tail in place but a public half that differs from the key\'s own is a no (a stand-in WebCrypto)', async () => {
  const real = globalThis.crypto.subtle;
  const subtle = {
    generateKey: (a: EcKeyGenParams, x: boolean, u: KeyUsage[]) => real.generateKey(a, x, u),
    exportKey: async (format: 'pkcs8' | 'raw', key: CryptoKey) => {
      const bytes = new Uint8Array(await real.exportKey(format, key));
      if (format === 'raw') bytes[64] = bytes[64]! ^ 0xff;    // another point than the one the PKCS #8 carries
      return bytes.buffer;
    },
  };
  const r = await runInNewContext(pkcs8Probe(), { crypto: { subtle }, Uint8Array });
  assert.deepEqual(JSON.parse(JSON.stringify(r)), { ecdsa: false, ecdh: false });
});

test('bulkUploadProblem: the large record must go up as more files than the small one (its pages need a second segment), whatever the status', () => {
  assert.equal(bulkUploadProblem(4, 9), undefined);
  assert.equal(bulkUploadProblem(4, 6), undefined);
  // 150 pages of 20 KiB of hex compress to about 1.75 MB: two segments, one more file than the small record's one
  assert.equal(bulkUploadProblem(4, 5), undefined);
  assert.match(bulkUploadProblem(4, 4) ?? '', /did not reach Drive/, 'the 5 Dec dry run: 4 files for both');
  assert.match(bulkUploadProblem(4, 3) ?? '', /did not reach Drive/);
  assert.match(bulkUploadProblem(4, 'Off') ?? '', /could not be counted/);
});

// 6 Dec 2026: with no consent yet, Turn sync on opened Google's screen on the emulator nobody could see and the check
// waited 330 s, then ended with 1. The live check now asks Google for the grant without a screen first.
test('consentVerdict: a grant is a pass; no grant yet (auth) is the owner\'s step, said at once; anything else is a plain failure', () => {
  assert.deepEqual(consentVerdict({ kind: 'ready', granted: [APPDATA_SCOPE] }), { ownerNeeded: false, problems: [], line: 'consent: Google holds a grant for the tests app' });
  const none = consentVerdict({ kind: 'auth' });
  assert.equal(none.ownerNeeded, true);
  assert.match(none.problems.join('\n'), /no grant for the tests app yet/);
  for (const v of [{ kind: 'offline' }, { kind: 'threw' }, undefined, 'x']) {
    const r = consentVerdict(v);
    assert.equal(r.ownerNeeded, false, JSON.stringify(v));
    assert.ok(r.problems.length > 0, JSON.stringify(v));
  }
  assert.match(consentVerdict({ kind: 'offline' }).problems.join('\n'), /authorize answered offline/);
});

test('syncEndLine: the owner\'s step names the one command to run; a pass and a plain failure stay as they were', () => {
  const owner = syncEndLine({ failed: true, ownerNeeded: true, wall: '1.2' });
  assert.match(owner, /^sync check: FAIL \(owner step needed: consent on the emulator; run: /);
  assert.ok(owner.includes(CONSENT_COMMAND));
  assert.ok(!leaks(owner, []), 'the line passes the print filter');
  assert.equal(syncEndLine({ failed: true, ownerNeeded: false, wall: '8.7' }), 'sync check: FAIL (8.7 min)');
  assert.equal(syncEndLine({ failed: false, ownerNeeded: false, wall: '20.0' }), 'sync check: every step PASS (20.0 min)');
});
