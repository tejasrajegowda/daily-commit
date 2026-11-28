// The route table (0.3.0 ask A8): every request the app can make is one row of DriveCore.ROUTES, and
// every row is pinned here. The native-source test checks the Java table equals this list; the APK
// check checks the built DriveCore carries exactly these paths and the one host. Adding a request
// means adding a row in both places, where a review sees it. A leaf: it imports nothing.

/** The only host the app contacts. */
export const DRIVE_HOST = 'www.googleapis.com';

/** One row: the method (the effective one: an update is PATCH, sent as POST + the override), the exact path, and the query it takes, as written in DriveCore (a quoted value is fixed text, a bare name a DriveCore constant). */
export interface Route { readonly method: string; readonly path: string; readonly query: readonly (readonly [string, string])[] }

export const DRIVE_ROUTES: readonly Route[] = [
  { method: 'GET', path: '/drive/v3/files', query: [['spaces', 'APPDATA'], ['pageSize', '"1000"'], ['fields', 'LIST_FIELDS'], ['pageToken', 'OPTIONAL']] },
  { method: 'GET', path: '/drive/v3/files/generateIds', query: [['count', 'ANY'], ['space', 'APPDATA'], ['type', '"files"']] },
  { method: 'POST', path: '/upload/drive/v3/files', query: [['uploadType', '"multipart"'], ['fields', '"id"']] },
  { method: 'PATCH', path: '/upload/drive/v3/files/{id}', query: [['uploadType', '"media"'], ['fields', '"id"']] },
  { method: 'GET', path: '/drive/v3/files/{id}', query: [['alt', '"media"']] },
  { method: 'DELETE', path: '/drive/v3/files/{id}', query: [] },
];

/** The rows of `ROUTES` in DriveCore.java's source, in order. */
export function readRoutes(driveCoreSource: string): Route[] {
  const start = driveCoreSource.indexOf('List<Route> ROUTES');
  if (start < 0) throw new Error('DriveCore.ROUTES not found');
  const end = driveCoreSource.indexOf(';', start);
  const table = driveCoreSource.slice(start, end);
  return [...table.matchAll(/new Route\(([^)]*)\)/g)].map(m => {
    const args = (m[1] ?? '').split(',').map(a => a.trim());
    const literal = (a: string | undefined) => /^"([^"]*)"$/.exec(a ?? '')?.[1];
    const method = literal(args[0]);
    const path = literal(args[1]);
    if (method === undefined || path === undefined || args.length % 2 !== 0) throw new Error(`DriveCore.ROUTES: a row that can't be read: ${m[0]}`);
    const query: [string, string][] = [];
    for (let i = 2; i < args.length; i += 2) {
      const key = literal(args[i]);
      if (key === undefined) throw new Error(`DriveCore.ROUTES: a query key that isn't text: ${m[0]}`);
      query.push([key, args[i + 1] ?? '']);
    }
    return { method, path, query };
  });
}
