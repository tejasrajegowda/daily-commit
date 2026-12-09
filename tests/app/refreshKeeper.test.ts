import { test } from 'node:test';
import assert from 'node:assert/strict';
import { heldRefresh, type SealedTokenRow } from '../../src/app/refreshKeeper.ts';
import { importMaster } from '../../src/vault/keys.ts';

// Where the PC keeps its sign-in refresh token while the record is open (design §9.3): sealed under M into the device
// row on a full device; held in memory only until M is held (sync being turned on, a join finishing); dropped at the
// lock. Invented tokens only.

const TOKEN = 'CANARY-refresh-1';
const masterBase = async (fill = 0): Promise<CryptoKey> =>
  (await importMaster(Uint8Array.from({ length: 32 }, (_, i) => (i + fill) & 0xff))).base;

/** A device row in memory, counting writes. */
function memoryRow(): SealedTokenRow & { value: string | undefined; writes: number } {
  const row = {
    value: undefined as string | undefined, writes: 0,
    async read() { return row.value; },
    async write(v: string) { row.value = v; row.writes++; },
    async clear() { row.value = undefined; },
  };
  return row;
}

test('with M held, a kept token is sealed into the row (never as it is) and reads back', async () => {
  const row = memoryRow();
  const held = heldRefresh(row);
  await held.keys(await masterBase());
  await held.keeper().keep(TOKEN);
  assert.equal(row.writes, 1);
  assert.ok(row.value !== undefined && !row.value.includes('CANARY'));
  assert.deepEqual(Object.keys(JSON.parse(row.value)), ['drive'], 'kept by purpose');
  assert.equal(await held.keeper().read(), TOKEN);
});

test('the sealed row opens again after a lock and the next unlock, and never without M', async () => {
  const row = memoryRow();
  const first = heldRefresh(row);
  await first.keys(await masterBase());
  await first.keeper().keep(TOKEN);
  first.drop();
  assert.equal(await first.keeper().read(), undefined, 'a lock drops the way to open it');
  const next = heldRefresh(row);
  assert.equal(await next.keeper().read(), undefined, 'not before M is held');
  await next.keys(await masterBase());
  assert.equal(await next.keeper().read(), TOKEN);
});

test('before M is held a token waits in memory, is written once M comes, and is gone at a lock', async () => {
  const row = memoryRow();
  const held = heldRefresh(row);
  await held.keeper().keep(TOKEN);
  assert.equal(row.writes, 0, 'nothing reaches the row unsealed');
  assert.equal(await held.keeper().read(), TOKEN);
  await held.keys(await masterBase());
  assert.equal(row.writes, 1);
  assert.equal(await held.keeper().read(), TOKEN);

  const other = heldRefresh(memoryRow());
  await other.keeper().keep(TOKEN);
  other.drop();
  assert.equal(await other.keeper().read(), undefined);
});

test('a row sealed under another master key, or damaged, reads as no token (sign in again), never throws', async () => {
  const row = memoryRow();
  const a = heldRefresh(row);
  await a.keys(await masterBase());
  await a.keeper().keep(TOKEN);
  const b = heldRefresh(row);
  await b.keys(await masterBase(1));
  assert.equal(await b.keeper().read(), undefined);
  row.value = '{"drive":7}';
  assert.equal(await a.keeper().read(), undefined);
  row.value = 'not json';
  assert.equal(await a.keeper().read(), undefined);
});

test('clear removes the row and any token waiting', async () => {
  const row = memoryRow();
  const held = heldRefresh(row);
  await held.keeper().keep(TOKEN);
  await held.keeper().clear();
  assert.equal(await held.keeper().read(), undefined);
  await held.keys(await masterBase());
  assert.equal(row.writes, 0);
  await held.keeper().keep(TOKEN);
  await held.keeper().clear();
  assert.equal(row.value, undefined);
});

test('a new token replaces the old one', async () => {
  const row = memoryRow();
  const held = heldRefresh(row);
  await held.keys(await masterBase());
  await held.keeper().keep(TOKEN);
  await held.keeper().keep('CANARY-refresh-2');
  assert.equal(await held.keeper().read(), 'CANARY-refresh-2');
});

test('a device without the words reads its copy\u2019s token; a new one is owed until the copy holds it; nothing is written to the row', async () => {
  const row = memoryRow();
  const held = heldRefresh(row);
  await held.keys(undefined, new Map([['drive', TOKEN]]));
  assert.equal(await held.keeper().read(), TOKEN);
  assert.equal(held.owed(), undefined);
  await held.keeper().keep('CANARY-refresh-2');
  assert.equal(held.owed(), 'CANARY-refresh-2');
  assert.equal(await held.keeper().read(), 'CANARY-refresh-2');
  await held.keys(undefined, new Map([['drive', 'CANARY-refresh-2']]));   // confirmed into the copy
  assert.equal(held.owed(), undefined);
  assert.equal(row.writes, 0);
  await held.keeper().clear();
  assert.equal(await held.keeper().read(), undefined, 'a forgotten account is not offered again from the copy');
  held.drop();
  assert.equal(held.owed(), undefined);
});

test('a full device never owes a token to a copy', async () => {
  const held = heldRefresh(memoryRow());
  await held.keeper().keep(TOKEN);
  assert.equal(held.owed(), undefined, 'waiting for M, not for a copy');
});
