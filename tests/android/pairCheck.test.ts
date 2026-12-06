import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  codesProblem, digestProblem, fieldAfter, folderOf, joinEnded, lockScreenShown, pageLockShown, marksFromPage, marksFromScreen, markOf, ownerWords, PAIR_STEPS, pageMarks, pagePress, pageType, pairArgs,
  PRESS_TEXT, pidOfUser, refusedOnceProblem, wordsOffProblems, GOOGLE_ACCOUNT_WORDS, OWNER_WAIT_S, pairEndLine, screenAsleep, screenSplit,
} from '../../scripts/android/checks/pairPlan.ts';

// The two-device check's own logic (plan Task 6.2, prep): what it reads of each tests panel (by devtools on the
// emulator, from the screen on the tablet), what it presses, and how it judges each step. Invented values only.

test('the steps follow the plan: the join words on, the record compared, removal, the words-off re-join, the passphrase join', () => {
  assert.deepEqual(PAIR_STEPS, [
    'brief', 'A ready', 'B joins (words on)', 'same record', 'Step 2 by hand', 'remove B', 'B joins again (words off)',
    'a forced delete is refused', 'passphrase join from Drive alone', 'release',
  ]);
});

test('arguments: --dry (both sides on the emulator, the second in its own Android user), or live with the tablet\'s serial', () => {
  assert.deepEqual(pairArgs(['--dry']), { dry: true, serial: undefined, from: 'brief', standIn: false, ownerWaitS: OWNER_WAIT_S });
  assert.deepEqual(pairArgs(['--tablet', 'R5CT123ABC']), { dry: false, serial: 'R5CT123ABC', from: 'brief', standIn: false, ownerWaitS: OWNER_WAIT_S });
  assert.deepEqual(pairArgs(['--dry', '--from', 'remove B']), { dry: true, serial: undefined, from: 'remove B', standIn: false, ownerWaitS: OWNER_WAIT_S });
  assert.equal(pairArgs([]), undefined, 'live needs the tablet\'s serial');
  assert.equal(pairArgs(['--tablet', 'emulator-5556']), undefined, 'an emulator is not the tablet');
  assert.equal(pairArgs(['--dry', '--tablet', 'R5CT123ABC']), undefined);
  assert.equal(pairArgs(['--from', 'nothing such', '--dry']), undefined);
  assert.equal(pairArgs(['--wat']), undefined);
});

test('the page\'s marks: every marked element\'s value, by mark, in order; anything else is no read', () => {
  const m = marksFromPage([['sync-status', 'in-step'], ['sync-note', 'refused'], ['sync-note', 'new-key-waits'], ['join-code', 'K63B-1YAK']]);
  assert.ok(m);
  assert.equal(markOf(m, 'sync-status'), 'in-step');
  assert.deepEqual(m.get('sync-note'), ['refused', 'new-key-waits']);
  assert.equal(markOf(m, 'absent'), undefined);
  assert.equal(marksFromPage('nope'), undefined);
  assert.equal(marksFromPage([['a', 3]]), undefined);
  assert.match(pageMarks(), /querySelectorAll\('\[data-a\]\[data-x\]'\)/);
});

test('the screen\'s marks: the ⟦mark=value⟧ tags of the tablet\'s panel, read from the screen\'s text', () => {
  const m = marksFromScreen(['Status', 'In step', '⟦sync-status=in-step⟧', 'Code: K63B-1YAK', '⟦join-code=K63B-1YAK⟧', '⟦sync-note=refused⟧', 'other ⟦sync-note=new-key-waits⟧ text']);
  assert.equal(markOf(m, 'sync-status'), 'in-step');
  assert.equal(markOf(m, 'join-code'), 'K63B-1YAK');
  assert.deepEqual(m.get('sync-note'), ['refused', 'new-key-waits']);
  assert.equal(marksFromScreen(['⟦not a tag⟧', 'Status']).size, 0);
});

test('presses and typing reach only the panels\' own controls; the screen side finds each button by its words', () => {
  assert.match(pagePress('join-start'), /data-a="join-start"/);
  assert.throws(() => pagePress('lockpass'), /not a panel control/);
  assert.match(pageType('join-secret', 'CANARY-pass'), /HTMLInputElement\.prototype/);
  assert.throws(() => pageType('approve-on', 'x'), /not a panel field/);
  assert.throws(() => pageType('join-secret', ''), /nothing to type/);
  for (const mark of ['join-start', 'join-match', 'approve-start', 'approve-on', 'approve-off', 'devices-show', 'device-remove', 'remove-confirm', 'force-delete', 'digest', 'join-passphrase']) {
    assert.ok(typeof PRESS_TEXT[mark] === 'string' && PRESS_TEXT[mark]!.length > 2, mark);
  }
});

test('the dry relay\'s folder: a text only when the plugin answered one', () => {
  assert.equal(folderOf({ folder: '{"files":[]}' }), '{"files":[]}');
  assert.equal(folderOf({ folder: 3 }), undefined);
  assert.equal(folderOf('refused'), undefined);
});

