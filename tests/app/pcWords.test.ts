// The PC's words (src/app/pcWords.ts). The screens are written for the phone, so this reads all of them: every sentence
// about the phone, its lock or Android either has the PC's own beside it, and is shown through `say`, or stands on the
// list below of what a PC never shows, with the reason.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parseSync } from 'vite';
import { onPc, phoneSentences, said } from '../../src/app/pcWords.ts';
import { SETTINGS_WORDS } from '../../src/settings/settingsWords.ts';

const PHONE = /\b(phones?|android|samsung|fingerprints?|sensor)\b/i;
const NOT_WORDS = new Set(['phone-lock', 'phone-only', 'fingerprint', 'phone', 'android']);

interface Node { readonly type: string; readonly [key: string]: unknown }
const isNode = (v: unknown): v is Node => typeof v === 'object' && v !== null && typeof (v as { type?: unknown }).type === 'string';

/** Calls `visit` for every node, with the nodes around it, the nearest first. */
function walk(node: Node, visit: (node: Node, around: readonly Node[]) => void, around: readonly Node[] = []): void {
  visit(node, around);
  const next = [node, ...around];
  for (const [key, value] of Object.entries(node)) {
    if (key === 'parent') continue;
    for (const child of Array.isArray(value) ? value : [value]) if (isNode(child)) walk(child, visit, next);
  }
}

/** The text a node shows, if it is one. */
function textOf(node: Node): string | undefined {
  if (node.type === 'Literal' && typeof node['value'] === 'string') return node['value'];
  if (node.type === 'JSXText') return String(node['value']).replace(/\s+/g, ' ');
  if (node.type === 'TemplateElement') return String((node['value'] as { cooked?: unknown }).cooked ?? '');
  return undefined;
}

/** A class list (`btn phone-only`) or a kind (`phone-lock`) is not a sentence. */
const aboutThePhone = (text: string) => PHONE.test(text) && !text.trim().split(/\s+/).every(w => NOT_WORDS.has(w) || /^[a-z]+(-+[a-z0-9]+)*$/.test(w));

/** What is drawn: every area with screens, and the app's own words. The record, the vault and the devices draw nothing. */
const AREAS = ['app', 'diary', 'first-run', 'lock', 'look-back', 'plan', 'reviews', 'settings', 'today', 'ui'];
const FILES = AREAS.flatMap(area => {
  const found: string[] = [];
  const list = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) list(path);
      else if (/\.tsx?$/.test(name) && name !== 'pcWords.ts') found.push(path.replaceAll('\\', '/'));
    }
  };
  list(`src/${area}`);
  return found;
}).map(path => ({ path, body: parseSync(path, readFileSync(path, 'utf8')).program as unknown as Node }));

/** What a PC never shows, by how the sentence begins. */
const NEVER: readonly (readonly [string, readonly string[]])[] = [
  ['the PC has no code of its own beside Windows Hello, and so no fingerprint beside a code', [
    "Fingerprint wasn't set up", 'Five wrong codes, so', 'A new fingerprint was added',
    "Your own code stops people. Someone who can break into the phone's software", 'Daily Commit now opens with your code. Fingerprint',
    'Letting the fingerprint open it', "Use your phone's PIN or pattern", 'Fingerprint opens it too', 'Six digits or more, only for this app', 'If anyone adds a new fingerprint',
    "The phone couldn't confirm the new code", 'Fingerprint is still off', "The phone couldn't confirm the fingerprint", 'Your code, the fingerprint and',
    ' The fingerprint works only beside a code',
  ]],
  ['reminders and check-ins come on the phone only', [
    'Two check-ins a day at most', 'allowing them, keeping them arriving', 'so no check-in or reminder arrives', 'Android asks once whether',
    'If you say no, nothing else changes', "To turn them on later: Android's", 'Samsung phones put apps to sleep', "Open the phone's Settings.",
    'What a locked phone shows', 'Daily Commit asks Android to show', "This hides every app's words on the locked phone", 'Reminders on this phone',
  ]],
  ['the PC says it whole in words of its own (diary/copy.ts), or leaves the line out (Settings)', [
    "Android's clipboard forgets it", "Carried by Android's backup", 'to your Google account, about once a day. A new phone needs',
  ]],
  ['only a page in a browser, which has no copies at all', ['Here only your passphrase opens Daily Commit. On the phone,']],
  ['the inside of an error, never drawn', ["The phone's lock didn't answer."]],
];
const NEVER_SHOWN = NEVER.flatMap(([, starts]) => starts);

