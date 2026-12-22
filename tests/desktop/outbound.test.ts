// The PC app's network check (Task 7.4, Ruling T0-3): the app's whole process tree is watched while it runs, and one
// connection beyond this PC is allowed with sync off: the web engine's own network service asking the PC's DNS server
// over HTTPS. The reports here are the watcher's own shape with invented addresses.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GOOGLE_HOSTS, judge, parseReport, plainAddress, summary, watcherArgs, type Finding, type Report } from '../../scripts/desktop/outbound.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const DNS = '192.0.2.53', DNS6 = '2001:db8::53';
const has = (problems: readonly string[], part: string) => problems.some(p => p.includes(part));

const doh: Finding = { kind: 'tcp4', process: 'msedgewebview2.exe', type: 'network.mojom.NetworkService', remote: DNS, port: 443, state: 'SYN_SENT', firstSeenMs: 5200, samples: 9 };
const APP = 'daily-commit-desktop.exe';
const report = (change: Partial<Report> = {}): Report => ({
  wantedMs: 60_000, watchedMs: 60_010, samples: 2700, longestGapMs: 60, processes: [
    { exe: APP, type: '' }, { exe: 'msedgewebview2.exe', type: '' }, { exe: 'msedgewebview2.exe', type: 'network.mojom.NetworkService' }, { exe: 'msedgewebview2.exe', type: 'renderer' },
  ],
  findings: [], dns: [DNS, DNS6], doh: [DNS, DNS6, '198.51.100.1'], shown: true, endedEarly: false, closedMs: 700, exitCode: 0, ...change,
});

test('a quiet app passes, with or without the web engine\'s one question to the PC\'s own DNS server', () => {
  assert.deepEqual(judge(report()), []);
  assert.deepEqual(judge(report({ findings: [doh, { ...doh, kind: 'tcp6', remote: DNS6 }] })), []);
});

test('that one question is allowed only from the network service, only over HTTPS, only to a server in both lists', () => {
  const broken: readonly [Partial<Finding>, string][] = [
    [{ type: 'renderer' }, 'renderer'], [{ type: '' }, 'msedgewebview2.exe'], [{ process: APP, type: '' }, APP], [{ port: 53 }, ':53'], [{ port: 80 }, ':80'],
    [{ kind: 'udp4-bound' }, 'udp4-bound'], [{ remote: '198.51.100.1' }, '198.51.100.1'], [{ remote: '203.0.113.9' }, '203.0.113.9'], [{ process: 'other.exe' }, 'other.exe'],
  ];
  for (const [change, named] of broken) assert.ok(has(judge(report({ findings: [doh, { ...doh, ...change }] })), named), JSON.stringify(change));
  // a DNS server that can't do HTTPS, or an HTTPS server that isn't this PC's, is no reason
  assert.equal(judge(report({ findings: [doh], doh: [] })).length, 1);
  assert.equal(judge(report({ findings: [doh], dns: [] })).length, 1);
});

test('an address is compared as an address, however it is written', () => {
  assert.equal(plainAddress('2001:DB8:0:0::53'), DNS6);
  assert.equal(plainAddress('fe80::1%12'), 'fe80::1');
  assert.equal(plainAddress(' 192.0.2.53 '), DNS);
  assert.equal(plainAddress('not an address'), undefined);
  assert.deepEqual(judge(report({ findings: [{ ...doh, kind: 'tcp6', remote: '2001:db8:0::53%7' }] })), []);
  // two unreadable addresses are not the same address
  assert.equal(judge(report({ findings: [{ ...doh, remote: 'x' }], dns: ['x'], doh: ['x'] })).length, 1);
});