test('the tests app\'s process in one Android user, from ps: the second user\'s is told apart from the first\'s', () => {
  const ps = ['  PID USER           NAME', ' 4120 u0_a187        app.dailycommit.tests', ' 5333 u10_a187       app.dailycommit.tests', ' 5400 u10_a99        com.other'].join('\n');
  assert.equal(pidOfUser(ps, 0, 'app.dailycommit.tests'), '4120');
  assert.equal(pidOfUser(ps, 10, 'app.dailycommit.tests'), '5333');
  assert.equal(pidOfUser(ps, 11, 'app.dailycommit.tests'), undefined);
});

test('verdicts: the same code on both, the same record (a device without the words holds its record-key part), refused once', () => {
  assert.equal(codesProblem('K63B-1YAK', 'K63B-1YAK'), undefined);
  assert.match(codesProblem('K63B-1YAK', 'K63B-1YAQ') ?? '', /differ/);
  assert.match(codesProblem(undefined, 'K63B-1YAK') ?? '', /no code/);
  assert.equal(digestProblem('aaaa1111|bbbb2222', 'aaaa1111|bbbb2222', false), undefined);
  assert.equal(digestProblem('aaaa1111|bbbb2222', 'bbbb2222|bbbb2222', true), undefined);
  assert.match(digestProblem('aaaa1111|bbbb2222', 'cccc3333|cccc3333', true) ?? '', /record-key part/);
  assert.match(digestProblem('aaaa1111|bbbb2222', 'cccc3333|bbbb2222', false) ?? '', /not the same record/);
  assert.match(digestProblem(undefined, 'aaaa1111|bbbb2222', false) ?? '', /no digest/);
  assert.equal(refusedOnceProblem(['refused']), undefined);
  assert.match(refusedOnceProblem([]) ?? '', /not reported/);
  assert.match(refusedOnceProblem(['refused', 'refused']) ?? '', /more than once/);
});

test('a words-off device: its panel says so, and its lock screen offers no passphrase', () => {
  assert.deepEqual(wordsOffProblems(new Map([['sync-kind', ['words-off']]]), false), []);
  assert.deepEqual(wordsOffProblems(new Map([['sync-kind', ['full']]]), true), ['B says it holds the words', 'B\'s lock screen offers the passphrase']);
});

test('what the owner is told at each step he takes part in is plain words, and never names the record', () => {
  for (const step of PAIR_STEPS) {
    const words = ownerWords(step);
    assert.ok(Array.isArray(words));
    for (const line of words) assert.doesNotMatch(line, /CANARY|@|[0-9a-f]{32}/);
  }
  assert.ok(ownerWords('brief').some(l => /invented/.test(l)));
  assert.ok(ownerWords('B joins (words on)').some(l => /They match/.test(l)));
});

