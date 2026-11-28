import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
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

test('what www.googleapis.com resolved to: every address ping named, nothing from a failed lookup', () => {
  const text = 'R PING www.googleapis.com (142.250.183.10) 56(84) bytes of data.\nR ping: unknown host www.googleapis.com\n'
    + 'R PING www.googleapis.com (172.217.0.42): 56 data bytes\nR PING www.googleapis.com(2404:6800:4009:82a::200a) 56 data bytes\n';
  assert.deepEqual([...resolvedFrom(text)].sort(), ['142.250.183.10', '172.217.0.42', '2404:6800:4009:82a:0:0:0:200a']);
  assert.deepEqual([...resolvedFrom('R PING www.example.com (93.184.215.14) 56(84) bytes of data.\n')], []);
});

const parsed = (samples: string[]): Sample[] => parseSamples(run(samples)).samples;

test('zero: no socket of the app\'s uid passes; one in any table, any state, fails', () => {
  const quiet = parsed(every(100, 20).map(empty));
  assert.deepEqual(judgeSockets(quiet, 10150, { kind: 'none' }).problems, []);
  // other uids' sockets are not the app's
  assert.deepEqual(judgeSockets(parsed(every(100, 20).map(at => sample(at))), 10151, { kind: 'none' }).problems, []);
  const leak = judgeSockets(parsed(every(100, 20).map(at => sample(at))), [10149, 10150], { kind: 'none' });
  assert.match(judgeSockets(quiet, [], { kind: 'none' }).problems.join(' | '), /uid of the app is not known/);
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
  assert.match(SAMPLER_SCRIPT, /echo done/);
  assert.doesNotMatch(SAMPLER_SCRIPT, /\r/);
});
