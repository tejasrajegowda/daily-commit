import { App } from '@capacitor/app';
import { registerPlugin } from '@capacitor/core';
import { LocalNotifications } from '@capacitor/local-notifications';
import type { DevicePort } from '../app/context.ts';
import { androidPortWith, type ShellBridge, type VaultBridge } from './androidPort.ts';
import { capacitorDrive, type DriveOptions, type DriveSyncPlugin, type DriveTransport } from './drive.ts';

// The phone's port with the real plugins. Loaded only inside the Android app (device/index.ts).

export function androidPort(): DevicePort {
  return androidPortWith({
    vault: registerPlugin<VaultBridge>('Vault'), shell: registerPlugin<ShellBridge>('Shell'), app: App, notify: LocalNotifications,
  });
}

/** Google Drive through the DriveSync plugin, the app's one native door to the internet. */
export function androidDrive(options: DriveOptions = {}): DriveTransport {
  return capacitorDrive(registerPlugin<DriveSyncPlugin>('DriveSync'), options);
}
