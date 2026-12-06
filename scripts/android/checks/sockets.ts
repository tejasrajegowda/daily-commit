// Which sockets the app holds while it runs on the test emulator (Task 4.4). A small script on the
// emulator copies /proc/net/{tcp,tcp6,udp,udp6} into a file every 500 ms until a flag file is removed;
// here the file is read into rows, kept to the app's uid, and judged: no socket at all, or only TCP to
// port 443 at an address www.googleapis.com resolved to on the emulator during the run. Everything goes
// through the adb gate (emulator-5556 only). What is printed: counts, addresses, ports and states.
//
// Snapshots miss what lives between two of them: a short connection, a one-shot UDP send, a DNS lookup
// (review R4). So each run also counts the app's packets in the kernel (iptables / ip6tables owner rules on
// the userdebug image, a chain of their own first in OUTPUT): every packet is counted however short-lived it
// is. The counters decide whether the app sent anything; the sampler says to whom.
//
// D-52 REVISED: DriveSync follows the system proxy through a CONNECT tunnel. When the emulator has a proxy set, run c
// also allows TCP to the proxy's own address and port (and counts that port), nothing else. A PAC file can't be
// followed by the check (the proxy it picks isn't known here), so a run with one set fails, saying so.
import { adbOnTestPhone } from '../drive.ts';

export type Proto = 'tcp' | 'tcp6' | 'udp' | 'udp6';
const PROTOS: readonly Proto[] = ['tcp', 'tcp6', 'udp', 'udp6'];

export interface SocketRow {
  readonly proto: Proto;
  readonly local: string;
  readonly localPort: number;
  readonly remote: string;
  readonly remotePort: number;
  /** The kernel's state in hex as printed: 01 established, 0A listening, … */
  readonly state: string;
  readonly uid: number;
  readonly inode: number;
}

export interface Sample {
  /** Seconds since the emulator booted, from /proc/uptime. */
  readonly at: number;
  readonly rows: readonly SocketRow[];
  /** All four tables and the end mark were written. */
  readonly complete: boolean;
}

const STATES: Readonly<Record<string, string>> = {
  '01': 'established', '02': 'syn-sent', '03': 'syn-recv', '04': 'fin-wait1', '05': 'fin-wait2', '06': 'time-wait',
  '07': 'close', '08': 'close-wait', '09': 'last-ack', '0A': 'listening', '0B': 'closing', '0C': 'new-syn-recv',
};

/** Groups of hex digits without leading zeros, joined by colons: one written form for every IPv6 address. */
function v6(bytes: readonly number[]): string {
  const groups: string[] = [];
  for (let i = 0; i < 16; i += 2) groups.push((((bytes[i] ?? 0) << 8) | (bytes[i + 1] ?? 0)).toString(16));
  return groups.join(':');
}

/**
 * An address as /proc/net prints it: IPv4 as 8 hex digits of one 32-bit word in the CPU's (little-endian)
 * order, IPv6 as 4 such words. An IPv4 address carried in IPv6 (::ffff:a.b.c.d) reads as IPv4.
 */
export function hexAddress(hex: string): string {
  if (!/^(?:[0-9A-Fa-f]{8}|[0-9A-Fa-f]{32})$/.test(hex)) throw new Error('not an address');
  const bytes: number[] = [];
  for (let w = 0; w < hex.length; w += 8) {
    const word = hex.slice(w, w + 8);
    for (let b = 6; b >= 0; b -= 2) bytes.push(parseInt(word.slice(b, b + 2), 16));
  }
  if (bytes.length === 4) return bytes.join('.');
  const mapped = bytes.slice(0, 10).every(b => b === 0) && bytes[10] === 0xff && bytes[11] === 0xff;
  return mapped ? bytes.slice(12).join('.') : v6(bytes);
}

