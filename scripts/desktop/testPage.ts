// The page of a running PC app, driven for a check: an invented record made, opened, written in and read back. Reached
// through the web engine's own debugging port, which only a check opens, by the engine's own variable, on this PC alone.
// Windows Hello is never asked: the calls that would are answered inside the page, and that is proven before going on.
import { createServer } from 'node:net';

/** The invented record's passphrase. */
export const PASS = 'canary test words for checking only';
export const sleep = (ms: number): Promise<void> => new Promise(done => { setTimeout(done, ms); });

/** Waits until `f` is true; answers how long it took, or undefined when the time was up. An error counts as "not yet". */
export async function until(f: () => Promise<boolean> | boolean, ms = 15_000): Promise<number | undefined> {
  const since = Date.now();
  for (;;) {
    let there = false;
    try { there = await f(); } catch { /* not yet */ }
    if (there) return Date.now() - since;
    if (Date.now() - since > ms) return undefined;
    await sleep(50);
  }
}

/** A port of this PC's own that is free now. */
export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done, failed) => { server.once('error', failed); server.listen(0, '127.0.0.1', done); });
  const at = server.address();
  await new Promise<void>(done => { server.close(() => done()); });
  if (at === null || typeof at === 'string') throw new Error('no port');
  return at.port;
}

