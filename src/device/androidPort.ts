import type { PluginListenerHandle } from '@capacitor/core';
import type { DeviceInfo, DevicePort, Picked } from '../app/context.ts';
import type { SnapshotFiles } from '../record/files.ts';
import { fromBase64url, toBase64url } from '../vault/encoding.ts';
import type { CodeCheck, CopyFlavour, DeviceMode, NativeOpen, VaultPlugin } from '../vault/plugin.ts';

// The phone. The app reaches Android only through here: the Vault plugin (the device copies), the
// Shell plugin (leaving, the cover, the private files, "save as", the picker, the notification
// permission, the uptime clock, the timing line, what the phone is, the clipboard) and @capacitor/app for Back.
// The plugins come in as plain objects, so tests drive this with stand-ins; android.ts hands in
// the real ones. Each call's shape is the one the Java side answers (Tasks 3b and 4b).

/** The Vault plugin as the bridge carries it: one object per call. */
export interface VaultBridge {
  status(): Promise<{ readonly modes: DeviceMode[]; readonly flavours?: Partial<Record<DeviceMode, CopyFlavour>>; readonly codeKey?: string | null }>;
  enrol(o: { mode: DeviceMode; secret: string; code?: string; flavour?: CopyFlavour }): Promise<void>;
  unwrap(o: { mode: 'phone-lock' | 'fingerprint' }): Promise<NativeOpen>;
  verifyCode(o: { code: string }): Promise<CodeCheck>;
  remove(o: { mode: DeviceMode }): Promise<void>;
}

/** The Shell plugin's calls and events (Task 4b's contract). */
export interface ShellBridge {
  addListener(event: 'leave' | 'resume', cb: () => void): Promise<PluginListenerHandle>;
  drawn(): Promise<void>;
  writeFile(o: { path: string; data: string }): Promise<void>;
  readFile(o: { path: string }): Promise<{ readonly data: string | null }>;
  renameFile(o: { from: string; to: string }): Promise<void>;
  listFiles(o: { dir: string }): Promise<{ readonly names: string[] }>;
  removeFile(o: { path: string }): Promise<void>;
  saveFile(o: { name: string; data: string }): Promise<{ readonly saved: boolean }>;
  pickFile(): Promise<{ readonly kind: 'Picked'; readonly data: string } | { readonly kind: 'Cancelled' } | { readonly kind: 'TooLarge' }>;
  notificationsAllowed(): Promise<{ readonly allowed: boolean }>;
  askNotifications(): Promise<{ readonly allowed: boolean }>;
  sleep(o: { ms: number }): Promise<void>;
  timing(o: { label: string; ms: number }): Promise<void>;
  info(): Promise<DeviceInfo>;
  /** Back Pocket's copy (D-49): marked sensitive if asked; the Shell clears it after `clearAfterMs` unless something else was copied since */
  copyText(o: { text: string; sensitive: boolean; clearAfterMs: number }): Promise<{ readonly copied: boolean }>;
}

/** The two calls of @capacitor/app this app uses. */
export interface AppBridge {
  addListener(event: 'backButton', cb: () => void): Promise<PluginListenerHandle>;
  minimizeApp(): Promise<void>;
}

/** The notification plugin's calls this app uses (@capacitor/local-notifications 8.3.1). */
export interface NotifyBridge {
  getPending(): Promise<{ readonly notifications: readonly { readonly id: number }[] }>;
  cancel(o: { notifications: { id: number }[] }): Promise<void>;
  checkExactNotificationSetting(): Promise<{ readonly exact_alarm: string }>;
  schedule(o: { notifications: (NotificationSpec | NowSpec)[] }): Promise<unknown>;
  getDeliveredNotifications(): Promise<{ readonly notifications: readonly { readonly id: number }[] }>;
  addListener(event: 'localNotificationActionPerformed', cb: (action: { readonly notification: { readonly id: number } }) => void): Promise<PluginListenerHandle>;
}

/** What one scheduled notification carries; nothing else is ever set. */
export interface NotificationSpec {
  readonly id: number;
  readonly title: string;
  readonly body: string;
  readonly channelId: string;
  readonly autoCancel: boolean;
  readonly isExactNotification: boolean;
  readonly schedule: { readonly at: Date; readonly allowWhileIdle: boolean };
}

/** One notification shown at once (no schedule: the plugin shows it now); nothing else is ever set. */
export type NowSpec = Omit<NotificationSpec, 'schedule' | 'isExactNotification'>;

/** The notification title, always (C1). */
export const TITLE = 'Daily Commit';
/** The silent, badge-free, private channel MainActivity makes before the plugin starts (Task 2a). */
export const CHANNEL = 'default';

export interface Bridges {
  readonly vault: VaultBridge;
  readonly shell: ShellBridge;
  readonly app: AppBridge;
  readonly notify: NotifyBridge;
  /** runs `then` once a frame has been drawn; two animation frames by default */
  readonly afterPaint?: (then: () => void) => void;
  /** navigator.storage.persist() by default */
  readonly persist?: () => Promise<boolean>;
}

/** The Shell's wait is 0 to 60 s, whole milliseconds. */
export const MAX_SLEEP_MS = 60_000;

const codeOf = (e: unknown): unknown => (typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : undefined);

