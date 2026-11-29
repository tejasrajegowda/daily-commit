// The page's own ways to reach a network that no native wall sees. A peer connection opens its own
// sockets, outside the web view's request path, so the page loses the constructors before any other
// code of the app runs (wallsFirst.ts, the first import of main.tsx). Interface objects are own,
// configurable properties of the window, so deleting them removes them; a property that can't be
// deleted is left as it is rather than stopping the app from starting.
//
// Every frame has its own window with its own constructors (review R4). The app makes no frames and its
// policy loads none, but a frame made by script exists at once, as an empty document no native script
// reaches (seen on the emulator: Android's document-start script runs only in frames that load a
// document). So the page also guards frames (guardFrames): every way the page has to insert one sweeps
// the window's frames right after it, every way to reach a frame's window cleans that window first, a
// frame's load is caught before the page sees it, and each frame found gets the same guard for its own
// frames. This is a wall of the page's own script: it closes every way tried on the emulator in each socket
// run (scripts/android/checks/socketRuns.ts), and the packet counters there see anything that still gets out.

export const PAGE_PATHS: readonly string[] = ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel'];

export function removePagePaths(g: typeof globalThis): void {
  for (const name of PAGE_PATHS) Reflect.deleteProperty(g, name);
}

/** The methods that put nodes, or HTML, into a document, by the interface that holds them. */
export const INSERTIONS: readonly (readonly [string, readonly string[]])[] = [
  ['Node', ['appendChild', 'insertBefore', 'replaceChild']],
  ['Element', ['append', 'prepend', 'before', 'after', 'replaceWith', 'replaceChildren', 'insertAdjacentElement', 'insertAdjacentHTML', 'setHTMLUnsafe', 'moveBefore']],
  ['CharacterData', ['before', 'after', 'replaceWith']],
  ['DocumentType', ['before', 'after', 'replaceWith']],
  ['Document', ['append', 'prepend', 'replaceChildren', 'write', 'writeln', 'execCommand', 'moveBefore']],
  ['DocumentFragment', ['append', 'prepend', 'replaceChildren', 'moveBefore']],
  ['ShadowRoot', ['setHTMLUnsafe']],
  ['Range', ['insertNode', 'surroundContents']],
];

/** The setters that parse HTML into a document. */
export const HTML_SETTERS: readonly (readonly [string, string])[] = [['Element', 'innerHTML'], ['Element', 'outerHTML'], ['ShadowRoot', 'innerHTML']];

/** The elements that hold a frame, and how each hands out the frame's window or document. */
export const FRAME_OWNERS: readonly string[] = ['HTMLIFrameElement', 'HTMLFrameElement', 'HTMLObjectElement', 'HTMLEmbedElement'];

type Win = Record<string, unknown> & { length?: number; document?: unknown };
type Proto = Record<string, unknown>;

const guarded = new WeakSet<object>();

const protoOf = (win: Win, name: string): Proto | undefined => {
  const ctor = win[name] as { prototype?: Proto } | undefined;
  return ctor?.prototype;
};

/** A frame's window from what a getter gave: a window, or a document whose defaultView is one. */
const windowOf = (v: unknown): Win | undefined => {
  if (v === null || typeof v !== 'object') return undefined;
  const view = (v as { defaultView?: unknown }).defaultView;
  return (view !== undefined ? view : v) as Win | undefined;
};

/**
 * Guards the page's frames from `top` down: `top` and every window reached through it lose the peer-connection
 * constructors before the page can use them. Safe to call again; a window already guarded is swept, not wrapped twice.
 */
export function guardFrames(top: Win): void {
  const sweep = (win: Win | undefined, depth = 0): void => {
    if (win === undefined || win === null || depth > 32) return;
    try {
      removePagePaths(win as unknown as typeof globalThis);
      if (!guarded.has(win)) wrap(win);
      const n = Number(win.length) || 0;
      for (let i = 0; i < n; i++) sweep(win[String(i)] as Win | undefined, depth + 1);
    } catch {
      // a window of another origin can't be read; the page can't reach its constructors either
    }
  };
  const sweepAll = () => sweep(top);
  const reach = (v: unknown) => { const w = windowOf(v); if (w) sweep(w); return v; };
  const onLoad = (e: { target?: unknown }) => {
    const owner = e.target as { contentWindow?: unknown } | null;
    if (owner && typeof owner === 'object' && 'contentWindow' in owner) reach(owner.contentWindow);
    sweepAll();
  };

  function wrap(win: Win): void {
    guarded.add(win);
    const method = (proto: Proto | undefined, name: string, after: (result: unknown) => void) => {
      const original = proto?.[name];
      if (proto === undefined || typeof original !== 'function') return;
      const wrapped = function (this: unknown, ...args: unknown[]) {
        try {
          const result = Reflect.apply(original as (...a: unknown[]) => unknown, this, args);
          after(result);
          return result;
        } finally {
          sweepAll();
        }
      };
      try { Object.defineProperty(proto, name, { value: wrapped, writable: true, configurable: true, enumerable: false }); } catch { /* left as it is */ }
    };
    const accessor = (proto: Proto | undefined, name: string, get: boolean) => {
      const desc = proto === undefined ? undefined : Object.getOwnPropertyDescriptor(proto, name);
      if (proto === undefined || desc === undefined) return;
      const next: PropertyDescriptor = { ...desc };
      if (get && desc.get) { const g = desc.get; next.get = function (this: unknown) { return reach(g.call(this)); }; }
      if (!get && desc.set) { const s = desc.set; next.set = function (this: unknown, v: unknown) { try { s.call(this, v); } finally { sweepAll(); } }; }
      try { Object.defineProperty(proto, name, next); } catch { /* left as it is */ }
    };
    for (const [iface, names] of INSERTIONS) for (const name of names) method(protoOf(win, iface), name, () => {});
    for (const [iface, name] of HTML_SETTERS) accessor(protoOf(win, iface), name, false);
    for (const owner of FRAME_OWNERS) {
      const proto = protoOf(win, owner);
      accessor(proto, 'contentWindow', true);
      accessor(proto, 'contentDocument', true);
      method(proto, 'getSVGDocument', reach);
    }
    // a frame inside a shadow tree is in no window's frame list: its load is caught on the shadow root
    method(protoOf(win, 'Element'), 'attachShadow', root => {
      try { (root as { addEventListener?: (t: string, f: (e: { target?: unknown }) => void, c: boolean) => void }).addEventListener?.('load', onLoad, true); } catch { /* none */ }
    });
    // a frame's own load: first in the window's capture path, so before any listener of the page
    try { (win.addEventListener as ((t: string, f: (e: { target?: unknown }) => void, c: boolean) => void) | undefined)?.call(win, 'load', onLoad, true); } catch { /* none */ }
    // the app opens no other window
    try { Object.defineProperty(win, 'open', { value: () => null, writable: false, configurable: false }); } catch { /* left as it is */ }
  }

  sweepAll();
  // and anything inserted by a way not listed above, before the next task
  try {
    const Observer = top.MutationObserver as (new (cb: () => void) => { observe(n: unknown, o: unknown): void }) | undefined;
    if (Observer && top.document) new Observer(sweepAll).observe(top.document, { childList: true, subtree: true });
  } catch {
    // no observer: the listed ways still sweep
  }
}
