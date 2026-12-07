// The door to the phone's own key store: the native `vault` plugin. The phone keeps device-bound
// copies, each under a key that never leaves its security chip, in a file that is never backed up.
// A copy holds the master key (flavour `master`, every full device), or, on a words-off device
// (design §3.3), its data keys as one payload (flavour `data`): never the master key, never the
// words key. This is only the shape of the door; the phone's side is native code. The PC has the same door
// (device/desktop/vault.ts): one copy, phone-lock, opened with Windows Hello (the PC's own lock).

/** How the phone can open the vault without the passphrase. */
export type DeviceMode = 'phone-lock' | 'own-code' | 'fingerprint';

/** What a device copy holds: the master key, or a words-off device's data payload (vault/dataCopy.ts). */
export type CopyFlavour = 'master' | 'data';

/** The largest payload a data copy holds, in bytes. */
export const MAX_DATA_BYTES = 4096;

export interface PluginStatus {
  /** the device copies that exist now; the unlock choices on offer come only from this */
  readonly modes: readonly DeviceMode[];
  /** what each copy holds; a copy missing here (or a phone that names none) holds the master key */
  readonly flavours?: Readonly<Partial<Record<DeviceMode, CopyFlavour>>>;
  /**
   * the modes a copy can be made for now, where the device says (the PC: phone-lock when Windows Hello is set up,
   * else none); absent: the phone, which makes any of them
   */
  readonly enrollable?: readonly DeviceMode[];
}

/** What a device copy gave back. The master key or the payload crosses as base64url text, for a moment. */
export type NativeOpen =
  | { readonly kind: 'Key'; readonly masterKey: string }
  /** a words-off device's copy: its data payload */
  | { readonly kind: 'Data'; readonly payload: string }
  /** the person backed out of the phone's prompt */
  | { readonly kind: 'Cancelled' }
  /** the copy is gone, or its key was invalidated (a new fingerprint was enrolled) */
  | { readonly kind: 'Missing' };

export type CodeCheck =
  | { readonly kind: 'Key'; readonly masterKey: string }
  | { readonly kind: 'Data'; readonly payload: string }
  /** the counter is written before each try; after the fifth wrong code the code and fingerprint copies are deleted */
  | { readonly kind: 'WrongCode'; readonly triesLeft: number }
  | { readonly kind: 'Missing' };

export interface VaultPlugin {
  status(): Promise<PluginStatus>;
  /**
   * Makes the device copy for a mode; own-code mode needs the code to compute its key. `secret` is the
   * master key (32 bytes), or for flavour `data` the payload (1 to 4096 bytes), as base64url.
   */
  enrol(mode: DeviceMode, secret: string, code?: string, flavour?: CopyFlavour): Promise<void>;
  /** opens a copy, after the phone's own prompt */
  unwrap(mode: 'phone-lock' | 'fingerprint'): Promise<NativeOpen>;
  /** checks the own code and opens its copy; never returns anything the code was stretched into */
  verifyCode(code: string): Promise<CodeCheck>;
  /** deletes a mode's copy and its key; removing a mode that isn't there does nothing */
  remove(mode: DeviceMode): Promise<void>;
}
