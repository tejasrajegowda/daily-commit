// The PC app's network check (Task 7.4, Ruling T0-3): the app's whole process tree is watched while it runs with an
// invented record open, and one connection beyond this PC is allowed with sync off: the web engine's own network service asking the PC's DNS server
// over HTTPS. The reports here are the watcher's own shape with invented addresses.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GOOGLE_HOSTS, blindSpots, httpsProxy, judge, parseReport, plainAddress, summary, watcherArgs, type Finding, type Report } from '../../scripts/desktop/outbound.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const DNS = '192.0.2.53', DNS6 = '2001:db8::53';
const has = (problems: readonly string[], part: string) => problems.some(p => p.includes(part));

const doh: Finding = { kind: 'tcp4', process: 'msedgewebview2.exe', type: 'network.mojom.NetworkService', remote: DNS, port: 443, state: 'SYN_SENT', firstSeenMs: 5200, samples: 9 };
const APP = 'daily-commit-desktop.exe';
const report = (change: Partial<Report> = {}): Report => ({
  wantedMs: 60_000, watchedMs: 60_010, samples: 2700, longestGapMs: 60, processes: [
    { exe: APP, type: '', walls: false }, { exe: 'msedgewebview2.exe', type: '', walls: true },
    { exe: 'msedgewebview2.exe', type: 'network.mojom.NetworkService', walls: false }, { exe: 'msedgewebview2.exe', type: 'renderer', walls: false },
  ],
  findings: [], dns: [DNS, DNS6], doh: [DNS, DNS6, '198.51.100.1'], proxy: '', shown: true, endedEarly: false, closedMs: 700, exitCode: 0, ...change,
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
  const google = { google: ['203.0.113.10', '2001:db8:9::1'] };
  const call: Finding = { kind: 'tcp4', process: APP, type: '', remote: '203.0.113.10', port: 443, state: 'ESTABLISHED', firstSeenMs: 9000, samples: 40 };
  assert.deepEqual(judge(report({ findings: [doh, call] }), google), []);
  assert.ok(has(judge(report({ findings: [call] })), '203.0.113.10'), 'never with sync off');
  assert.ok(has(judge(report({ findings: [{ ...call, remote: '203.0.113.11' }] }), google), '203.0.113.11'));
  assert.ok(has(judge(report({ findings: [{ ...call, port: 80 }] }), google), ':80'));
  assert.ok(has(judge(report({ findings: [{ ...call, process: 'msedgewebview2.exe', type: 'network.mojom.NetworkService' }] }), google), 'NetworkService'), 'the page never calls Google');
  assert.ok(has(judge(report(), google), 'no call to Google'), 'a sync that never ran proves nothing');
});

test('with sync on and a proxy set in Windows, the app itself may reach that proxy at its port, and that counts as a call', () => {
  const sync = { google: ['203.0.113.10'], proxy: { addresses: ['198.51.100.7'], port: 8080 } };
  const call: Finding = { kind: 'tcp4', process: APP, type: '', remote: '198.51.100.7', port: 8080, state: 'ESTABLISHED', firstSeenMs: 9000, samples: 40 };
  assert.deepEqual(judge(report({ findings: [call] }), sync), []);
  for (const change of [{ port: 443 }, { remote: '198.51.100.8' }, { process: 'msedgewebview2.exe' }, { kind: 'udp4-bound' }]) assert.notDeepEqual(judge(report({ findings: [call, { ...call, ...change }] }), sync), [], JSON.stringify(change));
  assert.ok(has(judge(report({ findings: [call] })), '198.51.100.7'), 'never with sync off');
});

test('the proxy is read as Windows writes it', () => {
  for (const [setting, want] of [
    ['proxy.example:8080', ['proxy.example', 8080]], ['http://proxy.example:8080', ['proxy.example', 8080]], ['http=a.example:80;https=b.example:8443;ftp=c.example:21', ['b.example', 8443]],
    ['[2001:db8::7]:3128', ['2001:db8::7', 3128]], ['', undefined], ['http=a.example:80', undefined], ['proxy.example', undefined],
  ] as const) assert.deepEqual(httpsProxy(setting), want && { host: want[0], port: want[1] }, setting);
});

test('a socket that only sends, bound to no address at all, is a way out too', () => {
  for (const f of [{ kind: 'udp4-bound', remote: '0.0.0.0' }, { kind: 'udp6-bound', remote: '::' }]) {
    for (const process of [APP, 'msedgewebview2.exe']) assert.ok(has(judge(report({ findings: [{ ...doh, ...f, process, port: 50123, state: 'bound' }] })), `${f.kind} to ${f.remote}`), process);
  }
});

test('the web engine keeps the shell\'s two network walls, whatever the check adds to its command line', () => {
  const without = report().processes.map(p => ({ ...p, walls: false }));
  assert.ok(has(judge(report({ processes: without })), 'dead proxy'));
});

test('the watcher is tried on a program that does reach out: one that misses it is no watcher', () => {
  const udp: Finding = { kind: 'udp4-bound', process: 'node.exe', type: '', remote: '0.0.0.0', port: 50123, state: 'bound', firstSeenMs: 300, samples: 40 };
  const tcp: Finding = { kind: 'tcp4', process: 'node.exe', type: '', remote: '192.0.2.1', port: 443, state: 'SYN_SENT', firstSeenMs: 300, samples: 40 };
  assert.deepEqual(blindSpots(report({ findings: [udp, tcp] })), []);
  assert.ok(has(blindSpots(report({ findings: [tcp] })), 'UDP'));
  assert.ok(has(blindSpots(report({ findings: [udp] })), 'TCP'));
  assert.equal(blindSpots(undefined).length, 2);
});

test('a watch that saw too little is a failure, never a pass', () => {
  const broken: readonly [Partial<Report>, string][] = [
    [{ watchedMs: 50_000 }, 'watched'], [{ samples: 500 }, 'looks'], [{ longestGapMs: 251 }, 'not proven'], [{ shown: false }, 'window'], [{ endedEarly: true }, 'ended by itself'],
    [{ processes: [{ exe: APP, type: '', walls: false }] }, 'web engine'], [{ processes: report().processes.filter(p => p.exe !== APP) }, APP],
    [{ closedMs: undefined }, 'close'], [{ closedMs: 10_000 }, 'close'], [{ exitCode: 1 }, 'exit code 1'],
  ];
  for (const [change, part] of broken) assert.ok(has(judge(report(change)), part), `${JSON.stringify(change)}: ${judge(report(change)).join(' | ')}`);
});

test('the watcher\'s answer is read strictly', () => {
  const said = { ...report(), closedMs: 700, findings: [doh] };
  assert.deepEqual(parseReport(`noise\n${JSON.stringify(said)}\n`), said);
  // PowerShell writes a list of one as the thing itself, and nothing as null
  assert.deepEqual(parseReport(JSON.stringify({ ...said, findings: doh, dns: DNS, doh: null, closedMs: null })), { ...said, findings: [doh], dns: [DNS], doh: [], closedMs: undefined });
  for (const bad of ['', 'not json', '{}', JSON.stringify({ ...said, samples: 'many' }), JSON.stringify({ ...said, findings: [{ ...doh, port: '443' }] }), JSON.stringify({ ...said, shown: 1 }), JSON.stringify({ ...said, proxy: undefined }), JSON.stringify({ ...said, processes: [{ exe: APP, type: '' }] })]) {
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
