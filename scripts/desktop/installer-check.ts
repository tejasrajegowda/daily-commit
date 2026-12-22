// The PC app's installer, tried for real with an invented app: node scripts/desktop/installer-check.ts (about half a
// minute, after a release build, whose bundler brings NSIS and its helper file). The app's own script (installer.nsi) is
// filled in as the bundler fills it, under another name and id, so the real app, its folder and its record are never
// touched. It installs, updates over a running copy, refuses an older version, and uninstalls, with a record that has to
// survive all of it but the last step: the box ticked and the second question answered with yes. Windows it opens are on
// a desktop nobody sees. What it puts on this PC (its folder, its registry keys, a Start menu entry) it takes away again;
// what is left of the invented record goes to the temporary folder. One line per problem, exit 1 if there is any.
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runSync, startChild } from '../android/proc.ts';

const TEMPLATE = join('desktop', 'src-tauri', 'installer.nsi');
const HELPERS = join('desktop', 'src-tauri', 'target', 'release', 'nsis', 'x64', 'utils.nsh');
const ICON = join('desktop', 'src-tauri', 'icons', 'icon.ico');
const WALKER = join('scripts', 'desktop', 'walk-installer.ps1');
const NAME = 'Daily Commit Check', ID = 'app.dailycommit.check', EXE = 'daily-commit-check';
/** What an installer that met a newer version ends with. */
const NEWER_IS_HERE = 3;

/** The template with every name in double braces filled in; one that is not given is an error, not a blank. */
export function fillIn(template: string, values: Readonly<Record<string, string>>): string {
  return template.replace(/\{\{([^}]*)\}\}/g, (_all, name: string) => {
    const v = values[name.trim()];
    if (v === undefined) throw new Error(`installer.nsi asks for ${name.trim()}, which the bundler's list here doesn't have`);
    return v;
  });
}

interface Walked { readonly met: readonly { readonly texts: readonly string[]; readonly ticked: readonly string[] }[]; readonly ended: boolean; readonly exitCode: number; readonly stuck: string }
interface Step { readonly see: string; readonly tick?: string; readonly click: string }

