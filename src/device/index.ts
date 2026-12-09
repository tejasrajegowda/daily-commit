import type { DevicePort } from '../app/context.ts';
import { browserPort } from './browser.ts';
import type { DriveOptions, DriveTransport, NetworkWatch } from './drive.ts';

// Which device the app runs on. Inside the Android app, Capacitor has put its bridge on the page before any script
// runs; inside the Windows app, Tauri has put its own (`__TAURI_INTERNALS__`); anywhere else a browser stands in for
// the phone. Each device's port is loaded only on that device, so a browser (and every Node test) never loads
// Capacitor or Tauri.

/** What the page can see of the two bridges. */
export interface Bridges {
  readonly Capacitor?: { getPlatform?(): string };
  readonly __TAURI_INTERNALS__?: unknown;
}

export function platformOf(g: Bridges): 'android' | 'windows' | 'web' {
  if (g.Capacitor?.getPlatform?.() === 'android') return 'android';
  return g.__TAURI_INTERNALS__ !== undefined && g.__TAURI_INTERNALS__ !== null ? 'windows' : 'web';
}

export async function devicePort(
  g: Bridges = globalThis as Bridges,
  loadAndroid: () => Promise<DevicePort> = () => import('./android.ts').then(m => m.androidPort()),
  loadWindows: () => Promise<DevicePort> = () => import('./desktop/port.ts').then(m => m.desktopPort()),
): Promise<DevicePort> {
  const platform = platformOf(g);
  if (platform === 'android') return loadAndroid();
  if (platform === 'windows') return loadWindows();
  return browserPort();
}

/**
 * The way to Google Drive for sync, or none where there is none: inside the Android app it is the
 * DriveSync plugin, inside the Windows app the shell's own network part (desktop/drive.ts, Task 7.3), each loaded
 * only there; a browser has no Drive transport and never loads Capacitor or Tauri.
 */
export async function driveTransport(
  g: Bridges = globalThis as Bridges,
  options: DriveOptions = {},
  loadAndroid: (options: DriveOptions) => Promise<DriveTransport> = o => import('./android.ts').then(m => m.androidDrive(o)),
  loadWindows: (options: DriveOptions) => Promise<DriveTransport> = o => import('./desktop/drive.ts').then(m => m.tauriDrive(o)),
): Promise<DriveTransport | undefined> {
  const platform = platformOf(g);
  if (platform === 'android') return loadAndroid(options);
  if (platform === 'windows') return loadWindows(options);
  return undefined;
}

/**
 * The phone's network watch for sync (D-52a), or none where there is none: inside the Android app it is the DriveSync
 * plugin's, loaded only there; a browser has none.
 */
export async function networkWatch(
  g: Bridges = globalThis as Bridges,
  loadAndroid: () => Promise<NetworkWatch> = () => import('./android.ts').then(m => m.androidNetwork()),
): Promise<NetworkWatch | undefined> {
  if (platformOf(g) !== 'android') return undefined;
  return loadAndroid();
}
