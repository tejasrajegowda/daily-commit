// The built PC app's lock, tried for real: node scripts/desktop/live-check.ts (about half a minute, after a release
// build). An invented record is made in a throwaway folder, on a Windows desktop nobody sees; then the app is left,
// started twice, reloaded, crashed, closed and ended with the session, and what was typed the moment before has to be
// there each time. Windows Hello and the clipboard (which that desktop shares with the one in use) are never touched.
// Prints counts and states only. Exit 1 if anything is not as it should be.
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { startChild } from '../android/proc.ts';
import { APP_EXE } from './outbound.ts';
import { TestPage, checkEnv, freePort, sleep, until } from './testPage.ts';

const EXE = join('desktop', 'src-tauri', 'target', 'release', APP_EXE);
const LAUNCHER = join('scripts', 'desktop', 'launch-hidden.ps1');
const F5 = 116, MINIMISE = 6;
/** The app's own limit for the end of a session is 4 s (lockwatch.rs, END_CAP_MS). */
const END_MS = 4_800;
/** Seconds without input after which the app counts as left (lockwatch.rs, IDLE_LIMIT_MS). */
const IDLE_S = 300;

interface App { readonly page: TestPage; shell(command: string): Promise<string>; end(): void }

/** Starts the app in that folder. `before`: waited for before its page is looked for (an app that is still closing). */
async function start(profile: string, before: Promise<unknown> = Promise.resolve()): Promise<App> {
  const port = await freePort(), page = new TestPage(port);
  const child = startChild('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', LAUNCHER, '-Exe', resolve(EXE)],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, ...checkEnv(profile, port) } });
  const waiting: ((line: string) => void)[] = [];
  createInterface({ input: child.stdout! }).on('line', l => waiting.shift()?.(l));
  child.on('close', () => { for (const w of waiting.splice(0)) w('the launcher ended'); });
  const line = () => new Promise<string>(done => { waiting.push(done); });
  await line();
  const shell = (command: string) => { const answer = line(); child.stdin!.write(`${command}\n`); return answer; };
  const end = () => { page.close(); child.stdin!.end(); };
  await before;
  if (!(await page.reach())) { await shell('kill'); end(); throw new Error('the page could not be reached'); }
  return { page, shell, end };
}

async function main(): Promise<number> {
  if (!existsSync(EXE)) { console.log('missing: the built app (node scripts/desktop/build.ts release)'); return 1; }
  const profile = join(tmpdir(), 'dc-live-check', String(Date.now()));
  mkdirSync(profile, { recursive: true });
  let bad = 0;
  const check = (name: string, ok: boolean, more = '') => { if (!ok) bad += 1; console.log(`${ok ? 'ok     ' : 'PROBLEM'} ${name}${more ? ` (${more})` : ''}`); };
  const names = (...at: string[]) => { const dir = join(profile, ...at); return existsSync(dir) ? readdirSync(dir) : []; };
  const kept = (...at: string[]) => names('app', 'files', ...at);
  const gone = (a: App, ms: number) => until(async () => (await a.shell('state')).startsWith('gone'), ms);
  /** The person is back. When nobody has touched the PC for five minutes the app rightly stays blank, so it is told. */
  const back = async (a: App) => { if (Number(await a.shell('pulse')) >= IDLE_S) await a.page.say('dc-resume'); return await a.page.becomes('lock', 5_000); };
  /** One start of the app; what goes wrong in it is one problem, and the app never stays behind. */
  const walk = async (name: string, a: App, steps: (a: App) => Promise<App>) => {
    let now = a;
    try { now = await steps(a); } catch (e) { check(name, false, e instanceof Error ? e.message : 'error'); } finally { now.end(); a.end(); }
  };
  const again = async (a: App) => { if (!(await a.page.blockHello())) throw new Error('Windows Hello could have been asked'); return await a.page.becomes('lock', 20_000) && await a.page.unlock(); };

  await walk('the first walk', await start(profile), async a => {
    const { page, shell } = a;
    if (!(await page.blockHello())) throw new Error('Windows Hello could have been asked');
    check('an invented record is made', await page.makeRecord());
    const phone: string[] = [];
    for (const screen of await page.screens()) {
      await page.go(screen);
      await sleep(300);
      if (/\bphone/i.test(await page.text())) phone.push(screen);
    }
    check('no screen speaks of a phone', phone.length === 0, phone.join(', '));

    await page.write('CANARY-TEST one ');
    await page.js(`window.__same = 1; window.__f5 = 0; window.addEventListener('keydown', e => { if (e.key === 'F5') window.__f5++; }, true)`);
    for (const window of ['Chrome_WidgetWin_1', 'Chrome_RenderWidgetHostHWND']) { await shell(`key ${F5} ${window}`); await sleep(400); }
    check('F5 reaches the page and loads nothing anew', await page.js<number>('window.__same === 1 ? window.__f5 : 0') > 0);

    await shell(`show ${MINIMISE}`);
    await sleep(1_500);
    check('minimised: nothing of the record is on the page', await page.shown() !== 'record');
    check('the record\'s copy is a file of its own', kept('backup').includes('latest.dcbak') && !kept('tmp').some(n => n.endsWith('.part')), kept('backup').join(', '));
    const second = await shell('second');
    check('a second start ends by itself', second.startsWith('exit 0'), second);
    await sleep(500);
    check('and brings the first one back', await shell('state') === 'visible');
    check('which is locked', await back(a));
    check('what was typed is there', await page.unlock() && await page.written('CANARY-TEST one'));

    await page.send('Page.crash', {}, 1_500).catch(() => {});
    await sleep(400);
    check('the page dies: a fresh one, locked', await page.reach(15_000) && await page.becomes('lock'));
    check('it opens again', await again(a));
    await sleep(6_000);
    check('nothing the crash wrote is kept', names('EBWebView', 'Crashpad', 'reports').length === 0);

    await page.write('CANARY-TEST two ');
    const end = await shell('endsession helper');
    check('the session ends: the app goes in time', / gone after /.test(end) && Number(end.split(' ').pop()) < END_MS, end);
    return a;
  });

  await walk('the second walk', await start(profile), async a => {
    check('locked after it, and what was typed just before is there', await again(a) && await a.page.written('CANARY-TEST two'));
    await a.page.write('CANARY-TEST three ');
    const end = await a.shell('endsession window');
    check('the same with Windows\' two messages in the other order', / gone after /.test(end) && Number(end.split(' ').pop()) < END_MS, end);
    return a;
  });

  await walk('the third walk', await start(profile), async a => {
    check('what was typed just before is there', await again(a) && await a.page.written('CANARY-TEST three'));
    await a.page.write('CANARY-TEST four ');
    await a.shell('close');
    let took: number | undefined;                          // the next start waits for this one, as after a quick close and open
    const next = await start(profile, gone(a, 12_000).then(ms => { took = ms; }));
    check('closed: it ends by itself', took !== undefined, `${took} ms`);
    check('started again at once: locked, and what was typed is there', await again(next) && await next.page.written('CANARY-TEST four'));
    await next.shell('close');
    check('and closed again', await gone(next, 12_000) !== undefined);
    return next;
  });

  console.log(bad ? `live check: ${bad} problem(s)` : 'live check: clean');
  return bad ? 1 : 0;
}

if (import.meta.main) process.exitCode = await main();
