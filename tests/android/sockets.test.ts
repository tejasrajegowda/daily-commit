import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CONTROL_UID, counterAdd, counterRead, counterStart, counterStop, judgeCounters, parseCounters, PROXY_SETTINGS, proxyAddresses, proxyFrom, resolveCommand,
  SAMPLER_SCRIPT, hexAddress, judgeSockets, parseProcNet, parseSamples, resolvedFrom, uidOf, type Sample,
} from '../../scripts/android/checks/sockets.ts';

// /proc/net/tcp as the emulator prints it: a header, then one row per socket. Invented rows, real layout.
const TCP_HEADER = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode';
const TCP = `${TCP_HEADER}
   0: 0100007F:13AD 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 12345 1 0000000000000000 100 0 0 10 0
   1: 0F02000A:A1B2 0AB7FA8E:01BB 01 00000000:00000000 02:000A7D8F 00000000 10150        0 22222 2 0000000000000000 20 4 30 10 -1
`;
const TCP6 = `  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0000000000000000FFFF00000F02000A:C350 0000000000000000FFFF00000AB7FA8E:01BB 01 00000000:00000000 00:00000000 00000000 10150        0 33333 1 0000000000000000 21 4 28 10 -1
   1: 00000000000000000000000001000000:1F90 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 44444 1 0000000000000000 100 0 0 10 0
`;
const UDP = `   sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode ref pointer drops
  5: 00000000:14E9 00000000:0000 07 00000000:00000000 00:00000000 00000000  1020        0 55555 2 0000000000000000 0
`;
const UDP6 = '  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode ref pointer drops\n';

const sample = (at: number, tcp = TCP, tcp6 = TCP6, udp = UDP, udp6 = UDP6) =>
  `@ ${at.toFixed(2)}\n== tcp\n${tcp}== tcp6\n${tcp6}== udp\n${udp}== udp6\n${udp6}== end\n`;
const empty = (at: number) => sample(at, `${TCP_HEADER}\n`, `${TCP_HEADER}\n`, `${TCP_HEADER}\n`, `${TCP_HEADER}\n`);
const run = (samples: string[]) => `${samples.join('')}done\n`;
const every = (from: number, n: number, step = 0.5) => Array.from({ length: n }, (_, i) => from + i * step);

test('addresses: IPv4 is stored byte-reversed, IPv6 word by word, and a v4-mapped one reads as IPv4', () => {
  assert.equal(hexAddress('0100007F'), '127.0.0.1');
  assert.equal(hexAddress('0AB7FA8E'), '142.250.183.10');
  assert.equal(hexAddress('0000000000000000FFFF00000AB7FA8E'), '142.250.183.10');
  assert.equal(hexAddress('00000000000000000000000001000000'), '0:0:0:0:0:0:0:1');
  assert.equal(hexAddress('B80D0120000000000000000001000000'), '2001:db8:0:0:0:0:0:1');
  assert.throws(() => hexAddress('XYZ'));
});

test('a /proc/net table reads into rows: addresses, ports in hex, the state, the uid and the inode', () => {
  const rows = parseProcNet(TCP, 'tcp');
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[1], { proto: 'tcp', local: '10.0.2.15', localPort: 0xa1b2, remote: '142.250.183.10', remotePort: 443, state: '01', uid: 10150, inode: 22222 });
  assert.deepEqual(parseProcNet(TCP6, 'tcp6').map(r => [r.local, r.remote, r.remotePort, r.uid]), [
    ['10.0.2.15', '142.250.183.10', 443, 10150], ['0:0:0:0:0:0:0:1', '0:0:0:0:0:0:0:0', 0, 1000],
  ]);
  assert.deepEqual(parseProcNet(UDP, 'udp').map(r => [r.localPort, r.state, r.uid]), [[5353, '07', 1020]]);
  assert.deepEqual(parseProcNet(UDP6, 'udp6'), []);
  assert.throws(() => parseProcNet(`${TCP_HEADER}\n   0: garbage\n`, 'tcp'), /row/);
});

test('the sampler file reads into samples; a sample missing a table or its end is incomplete', () => {
  const text = run([sample(10), sample(10.5), '@ 11.00\n== tcp\n' + TCP]);
  const { samples, finished } = parseSamples(text);
  assert.equal(finished, true);
  assert.equal(samples.length, 3);
  assert.deepEqual(samples.map(s => s.complete), [true, true, false]);
  assert.equal(samples[0]?.at, 10);
  assert.equal(samples[0]?.rows.length, 5);
  assert.equal(parseSamples(sample(1)).finished, false);
});

