import type { JoinChannel } from '../../src/sync/keys/joinFlow.ts';

// A stand-in for the Drive folder the join messages travel through: a map of names to bytes, copied
// in and out so no side can change what another holds. Tests reach into `files` to play whoever
// controls the folder: read everything, swap a message, remove one.

export class FakeChannel implements JoinChannel {
  readonly files = new Map<string, Uint8Array>();
  /** every name ever written, in order */
  readonly written: string[] = [];

  async put(name: string, bytes: Uint8Array): Promise<void> {
    this.files.set(name, bytes.slice());
    this.written.push(name);
  }

  async get(name: string): Promise<Uint8Array | undefined> {
    return this.files.get(name)?.slice();
  }

  async list(prefix: string): Promise<readonly string[]> {
    return [...this.files.keys()].filter(n => n.startsWith(prefix)).sort();
  }

  async remove(name: string): Promise<void> {
    this.files.delete(name);
  }

  /** A message's JSON, for a test to read or rewrite. */
  json(name: string): Record<string, unknown> {
    const bytes = this.files.get(name);
    if (!bytes) throw new Error(`no file ${name}`);
    return JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
  }

  /** Replaces a message with this JSON, written as the app writes it (keys sorted). */
  setJson(name: string, value: Record<string, unknown>): void {
    const sorted = (v: unknown): unknown => (typeof v === 'object' && v !== null && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map(k => [k, sorted((v as Record<string, unknown>)[k])])) : v);
    this.files.set(name, new TextEncoder().encode(JSON.stringify(sorted(value))));
  }
}

/** A clock a test moves by hand. */
export function manualClock(start: number): { now: () => number; advance: (ms: number) => void } {
  let t = start;
  return { now: () => t, advance: ms => { t += ms; } };
}
