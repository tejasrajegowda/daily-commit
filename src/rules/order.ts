// Where a habit sits in a list (design §5.3, F23): by its `order`, then by its id. Two devices reordering at
// once can leave two habits with the same number; the id settles them, so every device shows the same list.

/** Compares two habits for a list: `order` first, then id. */
export function byOrder(a: { readonly order: number; readonly id: string }, b: { readonly order: number; readonly id: string }): number {
  return a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}