test('with sync on, the app itself may reach Google\'s two hosts over HTTPS, and nothing else changes', () => {
  assert.deepEqual([...GOOGLE_HOSTS], ['www.googleapis.com', 'oauth2.googleapis.com']);
  const google = ['203.0.113.10', '2001:db8:9::1'];
  const call: Finding = { kind: 'tcp4', process: APP, type: '', remote: '203.0.113.10', port: 443, state: 'ESTABLISHED', firstSeenMs: 9000, samples: 40 };
  assert.deepEqual(judge(report({ findings: [doh, call] }), google), []);
  assert.ok(has(judge(report({ findings: [call] })), '203.0.113.10'), 'never with sync off');
  assert.ok(has(judge(report({ findings: [{ ...call, remote: '203.0.113.11' }] }), google), '203.0.113.11'));
  assert.ok(has(judge(report({ findings: [{ ...call, port: 80 }] }), google), ':80'));
  assert.ok(has(judge(report({ findings: [{ ...call, process: 'msedgewebview2.exe', type: 'network.mojom.NetworkService' }] }), google), 'NetworkService'), 'the page never calls Google');
  assert.ok(has(judge(report(), google), 'no call to Google'), 'a sync that never ran proves nothing');
});

test('a watch that saw too little is a failure, never a pass', () => {
  const broken: readonly [Partial<Report>, string][] = [
    [{ watchedMs: 50_000 }, 'watched'], [{ samples: 500 }, 'looks'], [{ longestGapMs: 1001 }, 'gap'], [{ shown: false }, 'window'], [{ endedEarly: true }, 'ended by itself'],
    [{ processes: [{ exe: APP, type: '' }] }, 'web engine'], [{ processes: report().processes.filter(p => p.exe !== APP) }, APP],
    [{ closedMs: undefined }, 'close'], [{ closedMs: 10_000 }, 'close'], [{ exitCode: 1 }, 'exit code 1'],
  ];
  for (const [change, part] of broken) assert.ok(has(judge(report(change)), part), `${JSON.stringify(change)}: ${judge(report(change)).join(' | ')}`);
});

test('the watcher\'s answer is read strictly', () => {
  const said = { ...report(), closedMs: 700, findings: [doh] };
  assert.deepEqual(parseReport(`noise\n${JSON.stringify(said)}\n`), said);
  // PowerShell writes a list of one as the thing itself, and nothing as null
  assert.deepEqual(parseReport(JSON.stringify({ ...said, findings: doh, dns: DNS, doh: null, closedMs: null })), { ...said, findings: [doh], dns: [DNS], doh: [], closedMs: undefined });
  for (const bad of ['', 'not json', '{}', JSON.stringify({ ...said, samples: 'many' }), JSON.stringify({ ...said, findings: [{ ...doh, port: '443' }] }), JSON.stringify({ ...said, shown: 1 })]) {
    assert.equal(parseReport(bad), undefined, bad.slice(0, 40));
  }
});

test('the summary names no address of this PC\'s own DNS server', () => {
  const lines = summary(report({ findings: [doh] }));
  assert.ok(!lines.join('\n').includes(DNS));
  assert.ok(lines.some(l => l.includes('its own DNS server')));
});

test('the watcher starts the app itself, on a Windows desktop of its own, and with a throwaway web profile', () => {
  const args = watcherArgs({ exe: 'C:\\x\\app.exe', seconds: 60 });
  assert.deepEqual(args.slice(-6), ['-Exe', 'C:\\x\\app.exe', '-DurationSec', '60', '-IntervalMs', '20']);
  assert.ok(args.includes('-NoProfile') && args.some(a => a.endsWith('watch-app.ps1')));
  const ps = readFileSync(join(ROOT, 'scripts/desktop/watch-app.ps1'), 'utf8');
  assert.match(ps, /CreateDesktopW\(/);
  assert.match(ps, /CREATE_SUSPENDED/);
  // the framework's helper window also counts as visible to Windows: only the app's own window says it was shown
  assert.match(ps, /APP_WINDOW = "Tauri Window"/);
  assert.match(ps, /pid == root && IsAppWindow\(w\)/);
  const ts = readFileSync(join(ROOT, 'scripts/desktop/outbound.ts'), 'utf8');
  assert.match(ts, /WEBVIEW2_USER_DATA_FOLDER/);
});
