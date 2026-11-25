// Writes db-v2.fixture.json: every row of a schema v2 database holding the invented record, change
// log included. Run once, by hand, by the last app at schema 2: node tests/record/fixtures/writeDbV2Fixture.ts.
// It refuses to replace the file, and refuses to run under any other schema.
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SCHEMA_VERSION } from '../../../src/record/db.ts';
import { filledRecord } from '../helpers.ts';

const path = join(import.meta.dirname, 'db-v2.fixture.json');
if (existsSync(path)) throw new Error('db-v2.fixture.json exists; a version\'s fixture is never written again');
if ((SCHEMA_VERSION as number) !== 2) throw new Error(`this writes a schema 2 database, and the app is at schema ${SCHEMA_VERSION}`);
const { db } = await filledRecord();
const tables = Object.fromEntries(await Promise.all(db.tables.map(async t => [t.name, await t.toArray()] as const)));
writeFileSync(path, `${JSON.stringify({ schema_version: 2, tables }, null, 1)}\n`);
console.log('wrote', Object.fromEntries(Object.entries(tables).map(([name, rows]) => [name, rows.length])));