function main(): number {
  const local = process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local');
  const nsis = join(local, 'tauri', 'NSIS');
  const system = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
  for (const need of [join(nsis, 'makensis.exe'), HELPERS]) if (!existsSync(need)) { console.log('missing: the bundler\'s NSIS and its helper file (node scripts/desktop/build.ts release)'); return 1; }

  const folder = join(local, NAME), record = join(local, ID), app = join(folder, `${EXE}.exe`);
  const link = join(process.env.APPDATA ?? '', 'Microsoft', 'Windows', 'Start Menu', 'Programs', `${NAME}.lnk`);
  const key = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${NAME}`;
  const work = join(tmpdir(), 'dc-installer-check', String(Date.now()));
  mkdirSync(work, { recursive: true });
  let bad = 0;
  const check = (name: string, ok: boolean, more = '') => { if (!ok) bad += 1; console.log(`${ok ? 'ok     ' : 'PROBLEM'} ${name}${more && !ok ? ` (${more})` : ''}`); };
  const quiet = (file: string, args: readonly string[]) => runSync(file, args, { encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  const wait = (ms: number) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
  /** Waits for something that comes a moment later: an uninstaller goes on in a copy of itself. */
  const soon = (f: () => boolean) => { for (let i = 0; i < 100 && !f(); i++) wait(100); return f(); };
  const said = (value: string) => new RegExp(`${value}\\s+REG_\\w+\\s+(.*)`).exec(String(quiet('reg.exe', ['query', key, '/v', value]).stdout))?.[1]?.trim();
  const walk = (exe: string, steps: readonly Step[]): Walked => {
    const r = quiet('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', WALKER, '-Exe', exe, '-Steps', JSON.stringify(steps)]);
    try { return JSON.parse(String(r.stdout).trim()) as Walked; } catch { return { met: [], ended: false, exitCode: -1, stuck: String(r.stderr).slice(0, 300) }; }
  };

  // three versions of the invented app that can be told apart: two of Windows' own small programs, of which one stays open
  // (copied first: NSIS is a 32-bit program, and Windows shows those another folder of the same name)
  const programs = join(work, 'programs');
  mkdirSync(programs);
  for (const program of ['where.exe', 'waitfor.exe']) copyFileSync(join(system, program), join(programs, program));
  const make = (version: string, program: string): string => {
    const at = join(work, version);
    mkdirSync(at, { recursive: true });
    const out = join(at, `${EXE}-${version}.exe`);
    copyFileSync(HELPERS, join(at, 'utils.nsh'));
    writeFileSync(join(at, 'installer.nsi'), `\uFEFF${fillIn(readFileSync(TEMPLATE, 'utf8'), {
      manufacturer: NAME, product_name: NAME, version, version_with_build: `${version}.0`, main_binary_name: EXE, main_binary_path: join(programs, program), bundle_id: ID,
      installer_icon: resolve(ICON), additional_plugins_path: join(nsis, 'Plugins', 'x86-unicode', 'additional'), out_file: out, estimated_size: '100',
    })}`);
    const r = quiet(join(nsis, 'makensis.exe'), ['-INPUTCHARSET', 'UTF8', '-OUTPUTCHARSET', 'UTF8', '-V2', '-WX', join(at, 'installer.nsi')]);
    if (r.status !== 0) throw new Error(`makensis: ${String(r.stdout)}${String(r.stderr)}`.slice(0, 1500));
    return out;
  };
  const holds = (program: string) => existsSync(app) && readFileSync(app).equals(readFileSync(join(programs, program)));
  const CANARY = 'CANARY-TEST';
  const kept = () => existsSync(join(record, 'files', 'a.txt')) && readFileSync(join(record, 'files', 'a.txt'), 'utf8') === CANARY;
  const write = () => { mkdirSync(join(record, 'files'), { recursive: true }); writeFileSync(join(record, 'files', 'a.txt'), CANARY); };

  if (existsSync(folder) || said('DisplayVersion') !== undefined) { console.log(`an earlier run left ${NAME} installed: uninstall it in Windows' settings first`); return 1; }
  const [first, second, third] = [make('0.0.1', 'where.exe'), make('0.0.2', 'waitfor.exe'), make('0.0.10', 'where.exe')];

  const one = quiet(second, ['/S']);
  check('a new install', one.status === 0 && holds('waitfor.exe') && said('DisplayVersion') === '0.0.2' && existsSync(link), `exit ${one.status}`);
  write();
  const older = quiet(first, ['/S']);
  check('an older version is refused, and changes nothing', older.status === NEWER_IS_HERE && holds('waitfor.exe') && said('DisplayVersion') === '0.0.2' && kept(), `exit ${older.status}`);
  const seen = walk(first, [{ see: 'A newer version', click: 'OK' }]);
  check('it says so', seen.ended && seen.exitCode === NEWER_IS_HERE && seen.met.length === 1, seen.stuck);
  const same = walk(second, [{ see: 'This version is here already', click: 'Cancel' }]);
  check('the same version says that it is here', same.ended, same.stuck);
  const newer = walk(third, [{ see: 'Version 0.0.2 is here now', click: 'Cancel' }]);
  check('a newer one says what it updates, and Cancel changes nothing', newer.ended && said('DisplayVersion') === '0.0.2' && holds('waitfor.exe'), newer.stuck);

  const running = startChild(app, ['DailyCommitCheckNeverSent', '/t', '60'], { windowsHide: true, stdio: 'ignore' });
  wait(500);
  const three = quiet(third, ['/S']);
  check('an update goes over a copy that is running, and the record stays', three.status === 0 && holds('where.exe') && said('DisplayVersion') === '0.0.10' && kept(), `exit ${three.status}`);
  running.kill();
  check('again, over itself', quiet(third, ['/S']).status === 0 && holds('where.exe') && kept());

  const uninstall = join(folder, 'uninstall.exe');
  const gone = () => soon(() => !existsSync(folder) && said('DisplayVersion') === undefined && !existsSync(link));
  quiet(uninstall, ['/S']);
  check('uninstalled without a word: the app goes, the record stays', gone() && kept());

  const box = 'Also delete my record and its copies from this PC', yes = 'Nobody can bring it back';
  quiet(third, ['/S']);
  const plain = walk(uninstall, [{ see: 'Your record stays on this PC', click: 'Uninstall' }, { see: 'Completed', click: 'Close' }]);
  check('uninstalled by hand: the box is not ticked, and the record stays', plain.ended && plain.met[0]?.ticked.length === 0 && gone() && kept(), plain.stuck);
  quiet(third, ['/S']);
  const doubt = walk(uninstall, [{ see: 'Your record stays on this PC', tick: box, click: 'Uninstall' }, { see: yes, click: 'No' }, { see: 'Your record stays on this PC', click: 'Cancel' }]);
  check('ticked, then no: nothing is uninstalled or deleted', doubt.ended && existsSync(app) && kept(), doubt.stuck);
  const sure = walk(uninstall, [{ see: 'Your record stays on this PC', tick: box, click: 'Uninstall' }, { see: yes, click: 'Yes' }, { see: 'Completed', click: 'Close' }]);
  check('ticked, then yes: the record goes too', sure.ended && gone() && !existsSync(record), sure.stuck);

  if (existsSync(record)) renameSync(record, join(work, 'record'));
  if (existsSync(folder)) quiet(uninstall, ['/S']);
  check('nothing of the check is left', gone());
  console.log(bad ? `installer check: ${bad} problem(s)` : 'installer check: clean');
  return bad ? 1 : 0;
}

if (import.meta.main) process.exitCode = main();