test('the uid of the app comes from pm list packages -U, the exact id only', () => {
  const out = 'package:app.dailycommit uid:10140\npackage:app.dailycommit.tests uid:10150\n';
  assert.equal(uidOf(out, 'app.dailycommit.tests'), 10150);
  assert.equal(uidOf(out, 'app.dailycommit'), 10140);
  assert.equal(uidOf(out, 'app.daily'), undefined);
  assert.equal(uidOf('', 'app.dailycommit'), undefined);
});

test('with a second Android user holding the app (the pair check\'s), pm prints every user\'s uid; the uid is user 0\'s', () => {
  // found 6 Dec 2026: `uid:10174,1010174` read as no uid at all, so the consent step said the app was not installed
  const out = 'package:app.dailycommit.tests uid:10174,1010174\n';
  assert.equal(uidOf(out, 'app.dailycommit.tests'), 10174);
  assert.equal(uidOf('package:app.dailycommit.tests uid:1010174,10174\n', 'app.dailycommit.tests'), 10174, 'whatever the order');
  assert.equal(uidOf('package:app.dailycommit.tests uid:1010174\n', 'app.dailycommit.tests'), undefined, 'installed only for the second user: not installed for the checks');
  assert.equal(uidOf('package:app.dailycommit.tests uid:10174,x\n', 'app.dailycommit.tests'), undefined);
});

test('what www.googleapis.com resolved to: every address ping named, nothing from a failed lookup', () => {
  const text = 'R PING www.googleapis.com (142.250.183.10) 56(84) bytes of data.\nR ping: unknown host www.googleapis.com\n'
    + 'R PING www.googleapis.com (172.217.0.42): 56 data bytes\nR PING www.googleapis.com(2404:6800:4009:82a::200a) 56 data bytes\n';
  assert.deepEqual([...resolvedFrom(text)].sort(), ['142.250.183.10', '172.217.0.42', '2404:6800:4009:82a:0:0:0:200a']);
  assert.deepEqual([...resolvedFrom('R PING www.example.com (93.184.215.14) 56(84) bytes of data.\n')], []);
});

const parsed = (samples: string[]): Sample[] => parseSamples(run(samples)).samples;

test('zero: no socket of the app\'s uid passes; one in any table, any state, fails', () => {
  const quiet = parsed(every(100, 20).map(at => sample(at)));
  assert.deepEqual(judgeSockets(quiet, 10151, { kind: 'none' }).problems, []);
  // other uids' sockets are not the app's
  assert.deepEqual(judgeSockets(parsed(every(100, 20).map(at => sample(at))), 10151, { kind: 'none' }).problems, []);
  const leak = judgeSockets(parsed(every(100, 20).map(at => sample(at))), [10149, 10150], { kind: 'none' });
  assert.match(judgeSockets(quiet, [], { kind: 'none' }).problems.join(' | '), /uid of the app is not known/);
  // R4: tables with no socket of anyone were not read (the emulator always holds a dozen or more)
  assert.match(judgeSockets(parsed(every(100, 20).map(empty)), 10150, { kind: 'none' }).problems.join(' | '), /no socket of any app/);
  assert.equal(leak.problems.length, 1);
  assert.match(leak.problems[0] ?? '', /2 socket\(s\) of the app/);
  assert.match(leak.problems[0] ?? '', /142\.250\.183\.10:443/);
  const udpLeak = UDP.replace('  1020 ', ' 10150 ');
  assert.match(judgeSockets(parsed(every(100, 20).map(at => sample(at, `${TCP_HEADER}\n`, `${TCP_HEADER}\n`, udpLeak))), 10150, { kind: 'none' }).problems[0] ?? '', /udp/);
});