/** An address as written by a tool (ping), in the same form as hexAddress gives. Undefined when it isn't one. */
export function normalAddress(text: string): string | undefined {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(text)) return text.split('.').every(p => Number(p) <= 255) ? text.split('.').map(Number).join('.') : undefined;
  if (!/^[0-9A-Fa-f:]+$/.test(text) || !text.includes(':')) return undefined;
  const halves = text.split('::');
  if (halves.length > 2) return undefined;
  const head = halves[0] === '' ? [] : (halves[0] ?? '').split(':');
  const tail = halves.length === 2 ? (halves[1] === '' ? [] : (halves[1] ?? '').split(':')) : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  const groups = [...head, ...Array<string>(Math.max(fill, 0)).fill('0'), ...tail];
  if (groups.length !== 8 || groups.some(g => !/^[0-9A-Fa-f]{1,4}$/.test(g))) return undefined;
  const bytes = groups.flatMap(g => { const n = parseInt(g, 16); return [n >> 8, n & 0xff]; });
  const mapped = bytes.slice(0, 10).every(b => b === 0) && bytes[10] === 0xff && bytes[11] === 0xff;
  return mapped ? bytes.slice(12).join('.') : v6(bytes);
}

const ROW = /^\s*\d+:\s+([0-9A-Fa-f]+):([0-9A-Fa-f]{4})\s+([0-9A-Fa-f]+):([0-9A-Fa-f]{4})\s+([0-9A-Fa-f]{2})\s+\S+\s+\S+\s+\S+\s+(\d+)\s+\d+\s+(\d+)/;

/** One /proc/net table: its header is skipped; a row that doesn't read is an error, not a socket left out. */
export function parseProcNet(text: string, proto: Proto): SocketRow[] {
  const rows: SocketRow[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!/^\s*\d+:/.test(line)) continue;
    const m = ROW.exec(line);
    if (m === null) throw new Error(`${proto}: a row that does not read`);
    rows.push({
      proto,
      local: hexAddress(m[1] ?? ''),
      localPort: parseInt(m[2] ?? '', 16),
      remote: hexAddress(m[3] ?? ''),
      remotePort: parseInt(m[4] ?? '', 16),
      state: (m[5] ?? '').toUpperCase(),
      uid: Number(m[6]),
      inode: Number(m[7]),
    });
  }
  return rows;
}

/** The sampler's file: "@ <uptime>", then "== <table>" and the table, four times, then "== end"; "done" when it stopped. */
export function parseSamples(text: string): { readonly samples: Sample[]; readonly finished: boolean } {
  const samples: Sample[] = [];
  const lines = text.split(/\r?\n/);
  let finished = false;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    if (line.trim() === 'done') { finished = true; i++; continue; }
    const head = /^@ (\d+(?:\.\d+)?)$/.exec(line.trim());
    if (head === null) { i++; continue; }
    const at = Number(head[1]);
    i++;
    const seen = new Set<string>();
    const rows: SocketRow[] = [];
    let ended = false;
    let table: Proto | undefined;
    let body: string[] = [];
    const flush = () => { if (table !== undefined) rows.push(...parseProcNet(body.join('\n'), table)); body = []; };
    while (i < lines.length && !/^@ /.test(lines[i] ?? '') && (lines[i] ?? '').trim() !== 'done') {
      const l = lines[i] ?? '';
      const mark = /^== (\w+)$/.exec(l.trim());
      if (mark !== null) {
        flush();
        if (mark[1] === 'end') { ended = true; table = undefined; }
        else if ((PROTOS as readonly string[]).includes(mark[1] ?? '')) { table = mark[1] as Proto; seen.add(table); }
        else table = undefined;
      } else if (table !== undefined) body.push(l);
      i++;
    }
    flush();
    samples.push({ at, rows, complete: ended && PROTOS.every(p => seen.has(p)) });
  }
  return { samples, finished };
}

/** Android gives each user a range of this many uids: user N's uids are N * PER_USER_RANGE and up. */
const PER_USER_RANGE = 100_000;

