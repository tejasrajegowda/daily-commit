import { fromBase64url, toBase64url } from '../../vault/encoding.ts';
import type { SnapshotFiles } from '../../record/files.ts';
import type { Invoke } from './vault.ts';

// The record's private files on the PC: real files in the app's own folder, through the Windows app's commands
// (desktop/src-tauri/src/files.rs), as the phone keeps them. Bytes cross as base64url. A refusal is its kind only.

/** Every command the page calls here; the shell declares, handles and allows exactly these. */
export const FILE_COMMANDS = ['files_write', 'files_read', 'files_rename', 'files_list', 'files_remove'] as const;
type Command = (typeof FILE_COMMANDS)[number];

/** A full disk comes back as the error the record already knows (record/core.ts isQuotaFull). */
async function call<T>(invoke: Invoke, cmd: Command, args: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(cmd, args);
  } catch (e) {
    if (e === 'full') throw Object.assign(new Error("The PC's disk is full."), { name: 'QuotaExceededError' });
    throw new Error(`the PC's files refused: ${e === 'path' || e === 'io' ? e : 'error'}`);
  }
}

export function desktopFiles(invoke: Invoke): SnapshotFiles {
  return {
    async write(path, bytes) { await call<unknown>(invoke, 'files_write', { path, data: toBase64url(bytes) }); },
    async read(path) {
      const data = await call<unknown>(invoke, 'files_read', { path });
      if (data === null) return undefined;
      if (typeof data !== 'string') throw new Error("the PC's files sent an answer they never send");
      return fromBase64url(data);
    },
    async rename(from, to) { await call<unknown>(invoke, 'files_rename', { from, to }); },
    async list(dir) {
      const names = await call<unknown>(invoke, 'files_list', { dir });
      if (!Array.isArray(names) || !names.every(n => typeof n === 'string')) throw new Error("the PC's files sent an answer they never send");
      return names;
    },
    async remove(path) { await call<unknown>(invoke, 'files_remove', { path }); },
  };
}
