// The order clock for change lines (design §5.2): a hybrid logical clock. Each line's `hlc` is the later of
// the device's wall time and one step past every stamp it has seen, so lines order the same way on every
// device whatever their wall clocks say. It orders lines and nothing else: what time a change was really
// made stays in the line's `changed_at`.

/** A clock reading: wall-clock milliseconds `t`, and a counter `c` for steps within one `t`. */
export interface Hlc {
  readonly t: number;
  readonly c: number;
}

/** What a change names as the value it replaced: that value's line by (hlc, device), never by hlc alone. */
export type BaseRef = readonly [t: number, c: number, device: string];

/**
 * The drift guard: a stamp seen from another device is applied, but moves this device's clock no further
 * than one day past its own wall time, so one device with its clock far ahead can't hold everyone's order
 * clock there for good.
 */
export const DRIFT_MS = 86_400_000;

/** Whether a value is a clock reading: two non-negative safe integers. */
export function isHlc(value: unknown): value is Hlc {
  if (typeof value !== 'object' || value === null) return false;
  const { t, c } = value as { t?: unknown; c?: unknown };
  return Number.isSafeInteger(t) && Number.isSafeInteger(c) && (t as number) >= 0 && (c as number) >= 0;
}

/** Orders two readings by `t`, then `c`. */
export function compareHlc(a: Hlc, b: Hlc): number {
  return a.t !== b.t ? (a.t < b.t ? -1 : 1) : a.c !== b.c ? (a.c < b.c ? -1 : 1) : 0;
}

/** Orders two lines by their readings, then by device id as text, so no two devices ever tie. */
export function compareAt(a: Hlc, ad: string, b: Hlc, bd: string): number {
  const byClock = compareHlc(a, b);
  if (byClock !== 0) return byClock;
  return ad === bd ? 0 : ad < bd ? -1 : 1;
}

/** The reading for a line made on this device: after the last one, even when the wall clock went back. */
export function tick(last: Hlc | undefined, wallMs: number): Hlc {
  if (last === undefined || wallMs > last.t) return { t: wallMs, c: 0 };
  return { t: last.t, c: last.c + 1 };
}

/**
 * This device's clock after seeing another device's line: past both the last reading and the one seen,
 * except that a reading more than `DRIFT_MS` ahead of the wall clock counts only as wall + `DRIFT_MS`.
 */
export function receive(last: Hlc | undefined, seen: Hlc, wallMs: number): Hlc {
  const cap = wallMs + DRIFT_MS;
  const s: Hlc = seen.t > cap ? { t: cap, c: 0 } : seen;
  const t = Math.max(wallMs, s.t, last?.t ?? wallMs);
  const fromLast = last !== undefined && last.t === t ? last.c + 1 : 0;
  const fromSeen = s.t === t ? s.c + 1 : 0;
  return { t, c: Math.max(fromLast, fromSeen) };
}
