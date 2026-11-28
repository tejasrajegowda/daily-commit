import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PAGE_PATHS, removePagePaths } from '../../src/device/walls.ts';

// A stand-in for a page's window: each path is an own, configurable property, as a browser defines it.
function pageLike(): Record<string, unknown> {
  const g: Record<string, unknown> = { fetch: () => {}, crypto: {} };
  for (const name of PAGE_PATHS) Object.defineProperty(g, name, { value: function Peer() {}, writable: true, enumerable: false, configurable: true });
  return g;
}

test('the page loses every way to open a peer connection, and keeps everything else', () => {
  assert.deepEqual([...PAGE_PATHS].sort(), ['RTCDataChannel', 'RTCPeerConnection', 'webkitRTCPeerConnection']);
  const g = pageLike();
  removePagePaths(g as unknown as typeof globalThis);
  for (const name of PAGE_PATHS) {
    assert.equal(g[name], undefined, name);
    assert.equal(name in g, false, name);
  }
  assert.equal(typeof g.fetch, 'function');
  assert.equal(typeof g.crypto, 'object');
});

test('a path the page never had, or one it cannot lose, never stops the app from starting', () => {
  const bare: Record<string, unknown> = {};
  assert.doesNotThrow(() => removePagePaths(bare as unknown as typeof globalThis));
  const stuck: Record<string, unknown> = {};
  Object.defineProperty(stuck, 'RTCPeerConnection', { value: function Peer() {}, configurable: false });
  assert.doesNotThrow(() => removePagePaths(stuck as unknown as typeof globalThis));
});

test('the walls run before any other module of the app', () => {
  const main = readFileSync(join(import.meta.dirname, '..', '..', 'src', 'main.tsx'), 'utf8');
  const first = main.split('\n').find(line => /^\s*import\b/.test(line));
  assert.equal(first?.trim(), "import './device/wallsFirst.ts';");
  const runner = readFileSync(join(import.meta.dirname, '..', '..', 'src', 'device', 'wallsFirst.ts'), 'utf8');
  assert.match(runner, /^removePagePaths\(globalThis\);$/m);
});
