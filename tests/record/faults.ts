import type { DBCore, Middleware } from 'dexie';

/**
 * Storage that fails while writing its Nth row (counting every row written through it), with the
 * given error. Used to show that a failed save leaves nothing behind, and that a full disk is told
 * apart from other failures.
 */
export function failAtRow(n: number, error: () => Error = () => new Error('injected failure')): Middleware<DBCore> {
  let rows = 0;
  return {
    stack: 'dbcore',
    name: 'failAtRow',
    create: down => ({
      ...down,
      table: name => {
        const table = down.table(name);
        return {
          ...table,
          mutate: req => {
            const count = req.type === 'add' || req.type === 'put' ? req.values.length : 0;
            if (rows < n && rows + count >= n) {
              rows += count;
              throw error();
            }
            rows += count;
            return table.mutate(req);
          },
        };
      },
    }),
  };
}

/**
 * Storage that fails once armed: `arm(n)` makes the Nth row written after it fail with the given error, once.
 * For showing that a write made after some setup leaves nothing behind.
 */
export function armedFailure(error: () => Error = () => new Error('injected failure')): { readonly middleware: Middleware<DBCore>; arm(n: number): void } {
  let left: number | undefined;
  return {
    arm(n) { left = n; },
    middleware: {
      stack: 'dbcore',
      name: 'armedFailure',
      create: down => ({
        ...down,
        table: name => {
          const table = down.table(name);
          return {
            ...table,
            mutate: req => {
              const count = req.type === 'add' || req.type === 'put' ? req.values.length : 0;
              if (left !== undefined && count > 0) {
                if (count >= left) {
                  left = undefined;
                  throw error();
                }
                left -= count;
              }
              return table.mutate(req);
            },
          };
        },
      }),
    },
  };
}
