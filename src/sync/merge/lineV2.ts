import { isHlc, type BaseRef, type Hlc } from './hlc.ts';

// Reading a change line's order fields (design §5.2). A v2 line carries its order clock `hlc` as [t, c],
// per changed field the value it replaced (`base`), and the payload version its values were written in
// (`pv`). A v1 line, from before sync, is read as v2: its wall time is its clock, what it replaced is not
// known, and its values are payload version 1. That is safe only because every v1 line was made by the
// vault's one origin device, so v1 lines from any other device are refused.

/**
 * The fields of a change line this reader needs. The merge stays pure, so it names the shape here rather
 * than importing the record's line type; the record's `ChangeLine` has exactly these fields.
 */
export interface OrderedLine {
  readonly v: number;
  readonly changed_at: number;
  readonly device: string;
  readonly hlc?: readonly [t: number, c: number];
  readonly base?: Readonly<Record<string, BaseRef | null>>;
  readonly pv?: number;
}

/** A line's place in the order: its clock reading and device, its payload version, and what each field replaced. */
export interface LineStamp {
  readonly at: Hlc;
  readonly device: string;
  readonly pv: number;
  /** undefined on a v1 line: what it replaced was never written down */
  readonly base: Readonly<Record<string, BaseRef | null>> | undefined;
}

/** A line whose order fields don't make sense: it is never applied. */
export class LineError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LineError';
  }
}

/** The order fields of a line, v1 read as v2. Throws `LineError` for a v2 line missing them or holding nonsense. */
export function stampOf(line: OrderedLine): LineStamp {
  if (line.v === 1) return { at: { t: line.changed_at, c: 0 }, device: line.device, pv: 1, base: undefined };
  const at = line.hlc === undefined ? undefined : { t: line.hlc[0], c: line.hlc[1] };
  if (!isHlc(at)) throw new LineError('a line without a readable clock');
  if (!Number.isSafeInteger(line.pv) || (line.pv as number) < 1) throw new LineError('a line without a payload version');
  return { at, device: line.device, pv: line.pv as number, base: line.base };
}

/** Whether a line may be applied as far as its version goes: a v1 line only from the vault's origin device. */
export function v1Allowed(line: OrderedLine, originDevice: string): boolean {
  return line.v !== 1 || line.device === originDevice;
}
