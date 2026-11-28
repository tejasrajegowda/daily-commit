// The network rules Android holds the app to (P13): cleartext off for every domain, only the system's
// roots trusted, and the one host DriveSync contacts pinned to Google's own roots, with an expiry.
// Also the manifest lines that go with them: INTERNET (for DriveSync only), the config named, and
// Play services' exported sign-in service removed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (path: string) => readFileSync(new URL(`../../android/app/${path}`, import.meta.url), 'utf8');
const CONFIG = 'src/main/res/xml/network_security_config.xml';
/** Comments out, so a comment that names a setting never counts as the setting. */
const xml = () => read(CONFIG).replace(/<!--[\s\S]*?-->/g, '');
const attr = (tag: string, name: string) => tag.match(new RegExp(`\\b${name}="([^"]*)"`))?.[1];

/**
 * SHA-256 of the public key (SPKI) of each root, base64, as computed from the certificates published at
 * https://pki.goog/repository/ (the same five values Google lists for pinning). A second record of the
 * pins in the XML: changing one there and not here fails.
 */
const GOOGLE_ROOTS: Readonly<Record<string, string>> = {
  'GTS Root R1': 'hxqRlPTu1bMS/0DITB1SSu0vd4u/8l8TjPgfaAp63Gc=',
  'GTS Root R2': 'Vfd95BwDeSQo+NUYxVEEIlvkOlWY2SalKK1lPhzOx78=',
  'GTS Root R3': 'QXnt2YHvdHR3tJYmQIr0Paosp6t/nggsEGD4QJZ3Q0g=',
  'GTS Root R4': 'mEflZT5enoR1FuXLgYYGqnVEoZvmf9c2bVBpiOjYQ0c=',
  'GlobalSign Root CA - R4': 'CLOmM1/OXvSPjw5UOYbAf9GKOxImEp9hhku9W90fHMk=',
};

test('cleartext is off for every domain and nothing turns it back on', () => {
  const src = xml();
  const configs = [...src.matchAll(/<(base-config|domain-config)\b[^>]*>/g)].map(m => m[0]);
  assert.equal(configs.filter(t => t.startsWith('<base-config')).length, 1);
  assert.ok(configs.length >= 2);
  for (const tag of configs) assert.equal(attr(tag, 'cleartextTrafficPermitted'), 'false', tag);
  assert.doesNotMatch(src, /cleartextTrafficPermitted="true"/);
  assert.doesNotMatch(src, /<debug-overrides/);
});

test('only the system\'s roots are trusted, and no pin can be overridden', () => {
  const src = xml();
  const sources = [...src.matchAll(/<certificates\b[^>]*>/g)].map(m => attr(m[0], 'src'));
  assert.ok(sources.length >= 1);
  for (const s of sources) assert.equal(s, 'system');
  assert.doesNotMatch(src, /overridePins/);
});

test('the one pinned host is DriveSync\'s host, alone, without its subdomains', () => {
  const src = xml();
  const domains = [...src.matchAll(/<domain\b([^>]*)>([^<]*)<\/domain>/g)];
  assert.equal(domains.length, 1);
  assert.equal(domains[0]?.[2]?.trim(), 'www.googleapis.com');
  assert.equal(attr(domains[0]?.[1] ?? '', 'includeSubdomains'), 'false');
  const host = read('src/main/java/app/dailycommit/sync/DriveCore.java').match(/public static final String HOST = "([^"]+)";/)?.[1];
  assert.equal(host, 'www.googleapis.com');
});

test('the host is pinned to exactly Google\'s five roots', () => {
  const src = xml();
  const sets = [...src.matchAll(/<pin-set\b[^>]*>([\s\S]*?)<\/pin-set>/g)];
  assert.equal(sets.length, 1);
  const pins = [...(sets[0]?.[1] ?? '').matchAll(/<pin\b([^>]*)>([^<]*)<\/pin>/g)];
  for (const p of pins) assert.equal(attr(p[1] ?? '', 'digest'), 'SHA-256');
  assert.deepEqual(pins.map(p => p[2]?.trim()).sort(), Object.values(GOOGLE_ROOTS).sort());
  for (const pin of Object.values(GOOGLE_ROOTS)) assert.equal(Buffer.from(pin, 'base64').length, 32, pin);
});

test('the pins expire one year after they were taken, and have not expired yet', () => {
  const raw = read(CONFIG);
  const taken = raw.match(/\(taken (\d{4}-\d{2}-\d{2})\)/)?.[1];
  const expiration = attr(xml().match(/<pin-set\b[^>]*>/)?.[0] ?? '', 'expiration');
  assert.ok(taken && expiration && /^\d{4}-\d{2}-\d{2}$/.test(expiration), 'both dates are written');
  const day = 24 * 60 * 60 * 1000;
  const span = (Date.parse(`${expiration}T00:00:00Z`) - Date.parse(`${taken}T00:00:00Z`)) / day;
  assert.ok(span >= 365 && span <= 366, `${span} days`);
  assert.ok(Date.parse(`${expiration}T00:00:00Z`) > Date.now(),
    `the pins lapsed on ${expiration}: take Google's roots again from pki.goog and move both dates on`);
});

test('the manifest asks for INTERNET once, names this config, and keeps cleartext off', () => {
  const manifest = read('src/main/AndroidManifest.xml').replace(/<!--[\s\S]*?-->/g, '');
  assert.equal([...manifest.matchAll(/<uses-permission android:name="android\.permission\.INTERNET"\s*\/>/g)].length, 1);
  assert.match(manifest, /android:networkSecurityConfig="@xml\/network_security_config"/);
  assert.match(manifest, /android:usesCleartextTraffic="false"/);
});

test('Play services\' exported sign-in service is removed from the merged manifest (ruling T0-7)', () => {
  const manifest = read('src/main/AndroidManifest.xml').replace(/<!--[\s\S]*?-->/g, '');
  assert.match(manifest, /<service\s+android:name="com\.google\.android\.gms\.auth\.api\.signin\.RevocationBoundService"\s+tools:node="remove"\s*\/>/);
});

test('Play services\' sign-in library is the one Google library, pinned to an exact version', () => {
  const gradle = read('build.gradle').replace(/\/\/.*$/gm, '');
  const google = [...gradle.matchAll(/['"](com\.google\.[^:'"]+:[^:'"]+):([^'"]*)['"]/g)];
  assert.deepEqual(google.map(m => m[1]), ['com.google.android.gms:play-services-auth']);
  assert.match(google[0]?.[2] ?? '', /^\d+\.\d+\.\d+$/);
});
