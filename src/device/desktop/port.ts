import { invoke } from '@tauri-apps/api/core';
import type { DevicePort } from '../../app/context.ts';
import { browserPort } from '../browser.ts';
import { desktopClipboard } from './clipboard.ts';
import { desktopFiles } from './files.ts';
import { desktopLock } from './lock.ts';
import { menuOnlyWhereOfUse } from './menu.ts';
import { desktopVault } from './vault.ts';

// The PC's port, loaded only inside the Windows app (device/index.ts). Its device copies are the PC's own (Windows
// Hello, Task 7.2), and so is when it locks (Task 7.4); the rest is the browser's. Its Drive transport is made apart
// from the port (device/index.ts driveTransport, Task 7.3).

export function desktopPort(): DevicePort {
  menuOnlyWhereOfUse(document);
  const plugin = desktopVault(invoke);
  return {
    ...browserPort(), ...desktopLock(invoke), plugin, deviceModes: true, onWindows: true,
    files: desktopFiles(invoke), clipboard: desktopClipboard(invoke),
    // Windows Hello is the PC's screen lock here: without it no copy can be made, and Settings says so
    info: async () => ({ manufacturer: '', sdk: 0, screenLock: (await plugin.status()).enrollable?.includes('phone-lock') ?? false }),
    // asked as on the phone. The web engine may well say no, as it does to every page today: Settings then says what that means
    persist: async () => (await navigator.storage?.persist?.()) ?? false,
  };
}