test('every sentence about the phone has the PC\'s own beside it, or is never shown on a PC', () => {
  const met = new Set<string>();
  const left: string[] = [];
  for (const { path, body } of FILES) {
    walk(body, node => {
      const text = textOf(node);
      if (text === undefined || !aboutThePhone(text)) return;
      const start = NEVER_SHOWN.find(s => text.startsWith(s));
      if (start !== undefined) met.add(start);
      else if (onPc(text) === text) left.push(`${path}: ${text}`);
    });
  }
  assert.deepEqual(left, []);
  assert.deepEqual(NEVER_SHOWN.filter(s => !met.has(s)), [], 'no longer in the app: off the list');
});

/** Whether an area's screen gives these words to `say`: something around them is a call of `say`, or of what `useSay()` gave. */
const isSaid = (around: readonly Node[]) => around.some(n => {
  if (n.type !== 'CallExpression') return false;
  const callee = n['callee'] as Node;
  if (callee.type === 'Identifier') return callee['name'] === 'say' || callee['name'] === 'said';
  return callee.type === 'CallExpression' && (callee['callee'] as Node)['name'] === 'useSay';
});

/** `Object.keys(WORDS)` reads the names, not the words. */
const onlyKeys = (from: Node | undefined) => from?.type === 'CallExpression' && nameOf((from['callee'] as Node)['property'] as Node | undefined) === 'keys';

const nameOf = (n: Node | undefined): string | undefined => (n?.type === 'Identifier' ? String(n['name']) : undefined);
const changes = (text: string | undefined) => text !== undefined && onPc(text) !== text && !NEVER_SHOWN.some(s => text.startsWith(s));

/**
 * The exported words that differ on a PC, by the name they are exported under: a set of the keys that differ in an object
 * of words, or `true` for the whole of anything else. What is made out of such words differs as well.
 */
function differing(): Map<string, true | Set<string>> {
  const found = new Map<string, true | Set<string>>();
  const holds = (node: Node): boolean => {
    let yes = false;
    walk(node, (n, around) => {
      if (changes(textOf(n))) yes = true;
      const name = nameOf(n);
      const keys = name === undefined ? undefined : found.get(name);
      const from = around[0];
      if (keys === undefined || from?.type === 'ImportSpecifier' || from?.type === 'ExportSpecifier' || onlyKeys(from)) return;
      const key = from?.type === 'MemberExpression' && from['object'] === n && !from['computed'] ? nameOf(from['property'] as Node) : undefined;
      if (keys === true || key === undefined || keys.has(key)) yes = true;
    });
    return yes;
  };
  for (let before = -1; before !== found.size;) {         // words made of words: round again until nothing is new
    before = found.size;
    for (const { path, body } of FILES) {
      if (path.endsWith('.tsx')) continue;
      for (const st of body['body'] as Node[]) {
        const it = (st.type === 'ExportNamedDeclaration' ? st['declaration'] : st) as Node | null;
        if (it?.type === 'FunctionDeclaration' && holds(it)) found.set(nameOf(it['id'] as Node) ?? '', true);
        if (it?.type !== 'VariableDeclaration') continue;
        for (const d of it['declarations'] as Node[]) {
          const name = nameOf(d['id'] as Node), value = d['init'] as Node | null;
          if (name === undefined || !value) continue;
          const object = value.type === 'TSAsExpression' || value.type === 'TSSatisfiesExpression' ? value['expression'] as Node : value;
          if (object.type !== 'ObjectExpression') { if (holds(value)) found.set(name, true); continue; }
          const keys = (object['properties'] as Node[]).filter(holds).map(p => { const k = p['key'] as Node | undefined; return nameOf(k) ?? String(k?.['value']); });
          if (keys.length > 0) found.set(name, new Set(keys));
        }
      }
    }
  }
  return found;
}

