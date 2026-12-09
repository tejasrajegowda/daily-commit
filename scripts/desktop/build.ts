// The one way to run cargo and the Tauri CLI for the Windows app, behind the memory gate.
// node scripts/desktop/build.ts test    → web build, the desktop copy of the page, `cargo test` on every crate of desktop/src-tauri.
// node scripts/desktop/build.ts release [--tests-client] → web build, the desktop copy, the release check,
//   `tauri build --no-bundle` with the Desktop OAuth client put in from .local (P9; the tests project's with
//   --tests-client), then the start-up probe: the built app started once with a throwaway WebView2 folder, which fails
//   on any content-policy violation, a page that doesn't draw, another origin, or SmartScreen left on; then the check
//   that the client id is in the built app and in no committed file.
// The Tauri CLI runs from Node (under PowerShell 5.1 its stderr "Info" line fails the command; Ruling T0-9).
// cargo's output goes to .local/logs/ and only the last lines are printed. Nothing is left running afterwards.
import { copyFileSync, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { freemem, homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { GB, waitForRoom } from '../android/memory.ts';
import { runSync, runSyncCommand, startChild } from '../android/proc.ts';
import { webBuildEnv } from '../android/build.ts';
import { builtProblems, shellProblems, withIpc } from './release-check.ts';

const TAURI_DIR = join('desktop', 'src-tauri');
const DESKTOP_DIST = join('desktop', 'dist');
const EXE = join(TAURI_DIR, 'target', 'release', 'daily-commit-desktop.exe');
const TAIL_LINES = 25;
/** Parallel rustc jobs: enough to build in minutes, few enough to stay inside one build slot. */
const JOBS = '4';
const PROBE_TIMEOUT_MS = 90_000;

/**
 * P9: the Desktop OAuth client from Google's downloaded file (`installed.client_id` / `client_secret`), as the two
 * environment variables drive_sync reads at compile time; undefined for a file of another shape. Never printed.
 */
export function clientEnv(text: string): { DC_OAUTH_ID: string; DC_OAUTH_SECRET: string } | undefined {
  try {
    const c = (JSON.parse(text) as { installed?: { client_id?: unknown; client_secret?: unknown } }).installed;
    const id = c?.client_id, secret = c?.client_secret;
    return typeof id === 'string' && id !== '' && typeof secret === 'string' && secret !== '' ? { DC_OAUTH_ID: id, DC_OAUTH_SECRET: secret } : undefined;
  } catch {
    return undefined;
  }
}

/** Adds up every `test result:` line cargo prints (one per test binary). */
export function cargoTestSummary(output: string): { passed: number; failed: number; ignored: number; suites: number } {
  const sum = { passed: 0, failed: 0, ignored: 0, suites: 0 };
  for (const m of output.matchAll(/test result: \w+\. (\d+) passed; (\d+) failed; (\d+) ignored/g)) {
    sum.passed += Number(m[1]);
    sum.failed += Number(m[2]);
    sum.ignored += Number(m[3]);
    sum.suites++;
  }
  return sum;
}

function stamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

const CARGO_BIN = join(process.env.CARGO_HOME ?? join(homedir(), '.cargo'), 'bin');
const CARGO = join(CARGO_BIN, 'cargo.exe');

/** cargo's environment: the per-user Rust toolchain first on PATH, and never the tests build's switch. */
function toolEnv(): Record<string, string> {
  const env = webBuildEnv(false, process.env);
  const pathKey = Object.keys(env).find(k => k.toLowerCase() === 'path') ?? 'PATH';
  env[pathKey] = `${CARGO_BIN};${env[pathKey] ?? ''}`;
  return env;
}

/** Runs a program, its output to a log in .local/logs/; prints the last lines; resolves to its exit code and output. */
async function logged(label: string, file: string, args: readonly string[], cwd: string, env: Record<string, string>): Promise<{ code: number; text: string }> {
  mkdirSync(join('.local', 'logs'), { recursive: true });
  const logPath = join('.local', 'logs', `desktop-${label}-${stamp(new Date())}.log`);
  const log = createWriteStream(logPath);
  let text = '';
  const keep = (chunk: Buffer) => { log.write(chunk); text += chunk.toString('utf8'); };
  const started = Date.now();
  let lowestFree = freemem();
  const sampler = setInterval(() => { lowestFree = Math.min(lowestFree, freemem()); }, 5_000);
  const code = await new Promise<number>(resolve => {
    const child = startChild(file, args, { cwd, env, windowsHide: true });
    child.stdout?.on('data', keep);
    child.stderr?.on('data', keep);
    child.on('error', () => resolve(1));
    child.on('close', c => resolve(c ?? 1));
  });
  clearInterval(sampler);
  await new Promise<void>(resolve => log.end(resolve));
  for (const line of text.split(/\r?\n/).filter(l => l.trim() !== '').slice(-TAIL_LINES)) console.log(line);
  console.log(`${label}: exit ${code} after ${((Date.now() - started) / 60_000).toFixed(1)} min; lowest free memory ${(lowestFree / GB).toFixed(1)} GB; log ${logPath.split('\\').join('/')}`);
  return { code, text };
}

/** The web build (the release bundle, never the tests panel), then its desktop copy with the IPC origin in the meta policy. */
function webBuild(): number {
  const code = runSyncCommand('npm run build', { stdio: 'inherit', shell: true, env: webBuildEnv(false, process.env) }).status ?? 1;
  if (code !== 0) return code;
  const copy = (from: string, to: string) => {
    mkdirSync(to, { recursive: true });
    for (const name of readdirSync(from)) {
      const src = join(from, name);
      const dst = join(to, name);
      if (statSync(src).isDirectory()) copy(src, dst);
      else if (name.endsWith('.html')) writeFileSync(dst, withIpc(readFileSync(src, 'utf8')));
      else copyFileSync(src, dst);
    }
  };
  copy('dist', DESKTOP_DIST);
  console.log('desktop page: written with the IPC origin');
  return 0;
}

/** Starts the built app once in probe mode and reads its verdict (counts and booleans only). */
async function probe(env: Record<string, string>): Promise<number> {
  if (!existsSync(EXE)) { console.log('probe: the built app is missing'); return 1; }
  const dir = join(tmpdir(), 'dc-desktop-probe');
  const result = join(dir, 'probe.json');
  mkdirSync(dir, { recursive: true });
  if (existsSync(result)) renameSync(result, join(dir, `probe-${stamp(new Date())}.json`));
  const started = Date.now();
  const child = startChild(EXE, [], { env: { ...env, DC_DESKTOP_PROBE: dir }, windowsHide: false });
  const code = await new Promise<number | 'timeout'>(resolve => {
    const timer = setTimeout(() => resolve('timeout'), PROBE_TIMEOUT_MS);
    child.on('close', c => { clearTimeout(timer); resolve(c ?? 1); });
    child.on('error', () => { clearTimeout(timer); resolve(1); });
  });
  if (code === 'timeout') {
    // the app's own tree only (its WebView2 processes are its children)
    runSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    console.log(`probe: no verdict after ${PROBE_TIMEOUT_MS / 1000} s; the app's tree was stopped`);
    return 1;
  }
  if (!existsSync(result)) { console.log(`probe: exit ${code} with no verdict file`); return 1; }
  const verdict = JSON.parse(readFileSync(result, 'utf8')) as { pass?: boolean; csp?: number; kinds?: Record<string, number>; origin_ok?: boolean; filled?: boolean; smartscreen_off?: boolean; problems?: string[] };
  console.log(`probe: exit ${code} after ${((Date.now() - started) / 1000).toFixed(1)} s; csp violations ${verdict.csp ?? '?'} ${JSON.stringify(verdict.kinds ?? {})}; origin ok ${verdict.origin_ok}; page drawn ${verdict.filled}; smartscreen off ${verdict.smartscreen_off}`);
  for (const p of verdict.problems ?? []) console.log(`  probe problem: ${p}`);
  return code === 0 && verdict.pass === true ? 0 : 1;
}

async function main(mode: string | undefined, testsClient: boolean): Promise<number> {
  if (mode !== 'test' && mode !== 'release') {
    console.log('usage: node scripts/desktop/build.ts test|release [--tests-client]');
    return 2;
  }
  const clientFile = join('.local', testsClient ? 'google-oauth.tests.json' : 'google-oauth.json');
  const client = mode === 'release' && existsSync(clientFile) ? clientEnv(readFileSync(clientFile, 'utf8')) : undefined;
  if (mode === 'release' && client === undefined) {
    console.log(`missing: .local/${testsClient ? 'google-oauth.tests.json' : 'google-oauth.json'} with a Desktop client (P9)`);
    return 1;
  }
  const env = toolEnv();
  if (runSync(CARGO, ['--version'], { env, stdio: 'ignore', windowsHide: true }).status !== 0) {
    console.log('missing: cargo (the per-user Rust toolchain, Task 0D.1 Step 1)');
    return 1;
  }
  if (!(await waitForRoom('gradle'))) return 3;
  console.log(`memory gate: room to build, ${(freemem() / GB).toFixed(1)} GB free`);

  let code = webBuild();
  const lockFlag = existsSync(join(TAURI_DIR, 'Cargo.lock')) ? ['--locked'] : [];
  if (code === 0 && mode === 'test') {
    const r = await logged('cargo-test', CARGO, ['test', '--workspace', '--manifest-path', join(TAURI_DIR, 'Cargo.toml'), '-j', JOBS, ...lockFlag], '.', env);
    const s = cargoTestSummary(r.text);
    console.log(`rust tests: ${s.passed} passed, ${s.failed} failed, ${s.ignored} ignored, in ${s.suites} test binaries`);
    code = r.code !== 0 ? r.code : s.suites === 0 ? 1 : 0;
  } else if (code === 0) {
    const problems = shellProblems('.');
    for (const p of problems) console.log(p);
    console.log(problems.length ? `desktop release check: ${problems.length} problem(s)` : 'desktop release check: clean');
    if (problems.length) return 1;
    const cli = join('node_modules', '@tauri-apps', 'cli', 'tauri.js');
    const r = await logged('tauri-build', process.execPath, [join('..', cli), 'build', '--no-bundle', '--', '-j', JOBS, ...lockFlag], dirname(TAURI_DIR), { ...env, ...client });
    code = r.code;
    if (code === 0) code = await probe(env);
    if (code === 0) {
      const built = builtProblems('.');
      for (const p of built) console.log(p);
      console.log(built.length ? `built app check: ${built.length} problem(s)` : `built app check: clean (${testsClient ? 'tests project' : 'owner project'} client)`);
      if (built.length) code = 1;
    }
  }
  return code;
}

if (import.meta.main) {
  process.exitCode = await main(process.argv[2], process.argv.includes('--tests-client'));
}
