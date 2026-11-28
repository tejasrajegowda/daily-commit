// Which sockets the app holds while it runs on the test emulator (Task 4.4). A small script on the
// emulator copies /proc/net/{tcp,tcp6,udp,udp6} into a file every 500 ms until a flag file is removed;
// here the file is read into rows, kept to the app's uid, and judged: no socket at all, or only TCP to
// port 443 at an address www.googleapis.com resolved to on the emulator during the run. Everything goes
// through the adb gate (emulator-5556 only). What is printed: counts, addresses, ports and states.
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

/** `pm list packages -U <id>`: the uid of exactly that id. */
export function uidOf(pmOut: string, id: string): number | undefined {
  for (const line of pmOut.split(/\r?\n/)) {
    const m = /^package:(\S+)\s+uid:(\d+)\s*$/.exec(line.trim());
    if (m !== null && m[1] === id) return Number(m[2]);
  }
  return undefined;
}

export const DRIVE_NAME = 'www.googleapis.com';

/** Every address ping named for www.googleapis.com in the resolve file ("R <ping's first line>"). */
export function resolvedFrom(text: string): Set<string> {
  const out = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^R PING www\.googleapis\.com\s*\(([0-9A-Fa-f:.]+)\)/.exec(line.trim());
    const a = m?.[1] === undefined ? undefined : normalAddress(m[1]);
    if (a !== undefined) out.add(a);
  }
  return out;
}

export type Expect = { readonly kind: 'none' } | { readonly kind: 'google'; readonly resolved: ReadonlySet<string> };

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
 * to port 443 at an address the name resolved to during the run; UDP or a listening socket never passes.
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
  const describe = (r: SocketRow, states: Set<string>) => `${r.proto} ${r.local}:${r.localPort} -> ${r.remote}:${r.remotePort} (${[...states].join(', ')})`;
  const lines = [...distinct.values()].map(d => describe(d.row, d.states));

  if (expect.kind === 'none') {
    if (distinct.size > 0) problems.push(`${distinct.size} socket(s) of the app, where none may be: ${lines.join('; ')}`);
  } else {
    if (expect.resolved.size === 0) problems.push(`${DRIVE_NAME} resolved to nothing during the run, so no socket can be checked against it`);
    if (distinct.size === 0) problems.push('no socket of the app was seen while it was online: the run or the sampler did not work');
    for (const { row: r, states } of distinct.values()) {
      const why: string[] = [];
      if (r.proto === 'udp' || r.proto === 'udp6') why.push('udp');
      if (r.state === '0A') why.push('listening');
      if (r.remotePort !== 443) why.push(`port ${r.remotePort}`);
      if (expect.resolved.size > 0 && !expect.resolved.has(r.remote)) why.push(`${r.remote} is not an address ${DRIVE_NAME} resolved to`);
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
  '  ( while [ -e "$FLAG" ]; do echo "R $(ping -c 1 -W 1 www.googleapis.com 2>&1 | head -n 1)" >> "$RES"; sleep 2; done ) &',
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
