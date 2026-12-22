// The web engine's right-click menu offers "Refresh" on the bare page, which would load the app anew under what is being
// typed. The menu stays where it is of use and has no Refresh: in a field (paste, spelling) and on selected text (copy).

const FIELD = 'textarea, input, [contenteditable]:not([contenteditable="false"])';

/** Whether the engine's own menu may open where the person right-clicked. */
export function menuAllowed(target: EventTarget | null, selection: Selection | null): boolean {
  const el = target as Partial<Element> | null;
  if (typeof el?.closest !== 'function') return false;
  return el.closest(FIELD) !== null || (selection !== null && !selection.isCollapsed && selection.containsNode(el as Node, true));
}

export function menuOnlyWhereOfUse(page: Pick<Document, 'addEventListener' | 'getSelection'>): void {
  page.addEventListener('contextmenu', e => { if (!menuAllowed(e.target, page.getSelection())) e.preventDefault(); });
}
