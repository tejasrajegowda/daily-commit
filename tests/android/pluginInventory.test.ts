// Every native plugin the page can reach, read from what actually registers them: Capacitor's own
// built-ins (the installed Bridge.java), ours (MainActivity's registerPlugin calls) and the npm
// plugins cap sync lists (capacitor.plugins.json). A plugin added, removed or replaced under a name
// fails here, so a new door from the page to the phone is never added unnoticed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import {
  EXPECTED_PLUGINS, EXPECTED_SYNCED, ROOT, builtInClasses, effectivePlugins, inventoryProblems, ourClasses, pluginName,
  readInventory, syncedClasses, syncedFromPackages,
} from '../../scripts/android/pluginInventory.ts';

test('the page reaches exactly the expected plugins: our refusing stubs under Capacitor\'s HTTP and cookie names, its WebView and SystemBars, App, LocalNotifications, Vault, Shell, DriveSync', () => {
  const inv = readInventory();
  assert.deepEqual([...inv.effective].sort(), [...EXPECTED_PLUGINS].sort());
  assert.deepEqual(inventoryProblems(inv.effective), []);
  assert.deepEqual([...EXPECTED_PLUGINS.keys()].sort(),
    ['App', 'CapacitorCookies', 'CapacitorHttp', 'DriveSync', 'LocalNotifications', 'Shell', 'SystemBars', 'Vault', 'WebView']);
  assert.equal(EXPECTED_PLUGINS.get('CapacitorHttp'), 'app.dailycommit.shell.RefusingHttp');
  assert.equal(EXPECTED_PLUGINS.get('CapacitorCookies'), 'app.dailycommit.shell.RefusingCookies');
});

test('the built-ins are read from the installed Bridge, ours from MainActivity, and the synced list from the installed packages', () => {
  const inv = readInventory();
  assert.deepEqual(inv.builtIns, ['com.getcapacitor.plugin.CapacitorCookies', 'com.getcapacitor.plugin.WebView', 'com.getcapacitor.plugin.CapacitorHttp', 'com.getcapacitor.plugin.SystemBars']);
  assert.deepEqual(inv.ours, ['app.dailycommit.vault.VaultPlugin', 'app.dailycommit.shell.ShellPlugin', 'app.dailycommit.shell.RefusingHttp', 'app.dailycommit.shell.RefusingCookies', 'app.dailycommit.sync.DriveSync']);
  assert.deepEqual(inv.synced, [...EXPECTED_SYNCED]);
});

test('the capacitor.plugins.json cap sync last wrote into the app\'s assets lists exactly what the packages give', () => {
  const built = `${ROOT}/android/app/src/main/assets/capacitor.plugins.json`;
  if (!existsSync(built)) return;      // written by cap sync (npm run android:build); the APK check reads the one in the APK
  assert.deepEqual(syncedClasses(readFileSync(built, 'utf8')).sort(), syncedFromPackages());
});

test('the inventory fails when a plugin is added, removed or replaced under a name', () => {
  const ok = effectivePlugins([
    ...['com.getcapacitor.plugin.CapacitorCookies', 'com.getcapacitor.plugin.WebView', 'com.getcapacitor.plugin.CapacitorHttp', 'com.getcapacitor.plugin.SystemBars']
      .map(cls => ({ name: cls.split('.').at(-1) ?? '', cls })),
    { name: 'Vault', cls: 'app.dailycommit.vault.VaultPlugin' },
    { name: 'Shell', cls: 'app.dailycommit.shell.ShellPlugin' },
    { name: 'CapacitorHttp', cls: 'app.dailycommit.shell.RefusingHttp' },
    { name: 'CapacitorCookies', cls: 'app.dailycommit.shell.RefusingCookies' },
    { name: 'DriveSync', cls: 'app.dailycommit.sync.DriveSync' },
    { name: 'App', cls: 'com.capacitorjs.plugins.app.AppPlugin' },
    { name: 'LocalNotifications', cls: 'com.capacitorjs.plugins.localnotifications.LocalNotificationsPlugin' },
  ]);
  assert.deepEqual(inventoryProblems(ok), []);
  const added = new Map([...ok, ['Camera', 'com.capacitorjs.plugins.camera.CameraPlugin']]);
  assert.match(inventoryProblems(added).join('\n'), /Camera/);
  const removed = new Map(ok);
  removed.delete('DriveSync');
  assert.match(inventoryProblems(removed).join('\n'), /DriveSync/);
  // a synced plugin that takes one of our names wins (it registers after ours)
  const replaced = effectivePlugins([...[...ok].map(([name, cls]) => ({ name, cls })), { name: 'Vault', cls: 'com.example.OtherVault' }]);
  assert.match(inventoryProblems(replaced).join('\n'), /Vault/);
  // the built-in HTTP tool left in place (our stub not registered)
  const builtInHttp = new Map([...ok, ['CapacitorHttp', 'com.getcapacitor.plugin.CapacitorHttp']]);
  assert.match(inventoryProblems(builtInHttp).join('\n'), /CapacitorHttp/);
});

test('a plugin\'s name is its annotation\'s name, or its class name when the annotation gives none (as the Bridge does)', () => {
  assert.equal(pluginName('@CapacitorPlugin(name = "Vault")\npublic class VaultPlugin', 'VaultPlugin'), 'Vault');
  assert.equal(pluginName('@CapacitorPlugin(\n    name = "LocalNotifications",\n    permissions = [ ]\n)\nclass X', 'X'), 'LocalNotifications');
  assert.equal(pluginName('@CapacitorPlugin\npublic class CapacitorCookies extends Plugin', 'CapacitorCookies'), 'CapacitorCookies');
  assert.equal(pluginName('@CapacitorPlugin(\n    permissions = { @Permission(strings = { }, alias = "x") }\n)\npublic class CapacitorHttp', 'CapacitorHttp'), 'CapacitorHttp');
  assert.throws(() => pluginName('public class NotAPlugin', 'NotAPlugin'));
});

test('the readers take what the sources say, in order', () => {
  assert.deepEqual(builtInClasses('private void registerAllPlugins() {\n this.registerPlugin(com.a.B.class);\n this.registerPlugin(com.a.C.class);\n for (x : this.initialPlugins) {'),
    ['com.a.B', 'com.a.C']);
  const main = 'package app.dailycommit;\nimport app.dailycommit.x.A;\nimport app.dailycommit.y.B;\nclass M { void f() { registerPlugin(B.class); registerPlugin(A.class); registerPlugin(Local.class); super.onCreate(s); } }';
  assert.deepEqual(ourClasses(main), ['app.dailycommit.y.B', 'app.dailycommit.x.A', 'app.dailycommit.Local']);
  assert.deepEqual(syncedClasses('[{"pkg":"@capacitor/app","classpath":"com.a.App"}]'), ['com.a.App']);
  assert.throws(() => syncedClasses('{"not":"a list"}'));
});
