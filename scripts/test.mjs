// Runs the tests, the longest files first. `node --test` takes files in order of name, so the long proofs under
// tests/sync/ started last and the whole run then waited for them alone; started first, the short files fill in
// around them. Every file under tests/ is still run: one not named here only starts later.
//
//   node scripts/test.mjs                    every test file
//   node scripts/test.mjs tests/rules        the files whose path holds one of the words given
import { globSync } from 'node:fs';
import { run } from 'node:test';
import { spec } from 'node:test/reporters';

/** Longest first, as measured in a whole run. */
const LONG = ['tests/sync/replay.test.ts', 'tests/sync/converge.test.ts'];

/** How long one test may take, unless it names its own limit. */
const LIMIT_MS = 180_000;

const wanted = process.argv.slice(2);
const all = globSync('tests/**/*.test.ts').map(f => f.replaceAll('\\', '/')).sort();
const files = [...LONG.filter(f => all.includes(f)), ...all.filter(f => !LONG.includes(f))]
  .filter(f => wanted.length === 0 || wanted.some(w => f.includes(w)));
if (files.length === 0) { console.error('test: no test file matches.'); process.exit(2); }

run({ files, concurrency: true, execArgv: [`--test-timeout=${LIMIT_MS}`] })
  .on('test:fail', () => { process.exitCode = 1; })
  .compose(spec)
  .pipe(process.stdout);
