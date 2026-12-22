// The right-click menu inside the Windows app: "Refresh" would load the page anew under what is being typed, so the
// engine's menu opens only in a field and on selected text, where it has none.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { menuAllowed, menuOnlyWhereOfUse } from '../../src/device/desktop/menu.ts';

/** An element that is, or lies in, what the given selector parts name. */
const el = (...within: string[]) => ({ closest: (sel: string) => (sel.split(', ').some(s => within.includes(s)) ? {} : null) }) as unknown as EventTarget;
const selection = (holds: EventTarget | undefined) => ({ isCollapsed: holds === undefined, containsNode: (n: Node) => (n as unknown) === holds }) as unknown as Selection;

test('the menu opens in every kind of field', () => {
  for (const field of ['textarea', 'input', '[contenteditable]:not([contenteditable="false"])']) assert.equal(menuAllowed(el(field), null), true, field);
});

test('elsewhere it opens only on the text that is selected', () => {
  const text = el(), beside = el();
  assert.equal(menuAllowed(text, selection(text)), true);
  assert.equal(menuAllowed(beside, selection(text)), false, 'text selected somewhere else');
  assert.equal(menuAllowed(text, selection(undefined)), false);
  assert.equal(menuAllowed(text, null), false);
  assert.equal(menuAllowed(null, null), false);
  assert.equal(menuAllowed(new EventTarget(), selection(text)), false, 'the document itself');
});

test('a right-click on the bare page is stopped, and one in a field is left alone', () => {
  const heard: ((e: unknown) => void)[] = [];
  menuOnlyWhereOfUse({ addEventListener: (name: string, cb: unknown) => { assert.equal(name, 'contextmenu'); heard.push(cb as (e: unknown) => void); }, getSelection: () => null } as unknown as Document);
  const stopped = (target: EventTarget) => { let n = 0; heard[0]!({ target, preventDefault: () => { n += 1; } }); return n; };
  assert.equal(heard.length, 1);
  assert.equal(stopped(el()), 1);
  assert.equal(stopped(el('textarea')), 0);
});