/** The environment of a check's app: its own folder for everything it keeps, and the debugging port. */
export const checkEnv = (profile: string, port: number): Record<string, string> => ({
  WEBVIEW2_USER_DATA_FOLDER: profile, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`,
});

const HELLO = '/vault_(enrol|unwrap|verify_code)/';
const NO_HELLO = `(() => { if (window.__blocked !== undefined) return; const real = window.fetch; window.__blocked = 0;
  window.fetch = (u, o) => ${HELLO}.test(String(u?.url ?? u))
    ? (window.__blocked++, Promise.resolve(new Response('"not-supported"', { headers: { 'Tauri-Response': 'error', 'content-type': 'application/json' } })))
    : real(u, o); })()`;
const PAGE_FIELD = '.diary [data-a="page-text"]';
const setValue = (e: string, v: string) => `Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(${e}, ${v}); ${e}.dispatchEvent(new Event('input', { bubbles: true }));`;

export type Shown = 'lock' | 'first' | 'record' | 'blank';

export class TestPage {
  private ws: WebSocket | undefined;
  private next = 0;
  private readonly open = new Map<number, (r: { result?: unknown; error?: unknown }) => void>();
  private readonly port: number;
  constructor(port: number) { this.port = port; }

  /** Finds the app's page and connects to it; again after the page's process has died. */
  async reach(ms = 30_000): Promise<boolean> {
    return await until(async () => {
      const pages = await (await fetch(`http://127.0.0.1:${this.port}/json`)).json() as { type: string; url: string; webSocketDebuggerUrl: string }[];
      const page = pages.find(p => p.type === 'page' && p.url.startsWith('https://tauri.localhost'));
      if (page === undefined) return false;
      const ws = new WebSocket(page.webSocketDebuggerUrl);
      await new Promise<void>((done, failed) => { ws.onopen = () => done(); ws.onerror = () => failed(new Error('no connection')); });
      ws.onmessage = m => { const d = JSON.parse(String(m.data)) as { id: number; result?: unknown; error?: unknown }; this.open.get(d.id)?.(d); this.open.delete(d.id); };
      this.ws = ws;
      return true;
    }, ms) !== undefined;
  }

  send(method: string, params: object = {}, ms = 5_000): Promise<unknown> {
    return new Promise((done, failed) => {
      const id = ++this.next, late = setTimeout(() => { this.open.delete(id); failed(new Error(`${method}: no answer`)); }, ms);
      this.open.set(id, r => { clearTimeout(late); if (r.error === undefined) done(r.result); else failed(new Error(`${method}: refused`)); });
      this.ws?.send(JSON.stringify({ id, method, params }));
    });
  }

  async js<T>(code: string): Promise<T> {
    const r = await this.send('Runtime.evaluate', { expression: code, awaitPromise: true, returnByValue: true }) as { exceptionDetails?: { exception?: { className?: string } }; result: { value: T } };
    if (r.exceptionDetails) throw new Error(`the page: ${r.exceptionDetails.exception?.className ?? 'error'}`);
    return r.result.value;
  }

  close(): void { this.ws?.close(); }
  has(sel: string): Promise<boolean> { return this.js(`!!document.querySelector(${JSON.stringify(sel)})`); }
  click(sel: string): Promise<boolean> { return this.js(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); e?.click(); return !!e; })()`); }
  type(sel: string, text: string): Promise<boolean> { return this.js(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return false; ${setValue('e', JSON.stringify(text))} return true; })()`); }

  /** The lock screen, the first start, an open record, or nothing (the app was left). */
  shown(): Promise<Shown> {
    return this.js(`document.querySelector('.lock') ? 'lock' : document.querySelector('.first') ? 'first' : (document.getElementById('root')?.innerText.trim().length ?? 0) > 20 ? 'record' : 'blank'`);
  }
  async becomes(want: Shown, ms?: number): Promise<boolean> { return await until(async () => await this.shown() === want, ms) !== undefined; }

  /** From here on nothing on the page reaches Windows Hello. True only if that is proven. */
  async blockHello(): Promise<boolean> {
    await until(() => this.js<boolean>(`!!window.__TAURI_INTERNALS__`));
    await this.js(NO_HELLO);
    const before = await this.js<number>('window.__blocked');
    const said = await this.js<string>(`window.__TAURI_INTERNALS__.invoke('vault_verify_code', { code: 'CANARY' }).then(() => 'reached', e => String(e))`);
    return said === 'not-supported' && await this.js<number>('window.__blocked') === before + 1;
  }

  /** The first start, walked through with the invented passphrase and the code it shows. */
  async makeRecord(): Promise<boolean> {
    const step = '[data-a="fstep"]';
    await until(() => this.has(step));
    await this.click(step);
    await until(() => this.has('input.pass'));
    await this.type('input.pass', PASS);
    await this.click(step);
    await until(() => this.has('[data-a="code"]'), 30_000);
    const code = await this.js<string>(`[...document.querySelectorAll('[data-a="code"] span')].map(s => s.textContent).join('')`);
    await this.click(step);
    await until(() => this.has('[data-a="finish"]'));
    await this.js(`(() => { const c = ${JSON.stringify(code)}, all = [...document.querySelectorAll('.first input')], n = Math.ceil(c.length / all.length);
      all.forEach((e, i) => { ${setValue('e', 'c.slice(i * n, (i + 1) * n)')} }); })()`);
    await this.click('[data-a="finish"]');
    return await this.becomes('record', 30_000);
  }

  async unlock(): Promise<boolean> {
    await until(() => this.has('.lock input'));
    await this.type('.lock input', PASS);
    await this.click('[data-a="unlock"]');
    return await this.becomes('record');
  }

  /** The screens the app's own bar leads to; “Lock” stands there too, and is none. */
  async screens(): Promise<string[]> {
    const all = await this.js<string[]>(`[...new Set([...document.querySelectorAll('[data-a="nav"][data-x]')].map(e => e.dataset.x))]`);
    return all.filter(s => s !== 'lock');
  }
  go(screen: string): Promise<boolean> { return this.click(`[data-a="nav"][data-x="${screen}"]`); }
  text(): Promise<string> { return this.js(`document.getElementById('root')?.innerText ?? ''`); }

  /** Words typed into the diary page and left in the field: nothing has saved them yet. */
  async write(words: string): Promise<boolean> {
    await this.go('diary');
    await until(() => this.has(PAGE_FIELD));
    return await this.js(`(() => { document.querySelector(${JSON.stringify(PAGE_FIELD)}).focus(); return document.execCommand('insertText', false, ${JSON.stringify(words)}); })()`);
  }
  /** Whether those words are in the record: on the page, or in the list beside it. */
  async written(words: string): Promise<boolean> {
    await this.go('diary');
    await until(() => this.has(PAGE_FIELD));
    return await until(async () => (await this.text()).includes(words), 3_000) !== undefined;
  }

  /** What the shell says when the app is left, and when the person is back. */
  say(event: 'dc-leave' | 'dc-resume'): Promise<unknown> { return this.js(`window.dispatchEvent(new CustomEvent('${event}'))`); }
}