/**
 * `pm list packages -U <id>`: the uid of exactly that id for one Android user (0, the user every check runs in).
 * With a second user holding the app (the pair check makes one), pm prints every user's uid, comma-separated
 * (`uid:10174,1010174`); an app held only by another user is not installed for the checks.
 */
export function uidOf(pmOut: string, id: string, user = 0): number | undefined {
  for (const line of pmOut.split(/\r?\n/)) {
    const m = /^package:(\S+)\s+uid:(\d+(?:,\d+)*)\s*$/.exec(line.trim());
    if (m === null || m[1] !== id) continue;
    const uid = m[2]!.split(',').map(Number).find(n => Math.floor(n / PER_USER_RANGE) === user);
    if (uid !== undefined) return uid;
  }
  return undefined;
}

export const DRIVE_NAME = 'www.googleapis.com';

/** Every address ping named for `name` (www.googleapis.com unless named) in a resolve file ("R <ping's first line>"). */
export function resolvedFrom(text: string, name: string = DRIVE_NAME): Set<string> {
  const out = new Set<string>();
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const line = new RegExp(`^R PING ${escaped}\\s*\\(([0-9A-Fa-f:.]+)\\)`);
  for (const raw of text.split(/\r?\n/)) {
    const m = line.exec(raw.trim());
    const a = m?.[1] === undefined ? undefined : normalAddress(m[1]);
    if (a !== undefined) out.add(a);
  }
  return out;
}

/** The system proxy, read on the emulator: http_proxy (host:port), then the PAC file's address. */
export const PROXY_SETTINGS = 'settings get global http_proxy; settings get global global_proxy_pac_url';

export type ProxySetting =
  | { readonly kind: 'none' }
  | { readonly kind: 'fixed'; readonly host: string; readonly port: number }
  /** a PAC file: the proxy it picks can't be known here, so the check can't judge the run */
  | { readonly kind: 'pac' }
  /** a setting the check doesn't read (fails closed) */
  | { readonly kind: 'unreadable' };

/** A host name or an IPv4 address, as the check passes it to ping: letters, digits, dots and dashes only. */
const HOST = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,252})$/;
const unset = (v: string | undefined) => v === undefined || v === '' || v === 'null' || v === ':0';

/** What PROXY_SETTINGS printed: no proxy, a fixed host and port, a PAC file, or something unreadable. */
export function proxyFrom(out: string): ProxySetting {
  const [http, pac] = out.split(/\r?\n/).map(l => l.trim());
  if (!unset(pac)) return { kind: 'pac' };
  if (unset(http)) return { kind: 'none' };
  const m = /^([^:\s]+):(\d{1,5})$/.exec(http ?? '');
  const port = Number(m?.[2]);
  if (m === null || !HOST.test(m[1] ?? '') || !Number.isInteger(port) || port < 1 || port > 65535) return { kind: 'unreadable' };
  return { kind: 'fixed', host: m[1] ?? '', port };
}

/** The command that looks `host` up once in each family, written as the sampler's resolve file is. A checked name only. */
export function resolveCommand(host: string): string {
  if (!HOST.test(host)) throw new Error('not a host name');
  return `echo "R $(ping -c 1 -W 1 ${host} 2>&1 | head -n 1)"; echo "R $(ping6 -n -c 1 -W 1 ${host} 2>&1 | head -n 1)"`;
}

/** The proxy's addresses: an address as it is; a name, every address ping found for it (resolveCommand's output). */
export function proxyAddresses(host: string, resolved: string): Set<string> {
  const literal = normalAddress(host);
  return literal !== undefined ? new Set([literal]) : resolvedFrom(resolved, host);
}

/** The system proxy DriveSync tunnels through: its addresses and its port. */
export interface Proxied { readonly addresses: ReadonlySet<string>; readonly port: number }

