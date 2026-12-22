import type { SnapshotFiles } from '../../src/record/files.ts';
import { isRecordFile, LISTED_FOLDERS } from './fileShapes.ts';

/** The private files in memory, with a log of every call and a way to make calls fail. Only the record's own names are taken, as on the PC. */
export function memoryFiles() {
  const store = new Map<string, Uint8Array>();
  const log: string[] = [];
  let failing: string | undefined;
  let failError: (call: string) => Error = call => new Error(`injected failure: ${call}`);
  const step = (call: string) => {
    log.push(call);
    if (failing !== undefined && call.startsWith(failing)) throw failError(call);
  };
  const known = (...paths: string[]) => { for (const path of paths) if (!isRecordFile(path)) throw new Error(`the PC refuses this name: ${path}`); };
  const files: SnapshotFiles = {
    async write(path, bytes) { known(path); step(`write ${path}`); store.set(path, bytes.slice()); },
    async read(path) { known(path); step(`read ${path}`); return store.get(path)?.slice(); },
    async rename(from, to) {
      known(from, to);
      step(`rename ${from} ${to}`);
      const bytes = store.get(from);
      if (!bytes) throw new Error(`no file ${from}`);
      store.delete(from);
      store.set(to, bytes);
    },
    async list(dir) {
      if (!LISTED_FOLDERS.includes(dir)) throw new Error(`the PC lists no such folder: ${dir}`);
      step(`list ${dir}`);
      return [...store.keys()].filter(p => p.startsWith(`${dir}/`) && !p.slice(dir.length + 1).includes('/')).map(p => p.slice(dir.length + 1));
    },
    async remove(path) { known(path); step(`remove ${path}`); store.delete(path); },
  };
  /** every call whose text starts with `prefix` fails, until it is set to undefined */
  const failOn = (prefix: string | undefined, error?: (call: string) => Error) => {
    failing = prefix;
    if (error) failError = error;
  };
  return { files, store, log, failOn };
}
