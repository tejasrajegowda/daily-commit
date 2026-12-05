import type { DevicePort } from '../app/context.ts';
import { browserPort } from './browser.ts';
import type { DriveOptions, DriveTransport, NetworkWatch } from './drive.ts';

// Which device the app runs on. Inside the Android app, Capacitor has put its bridge on the page
// before any script runs; anywhere else a browser stands in for the phone. The phone's port is
// loaded only on the phone, so a browser (and every Node test) never loads Capacitor.

export function platformOf(g: { readonly Capacitor?: { getPlatform?(): string } }): 'android' | 'web' {
  return g.Capacitor?.getPlatform?.() === 'android' ? 'android' : 'web';
}

export async function devicePort(
  g: { readonly Capacitor?: { getPlatform?(): string } } = globalThis as { Capacitor?: { getPlatform?(): string } },
  loadAndroid: () => Promise<DevicePort> = () => import('./android.ts').then(m => m.androidPort()),
): Promise<DevicePort> {
  if (platformOf(g) !== 'android') return browserPort();
  return loadAndroid();
}

/**
 * The way to Google Drive for sync, or none where there is none: inside the Android app it is the
 * DriveSync plugin, loaded only there; a browser has no Drive transport and never loads Capacitor.
 */
export async function driveTransport(
  g: { readonly Capacitor?: { getPlatform?(): string } } = globalThis as { Capacitor?: { getPlatform?(): string } },
  options: DriveOptions = {},
  loadAndroid: (options: DriveOptions) => Promise<DriveTransport> = o => import('./android.ts').then(m => m.androidDrive(o)),
): Promise<DriveTransport | undefined> {
  if (platformOf(g) !== 'android') return undefined;
  return loadAndroid(options);
}

/**
 * The phone's network watch for sync (D-52a), or none where there is none: inside the Android app it is the DriveSync
 * plugin's, loaded only there; a browser has none.
 */
export async function networkWatch(
  g: { readonly Capacitor?: { getPlatform?(): string } } = globalThis as { Capacitor?: { getPlatform?(): string } },
  loadAndroid: () => Promise<NetworkWatch> = () => import('./android.ts').then(m => m.androidNetwork()),
): Promise<NetworkWatch | undefined> {
  if (platformOf(g) !== 'android') return undefined;
  return loadAndroid();
}