export type Expect = { readonly kind: 'none' } | { readonly kind: 'google'; readonly resolved: ReadonlySet<string>; readonly proxy?: Proxied };

export interface Verdict {
  readonly problems: string[];
  /** Distinct sockets of the app seen over the run. */
  readonly appSockets: number;
  readonly samples: number;
  readonly seconds: number;
  readonly maxGap: number;
  /** Every distinct socket of the app, one line each (addresses, ports, states; nothing else). */
  readonly lines: string[];
}

const MIN_SAMPLES = 10;
const MAX_GAP_S = 1.5;

/**
 * The run's verdict, for the app's uid (two when a reinstall gave it a new one). The sampler must have worked (enough complete samples, no stall) or the check proves
 * nothing and fails. 'none': no socket of the app's uid at any time. 'google': at least one, and each is TCP
 * to port 443 at an address the name resolved to during the run, or (a system proxy set) TCP to the proxy's
 * address and port; UDP or a listening socket never passes.
 */
export function judgeSockets(samples: readonly Sample[], uid: number | readonly number[], expect: Expect): Verdict {
  const uids = new Set(typeof uid === 'number' ? [uid] : uid);
  const problems: string[] = [];
  if (uids.size === 0) problems.push('the uid of the app is not known');
  const incomplete = samples.filter(s => !s.complete).length;
  if (samples.length < MIN_SAMPLES) problems.push(`sampler: ${samples.length} samples (at least ${MIN_SAMPLES} needed)`);
  if (incomplete > 0) problems.push(`sampler: ${incomplete} incomplete sample(s)`);
  let maxGap = 0;
  for (let k = 1; k < samples.length; k++) maxGap = Math.max(maxGap, (samples[k]?.at ?? 0) - (samples[k - 1]?.at ?? 0));
  if (maxGap > MAX_GAP_S) problems.push(`sampler: a gap of ${maxGap.toFixed(1)} s between samples (at most ${MAX_GAP_S} s)`);
  const seconds = samples.length > 1 ? (samples[samples.length - 1]?.at ?? 0) - (samples[0]?.at ?? 0) : 0;

  const distinct = new Map<string, { row: SocketRow; states: Set<string> }>();
  for (const s of samples) {
    for (const r of s.rows) {
      if (!uids.has(r.uid)) continue;
      const key = `${r.proto} ${r.local}:${r.localPort} ${r.remote}:${r.remotePort} ${r.inode}`;
      const got = distinct.get(key) ?? { row: r, states: new Set<string>() };
      got.states.add(STATES[r.state] ?? r.state);
      distinct.set(key, got);
    }
  }
  // the tables were read: the emulator always holds a dozen or more sockets of its own (R4: a blank table is no proof)
  const blank = samples.filter(s => s.complete && s.rows.length === 0).length;
  if (blank > 0) problems.push(`sampler: ${blank} sample(s) with no socket of any app at all: the tables were not readable`);
  const describe = (r: SocketRow, states: Set<string>) => `${r.proto} ${r.local}:${r.localPort} -> ${r.remote}:${r.remotePort} (${[...states].join(', ')})`;
  const lines = [...distinct.values()].map(d => describe(d.row, d.states));

  if (expect.kind === 'none') {
    if (distinct.size > 0) problems.push(`${distinct.size} socket(s) of the app, where none may be: ${lines.join('; ')}`);
  } else {
    if (expect.resolved.size === 0) problems.push(`${DRIVE_NAME} resolved to nothing during the run, so no socket can be checked against it`);
    const proxy = expect.proxy;
    if (proxy !== undefined && proxy.addresses.size === 0) problems.push('the proxy resolved to nothing, so no socket can be checked against it');
    if (distinct.size === 0) problems.push('no socket of the app was seen while it was online: the run or the sampler did not work');
    for (const { row: r, states } of distinct.values()) {
      // the resolver hands its socket to the app's uid for the app's own lookups (the Drive host's): reported above, allowed
      if ((r.proto === 'udp' || r.proto === 'udp6') && r.remotePort === 53 && r.state !== '0A') continue;
      const why: string[] = [];
      if (r.proto === 'udp' || r.proto === 'udp6') why.push('udp');
      if (r.state === '0A') why.push('listening');
      // the one other peer allowed: the system proxy DriveSync tunnels through, at its own port
      const toProxy = proxy !== undefined && r.remotePort === proxy.port && proxy.addresses.has(r.remote);
      if (!toProxy) {
        if (r.remotePort !== 443) why.push(`port ${r.remotePort}`);
        if (expect.resolved.size > 0 && !expect.resolved.has(r.remote)) {
          why.push(`${r.remote} is not an address ${DRIVE_NAME}${proxy !== undefined ? ' or the proxy' : ''} resolved to`);
        }
      }
      if (why.length) problems.push(`${describe(r, states)}: ${why.join(', ')}`);
    }
  }
  return { problems, appSockets: distinct.size, samples: samples.length, seconds, maxGap, lines };
}