test('Google: every socket of the app is TCP to port 443 at an address the name resolved to', () => {
  const google = { kind: 'google' as const, resolved: new Set(['142.250.183.10']) };
  const ok = judgeSockets(parsed(every(100, 20).map(at => sample(at))), 10150, google);
  assert.deepEqual(ok.problems, []);
  assert.equal(ok.appSockets, 2);
  // another address
  assert.match(judgeSockets(parsed(every(100, 20).map(at => sample(at))), 10150, { kind: 'google', resolved: new Set(['142.250.183.11']) }).problems.join('\n'), /not an address www\.googleapis\.com resolved to/);
  // another port
  const port80 = TCP.replace('0AB7FA8E:01BB', '0AB7FA8E:0050');
  assert.match(judgeSockets(parsed(every(100, 20).map(at => sample(at, port80))), 10150, google).problems.join('\n'), /port 80/);
  // a listening socket of the app
  const listen = TCP.replace('     0        0 12345', ' 10150        0 12345');
  assert.match(judgeSockets(parsed(every(100, 20).map(at => sample(at, listen))), 10150, google).problems.join('\n'), /127\.0\.0\.1:5037 -> 0\.0\.0\.0:0 \(listening\): listening, port 0/);
  // UDP is never allowed, QUIC to Google's own address and port included
  const udp = UDP.replace('  1020 ', ' 10150 ');
  assert.match(judgeSockets(parsed(every(100, 20).map(at => sample(at, TCP, TCP6, udp))), 10150, google).problems.join('\n'), /udp/);
  const quic = UDP.replace('00000000:0000 07', '0AB7FA8E:01BB 01').replace('  1020 ', ' 10150 ');
  assert.match(judgeSockets(parsed(every(100, 20).map(at => sample(at, TCP, TCP6, quic))), 10150, google).problems.join('\n'), /udp 0\.0\.0\.0:5353 -> 142\.250\.183\.10:443 \(established\): udp$/m);
  // R4: a DNS lookup the resolver handed to the app's uid is the lookup of the Drive host: reported, not failed
  const dns = UDP.replace('00000000:0000 07', '0300C0FE:0035 01').replace('  1020 ', ' 10150 ');
  const withDns = judgeSockets(parsed(every(100, 20).map(at => sample(at, TCP, TCP6, dns))), 10150, google);
  assert.deepEqual(withDns.problems, []);
  assert.ok(withDns.lines.some(l => /:53 /.test(l)), withDns.lines.join(' | '));
  assert.match(judgeSockets(parsed(every(100, 20).map(at => sample(at, TCP, TCP6, dns))), 10150, { kind: 'none' }).problems.join(' | '), /:53/);
  // nothing resolved, or nothing seen: the check proves nothing, so it fails
  assert.match(judgeSockets(parsed(every(100, 20).map(at => sample(at))), 10150, { kind: 'google', resolved: new Set() }).problems.join('\n'), /resolved to nothing/);
  assert.match(judgeSockets(parsed(every(100, 20).map(empty)), 10150, google).problems.join('\n'), /no socket of the app was seen/);
});

test('the sampler itself must have run: enough complete samples, no gap over 1.5 s, a clean finish', () => {
  const none = { kind: 'none' as const };
  assert.match(judgeSockets([], 10150, none).problems.join('\n'), /samples/);
  assert.match(judgeSockets(parsed(every(100, 3).map(empty)), 10150, none).problems.join('\n'), /samples/);
  const gap = parsed([...every(100, 10).map(empty), ...every(110, 10).map(empty)]);
  assert.match(judgeSockets(gap, 10150, none).problems.join('\n'), /gap/);
  const broken = parseSamples(run([...every(100, 10).map(empty), '@ 105.00\n== tcp\n'])).samples;
  assert.match(judgeSockets(broken, 10150, none).problems.join('\n'), /incomplete/);
});

test('the device script loops on the flag file, samples every 500 ms, resolves only when asked, and ends with done', () => {
  assert.match(SAMPLER_SCRIPT, /while \[ -e "\$FLAG" \]/);
  assert.match(SAMPLER_SCRIPT, /sleep 0\.5/);
  for (const t of ['tcp', 'tcp6', 'udp', 'udp6']) assert.ok(SAMPLER_SCRIPT.includes(t), t);
  assert.match(SAMPLER_SCRIPT, /\/proc\/uptime/);
  assert.match(SAMPLER_SCRIPT, /if \[ "\$1" = resolve \]/);
  assert.match(SAMPLER_SCRIPT, /ping -c 1 -W 1 www\.googleapis\.com/);
  // R4: and its IPv6 addresses, written as numbers
  assert.match(SAMPLER_SCRIPT, /ping6 -n -c 1 -W 1 www\.googleapis\.com/);
  assert.match(SAMPLER_SCRIPT, /echo done/);
  assert.doesNotMatch(SAMPLER_SCRIPT, /\r/);
});