test('a screen shows the sentences that differ only through `say`', () => {
  const words = differing();
  assert.ok(['NOTE_WORDS', 'HAND_OFF_WORDS', 'SETTINGS_WORDS', 'STOP_WORDS', 'NO_ANSWER_WORDS', 'START_FAILED_WORDS'].every(n => words.has(n)), 'the words are found at all');
  const bare: string[] = [];
  for (const { path, body } of FILES) {
    if (!path.endsWith('.tsx') || path === 'src/ui/CodePad.tsx') continue;   // the pad for a code of one's own: not on a PC
    walk(body, (n, around) => {
      if (isSaid(around)) return;
      const text = textOf(n);
      if (changes(text)) bare.push(`${path}: ${text}`);
      const name = nameOf(n), from = around[0];
      const keys = name === undefined ? undefined : words.get(name);
      if (keys === undefined || from?.type.startsWith('Import') || (from?.type === 'MemberExpression' && from['property'] === n && !from['computed'])) return;
      const key = from?.type === 'MemberExpression' && !from['computed'] ? nameOf(from['property'] as Node) : undefined;
      if (keys === true || key === undefined || keys.has(key)) bare.push(`${path}: ${name}${key === undefined ? '' : `.${key}`}`);
    });
  }
  assert.deepEqual(bare, []);
});

test('each sentence with words of its own on the PC is still one the phone says', () => {
  const all = new Set<string>();
  for (const { body } of FILES) walk(body, n => { const text = textOf(n); if (text !== undefined) all.add(text); });
  all.add(SETTINGS_WORDS.opensOn(true));                  // put together where it is shown
  const there = [...all];
  assert.deepEqual(phoneSentences().filter(s => !there.some(text => text.includes(s))), []);
});

test('the PC\'s words: sentences, lists, objects and the functions that make them, and nothing is changed on a phone', () => {
  const words = { title: 'Replace everything on this phone?', list: ['Touch the sensor', 'Walk'], make: (n: number) => `The phone is full (${n})`, n: 4, none: undefined };
  assert.equal(said(words, undefined), words);
  assert.equal(said(words, false), words);
  const pc = said(words, true);
  assert.equal(pc.title, 'Replace everything on this PC?');
  assert.deepEqual(pc.list, ['Press it, then use your PIN, fingerprint or face', 'Walk']);
  assert.equal(pc.make(2), "This PC's disk is full (2)");
  assert.deepEqual([pc.n, pc.none], [4, undefined]);
  assert.equal(said(words, true), pc, 'the same words once more are the same object, so nothing is drawn anew for them');
  assert.equal(said('Walk', true), 'Walk');
});

test('a sentence the PC says for one of the phone\'s is never changed a second time', () => {
  for (const phone of phoneSentences()) assert.equal(onPc(onPc(phone)), onPc(phone), phone);
});

test('Settings on a PC: Windows Hello and the disk, nowhere the phone\'s lock or Android', () => {
  const W = said(SETTINGS_WORDS, true);
  assert.equal(W.opensOn(true), 'How Daily Commit opens on this PC');
  assert.equal(W.opensOn(false), 'How Daily Commit opens on this PC');
  for (const answer of [undefined, true, false]) assert.doesNotMatch(W.space('1 MB', answer).sub, PHONE);
});
