import { invoke } from '@tauri-apps/api/core';
import type { DevicePort } from '../../app/context.ts';
import { browserPort } from '../browser.ts';
import { desktopVault } from './vault.ts';

// The PC's port, loaded only inside the Windows app (device/index.ts). Its device copies are the PC's own (Windows
// Hello, Task 7.2); the rest is the browser's for now: the PC's lock rules arrive with Task 7.4. Its Drive transport is
// made apart from the port (device/index.ts driveTransport, Task 7.3).

export function desktopPort(): DevicePort {
  return { ...browserPort(), plugin: desktopVault(invoke), deviceModes: true };
}
