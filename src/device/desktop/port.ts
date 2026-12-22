import { invoke } from '@tauri-apps/api/core';
import type { DevicePort } from '../../app/context.ts';
import { browserPort } from '../browser.ts';
import { desktopLock } from './lock.ts';
import { desktopVault } from './vault.ts';

// The PC's port, loaded only inside the Windows app (device/index.ts). Its device copies are the PC's own (Windows
// Hello, Task 7.2), and so is when it locks (Task 7.4); the rest is the browser's. Its Drive transport is made apart
// from the port (device/index.ts driveTransport, Task 7.3).

export function desktopPort(): DevicePort {
  return { ...browserPort(), ...desktopLock(invoke), plugin: desktopVault(invoke), deviceModes: true, onWindows: true };
}
