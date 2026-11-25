import { isHlc, tick, type Hlc } from '../sync/merge/hlc.ts';
import type { DeviceRow } from './rows.ts';

// This device's order clock for change lines (design §5.2). Every line a write makes takes the next reading, so
// the lines of one device are strictly ordered by `hlc`, whatever its wall clock does. The last reading is kept
// in a device row, put in the same transaction as the lines that used it, so a restart carries on past them.
// Readings handed out by a write that then stored nothing are simply never used.

/** Device row: the last order-clock reading a stored line carries, as `[t, c]` in JSON. */
export const HLC_LAST = 'hlc_last';

/** The order-clock reading kept on this device, or undefined when none is kept (or it doesn't read). */
export async function storedHlc(db: { readonly device: { get(key: string): Promise<DeviceRow | undefined> } }): Promise<Hlc | undefined> {
  const value = (await db.device.get(HLC_LAST))?.value;
  if (typeof value !== 'string') return undefined;
  try {
    const [t, c] = JSON.parse(value) as unknown[];
    const h = { t, c };
    return isHlc(h) ? h : undefined;
  } catch {
    return undefined;
  }
}

/** The device row keeping a reading. */
export const hlcRow = (h: Hlc): DeviceRow => ({ key: HLC_LAST, value: JSON.stringify([h.t, h.c]) });

/** One write's readings: each line takes the next, after the last reading kept and never before the write's stamp. */
export interface LineClock {
  next(): Hlc;
  /** the last reading handed out, or the one it started from */
  readonly last: Hlc | undefined;
  /** whether any reading was handed out */
  readonly moved: boolean;
}

/** A write's clock, starting after `last`, at the write's own stamp `wallMs`. */
export function lineClock(last: Hlc | undefined, wallMs: number): LineClock {
  let at = last, moved = false;
  return {
    next() {
      at = tick(at, wallMs);
      moved = true;
      return at;
    },
    get last() { return at; },
    get moved() { return moved; },
  };
}

/** A line's `hlc` field from a reading. */
export const hlcField = (h: Hlc): readonly [number, number] => [h.t, h.c];
