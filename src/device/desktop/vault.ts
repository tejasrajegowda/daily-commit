import type { CodeCheck, CopyFlavour, DeviceMode, NativeOpen, PluginStatus, VaultPlugin } from '../../vault/plugin.ts';

// The PC's device copies (Task 7.2): the same door as the phone's Vault plugin, over the Windows app's own commands
// (desktop/src-tauri/src/main.rs, crates/hello_keys). The PC keeps one copy, the phone-lock mode, opened with Windows
// Hello (PIN, fingerprint or face: the PC's own lock), holding the master key or a words-off PC's data payload. It
// has no own code, so a code check finds no copy. Every answer is checked against the shapes the Rust side sends
// (pinned in crates/hello_keys/tests/wire.rs) before the app sees it.

/** Tauri's invoke, handed in, so this file never loads Tauri and tests drive it with a stand-in. */
export type Invoke = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

/** Every command the page calls; the shell declares, handles and allows exactly these (tests/device/desktopVault.test.ts). */
export const VAULT_COMMANDS = ['vault_status', 'vault_enrol', 'vault_unwrap', 'vault_verify_code', 'vault_remove'] as const;
type Command = (typeof VAULT_COMMANDS)[number];

const MODES: readonly DeviceMode[] = ['phone-lock', 'own-code', 'fingerprint'];
const isMode = (v: unknown): v is DeviceMode => MODES.includes(v as DeviceMode);
const isFlavour = (v: unknown): v is CopyFlavour => v === 'master' || v === 'data';
const isText = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const record = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : undefined;

/** A refusal from the Rust side names its kind only (`not-supported`, `mode-not-offered`, `bad-size`, `bad-input`, `io`). */
async function call<T>(invoke: Invoke, cmd: Command, args?: Record<string, unknown>): Promise<T> {
  try {
    return await (args === undefined ? invoke<T>(cmd) : invoke<T>(cmd, args));
  } catch (e) {
    throw new Error(`the PC's key store refused: ${typeof e === 'string' ? e : 'error'}`);
  }
}

function statusOf(v: unknown): PluginStatus {
  const r = record(v);
  const flavours = record(r?.flavours);
  const modes = r?.modes;
  const enrollable = r?.enrollable;
  if (!Array.isArray(modes) || !modes.every(isMode) || !Array.isArray(enrollable) || !enrollable.every(isMode) || !flavours
    || !Object.entries(flavours).every(([m, f]) => isMode(m) && isFlavour(f))) {
    throw new Error('the PC\'s key store sent a status it never sends');
  }
  return { modes, flavours: flavours as Partial<Record<DeviceMode, CopyFlavour>>, enrollable };
}

function openOf(v: unknown): NativeOpen {
  const r = record(v);
  switch (r?.kind) {
    case 'Key': if (isText(r.masterKey)) return { kind: 'Key', masterKey: r.masterKey }; break;
    case 'Data': if (isText(r.payload)) return { kind: 'Data', payload: r.payload }; break;
    case 'Cancelled': return { kind: 'Cancelled' };
    case 'Missing': return { kind: 'Missing' };
  }
  throw new Error('the PC\'s key store sent an answer it never sends');
}

export function desktopVault(invoke: Invoke): VaultPlugin {
  return {
    status: async () => statusOf(await call<unknown>(invoke, 'vault_status')),
    enrol: (mode, secret, code, flavour) => call<void>(invoke, 'vault_enrol', {
      mode, secret, ...(code !== undefined && { code }), ...(flavour !== undefined && { flavour }),
    }),
    unwrap: async mode => openOf(await call<unknown>(invoke, 'vault_unwrap', { mode })),
    async verifyCode(code): Promise<CodeCheck> {
      const back = openOf(await call<unknown>(invoke, 'vault_verify_code', { code }));
      if (back.kind === 'Cancelled') throw new Error('the PC\'s key store sent an answer it never sends');
      return back;
    },
    remove: mode => call<void>(invoke, 'vault_remove', { mode }),
  };
}
