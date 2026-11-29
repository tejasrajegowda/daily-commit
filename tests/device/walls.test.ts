import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FRAME_OWNERS, HTML_SETTERS, INSERTIONS, PAGE_PATHS, guardFrames, removePagePaths } from '../../src/device/walls.ts';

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
  assert.match(runner, /^guardFrames\(globalThis as unknown as Parameters<typeof guardFrames>\[0\]\);$/m);
});

// R4: frames. A stand-in for a browser realm: its own interfaces, a frame list, and frames that come with the
// constructors, as a fresh frame does. The emulator's socket runs are the proof on a real web view.
type Realm = Record<string, any>;
function realm(): Realm {
  const win: Realm = { length: 0 };
  for (const name of PAGE_PATHS) Object.defineProperty(win, name, { value: function Peer() {}, writable: true, configurable: true });
  const listeners: { type: string; f: (e: unknown) => void; capture: boolean }[] = [];
  win.listeners = listeners;
  win.addEventListener = (type: string, f: (e: unknown) => void, capture: boolean) => { listeners.push({ type, f, capture }); };
  const addFrame = (owner: Realm) => { const child = realm(); owner._win = child; win[String(win.length)] = child; win.length += 1; return child; };
  class Node { appendChild(this: Realm, el: Realm) { if (el.tag === 'iframe') addFrame(el); return el; } }
  class Element extends Node {
    set innerHTML(html: string) { if (/<iframe/i.test(html)) addFrame({}); }
    get innerHTML() { return ''; }
    attachShadow() { return { addEventListener: (type: string, f: (e: unknown) => void, capture: boolean) => listeners.push({ type: `shadow ${type}`, f, capture }) }; }
  }
  class HTMLIFrameElement extends Element {
    _win?: Realm;
    get contentWindow() { return this._win; }
    get contentDocument() { return this._win ? { defaultView: this._win } : null; }
  }
  Object.assign(win, { Node, Element, HTMLIFrameElement, document: {} });
  win.frame = () => { const el = new HTMLIFrameElement() as unknown as Realm; el.tag = 'iframe'; return el; };
  win.secretFrame = () => { const el = win.frame(); addFrame(el); return el; };   // a way in the guard doesn't list
  return win;
}
const clean = (w: Realm) => PAGE_PATHS.every(name => !(name in w));

test('a frame put in by any listed way is clean before the next statement: appendChild, innerHTML, and through the frame list', () => {
  const top = realm();
  guardFrames(top);
  assert.ok(clean(top));
  const el = top.frame();
  top.Node.prototype.appendChild.call({}, el);
  assert.ok(clean(top['0']), 'appendChild');
  top.Element.prototype.innerHTML;
  Object.getOwnPropertyDescriptor(top.Element.prototype, 'innerHTML')?.set?.call({}, '<IFRAME></IFRAME>');
  assert.ok(clean(top['1']), 'innerHTML');
});

test('a frame reached through its owner is cleaned first, however it was made; its document\'s window too', () => {
  const top = realm();
  guardFrames(top);
  const el = top.secretFrame();
  assert.equal(clean(top['0']), false);              // made by a way the guard doesn't list
  assert.ok(clean(el.contentWindow), 'contentWindow');
  const other = top.secretFrame();
  assert.ok(clean(other.contentDocument.defaultView), 'contentDocument');
});

test('a frame\'s own realm is guarded too, so a frame it makes is clean', () => {
  const top = realm();
  guardFrames(top);
  top.Node.prototype.appendChild.call({}, top.frame());
  const child = top['0'];
  child.Node.prototype.appendChild.call({}, child.frame());
  assert.ok(clean(child['0']), 'grandchild');
});

test('a frame\'s load is caught first in the window\'s capture path, and in every shadow root', () => {
  const top = realm();
  guardFrames(top);
  const loads = top.listeners.filter((l: { type: string; capture: boolean }) => l.type === 'load' && l.capture);
  assert.equal(loads.length, 1);
  const el = top.secretFrame();
  loads[0].f({ target: el });
  assert.ok(clean(top['0']));
  top.Element.prototype.attachShadow.call({});
  assert.ok(top.listeners.some((l: { type: string; capture: boolean }) => l.type === 'shadow load' && l.capture));
});

test('no other window opens, a guard twice wraps nothing twice, and a window without interfaces is no reason not to start', () => {
  const top = realm();
  guardFrames(top);
  const append = top.Node.prototype.appendChild;
  guardFrames(top);
  assert.equal(top.Node.prototype.appendChild, append);
  assert.equal(top.open(), null);
  assert.doesNotThrow(() => guardFrames({}));
  assert.doesNotThrow(() => guardFrames({ length: 3 }));
  // the ways listed are the ones a browser has for putting a frame in
  assert.deepEqual(INSERTIONS.find(([i]) => i === 'Node')?.[1], ['appendChild', 'insertBefore', 'replaceChild']);
  assert.deepEqual([...FRAME_OWNERS], ['HTMLIFrameElement', 'HTMLFrameElement', 'HTMLObjectElement', 'HTMLEmbedElement']);
  assert.ok(HTML_SETTERS.some(([i, p]) => i === 'Element' && p === 'innerHTML'));
});