// ---- on the emulator ----

const DIR = '/data/local/tmp';
export const FLAG = `${DIR}/dc-sockets.on`;
export const OUT = `${DIR}/dc-sockets.txt`;
export const RESOLVE_OUT = `${DIR}/dc-resolve.txt`;
export const SCRIPT_PATH = `${DIR}/dc-sockets.sh`;

/** The script pushed to the emulator. `resolve` as its argument also asks for www.googleapis.com every 2 s. */
export const SAMPLER_SCRIPT = [
  '#!/system/bin/sh',
  '# Copies the socket tables every 500 ms while the flag file exists.',
  `FLAG=${FLAG}`,
  `OUT=${OUT}`,
  `RES=${RESOLVE_OUT}`,
  ': > "$OUT"',
  ': > "$RES"',
  'if [ "$1" = resolve ]; then',
  '  ( while [ -e "$FLAG" ]; do echo "R $(ping -c 1 -W 1 www.googleapis.com 2>&1 | head -n 1)" >> "$RES"; echo "R $(ping6 -n -c 1 -W 1 www.googleapis.com 2>&1 | head -n 1)" >> "$RES"; sleep 2; done ) &',
  'fi',
  'while [ -e "$FLAG" ]; do',
  '  read up idle < /proc/uptime',
  '  { echo "@ $up"; for t in tcp tcp6 udp udp6; do echo "== $t"; cat /proc/net/$t; done; echo "== end"; } >> "$OUT"',
  '  sleep 0.5',
  'done',
  'echo done >> "$OUT"',
  '',
].join('\n');

function sh(command: string, timeoutMs = 30_000): { readonly code: number; readonly out: string } {
  return adbOnTestPhone(['shell', command], timeoutMs);
}

/** Pushes the script (from a file of the run's own) and starts it in the background on the emulator. */
export function startSampler(localScript: string, resolve: boolean): void {
  const pushed = adbOnTestPhone(['push', localScript, SCRIPT_PATH], 60_000);
  if (pushed.code !== 0) throw new Error('the sampler script could not be pushed');
  sh(`rm -f ${OUT} ${RESOLVE_OUT}; touch ${FLAG}`);
  const started = sh(`nohup sh ${SCRIPT_PATH}${resolve ? ' resolve' : ''} > /dev/null 2>&1 < /dev/null &`);
  if (started.code !== 0) throw new Error('the sampler did not start');
}

/** Removes the flag, waits for the script's "done" (10 s at most), and reads both files. */
export function stopSampler(wait: (ms: number) => void): { readonly samples: string; readonly resolved: string } {
  sh(`rm -f ${FLAG}`);
  for (let k = 0; k < 20; k++) {
    wait(500);
    if (sh(`tail -n 1 ${OUT}`).out.trim() === 'done') break;
  }
  const samples = adbOnTestPhone(['shell', `cat ${OUT}`], 120_000).out;
  const resolved = sh(`cat ${RESOLVE_OUT}`).out;
  sh(`rm -f ${OUT} ${RESOLVE_OUT} ${SCRIPT_PATH}`);
  return { samples, resolved };
}