// R4: byte counters for the app's uid, which see every packet however short-lived (the sampler's 500 ms snapshots
// miss a short connection, a one-shot UDP send and a DNS lookup); the sampler stays for who and where.
test('the counters: a chain of their own first in OUTPUT, both families, a control rule, and per uid 443, DNS and everything', () => {
  const start = counterStart();
  for (const t of ['iptables', 'ip6tables']) {
    assert.ok(start.includes(`${t} -w -N dc_count`), t);
    assert.ok(start.includes(`${t} -w -F dc_count`), t);
    assert.ok(start.includes(`${t} -w -C OUTPUT -j dc_count 2>/dev/null || ${t} -w -I OUTPUT 1 -j dc_count`), t);
    assert.ok(start.includes(`${t} -w -A dc_count -m owner --uid-owner ${CONTROL_UID}`), t);
    const add = counterAdd(10150);
    for (const rule of ['-p tcp -m owner --uid-owner 10150 --dport 443', '-p udp -m owner --uid-owner 10150 --dport 53', '-p tcp -m owner --uid-owner 10150 --dport 53', '-m owner --uid-owner 10150;']) {
      assert.ok(`${add};`.includes(`${t} -w -A dc_count ${rule}`), `${t} ${rule}`);
    }
    assert.ok(counterStop().includes(`${t} -w -D OUTPUT -j dc_count`), t);
    assert.ok(counterStop().includes(`${t} -w -X dc_count`), t);
    assert.ok(counterRead().includes(`${t} -w -S dc_count -v`), t);
  }
  for (const bad of [-1, 1.5, Number.NaN, 0]) assert.throws(() => counterAdd(bad), String(bad));
});

const counters = (v4: string, v6 = v4) => `== v4\n-N dc_count\n${v4}== v6\n-N dc_count\n${v6}== end\n`;
const appRules = (uid: number, c443: number, cudp53: number, ctcp53: number, all: number) =>
  `-A dc_count -p tcp -m owner --uid-owner ${uid} -m tcp --dport 443 -c ${c443} ${c443 * 60}\n`
  + `-A dc_count -p udp -m owner --uid-owner ${uid} -m udp --dport 53 -c ${cudp53} ${cudp53 * 70}\n`
  + `-A dc_count -p tcp -m owner --uid-owner ${uid} -m tcp --dport 53 -c ${ctcp53} ${ctcp53 * 70}\n`
  + `-A dc_count -m owner --uid-owner ${uid} -c ${all} ${all * 60}\n`;
const control = (n: number) => `-A dc_count -m owner --uid-owner 0 -c ${n} ${n * 84}\n`;

test('the counters read: each rule\'s family, uid, protocol, port, packets and bytes, in any option order', () => {
  const rows = parseCounters(counters(control(2) + appRules(10150, 0, 1, 0, 1), control(1) + '-A dc_count -m owner --uid-owner 10150 -c 0 0\n'));
  assert.deepEqual(rows.filter(r => r.family === 4 && r.uid === 10150), [
    { family: 4, uid: 10150, proto: 'tcp', dport: 443, packets: 0, bytes: 0 },
    { family: 4, uid: 10150, proto: 'udp', dport: 53, packets: 1, bytes: 70 },
    { family: 4, uid: 10150, proto: 'tcp', dport: 53, packets: 0, bytes: 0 },
    { family: 4, uid: 10150, proto: undefined, dport: undefined, packets: 1, bytes: 60 },
  ]);
  assert.deepEqual(rows.filter(r => r.family === 6), [
    { family: 6, uid: 0, proto: undefined, dport: undefined, packets: 1, bytes: 84 },
    { family: 6, uid: 10150, proto: undefined, dport: undefined, packets: 0, bytes: 0 },
  ]);
  assert.deepEqual(parseCounters('-A dc_count -m owner --uid-owner 1 -c 0 0\n'), []);          // outside a family section
  assert.throws(() => parseCounters('== v4\n-A dc_count -m owner --uid-owner 10150\n== end\n'));  // a rule with no counters
});

