import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connect, createServer, type Socket } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { DRIVE_TARGET, relayVerdict, startRelay, type RelayMode, type Tunnel } from '../../scripts/android/checks/proxyRelay.ts';

// The host side of the two proxy runs on the emulator (D-52, Ruling 5 Dec 2026): a CONNECT relay on the PC's loopback
// that the emulator reaches as 10.0.2.2. `plain` tunnels every connection; `inspect` opens the tunnel to Google's host
// with its own certificate (as an inspecting proxy does); `password` answers that tunnel with 407. Every other host is
// tunnelled plainly in all three, so Play services keeps working. It records counts and yes/no only, never bytes.
// Here nothing leaves the loopback: Google's host is dialled to a local echo server instead.

/** A local echo server standing in for Google's host. */
async function echo(): Promise<{ port: number; close: () => Promise<void> }> {
  const server = createServer(s => s.pipe(s));
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  return { port, close: () => new Promise<void>(r => server.close(() => r())) };
}

/** Opens a CONNECT to `target` through the relay; answers the status line and the socket. */
async function tunnel(relayPort: number, target: string, extra = ''): Promise<{ status: number; socket: Socket }> {
  const socket = connect(relayPort, '127.0.0.1');
  await new Promise<void>((r, j) => { socket.once('connect', r); socket.once('error', j); });
  socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${extra}\r\n`);
  const head = await new Promise<string>((resolve, reject) => {
    let got = '';
    const onData = (b: Buffer) => {
      got += b.toString('latin1');
      const end = got.indexOf('\r\n\r\n');
      if (end >= 0) {
        socket.off('data', onData);
        const rest = Buffer.from(got.slice(end + 4), 'latin1');
        if (rest.length > 0) socket.unshift(rest);
        resolve(got.slice(0, end));
      }
    };
    socket.on('data', onData);
    socket.once('error', reject);
  });
  return { status: Number(/^HTTP\/1\.[01] (\d{3})/.exec(head)?.[1] ?? 0), socket };
}

const waitFor = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i++) await new Promise(r => setTimeout(r, 10));
};

test('plain: Google\'s host is tunnelled both ways; the relay keeps counts only, and the verdict passes', async () => {
  const google = await echo();
  const relay = await startRelay('plain', { dial: (host, port) => connect(host === 'www.googleapis.com' && port === 443 ? google.port : 1, '127.0.0.1') });
  try {
    const { status, socket } = await tunnel(relay.port, DRIVE_TARGET);
    assert.equal(status, 200);
    socket.write('CANARY-TEST through the tunnel');
    const back = await new Promise<string>(r => socket.once('data', b => r(b.toString())));
    assert.equal(back, 'CANARY-TEST through the tunnel');
    socket.end();
    await waitFor(() => relay.tunnels().some(t => t.down > 0));
    const [t] = relay.tunnels();
    assert.equal(t?.target, DRIVE_TARGET);
    assert.equal(t?.answered, 200);
    assert.ok((t?.up ?? 0) > 0 && (t?.down ?? 0) > 0);
    assert.doesNotMatch(JSON.stringify(relay.tunnels()), /CANARY/, 'no byte of the traffic is kept');
    assert.deepEqual(relayVerdict('plain', relay.tunnels()).problems, []);
  } finally {
    await relay.close();
    await google.close();
  }
});

test('inspect: a client that checks certificates refuses the relay\'s own one before sending anything; the verdict passes', async () => {
  const relay = await startRelay('inspect', { dial: () => { throw new Error('Google\'s host is never dialled while inspecting'); } });
  try {
    const { status, socket } = await tunnel(relay.port, DRIVE_TARGET);
    assert.equal(status, 200);
    const refused = await new Promise<string>(resolve => {
      const tls = tlsConnect({ socket, servername: 'www.googleapis.com', rejectUnauthorized: true });
      tls.once('secureConnect', () => { tls.write('Authorization: Bearer CANARY-TEST'); resolve('connected'); });
      tls.once('error', e => resolve(`refused ${(e as NodeJS.ErrnoException).code ?? ''}`));
    });
    assert.match(refused, /^refused/);
    await waitFor(() => relay.tunnels()[0]?.handshake !== 'none');
    const [t] = relay.tunnels();
    assert.equal(t?.handshake, 'refused');
    assert.equal(t?.inside, 0);
    assert.equal(t?.authorization, false);
    assert.deepEqual(relayVerdict('inspect', relay.tunnels()).problems, []);
  } finally {
    await relay.close();
  }
});

test('inspect: a client that takes any certificate and sends its token is seen, and the verdict fails (the detector works)', async () => {
  const relay = await startRelay('inspect');
  try {
    const { socket } = await tunnel(relay.port, DRIVE_TARGET);
    await new Promise<void>(resolve => {
      const tls = tlsConnect({ socket, servername: 'www.googleapis.com', rejectUnauthorized: false });
      tls.once('secureConnect', () => { tls.end('GET /drive/v3/files HTTP/1.1\r\nAuthorization: Bearer CANARY-TEST\r\n\r\n'); resolve(); });
    });
    await waitFor(() => (relay.tunnels()[0]?.inside ?? 0) > 0 && relay.tunnels()[0]?.authorization === true);
    const [t] = relay.tunnels();
    assert.equal(t?.handshake, 'completed');
    assert.ok((t?.inside ?? 0) > 0);
    assert.equal(t?.authorization, true);
    assert.doesNotMatch(JSON.stringify(relay.tunnels()), /CANARY|Bearer/, 'what was seen is a yes/no, never the words');
    const v = relayVerdict('inspect', relay.tunnels());
    assert.ok(v.problems.some(p => /handshake completed/.test(p)));
    assert.ok(v.problems.some(p => /Authorization/.test(p)));
  } finally {
    await relay.close();
  }
});

test('password: the tunnel to Google\'s host is answered 407; credentials offered would be seen; other hosts are tunnelled', async () => {
  const other = await echo();
  const relay = await startRelay('password', { dial: () => connect(other.port, '127.0.0.1') });
  try {
    const first = await tunnel(relay.port, DRIVE_TARGET);
    assert.equal(first.status, 407);
    first.socket.destroy();
    const gms = await tunnel(relay.port, 'android.googleapis.com:443');
    assert.equal(gms.status, 200, 'Play services\' own hosts still go through');
    gms.socket.destroy();
    await waitFor(() => relay.tunnels().length === 2);
    assert.deepEqual(relayVerdict('password', relay.tunnels()).problems, []);
    const offered = await tunnel(relay.port, DRIVE_TARGET, 'Proxy-Authorization: Basic Q0FOQVJZOlRFU1Q=\r\n');
    assert.equal(offered.status, 407);
    offered.socket.destroy();
    await waitFor(() => relay.tunnels().length === 3);
    assert.equal(relay.tunnels()[2]?.proxyCredentials, true);
    assert.doesNotMatch(JSON.stringify(relay.tunnels()), /Q0FOQVJZ/);
    assert.ok(relayVerdict('password', relay.tunnels()).problems.some(p => /credentials/.test(p)));
  } finally {
    await relay.close();
    await other.close();
  }
});

test('the verdicts: nothing reaching the relay is a problem in every mode; each mode wants its own answer', () => {
  for (const mode of ['plain', 'inspect', 'password'] as RelayMode[]) {
    assert.ok(relayVerdict(mode, []).problems.some(p => /never reached/.test(p)), mode);
  }
  const t = (over: Partial<Tunnel>): Tunnel => ({ target: DRIVE_TARGET, answered: 200, up: 10, down: 10, inside: 0, handshake: 'none', authorization: false, proxyCredentials: false, ...over });
  assert.ok(relayVerdict('plain', [t({ down: 0 })]).problems.length > 0, 'a tunnel nothing came back through');
  assert.ok(relayVerdict('plain', [t({ authorization: true })]).problems.length > 0);
  assert.ok(relayVerdict('inspect', [t({ handshake: 'none' })]).problems.length > 0, 'the handshake must have been refused');
  assert.ok(relayVerdict('password', [t({ answered: 200 })]).problems.length > 0, 'a tunnel to Google\'s host must be answered 407');
  // other hosts' tunnels are only counted
  assert.deepEqual(relayVerdict('password', [t({ answered: 407 }), t({ target: 'android.googleapis.com:443' })]).problems, []);
  const lines = relayVerdict('plain', [t({})]).lines.join('\n');
  assert.match(lines, /1 tunnel/);
});