/** A full phone comes back as the error the record already knows (record/core.ts isQuotaFull). */
async function fileCall<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (e) {
    throw codeOf(e) === 'full' ? Object.assign(new Error('The phone is full.'), { name: 'QuotaExceededError' }) : e;
  }
}

const twoFrames = (then: () => void) => { requestAnimationFrame(() => requestAnimationFrame(then)); };

export function androidPortWith(b: Bridges): DevicePort {
  const { vault, shell, app } = b;
  const afterPaint = b.afterPaint ?? twoFrames;
  const stopOn = (handle: Promise<PluginListenerHandle>) => () => { void handle.then(h => h.remove()); };

  const plugin: VaultPlugin = {
    status: async () => {
      const { modes, flavours } = await vault.status();
      return flavours === undefined ? { modes } : { modes, flavours };
    },
    enrol: (mode, secret, code, flavour) => vault.enrol({ mode, secret, ...(code !== undefined && { code }), ...(flavour !== undefined && { flavour }) }),
    unwrap: mode => vault.unwrap({ mode }),
    verifyCode: code => vault.verifyCode({ code }),
    remove: mode => vault.remove({ mode }),
  };

  const files: SnapshotFiles = {
    write: (path, bytes) => fileCall(() => shell.writeFile({ path, data: toBase64url(bytes) })),
    async read(path) {
      const { data } = await fileCall(() => shell.readFile({ path }));
      return data === null ? undefined : fromBase64url(data);
    },
    rename: (from, to) => fileCall(() => shell.renameFile({ from, to })),
    list: async dir => [...(await fileCall(() => shell.listFiles({ dir }))).names],
    remove: path => fileCall(() => shell.removeFile({ path })),
  };

  return {
    plugin,
    deviceModes: true,
    files,
    onLeave: cb => stopOn(shell.addListener('leave', cb)),
    // the cover stays until resume's work has settled and a frame of the blank or lock screen has been drawn (C9)
    onResume: cb => stopOn(shell.addListener('resume', () => {
      const finished = cb() as void | PromiseLike<void>;
      const cover = () => { afterPaint(() => { void shell.drawn().catch(() => {}); }); };
      if (typeof (finished as PromiseLike<void> | undefined)?.then === 'function') void Promise.resolve(finished as PromiseLike<void>).then(cover, cover);
      else cover();
    })),
    saveFile: async (name, bytes) => (await shell.saveFile({ name, data: toBase64url(bytes) })).saved,
    async pickFile(): Promise<Picked> {
      const got = await shell.pickFile();
      return got.kind === 'Picked' ? { kind: 'Picked', bytes: fromBase64url(got.data) } : got;
    },
    spaceUsed: async () => (await navigator.storage?.estimate?.())?.usage,
    persist: b.persist ?? (async () => (await navigator.storage?.persist?.()) ?? false),
    sleep: ms => shell.sleep({ ms: Math.min(MAX_SLEEP_MS, Math.max(0, Math.round(ms))) }),
    timing: (label, ms) => { void shell.timing({ label, ms: Math.max(0, Math.round(ms)) }).catch(() => {}); },
    info: () => shell.info(),
    // the Shell arranges the clear on Android's main thread, which runs with the app left; a page timer may not
    clipboard: {
      clears: 'always',
      copy: async (text, o) => (await shell.copyText({ text, sensitive: o.sensitive, clearAfterMs: o.clearAfterMs })).copied,
    },
    onBack: cb => stopOn(app.addListener('backButton', cb)),
    leaveApp: () => { void app.minimizeApp().catch(() => {}); },
    reminders: {
      allowed: async () => (await shell.notificationsAllowed()).allowed,
      ask: async () => (await shell.askNotifications()).allowed,
      async replace(alarms) {
        const pending = (await b.notify.getPending()).notifications;
        if (pending.length) await b.notify.cancel({ notifications: pending.map(n => ({ id: n.id })) });
        if (!alarms.length) return 'scheduled';
        // the plugin would ask Android's permission question itself if it weren't granted (8.3.0+):
        // an unmarked hand-off. Only the Shell asks, once, in context.
        if (!(await shell.notificationsAllowed()).allowed) return 'not-allowed';
        // never the "Alarms & reminders" screen: an exact alarm only where Android already allows one
        const exact = (await b.notify.checkExactNotificationSetting()).exact_alarm === 'granted';
        await b.notify.schedule({
          notifications: alarms.map(a => ({
            id: a.id, title: TITLE, body: a.body, channelId: CHANNEL, autoCancel: true, isExactNotification: exact,
            schedule: { at: new Date(a.atMs), allowWhileIdle: true },
          })),
        });
        return 'scheduled';
      },
      // Task 9: the ids still in the tray, and taps on the app's notifications (the plugin keeps a cold-start tap until a listener is added).
      delivered: async () => (await b.notify.getDeliveredNotifications()).notifications.map(n => n.id),
      onTapped: cb => stopOn(b.notify.addListener('localNotificationActionPerformed', a => cb(a.notification.id))),
      // D-52a: sync's one notice, now; only where Android already allows notifications (the Shell asks, never the plugin)
      async showNow(id, body) {
        if (!(await shell.notificationsAllowed()).allowed) return 'not-allowed';
        await b.notify.schedule({ notifications: [{ id, title: TITLE, body, channelId: CHANNEL, autoCancel: true }] });
        return 'shown';
      },
    },
  };
}
