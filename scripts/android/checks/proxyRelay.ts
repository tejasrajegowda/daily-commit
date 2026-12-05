// The host side of the proxy runs on the emulator (D-52 REVISED, Ruling 5 Dec 2026 ~20:05 IST): a CONNECT relay on
// this PC's loopback, which the emulator reaches as 10.0.2.2 once its global proxy is set to it.
// - plain: every CONNECT is tunnelled as it is. Run c must pass through it, with only the proxy's port counted.
// - inspect: the tunnel to Google's host is opened with the relay's own certificate, as an inspecting proxy does. The
//   app must refuse it in the handshake, before any header (Authorization included) or byte of a body is sent.
// - password: the tunnel to Google's host is answered 407. The app must offer no credentials and wait calmly.
// In every mode any other host is tunnelled plainly, so Play services (the token) keeps working. The relay keeps only
// counts and yes/no answers: which host:port was asked for, the answer, bytes each way, plain bytes seen inside an
// opened tunnel, whether the handshake completed, and whether an Authorization or proxy credential was seen. It never
// keeps or prints a byte of the traffic. It binds the loopback only.
import { connect, createServer, type Server, type Socket } from 'node:net';
import { createSecureContext, TLSSocket, type SecureContext } from 'node:tls';

export type RelayMode = 'plain' | 'inspect' | 'password';

/** The one host and port the app's sync talks to. */
export const DRIVE_TARGET = 'www.googleapis.com:443';

/** The relay's port on this PC; the emulator's global proxy is set to 10.0.2.2:RELAY_PORT. */
export const RELAY_PORT = 18780;

/** What one CONNECT did: counts and yes/no only. */
export interface Tunnel {
  /** host:port asked for */
  readonly target: string;
  /** the status the relay answered (200, 407, 502) */
  answered: number;
  /** bytes the client sent through it, and bytes sent back to it */
  up: number;
  down: number;
  /** plain bytes the relay read inside an opened (inspected) tunnel: any is a client that took its certificate */
  inside: number;
  /** inspect only: none (not opened), refused by the client, or completed (the client took the relay's certificate) */
  handshake: 'none' | 'refused' | 'completed';
  /** an Authorization header was seen, in the CONNECT head or inside an opened tunnel */
  authorization: boolean;
  /** the CONNECT head offered proxy credentials */
  proxyCredentials: boolean;
}

export interface Relay {
  readonly port: number;
  tunnels(): Tunnel[];
  close(): Promise<void>;
}

export interface RelayOptions {
  /** the port to listen on (0: any free one) */
  readonly port?: number;
  /** how a tunnel reaches its host; a plain TCP connection unless a test stands one in */
  readonly dial?: (host: string, port: number) => Socket;
}

/**
 * The relay's own certificate, as an inspecting proxy shows one: a throwaway self-signed EC P-256 certificate naming
 * www.googleapis.com, made with keytool for the tests only (the same one DriveHttpProxyTest uses; store password
 * "changeit"). No trust store holds it.
 */
