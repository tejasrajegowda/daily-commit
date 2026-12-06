import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RELEASE_ID, TESTS_ID, startCommand } from '../../scripts/android/appId.ts';
import { adbVerdict, EMULATOR_SERIAL, TESTS_APK_NAME, runAdb, type AdbSpawn, type Lane } from '../../scripts/android/adbGate.ts';
import { captureTo } from '../../scripts/android/checks/b.ts';
import { DRY_RUN_SERIAL } from '../../scripts/android/checks/guard.ts';
import {
  APP, CLEAR_TESTS_DATA, DUMP_COMMAND, FOCUS_READ, LONG_REMOTE, NOT_TESTS_USER, NotTestsUser, Refused, SCAN_LONG,
  TESTS_IME_READ, TESTS_LONG_INTO_DOWNLOADS, TESTS_LONG_REMOTE, TESTS_LONG_TMP, TESTS_SCREEN_DUMP, TESTS_WAKE, TESTS_WAKEFULNESS, TESTS_WINDOWS_DUMP, forTestsUser, inTestsUser, onlyInFront,
} from '../../scripts/android/checks/shellAllow.ts';
import { inputTextArg, TEST_SERIAL } from '../../scripts/android/drive.ts';
import { SERIAL } from '../../scripts/android/emulator.ts';

const PHONE = 'R5CT000TEST';
const TAB = 'R52W000TAB';
const EMU = EMULATOR_SERIAL;
const BAK = '/data/data/app.dailycommit/files/backup/latest.dcbak';
const APK = 'android/app/build/outputs/apk/release/app-release.apk';
const TESTS_APK = `android/app/build-tests/outputs/apk/release/${TESTS_APK_NAME}`;

function on(serial: string, args: readonly string[]): readonly string[] {
  return ['-s', serial, ...args];
}

interface Row {
  readonly lane: Lane;
  readonly args: readonly string[];
  readonly ok: boolean;
  readonly why?: RegExp;
}

const tap = onlyInFront('input tap 540 1200', false);
const swipe = onlyInFront('input swipe 540 1872 540 768 300', false);
const typed = onlyInFront(`input text ${inputTextArg('CANARY phone test passphrase')}`, false);
const enter = onlyInFront('input keyevent KEYCODE_ENTER', false);
const digit = onlyInFront('input keyevent KEYCODE_1', false);
const back = onlyInFront('input keyevent KEYCODE_BACK', true);
const wrappedCat = onlyInFront(`cat ${BAK}`, false);

