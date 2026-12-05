import { App } from '@capacitor/app';
import { registerPlugin } from '@capacitor/core';
import { LocalNotifications } from '@capacitor/local-notifications';
import type { DevicePort } from '../app/context.ts';
import { androidPortWith, type ShellBridge, type VaultBridge } from './androidPort.ts';
import { capacitorDrive, capacitorNetwork, type DriveOptions, type DriveSyncPlugin, type DriveTransport, type NetworkWatch } from './drive.ts';

// The phone's port with the real plugins. Loaded only inside the Android app (device/index.ts).

export function androidPort(): DevicePort {
  return androidPortWith({
    vault: registerPlugin<VaultBridge>('Vault'), shell: registerPlugin<ShellBridge>('Shell'), app: App, notify: LocalNotifications,
  });
}

/** The DriveSync plugin, registered once (Capacitor keeps one handle per name). */
let driveSync: DriveSyncPlugin | undefined;
const driveSyncPlugin = (): DriveSyncPlugin => (driveSync ??= registerPlugin<DriveSyncPlugin>('DriveSync'));

/** Google Drive through the DriveSync plugin, the app's one native door to the internet. */
export function androidDrive(options: DriveOptions = {}): DriveTransport {
  return capacitorDrive(driveSyncPlugin(), options);
}

/** The phone's network changes, heard through the DriveSync plugin while asked (D-52a). */
export function androidNetwork(): NetworkWatch {
  return capacitorNetwork(driveSyncPlugin());
}