const NOT_GOOGLE_P12 = [
  'MIIEOAIBAzCCA+IGCSqGSIb3DQEHAaCCA9MEggPPMIIDyzCCASIGCSqGSIb3DQEHAaCCARMEggEPMIIBCzCCAQcGCyqGSIb3DQEM',
  'CgECoIG9MIG6MGYGCSqGSIb3DQEFDTBZMDgGCSqGSIb3DQEFDDArBBQT9tbNQ44+dqzFwAQxWlpQIXAsSwICJxACASAwDAYIKoZI',
  'hvcNAgkFADAdBglghkgBZQMEASoEENeagJOYZ0KpEjr+D37UNg4EUN7fJU2WHsyM/kNqG+Bj6lhc06hywQmj2CzFgApH9kG9fVjx',
  'IAVPsTrmyIjUgV5671TYYUT5/zyMOr795BKqd3F4vSwda9VjznJQGeUaayI6MTgwEwYJKoZIhvcNAQkUMQYeBABuAGcwIQYJKoZI',
  'hvcNAQkVMRQEElRpbWUgMTc5NjQ3Njg2OTQ3NzCCAqEGCSqGSIb3DQEHBqCCApIwggKOAgEAMIIChwYJKoZIhvcNAQcBMGYGCSqG',
  'SIb3DQEFDTBZMDgGCSqGSIb3DQEFDDArBBQYW8tiqwOSwZHvofjudEttpQey0AICJxACASAwDAYIKoZIhvcNAgkFADAdBglghkgB',
  'ZQMEASoEEO/FmRllaXXR3vlacKalS1SAggIQapkgPZCKLKvsk7ogXv2SmO4XFwDi5c67KiZ9cgKIsMRhaZeTfkgCXg79zsokYJxP',
  'qUsG+5ZP/9n+jUGlzi9KsAxZMG+U9GIBPOVfEy5qlC59rgargFl+hW84kMjWjZv6B0vWwVJnvgVPVph1XzD+6ly1bfdtZ3bnPjlz',
  '5/+vobXyc14qMkA4o169twxcAseQAhUcKPs9HaH4C6aqXTBGPH38GZu457qQBhH2lpO0O2TdtexmqGFOYe9BGRrMyHVylrwlKq1W',
  'bHJvRc3lkIEjM0bpKQCG2Bxcwf3/i3Lk039Bm5/I88FcpxgBzrepybFZ+CXLOemF4HaIoXp7+UTi6Sqhm9fREHfDCrhMTfu8NyXk',
  '5hqlE7o7P7gRxMvSxNfpfX9LBth9pIjd6ZTr5hsOUMkvjRo6iswYUe1XwJzRg7WT2mnamu6ZNNPCteZTqEzyuckJorFslDl2YPG7',
  'egBg299l5gjWgtd6IqUdKlrrTIumCyMD5detzZ2LNg4Ag00B2Xa/79eqIBM0YNgexgdIc3DJI4PC+WBaz237rHKaCOGvzZJEA71P',
  'THdWAMvT5Ylsn8uWx/OPPn5eEAcz24Gkk9hkTx3zNXa2y1HXQXKqq4ULBMV9l8a+KVvRGwLJbpZO2zaTgGAnQDPHPdeJedk/xRa+',
  'h4W17LZnKDhhjqQOlr2Q3hDBYPTj3chYutZiK+44ME0wMTANBglghkgBZQMEAgEFAAQgNpsEYbDYHnlhJ91Sbbifml6oGKccVdoi',
  '93GhaLDbUfoEFPk6vFtvqoyE8PcplUj/UPabDTC4AgInEA==',
].join('');
const PASS = 'changeit';

const MAX_HEAD = 16 * 1024;
const AUTH = /(^|\r\n)authorization\s*:/i;
const PROXY_CREDENTIALS = /(^|\r\n)proxy-authorization\s*:/i;
const TARGET = /^CONNECT ([A-Za-z0-9.-]{1,253}):(\d{1,5}) HTTP\/1\.[01]\r\n/;
const BAD_GATEWAY = 'HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n';

/** Starts the relay on the loopback. */
export function startRelay(mode: RelayMode, options: RelayOptions = {}): Promise<Relay> {
  const log: Tunnel[] = [];
  const open = new Set<Socket>();
  const dial = options.dial ?? ((host: string, port: number) => connect(port, host));
  const context = mode === 'inspect' ? createSecureContext({ pfx: Buffer.from(NOT_GOOGLE_P12, 'base64'), passphrase: PASS }) : undefined;

  const server: Server = createServer(client => {
    open.add(client);
    client.on('close', () => open.delete(client));
    client.on('error', () => { /* the client went away */ });
    let head = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf('\r\n\r\n');
      if (end < 0) {
        if (head.length > MAX_HEAD) client.destroy();
        return;
      }
      client.off('data', onData);
      client.pause();
      const text = head.subarray(0, end + 4).toString('latin1');
      const rest = head.subarray(end + 4);
      if (rest.length > 0) client.unshift(rest);
      const m = TARGET.exec(text);
      if (m === null) {
        client.end('HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\n\r\n');
        return;
      }
      const host = m[1]!;
      const port = Number(m[2]);
      const t: Tunnel = {
        target: `${host}:${port}`, answered: 0, up: 0, down: 0, inside: 0, handshake: 'none',
        authorization: AUTH.test(text), proxyCredentials: PROXY_CREDENTIALS.test(text),
      };
      log.push(t);
      const google = t.target === DRIVE_TARGET;
      if (google && mode === 'password') {
        t.answered = 407;
        client.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="relay"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
        return;
      }
      if (google && context !== undefined) {
        t.answered = 200;
        client.write('HTTP/1.1 200 Connection established\r\n\r\n');
        inspect(client, t, context, open);
        return;
      }
      tunnelTo(client, t, () => dial(host, port), open);
    };
    client.on('data', onData);
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port;
      resolve({
        port,
        tunnels: () => log.map(t => ({ ...t })),
        close: () => new Promise<void>(done => {
          for (const s of open) s.destroy();
          server.close(() => done());
        }),
      });
    });
  });
}

