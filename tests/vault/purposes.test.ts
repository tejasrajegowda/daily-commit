import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { PURPOSES, RESERVED } from '../../src/vault/purposes.ts';
import { BACKUP_INFO } from '../../src/vault/keys.ts';
import { RECOVERY_INFO } from '../../src/vault/kdf.ts';
import { DEVKEYS_INFO } from '../../src/sync/keys/deviceKeys.ts';
import { CERT_CONTEXT } from '../../src/sync/keys/cert.ts';
import { ANSWER_CONTEXT, CODE_CONTEXT, COMMIT_CONTEXT, ID_CONTEXT, JOIN_INFO } from '../../src/sync/keys/join.ts';
import { VAULT_TAG_CONTEXT } from '../../src/sync/format/names.ts';
import { VAULT_FILE_INFO } from '../../src/sync/format/vaultFile.ts';
import { REMOVED_CONTEXT } from '../../src/sync/format/removed.ts';
import { SKEY_INFO } from '../../src/sync/format/skey.ts';
import { REFRESH_INFO } from '../../src/sync/keys/refreshToken.ts';

// Every key-derivation purpose and domain-separation context in one list (0.3.0 ask A9), so a new one can't take a
// string already in use, and two are kept for the calendar (event ids and the sealed event marker) before anything
// else can take them, beside the ones later tasks of this release will use.

const ROOT = join(import.meta.dirname, '..', '..');

test('A9: every purpose and reserved context is distinct, and none is used twice', () => {
  const all = [...Object.values(PURPOSES), ...Object.values(RESERVED)];
  assert.equal(new Set(all).size, all.length, 'no two share a string');
  for (const s of all) {
    assert.match(s, /^dc\/[a-z0-9/]+\|?$/, s);
    assert.match(s, /\/v\d+(\/|\||$)/, `${s} names its version`);
  }
  assert.deepEqual(Object.values(RESERVED).sort(), ['dc/calid/v1', 'dc/calmark/v1']);
});

test('A9: the modules take their contexts from the list', () => {
  assert.equal(BACKUP_INFO, PURPOSES.backup);
  assert.equal(RECOVERY_INFO, PURPOSES.recovery);
  assert.equal(DEVKEYS_INFO, PURPOSES.devkeys);
  assert.equal(CERT_CONTEXT, PURPOSES.cert);
  assert.equal(JOIN_INFO, PURPOSES.join);
  assert.equal(CODE_CONTEXT, PURPOSES.joinCode);
  assert.equal(COMMIT_CONTEXT, PURPOSES.joinCommit);
  assert.equal(ID_CONTEXT, PURPOSES.joinId);
  assert.equal(ANSWER_CONTEXT, PURPOSES.joinAnswer);
  assert.equal(VAULT_TAG_CONTEXT, PURPOSES.vaultTag);
  assert.equal(VAULT_FILE_INFO, PURPOSES.vaultFile);
  assert.equal(REMOVED_CONTEXT, PURPOSES.removed);
  assert.equal(SKEY_INFO, PURPOSES.skey);
  assert.equal(REFRESH_INFO, PURPOSES.refresh);
});

/** Every `dc/...` string literal in a source tree, by file. */
function literals(dir: string, pattern: RegExp, keep: (file: string) => boolean): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (keep(p)) {
        const found = [...readFileSync(p, 'utf8').matchAll(pattern)].map(m => m[1]!);
        if (found.length > 0) out.set(relative(ROOT, p).split(sep).join('/'), found);
      }
    }
  };
  walk(dir);
  return out;
}

test('A9: no context string is written anywhere else in the app\'s code', () => {
  const ts = literals(join(ROOT, 'src'), /['"`](dc\/[^'"`]*)['"`]/g, f => /\.(ts|tsx)$/.test(f));
  assert.deepEqual([...ts.keys()], ['src/vault/purposes.ts']);
  // the Java plugin derives the device's own code with the listed purpose
  const java = literals(join(ROOT, 'android', 'app', 'src', 'main', 'java'), /"(dc\/[^"]*)"/g, f => f.endsWith('.java'));
  assert.deepEqual([...java.values()].flat(), [PURPOSES.ownCode]);
  // the PC's key store (Task 7.2, Ruling T0-4) writes the two Windows Hello strings, and no other
  const rustFiles = (f: string) => f.endsWith('.rs') && !relative(ROOT, f).split(sep).includes('tests');
  const rust = [join('desktop', 'src-tauri', 'src'), join('desktop', 'src-tauri', 'crates')]
    .flatMap(d => [...literals(join(ROOT, d), /b?"(dc\/[^"]*)"/g, rustFiles).values()]);
  assert.deepEqual(rust.flat().sort(), [PURPOSES.winhelloChallenge, PURPOSES.winhello].sort());
  assert.equal(PURPOSES.winhello, 'dc/winhello/v1');
  assert.equal(PURPOSES.winhelloChallenge, 'dc/winhello/challenge/v1');
  const listed = new Set(Object.values(PURPOSES) as string[]);
  for (const s of ts.get('src/vault/purposes.ts')!) assert.ok(listed.has(s) || (Object.values(RESERVED) as string[]).includes(s), s);
});