test('counted none: zero packets of the app in both families, the control counted, every uid counted from the start', () => {
  const quiet = parseCounters(counters(control(2) + appRules(10150, 0, 0, 0, 0)));
  assert.deepEqual(judgeCounters(quiet, [10150], 'none').problems, []);
  // one DNS lookup the sampler never saw, or one short connection
  assert.match(judgeCounters(parseCounters(counters(control(2) + appRules(10150, 0, 1, 0, 1), control(2) + appRules(10150, 0, 0, 0, 0))), [10150], 'none').problems.join('\n'), /sent 1 packet/);
  assert.match(judgeCounters(parseCounters(counters(control(2) + appRules(10150, 0, 0, 0, 0), control(2) + appRules(10150, 3, 0, 0, 3))), [10150], 'none').problems.join('\n'), /IPv6/);
  // the control was not counted: the counters prove nothing
  assert.match(judgeCounters(parseCounters(counters(control(0) + appRules(10150, 0, 0, 0, 0))), [10150], 'none').problems.join('\n'), /control/);
  // a uid of the app with no rule (it changed after the counters started), or no uid at all
  assert.match(judgeCounters(quiet, [10150, 10151], 'none').problems.join('\n'), /10151/);
  assert.match(judgeCounters(quiet, [], 'none').problems.join('\n'), /uid/);
  assert.match(judgeCounters([], [10150], 'none').problems.join('\n'), /control|10150/);
});

test('counted Google: the app sent something, and every packet was TCP 443 or a DNS lookup', () => {
  const ok = parseCounters(counters(control(2) + appRules(10150, 40, 2, 0, 42), control(2) + appRules(10150, 0, 0, 0, 0)));
  const v = judgeCounters(ok, [10150], 'google');
  assert.deepEqual(v.problems, []);
  assert.ok(v.lines.some(l => /DNS 2/.test(l)), v.lines.join('\n'));
  assert.match(judgeCounters(parseCounters(counters(control(2) + appRules(10150, 0, 0, 0, 0))), [10150], 'google').problems.join('\n'), /nothing/);
  assert.match(judgeCounters(parseCounters(counters(control(2) + appRules(10150, 40, 2, 0, 45), control(2) + appRules(10150, 0, 0, 0, 0))), [10150], 'google').problems.join('\n'), /3 packet\(s\) .*not TCP 443/);
});

// D-52 REVISED: with a system proxy set, DriveSync tunnels through it, so run c allows TCP to the proxy's own address
// and port, and nothing else beside Google's 443.
test('the system proxy as the emulator\'s settings give it: none, a fixed host and port, or a PAC file the check can\'t follow', () => {
  assert.equal(PROXY_SETTINGS, 'settings get global http_proxy; settings get global global_proxy_pac_url');
  assert.deepEqual(proxyFrom('null\nnull\n'), { kind: 'none' });
  assert.deepEqual(proxyFrom(':0\nnull\n'), { kind: 'none' });          // what Android writes when a proxy is cleared
  assert.deepEqual(proxyFrom('\n\n'), { kind: 'none' });
  assert.deepEqual(proxyFrom('10.0.2.2:3128\nnull\n'), { kind: 'fixed', host: '10.0.2.2', port: 3128 });
  assert.deepEqual(proxyFrom('proxy.example:8080\r\nnull\r\n'), { kind: 'fixed', host: 'proxy.example', port: 8080 });
  assert.deepEqual(proxyFrom('null\nhttp://wpad.example/proxy.pac\n'), { kind: 'pac' });
  for (const odd of ['proxy.example\nnull\n', 'proxy.example:0\nnull\n', 'proxy.example:70000\nnull\n', 'a b:80\nnull\n', 'x;rm -rf /:80\nnull\n', '[::1]:8080\nnull\n']) {
    assert.deepEqual(proxyFrom(odd), { kind: 'unreadable' }, odd);
  }
});

