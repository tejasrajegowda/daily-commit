// The month files' cursor (design §2.4), by storing number (sync design §5.5 step 6). A month file in
// backup/log/ holds the timed lines of one run of storing numbers, `from <= seq < before`: lines are
// numbered when this device stores them, so a line received late with an old time is still stored after
// every line before it, and lands in the latest copy until a later file takes it. Nothing here imports
// the rest of record/, so schema 3's upgrade can turn a cursor kept by plain time into this one.

/** Device row: the cursor, as JSON. */
export const LOG_ARCHIVE = 'log_archive';

export interface LogRange {
  readonly name: string;
  /** its file holds the timed lines with `from <= seq < before` (a line with no plain time is never in one) */
  readonly from: number;
  readonly before: number;
  readonly sha256: string;
}

export interface LogCursor {
  /** new at every restore, so a lock sealed before it can tell the record was replaced */
  readonly gen: string;
  /** timed lines numbered before this are in month files; null: none are */
  readonly before: number | null;
  readonly ranges: readonly LogRange[];
  /** listed files that still hold words a delete for good wiped: each is sealed again under a new name */
  readonly rewrite: readonly string[];
  /** files a rewrite replaced: removed once a latest naming their replacements is written */
  readonly retired: readonly string[];
  /** retired files whose removal failed: tried again after each latest written, never a reason to write one */
  readonly unremoved: readonly string[];
}

export const NO_CURSOR: LogCursor = { gen: '', before: null, ranges: [], rewrite: [], retired: [], unremoved: [] };

/** Marks a cursor kept by storing number; one without it was kept by plain time (before schema 3). */
const BY = 'seq';

type Stored = LogCursor & { readonly by: string | undefined };

const names = (x: unknown): readonly string[] | undefined =>
  x === undefined ? [] : Array.isArray(x) && x.every(s => typeof s === 'string') ? x : undefined;

/** The row as stored, either kind, or undefined when it is missing or isn't a cursor. */
function readStored(raw: unknown): Stored | undefined {
  if (typeof raw !== 'string') return undefined;
  try {
    const c = JSON.parse(raw) as Partial<Stored>;
    const ranges = Array.isArray(c.ranges) && c.ranges.every(r => typeof r?.name === 'string' && typeof r.from === 'number' && typeof r.before === 'number' && typeof r.sha256 === 'string') ? c.ranges : undefined;
    const rewrite = names(c.rewrite), retired = names(c.retired), unremoved = names(c.unremoved);
    if (typeof c.gen !== 'string' || !(c.before === null || typeof c.before === 'number') || !ranges || !rewrite || !retired || !unremoved) return undefined;
    return { by: typeof c.by === 'string' ? c.by : undefined, gen: c.gen, before: c.before, ranges, rewrite, retired, unremoved };
  } catch {
    return undefined;
  }
}

/**
 * The cursor row. One kept by plain time that schema 3's upgrade didn't turn (it can't be read by storing
 * number) is not trusted: it keeps no range, so latest carries every line until new files hold them, and
 * every file it named is retired, removed once a latest no longer names it.
 */
export function parseCursor(raw: unknown): LogCursor {
  const c = readStored(raw);
  if (!c) return NO_CURSOR;
  const { by, ...cursor } = c;
  if (by === BY) return cursor;
  const named = [...new Set([...c.ranges.map(r => r.name), ...c.rewrite, ...c.retired, ...c.unremoved])];
  return { ...NO_CURSOR, gen: c.gen, retired: named };
}

export const cursorValue = (c: LogCursor): string =>
  JSON.stringify({ by: BY, gen: c.gen, before: c.before, ranges: c.ranges, rewrite: c.rewrite, retired: c.retired, unremoved: c.unremoved });

/** Turns a cursor kept by plain time into one by storing number, as schema 3's upgrade numbers the lines. */
export interface CursorTurn {
  /** each line, in the order the upgrade numbers them, with the number it got */
  see(at: number | undefined, seq: number): void;
  /** the turned cursor's row */
  value(): string;
}

/**
 * At schema 3's upgrade, before any line is received: a cursor kept by plain time (each file holding the
 * lines with `from <= at < before`) becomes one by storing number. The upgrade numbers lines by plain
 * time, so each file's lines take one run of numbers; a file whose lines are all gone keeps an empty
 * run. The copy's lines start at the first timed line no file holds. Undefined when there is nothing
 * to turn: no cursor, or one already by storing number.
 */
export function turnCursor(raw: unknown): CursorTurn | undefined {
  const old = readStored(raw);
  if (!old || old.by === BY) return undefined;
  const runs = old.ranges.map(() => ({ first: undefined as number | undefined, last: undefined as number | undefined }));
  let uncovered: number | undefined, lastTimed: number | undefined;
  return {
    see(at, seq) {
      if (at === undefined) return;                       // never in a month file
      lastTimed = seq;
      let covered = false;
      old.ranges.forEach((r, i) => {
        const run = runs[i];
        if (!run || at < r.from || at >= r.before) return;
        covered = true;
        run.first ??= seq;
        run.last = seq;
      });
      if (!covered) uncovered ??= seq;
    },
    value() {
      const ranges = old.ranges.map((r, i) => {
        const run = runs[i];
        return run?.first === undefined || run.last === undefined
          ? { name: r.name, from: 0, before: 0, sha256: r.sha256 }
          : { name: r.name, from: run.first, before: run.last + 1, sha256: r.sha256 };
      });
      const before = old.before === null ? null : uncovered ?? (lastTimed === undefined ? null : lastTimed + 1);
      return cursorValue({ gen: old.gen, before, ranges, rewrite: old.rewrite, retired: old.retired, unremoved: old.unremoved });
    },
  };
}