test('every button the screen side presses and every field it types in is in the panels, with those very words', async () => {
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const src = ['src/settings/SyncTests.tsx', 'src/first-run/JoinTests.tsx', 'src/app/syncWords.ts']
    .map(f => readFileSync(join(import.meta.dirname, '..', '..', f), 'utf8')).join('\n').replace(/\'/g, "'");
  const { FIELD_LABEL } = await import('../../scripts/android/checks/pairPlan.ts');
  for (const [mark, words] of Object.entries(PRESS_TEXT)) {
    assert.ok(src.includes(`data-a="${mark}"`), `${mark} is a control of the panels`);
    assert.ok(src.includes(words), `"${words}" is on the panels`);
  }
  for (const [mark, label] of Object.entries(FIELD_LABEL)) {
    assert.ok(src.includes(`data-a="${mark}"`), `${mark} is a field of the panels`);
    assert.ok(src.includes(label), `"${label}" labels a field`);
  }
});

test('a field on a screen read is the first editable node after its label (web fields show no words of their own)', () => {
  const n = (text: string, cls = 'android.widget.TextView') => ({ text, desc: '', cls });
  const nodes = [n("Open it with the phone's lock", 'android.widget.RadioButton'), n("This device's own code"), n('', 'android.widget.EditText'), n('Ask another device to approve', 'android.widget.Button'), n('Passphrase to join'), n('', 'android.widget.EditText')];
  assert.equal(fieldAfter(nodes, "This device's own code"), nodes[2]);
  assert.equal(fieldAfter(nodes, 'Passphrase to join'), nodes[5]);
  assert.equal(fieldAfter(nodes, 'Nothing such'), undefined);
});

test('a join has ended when the panel says so, or once the lock screen took its place (the panel is gone then)', () => {
  assert.equal(joinEnded(undefined, false), undefined);
  assert.equal(joinEnded('join:working', false), undefined);
  assert.equal(joinEnded('join:NotKept', false), 'join:NotKept');
  assert.equal(joinEnded('join:Joined', false), 'join:Joined');
  assert.equal(joinEnded(undefined, true), 'join:Joined');
  assert.equal(joinEnded('join:working', true), 'join:Joined');
});

test('the lock screen is told apart from the first screen on a screen read and on the page', () => {
  assert.equal(lockScreenShown(['LOCKED', 'Open']), true);
  assert.equal(lockScreenShown(['Locked']), true);
  assert.equal(lockScreenShown(['STEP 1 OF 4 · THE FIRST DAY ONLY', 'Join a synced vault (tests)']), false);
  assert.equal(lockScreenShown(['Locked', 'Join a synced vault (tests)']), false);
  assert.equal(lockScreenShown(['Unlocked habits']), false);
  const onPage = (text: string): unknown => new Function('document', `return ${pageLockShown()};`)({ body: { innerText: text } });
  const NL = String.fromCharCode(10);
  assert.equal(onPage(['LOCKED', 'Open'].join(NL)), true);
  assert.equal(onPage(['STEP 1 OF 4', 'Join a synced vault (tests)'].join(NL)), false);
  assert.equal(onPage(''), false);
});

test('live with a stand-in: the check presses both panels and compares the codes; the owner is left only Google\'s screens and the hand edits', () => {
  assert.deepEqual(pairArgs(['--tablet', 'R5CT123ABC', '--stand-in']), { dry: false, serial: 'R5CT123ABC', from: 'brief', standIn: true, ownerWaitS: OWNER_WAIT_S });
  assert.deepEqual(pairArgs(['--stand-in', '--tablet', 'R5CT123ABC', '--owner-wait', '90', '--from', 'remove B']), { dry: false, serial: 'R5CT123ABC', from: 'remove B', standIn: true, ownerWaitS: 90 });
  assert.equal(pairArgs(['--dry', '--stand-in']), undefined, 'the dry run has its own stand-in');
  assert.equal(pairArgs(['--tablet', 'R5CT123ABC', '--owner-wait', '0']), undefined);
  assert.equal(pairArgs(['--tablet', 'R5CT123ABC', '--owner-wait', '3601']), undefined);
  assert.equal(pairArgs(['--tablet', 'R5CT123ABC', '--owner-wait', 'soon']), undefined);
  assert.equal(pairArgs(['--tablet', 'R5CT123ABC', '--owner-wait']), undefined);
  assert.ok(OWNER_WAIT_S >= 60 && OWNER_WAIT_S <= 3600);
});

test('the tablet\'s screen read keeps only the tests app\'s nodes; of any other app it keeps only whether Google\'s screen is up', () => {
  const n = (pkg: string, text: string) => ({ pkg, text });
  const read = screenSplit([n('app.dailycommit.tests', 'Join a synced vault (tests)'), n('com.google.android.gms', 'Choose an account'), n('com.google.android.gms', 'someone@example.com'), n('com.android.systemui', '12:00')], 'app.dailycommit.tests');
  assert.deepEqual(read.own, [n('app.dailycommit.tests', 'Join a synced vault (tests)')]);
  assert.equal(read.google, true);
  assert.equal(JSON.stringify(read).includes('example.com'), false, 'nothing of Google\'s screen is kept');
  assert.equal(JSON.stringify(read).includes('Choose'), false);
  assert.equal(screenSplit([n('app.dailycommit.tests', 'x'), n('com.android.systemui', 'y')], 'app.dailycommit.tests').google, false);
});

test('at Google\'s screen the owner is told what to tap in plain words, and the run\'s last line names how to go on', () => {
  for (const line of GOOGLE_ACCOUNT_WORDS) assert.doesNotMatch(line, /CANARY|@|[0-9a-f]{32}/);
  assert.ok(GOOGLE_ACCOUNT_WORDS.some(l => /tablet/.test(l) && /Tests user/.test(l) && /account/.test(l)));
  assert.equal(pairEndLine({ failed: false, ownerAt: undefined, wall: '30.1' }), 'two-device pass: every step PASS (30.1 min)');
  assert.equal(pairEndLine({ failed: true, ownerAt: undefined, wall: '3.0' }), 'two-device pass: FAIL (3.0 min)');
  const owner = pairEndLine({ failed: true, ownerAt: 'B joins (words on)', wall: '12.5' });
  assert.match(owner, /^two-device pass: OWNER NEEDED at "B joins \(words on\)" \(12\.5 min\)/);
  assert.match(owner, /run\.ts pair --tablet <tablet serial> --stand-in --from "B joins \(words on\)"/);
  assert.doesNotMatch(owner, /R5CT|RZ2Y/, 'the line never carries a serial');
});
test('the tablet\'s screen reads as asleep while it dozes or sleeps (the check then wakes it and waits before the keyguard)', () => {
  assert.equal(screenAsleep('  mWakefulness=Dozing'), true);
  assert.equal(screenAsleep('mWakefulness=Asleep\r\n'), true);
  assert.equal(screenAsleep('  mWakefulness=Awake'), false);
  assert.equal(screenAsleep(''), false, 'no answer: no key is pressed');
});