// ---- byte counters (R4) ----

export const COUNT_CHAIN = 'dc_count';
/** The control: root's own packets (the check pings the loopback as root), so a counter that never counts fails the run. */
export const CONTROL_UID = 0;
const FAMILIES = [{ tool: 'iptables', family: 4 }, { tool: 'ip6tables', family: 6 }] as const;

/** The chain, first in OUTPUT for both families, emptied, with the control rule. Idempotent. */
export function counterStart(): string {
  return FAMILIES.map(({ tool: t }) => `${t} -w -N ${COUNT_CHAIN} 2>/dev/null; ${t} -w -F ${COUNT_CHAIN}; `
    + `${t} -w -C OUTPUT -j ${COUNT_CHAIN} 2>/dev/null || ${t} -w -I OUTPUT 1 -j ${COUNT_CHAIN}; `
    + `${t} -w -A ${COUNT_CHAIN} -m owner --uid-owner ${CONTROL_UID}`).join('; ');
}

/**
 * The rules for one uid of the app: TCP 443, DNS over UDP and TCP, the system proxy's port when one is set (and isn't
 * 443), and everything. They count and pass every packet.
 */
export function counterAdd(uid: number, proxyPort?: number): string {
  if (!Number.isInteger(uid) || uid < 1) throw new Error('not a uid');
  if (proxyPort !== undefined && (!Number.isInteger(proxyPort) || proxyPort < 1 || proxyPort > 65535)) throw new Error('not a port');
  const proxied = proxyPort !== undefined && proxyPort !== 443 ? proxyPort : undefined;
  return FAMILIES.map(({ tool: t }) => [
    `${t} -w -A ${COUNT_CHAIN} -p tcp -m owner --uid-owner ${uid} --dport 443`,
    `${t} -w -A ${COUNT_CHAIN} -p udp -m owner --uid-owner ${uid} --dport 53`,
    `${t} -w -A ${COUNT_CHAIN} -p tcp -m owner --uid-owner ${uid} --dport 53`,
    ...(proxied !== undefined ? [`${t} -w -A ${COUNT_CHAIN} -p tcp -m owner --uid-owner ${uid} --dport ${proxied}`] : []),
    `${t} -w -A ${COUNT_CHAIN} -m owner --uid-owner ${uid}`,
  ].join('; ')).join('; ');
}

/** The control's packets: a ping of the loopback in each family, sent as root. */
export const COUNTER_CONTROL = 'ping -c 2 -W 1 127.0.0.1 > /dev/null 2>&1; ping6 -c 2 -W 1 ::1 > /dev/null 2>&1; true';

/** Every rule of the chain with its counters, each family under its own mark. */
export function counterRead(): string {
  return `${FAMILIES.map(({ tool: t, family }) => `echo '== v${family}'; ${t} -w -S ${COUNT_CHAIN} -v`).join('; ')}; echo '== end'`;
}

/** The chain out of OUTPUT and gone, both families. Safe to run when it is not there. */
export function counterStop(): string {
  return FAMILIES.map(({ tool: t }) => `${t} -w -D OUTPUT -j ${COUNT_CHAIN} 2>/dev/null; ${t} -w -F ${COUNT_CHAIN} 2>/dev/null; ${t} -w -X ${COUNT_CHAIN} 2>/dev/null`).join('; ') + '; true';
}

export interface CounterRow {
  readonly family: 4 | 6;
  readonly uid: number;
  readonly proto: string | undefined;
  readonly dport: number | undefined;
  readonly packets: number;
  readonly bytes: number;
}