test('the proxy\'s addresses: an address as it is, a name as ping found it; the lookup command takes a checked name only', () => {
  assert.deepEqual([...proxyAddresses('10.0.2.2', '')], ['10.0.2.2']);
  const pinged = 'R PING proxy.example (10.1.2.3) 56(84) bytes of data.\nR PING proxy.example(fd00::1) 56 data bytes\nR ping: unknown host proxy.example\n';
  assert.deepEqual([...proxyAddresses('proxy.example', pinged)].sort(), ['10.1.2.3', 'fd00:0:0:0:0:0:0:1']);
  assert.deepEqual([...proxyAddresses('proxy.example', 'R PING www.googleapis.com (142.250.183.10)\n')], []);   // another name's answer
  assert.equal(resolveCommand('proxy.example'), 'echo "R $(ping -c 1 -W 1 proxy.example 2>&1 | head -n 1)"; echo "R $(ping6 -n -c 1 -W 1 proxy.example 2>&1 | head -n 1)"');
  for (const bad of ['a b', 'x;reboot', '$(id)', '', '-c']) assert.throws(() => resolveCommand(bad), bad);
});

test('run c with a proxy: TCP to the proxy\'s address and port is allowed, and nothing else beside Google\'s 443', () => {
  const proxy = { addresses: new Set(['10.0.2.2']), port: 3128 };
  const google = { kind: 'google' as const, resolved: new Set(['142.250.183.10']) };
  const viaProxy = TCP.replace('0AB7FA8E:01BB', '0202000A:0C38');           // 10.0.2.2:3128
  const ok = judgeSockets(parsed(every(100, 20).map(at => sample(at, viaProxy))), 10150, { ...google, proxy });
  assert.deepEqual(ok.problems, []);
  assert.ok(ok.lines.some(l => /10\.0\.2\.2:3128/.test(l)), ok.lines.join(' | '));
  // without the proxy set, the same socket fails
  assert.match(judgeSockets(parsed(every(100, 20).map(at => sample(at, viaProxy))), 10150, google).problems.join('\n'), /port 3128/);
  // the proxy's address at another port, or another address at the proxy's port
  const otherPort = TCP.replace('0AB7FA8E:01BB', '0202000A:1F90');
  assert.match(judgeSockets(parsed(every(100, 20).map(at => sample(at, otherPort))), 10150, { ...google, proxy }).problems.join('\n'), /port 8080/);
  const otherAddress = TCP.replace('0AB7FA8E:01BB', '0302000A:0C38');
  assert.match(judgeSockets(parsed(every(100, 20).map(at => sample(at, otherAddress))), 10150, { ...google, proxy }).problems.join('\n'), /10\.0\.2\.3 is not/);
  // UDP to the proxy is never allowed
  const udp = UDP.replace('00000000:0000 07', '0202000A:0C38 01').replace('  1020 ', ' 10150 ');
  assert.match(judgeSockets(parsed(every(100, 20).map(at => sample(at, viaProxy, TCP6, udp))), 10150, { ...google, proxy }).problems.join('\n'), /udp/);
  // a proxy named but not found: nothing can be checked against it
  assert.match(judgeSockets(parsed(every(100, 20).map(at => sample(at, viaProxy))), 10150, { ...google, proxy: { addresses: new Set(), port: 3128 } }).problems.join('\n'), /the proxy resolved to nothing/);
});

test('counted with a proxy: its port is counted per uid, and its packets are not "other"', () => {
  const add = counterAdd(10150, 3128);
  for (const t of ['iptables', 'ip6tables']) assert.ok(add.includes(`${t} -w -A dc_count -p tcp -m owner --uid-owner 10150 --dport 3128`), t);
  assert.ok(!counterAdd(10150).includes('3128'));
  assert.equal(counterAdd(10150, 443), counterAdd(10150));                  // a proxy on 443 is already counted
  for (const bad of [0, 70000, 1.5]) assert.throws(() => counterAdd(10150, bad), String(bad));
  const proxyRule = (uid: number, n: number) => `-A dc_count -p tcp -m owner --uid-owner ${uid} -m tcp --dport 3128 -c ${n} ${n * 60}\n`;
  const rows = parseCounters(counters(control(2) + appRules(10150, 0, 1, 0, 41) + proxyRule(10150, 40), control(2) + appRules(10150, 0, 0, 0, 0) + proxyRule(10150, 0)));
  const v = judgeCounters(rows, [10150], 'google', 3128);
  assert.deepEqual(v.problems, []);
  assert.ok(v.lines.some(l => /proxy 40/.test(l)), v.lines.join('\n'));
  assert.match(judgeCounters(rows, [10150], 'google').problems.join('\n'), /40 packet\(s\) .*not TCP 443/);
});