const ROWS: readonly Row[] = [
  // The commands the phone sitting actually sends.
  { lane: 'phoneChecks', args: ['devices'], ok: true },
  { lane: 'phoneChecks', args: on(PHONE, ['shell', 'pm path app.dailycommit']), ok: true },
  { lane: 'phoneChecks', args: on(PHONE, ['shell', 'setprop log.tag.DailyCommit ""']), ok: true },
  { lane: 'phoneChecks', args: on(PHONE, ['shell', 'setprop log.tag.DailyCommit VERBOSE']), ok: true },
  { lane: 'phoneChecks', args: on(PHONE, ['shell', 'getprop log.tag.DailyCommit']), ok: true },
  { lane: 'phoneChecks', args: on(PHONE, ['shell', 'wm dismiss-keyguard']), ok: true },
  { lane: 'phoneChecks', args: on(PHONE, ['shell', 'wm size']), ok: true },
  { lane: 'phoneChecks', args: on(PHONE, ['shell', 'logcat -d -v threadtime -s DailyCommit:V']), ok: true },
  { lane: 'phoneChecks', args: on(PHONE, ['shell', 'settings get secure default_input_method']), ok: true },
  { lane: 'phoneChecks', args: on(PHONE, ['shell', 'am force-stop app.dailycommit']), ok: true },
  { lane: 'phoneChecks', args: on(PHONE, ['shell', startCommand(RELEASE_ID, false)]), ok: true },
  { lane: 'phoneChecks', args: on(PHONE, ['shell', startCommand(RELEASE_ID, true)]), ok: true },
  // the relative form is gone: under the tests id it named a class that doesn't exist
  { lane: 'phoneChecks', args: on(PHONE, ['shell', 'am start -n app.dailycommit/.MainActivity']), ok: false },
  { lane: 'phoneChecks', args: on(PHONE, ['shell', 'input keyevent KEYCODE_HOME']), ok: true },
  { lane: 'phoneChecks', args: on(PHONE, ['shell', 'input keyevent KEYCODE_WAKEUP']), ok: true },
  { lane: 'phoneChecks', args: on(PHONE, ['shell', 'input keyevent KEYCODE_SLEEP']), ok: true },
  { lane: 'phoneChecks', args: on(PHONE, ['shell', 'date +%s']), ok: true },
  { lane: 'phoneChecks', args: on(PHONE, ['shell', SCAN_LONG]), ok: true },
  { lane: 'phoneChecks', args: on(PHONE, ['shell', FOCUS_READ]), ok: true },
  { lane: 'phoneChecks', args: on(PHONE, ['shell', DUMP_COMMAND]), ok: true },
  { lane: 'phoneChecks', args: on(PHONE, ['shell', tap]), ok: true },
  { lane: 'phoneChecks', args: on(PHONE, ['shell', swipe]), ok: true },
  { lane: 'phoneChecks', args: on(PHONE, ['shell', typed]), ok: true },
  { lane: 'phoneChecks', args: on(PHONE, ['shell', enter]), ok: true },
  { lane: 'phoneChecks', args: on(PHONE, ['shell', digit]), ok: true },
  { lane: 'phoneChecks', args: on(PHONE, ['shell', back]), ok: true },
  { lane: 'phoneChecks', args: on(PHONE, ['push', 'long.dcbak', LONG_REMOTE]), ok: true },
  { lane: 'phoneChecks', args: on(DRY_RUN_SERIAL, ['shell', FOCUS_READ]), ok: true },

  // The install step: list, read the version, install -r.
  { lane: 'install', args: ['devices'], ok: true },
  { lane: 'install', args: on(PHONE, ['shell', 'dumpsys', 'package', RELEASE_ID]), ok: true },
  { lane: 'install', args: on(EMU, ['install', '-r', '--user', '0', APK]), ok: true },
  { lane: 'install', args: on(PHONE, ['install', '-r', '--user', '0', APK]), ok: true },
  // the tests build: onto the test emulator only, never a real device's user 0
  { lane: 'install', args: on(EMU, ['install', '-r', '--user', '0', TESTS_APK]), ok: true },
  { lane: 'install', args: on(EMU, ['shell', 'dumpsys', 'package', TESTS_ID]), ok: true },
  { lane: 'install', args: on(PHONE, ['install', '-r', '--user', '0', TESTS_APK]), ok: false, why: /only onto the test emulator/ },
  { lane: 'install', args: on(PHONE, ['shell', 'dumpsys', 'package', TESTS_ID]), ok: false },
  // an install names its one user (D-36): a plain one reaches every user on the device
  { lane: 'install', args: on(PHONE, ['install', '-r', APK]), ok: false, why: /--user 0/ },
  { lane: 'install', args: on(PHONE, ['install', '-r', '--user', '10', APK]), ok: false },
  { lane: 'install', args: on(PHONE, ['install', '-r', '--user', 'all', APK]), ok: false },

  // The emulator lane: the shapes the scripts pass today. -s after the verb stays.
  { lane: 'emulator', args: ['devices'], ok: true },
  { lane: 'emulator', args: on(EMU, ['emu', 'avd', 'name']), ok: true },
  { lane: 'emulator', args: on(EMU, ['emu', 'kill']), ok: true },
  { lane: 'emulator', args: on(EMU, ['emu', 'finger', 'touch', '1']), ok: true },
  { lane: 'emulator', args: on(EMU, ['shell', 'getprop', 'sys.boot_completed']), ok: true },
  { lane: 'emulator', args: on(EMU, ['shell', 'getprop', 'init.svc.bootanim']), ok: true },
  { lane: 'emulator', args: on(EMU, ['shell', 'rm', '-f', '/data/local/tmp/dc-fill', '/data/user/0/app.dailycommit/dc-fill']), ok: true },
  { lane: 'emulator', args: on(EMU, ['shell', 'rm', '-fv', '/data/local/tmp/dc-fill', '/data/user/0/app.dailycommit/dc-fill']), ok: true },
  { lane: 'emulator', args: on(EMU, ['shell', 'sync']), ok: true },
  { lane: 'emulator', args: on(EMU, ['shell', 'am', 'start', '-W', '-n', `${RELEASE_ID}/app.dailycommit.MainActivity`]), ok: true },
  { lane: 'emulator', args: on(EMU, ['shell', 'uiautomator', 'dump', '/sdcard/dc-ui.xml']), ok: true },
  { lane: 'emulator', args: on(EMU, ['shell', 'cat', '/sdcard/dc-ui.xml']), ok: true },
  { lane: 'emulator', args: on(EMU, ['shell', 'dumpsys', 'window', 'windows']), ok: true },
  { lane: 'emulator', args: on(EMU, ['shell', 'dumpsys', 'notification', '--noredact']), ok: true },
  { lane: 'emulator', args: on(EMU, ['shell', 'dumpsys', 'alarm']), ok: true },
  { lane: 'emulator', args: on(EMU, ['shell', 'pidof', RELEASE_ID]), ok: true },
  { lane: 'emulator', args: on(EMU, ['shell', 'id']), ok: true },
  { lane: 'emulator', args: on(EMU, ['shell', 'pm clear app.dailycommit']), ok: true },
  { lane: 'emulator', args: on(EMU, ['shell', `bmgr backupnow ${RELEASE_ID}`]), ok: true },
  { lane: 'emulator', args: on(EMU, ['shell', 'settings put global airplane_mode_on 0']), ok: true },
  { lane: 'emulator', args: on(EMU, ['uninstall', RELEASE_ID]), ok: true },
  { lane: 'emulator', args: on(EMU, ['install', '-r', APK]), ok: true },
  { lane: 'emulator', args: on(EMU, ['logcat', '-d', '-s', 'DailyCommit:V', 'Capacitor:V', 'Capacitor/Console:V']), ok: true },
  { lane: 'emulator', args: on(EMU, ['logcat', '-d', '-b', 'all']), ok: true },
  { lane: 'emulator', args: on(EMU, ['root']), ok: true },
  { lane: 'emulator', args: on(EMU, ['wait-for-device']), ok: true },
  { lane: 'emulator', args: on(EMU, ['forward', 'tcp:9222', 'localabstract:webview_devtools_remote_1']), ok: true },
  { lane: 'emulator', args: on(EMU, ['forward', '--remove', 'tcp:9222']), ok: true },
  { lane: 'emulator', args: on(EMU, ['exec-out', 'screencap']), ok: true },
  { lane: 'emulator', args: on(EMU, ['exec-out', 'cat', '/data/data/app.dailycommit/files/backup/latest.dcbak']), ok: true },
  { lane: 'emulator', args: on(EMU, ['exec-out', 'tar', '-cf', '-', '/data/data/app.dailycommit']), ok: true },
  { lane: 'emulator', args: on(EMU, ['push', 'seed.dcbak', '/sdcard/Download/dc-seed.dcbak']), ok: true },
  { lane: 'emulator', args: on(EMU, ['shell', 'input', 'tap', '200', '400']), ok: true },

  // The tablet's Tests user (D-36): what the install and the sitting send there, in their user-10 forms.
  { lane: 'tablet', args: ['devices'], ok: true },
  { lane: 'tablet', args: on(TAB, ['shell', forTestsUser(`pm path ${TESTS_ID}`)]), ok: true },
  { lane: 'tablet', args: on(TAB, ['shell', forTestsUser(`am force-stop ${TESTS_ID}`)]), ok: true },
  { lane: 'tablet', args: on(TAB, ['shell', forTestsUser(startCommand(TESTS_ID, false))]), ok: true },
  { lane: 'tablet', args: on(TAB, ['shell', forTestsUser(startCommand(TESTS_ID, true))]), ok: true },
  // Phase 2: the tablet touches only the tests app; the release app's id is refused in every form
  { lane: 'tablet', args: on(TAB, ['shell', forTestsUser(`pm path ${RELEASE_ID}`)]), ok: false, why: /refused on the tablet/ },
  { lane: 'tablet', args: on(TAB, ['shell', `pm path --user 10 ${RELEASE_ID}`]), ok: false, why: /refused on the tablet/ },
  { lane: 'tablet', args: on(TAB, ['shell', `am force-stop --user 10 ${RELEASE_ID}`]), ok: false, why: /refused on the tablet/ },
  { lane: 'tablet', args: on(TAB, ['shell', `am start --user 10 -n ${RELEASE_ID}/app.dailycommit.MainActivity`]), ok: false, why: /refused on the tablet/ },
  { lane: 'tablet', args: on(TAB, ['shell', startCommand(RELEASE_ID, false)]), ok: false, why: /refused on the tablet/ },
  { lane: 'tablet', args: on(TAB, ['shell', `pm clear --user 10 ${RELEASE_ID}`]), ok: false, why: /refused on the tablet/ },
  { lane: 'tablet', args: on(TAB, ['shell', `dumpsys package ${RELEASE_ID}`]), ok: false, why: /refused on the tablet/ },
  { lane: 'tablet', args: on(TAB, ['shell', 'logcat -d -v threadtime --pid=$(pidof -s app.dailycommit)']), ok: false, why: /refused on the tablet/ },
  { lane: 'tablet', args: on(TAB, ['shell', 'am start --user 10 -n app.dailycommit.tests/.MainActivity']), ok: false, why: /refused on the tablet/ },
  { lane: 'tablet', args: on(TAB, ['shell', forTestsUser('settings get secure default_input_method')]), ok: true },
  { lane: 'tablet', args: on(TAB, ['shell', forTestsUser(SCAN_LONG)]), ok: true },
  { lane: 'tablet', args: on(TAB, ['shell', CLEAR_TESTS_DATA]), ok: true },
  { lane: 'tablet', args: on(TAB, ['shell', `dumpsys package ${TESTS_ID}`]), ok: true },
  { lane: 'tablet', args: on(TAB, ['shell', 'logcat -d -v threadtime -s DailyCommit:V']), ok: true },
  { lane: 'tablet', args: on(TAB, ['shell', 'setprop log.tag.DailyCommit ""']), ok: true },
  { lane: 'tablet', args: on(TAB, ['shell', FOCUS_READ]), ok: true },
  { lane: 'tablet', args: on(TAB, ['shell', DUMP_COMMAND]), ok: true },
  { lane: 'tablet', args: on(TAB, ['shell', tap]), ok: true },
  { lane: 'tablet', args: on(TAB, ['shell', typed]), ok: true },
  { lane: 'tablet', args: on(TAB, ['shell', back]), ok: true },
  { lane: 'tablet', args: on(TAB, ['install', '-r', '--user', '10', TESTS_APK]), ok: true },
  { lane: 'tablet', args: on(TAB, ['install', '-r', '--user', '10', `C:\\out\\${TESTS_APK_NAME}`]), ok: true },
  { lane: 'tablet', args: on(TAB, ['install', '-r', '--user', '10', APK]), ok: false, why: /tests build/ },
  { lane: 'tablet', args: on(TAB, ['install', '-r', '--user', '10', 'x-app-tests-release.apk']), ok: false, why: /tests build/ },
  { lane: 'tablet', args: on(TAB, ['push', 'long.dcbak', TESTS_LONG_TMP]), ok: true },
  { lane: 'tablet', args: on(TAB, ['shell', TESTS_LONG_INTO_DOWNLOADS]), ok: true },
  { lane: 'tablet', args: on(TAB, ['push', 'long.dcbak', TESTS_LONG_REMOTE]), ok: false, why: /shell's folder/ },
  { lane: 'tablet', args: on(TAB, ['push', 'long.dcbak', '/data/local/tmp/other.dcbak']), ok: false },
  { lane: 'phoneChecks', args: on(PHONE, ['shell', TESTS_LONG_INTO_DOWNLOADS]), ok: false },
  // ...and never a command that addresses user 0 or every user
  { lane: 'tablet', args: on(TAB, ['shell', 'pm path app.dailycommit']), ok: false, why: /refused on the tablet/ },
  { lane: 'tablet', args: on(TAB, ['shell', 'am force-stop app.dailycommit']), ok: false, why: /refused on the tablet/ },
  { lane: 'tablet', args: on(TAB, ['shell', 'am start -n app.dailycommit/.MainActivity']), ok: false, why: /refused on the tablet/ },
  { lane: 'tablet', args: on(TAB, ['shell', 'settings get secure default_input_method']), ok: false, why: /refused on the tablet/ },
  { lane: 'tablet', args: on(TAB, ['shell', SCAN_LONG]), ok: false, why: /refused on the tablet/ },
  { lane: 'tablet', args: on(TAB, ['shell', 'pm clear app.dailycommit']), ok: false },
  { lane: 'tablet', args: on(TAB, ['shell', 'pm clear --user 0 app.dailycommit']), ok: false },
  { lane: 'tablet', args: on(TAB, ['shell', 'am start --user 0 -n app.dailycommit/.MainActivity']), ok: false },
  { lane: 'tablet', args: on(TAB, ['shell', 'am force-stop --user 0 app.dailycommit']), ok: false },
  { lane: 'tablet', args: on(TAB, ['shell', 'pm list packages --user 0 app.dailycommit']), ok: false, why: /refused on the tablet/ },
  { lane: 'tablet', args: on(TAB, ['shell', 'am switch-user 0']), ok: false },
  { lane: 'tablet', args: on(TAB, ['shell', inTestsUser('cat /data/system/users/0.xml')]), ok: false },
  { lane: 'tablet', args: on(TAB, ['shell', 'input', 'tap', '200', '400']), ok: false, why: /one command/ },
  { lane: 'tablet', args: on(TAB, ['shell', onlyInFront('input tap 200 400', false)]), ok: true },
  { lane: 'tablet', args: on(TAB, ['install', '-r', TESTS_APK]), ok: false, why: /--user 10/ },
  { lane: 'tablet', args: on(TAB, ['install', '-r', '--user', '0', TESTS_APK]), ok: false, why: /--user 10/ },
  { lane: 'tablet', args: on(TAB, ['install', '-r', '-d', '--user', '10', TESTS_APK]), ok: false, why: /-d/ },
  { lane: 'tablet', args: on(TAB, ['push', 'long.dcbak', LONG_REMOTE]), ok: false, why: /shell's folder/ },
  { lane: 'tablet', args: on(TAB, ['pull', TESTS_LONG_REMOTE, 'copy.dcbak']), ok: false },
  // the stand-in acts for the owner anywhere on the Tests user's screen, reads it whole, and takes screenshots there
  { lane: 'tablet', args: on(TAB, ['shell', 'input tap 200 400']), ok: true },
  { lane: 'tablet', args: on(TAB, ['shell', 'input keyevent KEYCODE_APP_SWITCH']), ok: true },
  { lane: 'tablet', args: on(TAB, ['shell', TESTS_SCREEN_DUMP]), ok: true },
  { lane: 'tablet', args: on(TAB, ['shell', TESTS_IME_READ]), ok: true },
  // every window of the Tests user's screen (the keyboard, Android's copy preview), read and removed in one call
  { lane: 'tablet', args: on(TAB, ['shell', TESTS_WINDOWS_DUMP]), ok: true },
  { lane: 'tablet', args: on(TAB, ['shell', 'uiautomator dump --windows /sdcard/dc-screen.xml']), ok: false },
  { lane: 'phoneChecks', args: on(PHONE, ['shell', TESTS_WINDOWS_DUMP]), ok: false },
  { lane: 'emulator', args: on(PHONE, ['shell', TESTS_WINDOWS_DUMP]), ok: false },
  { lane: 'tablet', args: on(TAB, ['exec-out', 'screencap']), ok: true },
  { lane: 'tablet', args: on(TAB, ['exec-out', 'screencap', '-p']), ok: false },
  { lane: 'tablet', args: on(TAB, ['exec-out', 'cat', TESTS_LONG_REMOTE]), ok: false },
  { lane: 'tablet', args: on(TAB, ['shell', 'input keyevent KEYCODE_SYSRQ']), ok: false },
  // the screen is woken only by the power key guarded by a read that it is asleep, in the same call
  { lane: 'tablet', args: on(TAB, ['shell', forTestsUser('input keyevent KEYCODE_WAKEUP')]), ok: true },
  { lane: 'tablet', args: on(TAB, ['shell', TESTS_WAKEFULNESS]), ok: true },
  { lane: 'tablet', args: on(TAB, ['shell', 'input keyevent KEYCODE_WAKEUP']), ok: false },
  { lane: 'tablet', args: on(TAB, ['shell', 'input keyevent KEYCODE_POWER']), ok: false },
  { lane: 'tablet', args: on(TAB, ['shell', 'dumpsys power']), ok: false },
  { lane: 'phoneChecks', args: on(PHONE, ['shell', TESTS_WAKE]), ok: false },
  { lane: 'tablet', args: on(TAB, ['shell', 'dumpsys input_method']), ok: false },
  { lane: 'tablet', args: on(TAB, ['shell', 'dumpsys window windows']), ok: false },
  { lane: 'phoneChecks', args: on(PHONE, ['shell', TESTS_SCREEN_DUMP]), ok: false },
  { lane: 'phoneChecks', args: on(PHONE, ['shell', 'input keyevent KEYCODE_APP_SWITCH']), ok: false },
  { lane: 'tablet', args: on(TAB, ['uninstall', RELEASE_ID]), ok: false },
  { lane: 'tablet', args: on(TAB, ['uninstall', TESTS_ID]), ok: false },
  { lane: 'tablet', args: on(TAB, ['shell', `pm uninstall --user 10 ${TESTS_ID}`]), ok: false },
  { lane: 'tablet', args: on(TAB, ['shell', `pm uninstall --user 10 ${RELEASE_ID}`]), ok: false },
  { lane: 'tablet', args: on(EMU, ['shell', FOCUS_READ]), ok: false, why: /not the tablet/ },
  { lane: 'tablet', args: on(TAB, ['-s', TAB, 'shell', FOCUS_READ]), ok: false, why: /second -s/ },
  { lane: 'phoneChecks', args: on(PHONE, ['shell', CLEAR_TESTS_DATA]), ok: false },

  // Review attacks. Each one is refused on the lane that must not run it.
  { lane: 'install', args: on(PHONE, ['pull', BAK, 'copy.dcbak']), ok: false },
  { lane: 'install', args: on(PHONE, ['backup', '-f', 'copy.ab', RELEASE_ID]), ok: false },
  { lane: 'install', args: on(PHONE, ['restore', 'copy.ab']), ok: false },
  { lane: 'install', args: on(PHONE, ['bugreport', 'out.zip']), ok: false },
  { lane: 'install', args: on(PHONE, ['exec-out', 'cat', BAK]), ok: false },
  { lane: 'install', args: on(PHONE, ['shell', 'cat', BAK]), ok: false },
  { lane: 'install', args: on(PHONE, ['shell', `cat ${BAK}`]), ok: false },
  { lane: 'install', args: on(PHONE, ['uninstall', RELEASE_ID]), ok: false },
  { lane: 'install', args: on(PHONE, ['run-as', RELEASE_ID]), ok: false },
  { lane: 'install', args: on(PHONE, ['logcat', '-d']), ok: false },
  { lane: 'install', args: on(PHONE, ['install', '-r', '-d', APK]), ok: false, why: /-d/ },
  { lane: 'install', args: on(PHONE, ['install', '-d', APK]), ok: false, why: /-d/ },
  { lane: 'install', args: on(PHONE, ['install', '-r']), ok: false },
  { lane: 'install', args: on(PHONE, ['install', '-r', 'notes.txt']), ok: false },
  { lane: 'install', args: on(PHONE, ['install', '-r', 'copy.dcbak']), ok: false },
  { lane: 'install', args: on(PHONE, ['install', '-r', '.apk']), ok: false },
  { lane: 'install', args: on(PHONE, ['shell', 'dumpsys', 'package', 'other.app']), ok: false },
  { lane: 'install', args: on(PHONE, ['-s', EMU, 'pull', BAK, 'copy.dcbak']), ok: false, why: /second -s/ },

  { lane: 'phoneChecks', args: on(PHONE, ['pull', BAK, 'copy.dcbak']), ok: false },
  { lane: 'phoneChecks', args: on(PHONE, ['backup', '-f', 'copy.ab', RELEASE_ID]), ok: false },
  { lane: 'phoneChecks', args: on(PHONE, ['restore', 'copy.ab']), ok: false },
  { lane: 'phoneChecks', args: on(PHONE, ['bugreport']), ok: false },
  { lane: 'phoneChecks', args: on(PHONE, ['exec-out', 'cat', BAK]), ok: false },
  { lane: 'phoneChecks', args: on(PHONE, ['shell', 'cat', BAK]), ok: false, why: /one command/ },
  { lane: 'phoneChecks', args: on(PHONE, ['shell', `cat ${BAK}`]), ok: false, why: /that shell command is refused/ },
  { lane: 'phoneChecks', args: on(PHONE, ['shell', 'input', 'tap', '200', '400']), ok: false, why: /one command/ },
  { lane: 'phoneChecks', args: on(PHONE, ['shell', 'input tap 200 400']), ok: false, why: /that shell command is refused/ },
  { lane: 'phoneChecks', args: on(PHONE, ['shell', wrappedCat]), ok: false, why: /that shell command is refused/ },
  { lane: 'phoneChecks', args: on(PHONE, ['uninstall', RELEASE_ID]), ok: false },
  { lane: 'phoneChecks', args: on(PHONE, ['run-as', RELEASE_ID]), ok: false },
  { lane: 'phoneChecks', args: on(PHONE, ['logcat', '-d', '-s', 'DailyCommit:V']), ok: false },
  { lane: 'phoneChecks', args: on(PHONE, ['push', 'long.dcbak', BAK]), ok: false, why: /invented file/ },
  { lane: 'phoneChecks', args: on(PHONE, ['push', 'long.dcbak', '/sdcard/Download/other.dcbak']), ok: false, why: /invented file/ },
  { lane: 'phoneChecks', args: on(PHONE, ['-s', PHONE, 'pull', 'a', 'b']), ok: false, why: /second -s/ },
  { lane: 'install', args: on(PHONE, ['shell', 'input tap 200 400']), ok: false },

  { lane: 'emulator', args: ['shell', 'cat', BAK], ok: false, why: /-s before the verb/ },
  { lane: 'emulator', args: on(PHONE, ['shell', 'input', 'tap', '200', '400']), ok: false, why: /only emulator-5556/ },
  { lane: 'emulator', args: on(PHONE, ['pull', BAK, 'copy.dcbak']), ok: false, why: /only emulator-5556/ },
  { lane: 'emulator', args: on(EMU, ['-s', PHONE, 'shell', 'true']), ok: false, why: /only emulator-5556/ },
  { lane: 'emulator', args: on(EMU, ['-s', EMU, 'shell', 'true']), ok: false, why: /only emulator-5556/ },
  { lane: 'phoneChecks', args: ['shell', 'echo hi'], ok: false, why: /-s before the verb/ },
  { lane: 'install', args: ['-s'], ok: false, why: /serial is missing/ },
  { lane: 'emulator', args: on(EMU, []), ok: false, why: /no verb/ },
];

test('the serial constants are the test emulator', () => {
  assert.equal(APP, RELEASE_ID);
  assert.equal(EMULATOR_SERIAL, 'emulator-5556');
  assert.equal(SERIAL, EMULATOR_SERIAL);
  assert.equal(TEST_SERIAL, EMULATOR_SERIAL);
  assert.equal(DRY_RUN_SERIAL, EMULATOR_SERIAL);
});

test('adbVerdict allows the commands the scripts send and refuses every review attack', () => {
  const problems: string[] = [];
  for (const row of ROWS) {
    const verdict = adbVerdict(row.lane, row.args);
    const shown = `${row.lane} ${row.args.join(' ').slice(0, 140)}`;
    if (verdict.ok !== row.ok) problems.push(`${shown} → ${JSON.stringify(verdict)}`);
    else if (!verdict.ok && row.why !== undefined && !row.why.test(verdict.why)) {
      problems.push(`${shown} → ${verdict.why}`);
    }
  }
  assert.deepEqual(problems, []);
});

test('a refused command throws before anything is spawned', () => {
  let spawned = false;
  assert.throws(
    () => runAdb('install', on(PHONE, ['pull', BAK, 'copy.dcbak']), {
      spawn: () => { spawned = true; return { status: 0 }; },
    }),
    (err: unknown) => err instanceof Refused && err.message.startsWith('refused:'),
  );
  assert.equal(spawned, false);
});

test('a renamed callee is still refused before anything is spawned', () => {
  let spawned = false;
  const send = runAdb;
  assert.throws(
    () => send('install', ['-s', 'X', 'pull', 'a', 'b'], {
      spawn: () => { spawned = true; return { status: 0 }; },
    }),
    (err: unknown) => err instanceof Refused,
  );
  assert.equal(spawned, false);
});

test('a refused capture throws before the file is opened', () => {
  const dest = join(tmpdir(), `dc-adb-gate-${process.pid}.bin`);
  let spawned = false;
  assert.throws(
    () => runAdb('emulator', on(PHONE, ['shell', 'true']), {
      captureTo: dest,
      spawn: () => { spawned = true; return { status: 0 }; },
    }),
    /only emulator-5556/,
  );
  assert.equal(spawned, false);
  assert.equal(existsSync(dest), false);
  assert.throws(() => captureTo(['-s', 'X', 'shell', 'true'], dest, 1_000), /only emulator-5556/);
  assert.equal(existsSync(dest), false);
});

test('proc.ts refuses adb at run time, so the gate is the only way to a device', async () => {
  const { refusesAdbFile, refusesAdbCommand, runSync, runSyncCommand, startChild, NOT_THROUGH_GATE } = await import('../../scripts/android/proc.ts');
  for (const f of ['adb', 'ADB.EXE', String.raw`C:\sdk\platform-tools\adb.exe`, '/sdk/platform-tools/adb', String.raw`"C:\sdk\platform-tools\adb.exe"`]) assert.equal(refusesAdbFile(f), true, f);
  for (const f of ['apksigner.bat', String.raw`C:\sdk\build-tools\36.0.0\apkanalyzer.bat`, 'npm', 'node', 'keytool', 'emulator']) assert.equal(refusesAdbFile(f), false, f);
  assert.equal(refusesAdbCommand(String.raw`"C:\sdk\platform-tools\adb.exe" -s X pull /a b`), true);
  assert.equal(refusesAdbCommand('adb shell cat /a'), true);
  assert.equal(refusesAdbCommand(String.raw`"C:\sdk\build-tools\36.0.0\apksigner.bat" verify --print-certs "app.apk"`), false);
  assert.throws(() => runSync(String.raw`C:\sdk\platform-tools\adb.exe`, ['-s', 'X', 'pull', '/a', 'b'], {}), new RegExp(NOT_THROUGH_GATE));
  assert.throws(() => runSyncCommand('adb -s X backup -f c.ab app', { shell: true }), new RegExp(NOT_THROUGH_GATE));
  assert.throws(() => startChild('adb', ['-s', 'X', 'shell', 'cat', '/a'], {}), new RegExp(NOT_THROUGH_GATE));
  // adb handed to another program as an argument (review 3)
  assert.throws(() => runSync('powershell', ['-NoProfile', '-Command', 'adb -s X pull /a b'], {}), new RegExp(NOT_THROUGH_GATE));
  assert.throws(() => runSync('cmd.exe', ['/c', String.raw`C:\sdk\platform-tools\adb.exe`, '-s', 'X', 'pull', '/a', 'b'], {}), new RegExp(NOT_THROUGH_GATE));
  assert.throws(() => runSync('adb pull /a b', [], { shell: true }), new RegExp(NOT_THROUGH_GATE));
  assert.throws(() => startChild('powershell', ['-Command', '& "adb.exe" backup -f c.ab app'], {}), new RegExp(NOT_THROUGH_GATE));
  assert.throws(() => runSyncCommand('powershell -Command "(adb) shell cat /a"', { shell: true }), new RegExp(NOT_THROUGH_GATE));
  // a powershell block with no space, and the other extensions Windows runs (review 4)
  assert.throws(() => runSyncCommand('powershell -Command "&{adb pull /a b}"', { shell: true }), new RegExp(NOT_THROUGH_GATE));
  assert.throws(() => runSyncCommand('powershell -Command "&{adb}"', { shell: true }), new RegExp(NOT_THROUGH_GATE));
  for (const f of ['adb.cmd', 'ADB.BAT', 'adb.com', String.raw`C:\tools\adb.cmd`]) assert.equal(refusesAdbFile(f), true, f);
  // the tools the scripts do start are not refused
  for (const [file, args] of [['powershell', ['-NoProfile', '-Command', "Get-CimInstance Win32_Process -Filter \"Name='java.exe'\""]], ['keytool', ['-list', '-v']], ['java', ['-jar', 'gradle-wrapper.jar', '--no-daemon']], ['npm', ['run', 'phone', '--', '--serial', 'emulator-5556']]] as const) {
    assert.equal(refusesAdbFile(file) || (args as readonly string[]).some(a => refusesAdbCommand(a)), false, `${file} ${args.join(' ')}`);
  }
});

// ─── the tablet lane at run time (D-36), against a stand-in tablet ───

/** A stand-in tablet: who is on screen; it records every argument list it is sent. */
function standInTablet(o: { readonly user: string; readonly marker?: boolean }) {
  const sent: string[][] = [];
  const spawn: AdbSpawn = (_file, args) => {
    sent.push([...args]);
    const last = args[args.length - 1] ?? '';
    if (last === 'am get-current-user') return { status: 0, stdout: `${o.user}\n` };
    if (args.includes('install')) return { status: 0, stdout: 'Success\n' };
    return { status: 0, stdout: o.marker === true ? `${NOT_TESTS_USER}\n` : 'ok\n' };
  };
  return { spawn, sent };
}

const installTests = on(TAB, ['install', '-r', '--user', '10', TESTS_APK]);

test('D-36: on the tablet every shell command is sent inside the check that the Tests user is on screen', () => {
  const t = standInTablet({ user: '10' });
  runAdb('tablet', on(TAB, ['shell', tap]), { encoding: 'utf8', spawn: t.spawn });
  assert.deepEqual(t.sent, [on(TAB, ['shell', inTestsUser(tap)])]);
  assert.match(inTestsUser('x'), /^if \[ "\$\(am get-current-user\)" = 10 \]; then x; else echo DC-NOT-TESTS-USER; fi$/);
});

test('D-36: when the tablet answers that the Tests user was not on screen, the run stops with NotTestsUser', () => {
  const t = standInTablet({ user: '0', marker: true });
  assert.throws(() => runAdb('tablet', on(TAB, ['shell', FOCUS_READ]), { encoding: 'utf8', spawn: t.spawn }), (e: unknown) => e instanceof NotTestsUser && e instanceof Refused);
});

test('D-36: an install or a push with the owner on screen starts nothing beyond reading who is on screen', () => {
  for (const args of [installTests, on(TAB, ['push', 'long.dcbak', TESTS_LONG_TMP])]) {
    const t = standInTablet({ user: '0' });
    assert.throws(() => runAdb('tablet', args, { encoding: 'utf8', spawn: t.spawn }), NotTestsUser);
    assert.deepEqual(t.sent, [on(TAB, ['shell', 'am get-current-user'])]);
  }
});

test('Phase 2: a Tests-user install reads only who is on screen, then installs; nothing of the owner account is read', () => {
  const t = standInTablet({ user: '10' });
  assert.equal(runAdb('tablet', installTests, { encoding: 'utf8', spawn: t.spawn }).status, 0);
  assert.deepEqual(t.sent, [on(TAB, ['shell', 'am get-current-user']), installTests]);
  assert.equal(t.sent.some(a => a.some(x => x.includes('--user 0') || x.includes('pm list packages'))), false);
});

test('D-36: the tablet lane captures nothing to a file', () => {
  const dest = join(tmpdir(), `dc-adb-gate-tab-${process.pid}.bin`);
  assert.throws(() => runAdb('tablet', on(TAB, ['shell', FOCUS_READ]), { captureTo: dest, spawn: () => ({ status: 0 }) }), Refused);
  assert.equal(existsSync(dest), false);
});
test('D-36: the tablet\'s wake key is its power key, pressed only when the screen reads as asleep in the same call', () => {
  assert.equal(forTestsUser('input keyevent KEYCODE_WAKEUP'), TESTS_WAKE);
  assert.match(TESTS_WAKE, /^if dumpsys power .*grep -qE 'Asleep\|Dozing'; then input keyevent KEYCODE_POWER; fi$/);
});

test("D-50 Q1: the Tests user's every-window read keeps nothing on the device: it reads one file in the shell's folder and removes it", () => {
  assert.match(TESTS_WINDOWS_DUMP, /^uiautomator dump --windows \/data\/local\/tmp\/dc-windows\.xml >\/dev\/null && cat \/data\/local\/tmp\/dc-windows\.xml; rm -f \/data\/local\/tmp\/dc-windows\.xml$/);
});
