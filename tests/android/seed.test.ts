import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { readBackupFile } from '../../src/app/restoreSteps.ts';
import { canaryHits } from '../../scripts/android/checks/canary.ts';
import { seed } from '../../scripts/android/checks/seed.ts';

test('the seed is a backup, the search finds a planted canary, and the backup holds none', async () => {
  const made = await seed(Date.parse('2026-06-01T12:00:00Z'), { shown: 60, private: 120 });
  assert.equal(readBackupFile(made.file).kind, 'File');
  assert.equal(made.habit, 'Walk');
  assert.equal(made.passphrase.startsWith('CANARY-'), true);
  const planted = Buffer.from(made.canaries.diary);
  assert.equal(canaryHits(planted, [made.canaries.diary]).some(h => h.form === 'utf8'), true);
  assert.deepEqual(canaryHits(made.file, Object.values(made.canaries)), []);
});

test('a bulk seed (Task 6.1, a large first upload) adds invented diary pages of hard-to-squeeze text; each call is a vault of its own', async () => {
  const at = Date.parse('2026-06-01T12:00:00Z');
  const small = await seed(at, { shown: 60, private: 120 });
  const bulk = await seed(at, { shown: 60, private: 120 }, { bulk: 40, bytesEach: 2048 });
  assert.equal(readBackupFile(bulk.file).kind, 'File');
  assert.ok(bulk.file.byteLength > small.file.byteLength + 40 * 2048 * 0.9, 'the pages are in the backup, barely squeezed');
  assert.deepEqual(canaryHits(bulk.file, Object.values(bulk.canaries)), [], 'still nothing readable in the file');
  assert.notEqual(bulk.recoveryCode, small.recoveryCode, 'a vault of its own');
});