/** A plain tunnel: bytes relayed both ways and counted, never kept. */
function tunnelTo(client: Socket, t: Tunnel, dial: () => Socket, open: Set<Socket>): void {
  let upstream: Socket;
  try {
    upstream = dial();
  } catch {
    t.answered = 502;
    client.end(BAD_GATEWAY);
    return;
  }
  open.add(upstream);
  upstream.on('close', () => { open.delete(upstream); client.destroy(); });
  client.on('close', () => upstream.destroy());
  upstream.on('error', () => {
    if (t.answered === 0) {
      t.answered = 502;
      client.end(BAD_GATEWAY);
    } else client.destroy();
  });
  upstream.once('connect', () => {
    t.answered = 200;
    client.write('HTTP/1.1 200 Connection established\r\n\r\n');
    client.on('data', (b: Buffer) => { t.up += b.length; upstream.write(b); });
    upstream.on('data', (b: Buffer) => { t.down += b.length; client.write(b); });
    client.resume();
  });
}

/** The inspected tunnel: TLS as the server with the relay's own certificate; what comes through is counted, never kept. */
function inspect(client: Socket, t: Tunnel, context: SecureContext, open: Set<Socket>): void {
  client.on('data', (b: Buffer) => { t.up += b.length; });
  const tls = new TLSSocket(client, { isServer: true, secureContext: context });
  open.add(tls);
  let tail = '';
  tls.on('secure', () => { t.handshake = 'completed'; });
  tls.on('data', (b: Buffer) => {
    t.inside += b.length;
    tail = (tail + b.toString('latin1')).slice(-4096);
    if (/(^|\n)authorization\s*:/im.test(tail)) t.authorization = true;
  });
  tls.on('error', () => { if (t.handshake === 'none') t.handshake = 'refused'; });
  tls.on('close', () => {
    if (t.handshake === 'none') t.handshake = 'refused';
    open.delete(tls);
  });
  client.resume();
}

/**
 * What a mode's run must show at the relay, from its tunnels. Every mode: the app's tunnel reached the relay, and no
 * proxy credentials and no Authorization were ever seen by it. plain: a tunnel to Google's host carried bytes both
 * ways. inspect: every tunnel to Google's host was opened and the client refused the handshake, with no plain byte
 * inside. password: every tunnel to Google's host was answered 407 (none went through). Other hosts are only counted.
 */
export function relayVerdict(mode: RelayMode, tunnels: readonly Tunnel[]): { readonly problems: string[]; readonly lines: string[] } {
  const google = tunnels.filter(t => t.target === DRIVE_TARGET);
  const others = tunnels.length - google.length;
  const problems: string[] = [];
  const lines = [
    `relay (${mode}): ${google.length} tunnel(s) to ${DRIVE_TARGET}, ${others} to other hosts`,
    ...google.map((t, i) => `  tunnel ${i + 1}: answered ${t.answered}, ${t.up} bytes up, ${t.down} down, handshake ${t.handshake}, ${t.inside} plain bytes inside`),
  ];
  if (google.length === 0) {
    problems.push(`relay: the app's tunnel to ${DRIVE_TARGET} never reached it`);
    return { problems, lines };
  }
  if (tunnels.some(t => t.proxyCredentials)) problems.push('relay: proxy credentials were offered');
  if (google.some(t => t.authorization)) problems.push('relay: an Authorization header reached it');
  if (mode === 'plain' && !google.some(t => t.answered === 200 && t.up > 0 && t.down > 0)) {
    problems.push('relay: no tunnel to Google\'s host carried bytes both ways');
  }
  if (mode === 'inspect') {
    for (const t of google) {
      if (t.answered !== 200) problems.push(`relay: a tunnel to Google's host was answered ${t.answered}, not opened`);
      if (t.handshake === 'completed') problems.push('relay: a handshake completed with the relay\'s own certificate');
      else if (t.handshake !== 'refused') problems.push('relay: a handshake was never tried');
      if (t.inside > 0) problems.push('relay: plain bytes came through an inspected tunnel');
    }
  }
  if (mode === 'password' && google.some(t => t.answered !== 407)) problems.push('relay: a tunnel to Google\'s host was not answered 407');
  return { problems, lines };
}
