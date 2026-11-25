import { compareAt, type BaseRef, type Hlc } from './hlc.ts';

// A field's register (design §5.3, rev2 R2-10): the set of versions written to one field (or one composite of
// fields) of one row. Every change names, as its `base`, every version it replaced, by (hlc, device): all the
// heads the editing device held, not only the one it showed, so an edit made while two concurrent values stood
// settles both. A version some change names is superseded; the rest are the heads. Which value shows is chosen among the heads only,
// so an edit that saw a value always replaces it, even when that value's stamp is higher (a device whose clock
// was far ahead). The heads of a set don't depend on the order its versions arrived in, so every device that
// holds the same versions holds the same register.
//
// `covered` keeps every base ever named, not only those naming a version already held: a version that
// arrives late, from a device that never saw its successor, must still not be taken for a head. It grows by
// one small entry per edit.

/** One value written to a field: by which line, when in the order, on which device, and what it replaced. */
export interface Version<V> {
  readonly at: Hlc;
  readonly device: string;
  /** the change line's id: a version is the same version when its line is */
  readonly line: string;
  /** every version this one replaced (the heads its device held); empty for the first value (a create) */
  readonly base: readonly BaseRef[];
  readonly value: V;
}

/** The versions not superseded (sorted by (at, device), then line), and every (at, device) some change replaced (sorted). */
export interface Register<V> {
  readonly heads: readonly Version<V>[];
  readonly covered: readonly BaseRef[];
}

/** A field nothing has been written to yet. */
export const EMPTY: Register<never> = Object.freeze({ heads: Object.freeze([]), covered: Object.freeze([]) });

/** Orders two references by (t, c), then device id as text: the same order as `compareAt`. */
function compareRef(a: BaseRef, b: BaseRef): number {
  return compareAt({ t: a[0], c: a[1] }, a[2], { t: b[0], c: b[1] }, b[2]);
}

function compareVersion(a: Version<unknown>, b: Version<unknown>): number {
  const byStamp = compareAt(a.at, a.device, b.at, b.device);
  return byStamp !== 0 ? byStamp : a.line === b.line ? 0 : a.line < b.line ? -1 : 1;
}

/** Whether a version is the one a reference names. */
function names(ref: BaseRef, v: Version<unknown>): boolean {
  return ref[0] === v.at.t && ref[1] === v.at.c && ref[2] === v.device;
}

/** Whether a sorted list of references holds one. */
function holds(sorted: readonly BaseRef[], ref: BaseRef): boolean {
  let lo = 0, hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const cmp = compareRef(sorted[mid]!, ref);
    if (cmp === 0) return true;
    if (cmp < 0) lo = mid + 1; else hi = mid;
  }
  return false;
}

/** A sorted list with one reference more (or the same list, when it already holds it). */
function withRef(sorted: readonly BaseRef[], ref: BaseRef): readonly BaseRef[] {
  if (holds(sorted, ref)) return sorted;
  const at = sorted.findIndex(r => compareRef(r, ref) > 0);
  const copy = sorted.slice();
  copy.splice(at === -1 ? copy.length : at, 0, [ref[0], ref[1], ref[2]]);
  return copy;
}

/**
 * The register with one more version. Adding a version already held changes nothing (by line id). The new
 * version's base supersedes every head it names; the new version is a head unless some change already named it.
 */
export function add<V>(reg: Register<V>, v: Version<V>): Register<V> {
  if (reg.heads.some(h => h.line === v.line)) return reg;
  const covered = v.base.reduce(withRef, reg.covered);
  let heads = v.base.length === 0 ? reg.heads : reg.heads.filter(h => !v.base.some(ref => names(ref, h)));
  if (!holds(covered, [v.at.t, v.at.c, v.device])) {
    const at = heads.findIndex(h => compareVersion(h, v) > 0);
    const copy = heads.slice();
    copy.splice(at === -1 ? copy.length : at, 0, v);
    heads = copy;
  }
  if (heads.length === reg.heads.length && heads.every((h, i) => h === reg.heads[i]) && covered === reg.covered) return reg;
  return { heads, covered };
}

/** The head with the highest (at, device): the value shown, unless a field's rule chooses among heads. */
export function newestHead<V>(reg: Register<V>): Version<V> | undefined {
  return reg.heads.length === 0 ? undefined : reg.heads[reg.heads.length - 1];
}

/** What a local edit of this field names as its base: every head (in head order); empty when the field holds nothing. */
export function baseFor(reg: Register<unknown>): readonly BaseRef[] {
  return reg.heads.map(h => [h.at.t, h.at.c, h.device] as const);
}
