import { isHlc, type BaseRef, type Hlc } from './hlc.ts';

// Reading a change line's order fields (design §5.2). A v2 line carries its order clock `hlc` as [t, c],
// per changed register the values it replaced (`base`: every head its device held, by (hlc, device)), and the payload version its values were written in
// (`pv`). A v1 line, from before sync, is read as v2: its wall time is its clock, what it replaced is not
// known, and its values are payload version 1. That is safe only because every v1 line was made by the
// vault's one origin device, so v1 lines from any other device are refused.

/** The newest line version this merge reads; a line above it comes from a newer app (§5.5 step 5). */
export const READS_LINE_VERSION = 2;

/** The newest payload version this merge reads: the record's `PAYLOAD_VERSION` (a test holds them together). */
export const READS_PAYLOAD_VERSION = 1;

/**
 * The fields of a change line this reader needs. The merge stays pure, so it names the shape here rather
 * than importing the record's line type; the record's `ChangeLine` has exactly these fields.
 */
export interface OrderedLine {
  readonly v: number;
  readonly changed_at: number;
  readonly device: string;
  readonly hlc?: readonly [t: number, c: number];
  readonly base?: Readonly<Record<string, readonly BaseRef[]>>;
  readonly pv?: number;
}

/** A line's place in the order: its clock reading and device, its payload version, and what each field replaced. */
export interface LineStamp {
  readonly at: Hlc;
  readonly device: string;
  readonly pv: number;
  /** per register, the versions it replaced (empty: nothing); undefined on a v1 line, which never wrote it down */
  readonly base: Readonly<Record<string, readonly BaseRef[]>> | undefined;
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
  if (line.base !== undefined && !isBaseMap(line.base)) throw new LineError('a line whose base is not a list of references');
  return { at, device: line.device, pv: line.pv as number, base: line.base };
}

/** Whether a value is a reference to a version: [t, c, device], t and c non-negative safe integers. */
function isBaseRef(value: unknown): value is BaseRef {
  return Array.isArray(value) && value.length === 3 && isHlc({ t: value[0], c: value[1] })
    && typeof value[2] === 'string' && value[2] !== '';
}

/** Whether a line's `base` is a map from register name to a list of references. */
function isBaseMap(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  return Object.values(value).every(refs => Array.isArray(refs) && refs.every(isBaseRef));
}

/** Whether a line may be applied as far as its version goes: a v1 line only from the vault's origin device. */
export function v1Allowed(line: OrderedLine, originDevice: string): boolean {
  return line.v !== 1 || line.device === originDevice;
}