/** The chain's rules as `-S -v` prints them (`-A dc_count … --uid-owner N … -c packets bytes`), by family. */
export function parseCounters(text: string): CounterRow[] {
  const rows: CounterRow[] = [];
  let family: 4 | 6 | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const mark = /^== (v4|v6|end)$/.exec(line);
    if (mark !== null) { family = mark[1] === 'v4' ? 4 : mark[1] === 'v6' ? 6 : undefined; continue; }
    if (family === undefined || !line.startsWith(`-A ${COUNT_CHAIN} `)) continue;
    const uid = /--uid-owner (\d+)\b/.exec(line);
    const counted = /-c (\d+) (\d+)\b/.exec(line);
    if (uid === null || counted === null) throw new Error(`counters: a rule that does not read (v${family})`);
    const proto = /-p (\w+)\b/.exec(line)?.[1];
    const dport = /--dport (\d+)\b/.exec(line)?.[1];
    rows.push({ family, uid: Number(uid[1]), proto, dport: dport === undefined ? undefined : Number(dport), packets: Number(counted[1]), bytes: Number(counted[2]) });
  }
  return rows;
}

/**
 * The counters' verdict for the app's uids. The control must have counted in both families (or the rules count
 * nothing and prove nothing), and every uid of the app must have had its rules from the start. 'none': not one
 * packet of the app. 'google': some, and every one TCP 443, a DNS lookup, or (a system proxy set) TCP to the proxy's
 * port (the sampler checks the addresses).
 */
export function judgeCounters(rows: readonly CounterRow[], uids: readonly number[], expect: 'none' | 'google', proxyPort?: number): { readonly problems: string[]; readonly lines: string[] } {
  const proxied = proxyPort !== undefined && proxyPort !== 443 ? proxyPort : undefined;
  const problems: string[] = [];
  const lines: string[] = [];
  if (uids.length === 0) problems.push('counters: the uid of the app is not known');
  for (const family of [4, 6] as const) {
    const control = rows.filter(r => r.family === family && r.uid === CONTROL_UID && r.proto === undefined);
    if (control.length !== 1 || (control[0]?.packets ?? 0) === 0) problems.push(`counters: the IPv${family} control (a ping as root) was not counted, so the counters prove nothing`);
  }
  let sent = 0;
  let other = 0;
  for (const uid of uids) {
    for (const family of [4, 6] as const) {
      const of = (proto?: string, dport?: number) => rows.find(r => r.family === family && r.uid === uid && r.proto === proto && r.dport === dport);
      const all = of();
      if (all === undefined) { problems.push(`counters: no IPv${family} counter for uid ${uid} (it changed after the counters started)`); continue; }
      const tls = of('tcp', 443)?.packets ?? 0;
      const dns = (of('udp', 53)?.packets ?? 0) + (of('tcp', 53)?.packets ?? 0);
      const viaProxy = proxied === undefined ? 0 : of('tcp', proxied)?.packets ?? 0;
      const rest = Math.max(0, all.packets - tls - dns - viaProxy);
      lines.push(`IPv${family} uid ${uid}: ${all.packets} packet(s), ${all.bytes} bytes (TCP 443 ${tls}, DNS ${dns}, ${proxied === undefined ? '' : `proxy ${viaProxy}, `}other ${rest})`);
      sent += all.packets;
      other += rest;
      if (expect === 'none' && all.packets > 0) problems.push(`counters: the app sent ${all.packets} packet(s) over IPv${family} (TCP 443 ${tls}, DNS ${dns}, other ${rest}) where none may be`);
    }
  }
  if (expect === 'google') {
    if (uids.length > 0 && sent === 0) problems.push('counters: the app sent nothing while it was online: the run did not reach Drive');
    if (other > 0) problems.push(`counters: the app sent ${other} packet(s) that were not TCP 443${proxied === undefined ? '' : ' to Google or the proxy'} or a DNS lookup`);
  }
  return { problems, lines };
}
