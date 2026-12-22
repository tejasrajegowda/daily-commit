import { createContext, useContext, useEffect, useRef, useSyncExternalStore, type RefObject } from 'react';
import type { RecordCore } from '../record/core.ts';
import type { SnapshotFiles } from '../record/files.ts';
import type { Model } from '../record/model.ts';
import { dayRule } from '../record/ops/common.ts';
import { todayOf } from '../record/time.ts';
import { clockMinuteOf } from '../rules/dates.ts';
import type { LocalDate } from '../rules/types.ts';
import type { VaultPlugin } from '../vault/plugin.ts';
import type { Random } from '../vault/random.ts';
import type { MinuteClock } from './clock.ts';
import type { HeldWords } from './heldWords.ts';
import type { LeaveSaves } from './leaveSaves.ts';
import type { LockMachine } from './lockMachine.ts';
import type { HandOffNoteKind } from './handOffWords.ts';
import type { LockActions } from './lockNotes.ts';
import { said } from './pcWords.ts';
import type { RecordStore } from './store.ts';
import type { AppSync } from './sync.ts';
import type { AppJoin } from './syncJoin.ts';

// What the screens get from the app: the record, the lock, the store, the clock and the device,
// through React context. A feature imports app/ only through this file, and never vault/; the
// types a screen needs from below are re-exported here.

export type { DeviceMode } from '../vault/plugin.ts';
export type { AppSync, ApprovalHandle, ApprovalState, ConfirmKeyResult, DeviceListed } from './sync.ts';
export type { AppJoin, JoinHow, JoinKept, JoinReach, JoinSession } from './syncJoin.ts';
export { passphraseDoor } from './syncJoin.ts';
export type { SyncView } from '../sync/engine/lifecycle.ts';
export type { Secret } from '../vault/cipher.ts';
export type { LockNote, UnlockHow } from './lockNotes.ts';
export { NOTE_WORDS } from './lockNotes.ts';
export { resultWords } from './resultWords.ts';
export type { Held, HeldWords } from './heldWords.ts';
export { finishFirstRun, firstSettings, MIN_PASSPHRASE_CHARS, passphraseLongEnough, prepareVault, sameRecoveryCode, type Prepared } from './firstRunFlow.ts';
export { pickBackup, readBackupFile, restoreWith, type FileRead, type Pick, type RestoreMessage, type RestoreStep, type StopMessage } from './restoreSteps.ts';
export { DEFAULT_SHAPES, shapesOf } from './dayShapes.ts';
export { monthDue } from './reviewsDue.ts';
export { meter, type Bars } from './meter.ts';
export { displayOf, exportCopy, keptOf, lastCopyAt, saveDisplay, spaceUsed, type ExportOutcome } from './yourData.ts';
export type { Display, HandOffKind } from '../record/ops/device.ts';
export { duringHandOff, takeHandOff } from './handOff.ts';
export { againTo, HAND_OFF_WORDS, LEAVE_IT } from './handOffWords.ts';
export type { HandOffNoteKind } from './handOffWords.ts';
export { checkCode, finishNewCode, fingerprintOff, modesNow, newPassphrase, secretOpens, setMode, startNewCode, type PendingCode, type SecretOutcome } from './secretFlows.ts';

/** A file the person picked through the phone's own picker: its bytes, never a path (§3.7). */
export type Picked =
  | { readonly kind: 'Picked'; readonly bytes: Uint8Array }
  | { readonly kind: 'Cancelled' }
  /** more than 32 MB: no backup is that large */
  | { readonly kind: 'TooLarge' };

/** What the phone says about itself: its maker (the Samsung step), its Android version, whether it has a screen lock (C21). */
export interface DeviceInfo {
  readonly manufacturer: string;
  readonly sdk: number;
  readonly screenLock: boolean;
}

/** One notification handed to the phone: when (an instant), its words, and a fixed id for its date and minute. */
export interface Alarm {
  readonly id: number;
  readonly atMs: number;
  readonly body: string;
}

/** The phone's reminders. */
export interface ReminderPort {
  /** whether Android lets the app show notifications now */
  allowed(): Promise<boolean>;
  /** Android's own question, once, as a marked hand-off; true if allowed */
  ask(): Promise<boolean>;
  /** cancels everything handed over before, then schedules these; 'not-allowed' when Android doesn't allow notifications */
  replace(alarms: readonly Alarm[]): Promise<'scheduled' | 'not-allowed'>;
  /** the ids of this app's notifications still in Android's tray (Task 9's "shown"); absent where unknown */
  delivered?(): Promise<readonly number[]>;
  /** calls back with the alarm id each time one of the app's notifications is tapped; returns the way to stop */
  onTapped?(cb: (id: number) => void): () => void;
  /** shows one notification at once (D-52a: sync's one notice); never asks Android's question; 'not-allowed' shows nothing */
  showNow?(id: number, body: string): Promise<'shown' | 'not-allowed'>;
}

/** The phone, or the browser standing in for it. */
export interface DevicePort {
  readonly plugin: VaultPlugin;
  /** whether this device can hold device copies at all (false in a browser) */
  readonly deviceModes: boolean;
  /** the app's private files: snapshots and safety copies */
  readonly files: SnapshotFiles;
  /** present on the PC app: Windows' own rules for when it locks, and Windows' own web engine */
  readonly onWindows?: true;
  /** calls back when the app is left or the screen goes off; a returned promise is the lock under way; returns the way to stop */
  onLeave(cb: () => void | Promise<unknown>): () => void;
  /** calls back when the app comes to the front again; a returned promise is the work still painting the lock */
  onResume(cb: () => void | Promise<void>): () => void;
  /** the system "save as": true once saved, false if the person backed out. Absent where there is none. */
  saveFile?(name: string, bytes: Uint8Array): Promise<boolean>;
  /** bytes the app's storage holds on this device, if the device can say */
  spaceUsed?(): Promise<number | undefined>;
  /** the phone's file picker, a hand-off the phone marks; absent where the page's own file input is used */
  pickFile?(): Promise<Picked>;
  /** asks the device to keep the app's storage from clean-up when space runs low; true if it agreed (C11) */
  persist?(): Promise<boolean>;
  /** resolves after `ms` on the phone's uptime clock; absent: a JavaScript timer (C15) */
  sleep?(ms: number): Promise<void>;
  /** one timing line, numbers only, written only while the phone's log switch is on (C17) */
  timing?(label: 'unlock' | 'lookback' | 'restore', ms: number): void;
  info?(): Promise<DeviceInfo>;
  /** the phone's Back gesture or button; returns the way to stop */
  onBack?(cb: () => void): () => void;
  /** leaves the app as Home does, so it locks */
  leaveApp?(): void;
  /** reminders handed to the phone; absent in a browser */
  readonly reminders?: ReminderPort;
  /** the clipboard, for Back Pocket's copy button; absent where the device offers none */
  readonly clipboard?: ClipboardPort;
}

/** The device's clipboard (D-49): one call, copy, which also arranges the clear. */
export interface ClipboardPort {
  /**
   * `always`: the device clears the copy even with the app left (the phone); `in-front`: only if the page is still in
   * front when the time is up (a browser can't write to the clipboard from a page in the background)
   */
  readonly clears: 'always' | 'in-front';
  /**
   * Puts the words on the clipboard and clears them after `clearAfterMs`, unless something else was copied since
   * (where the device can tell). `sensitive`: marked so the system and keyboards that honour it show no preview
   * and keep no history. False if the device refused.
   */
  copy(text: string, o: { readonly sensitive: boolean; readonly clearAfterMs: number }): Promise<boolean>;
}

/** What Back closes first: an open sheet, or the restore flow. */
export interface BackLayers {
  /** while open; returns the way to take it off */
  push(close: () => void): () => void;
  readonly size: () => number;
  closeTop(): void;
}

export interface AppDeps {
  readonly core: RecordCore;
  readonly machine: LockMachine;
  readonly lock: LockActions;
  readonly store: RecordStore;
  readonly clock: MinuteClock;
  readonly device: DevicePort;
  readonly random: Random;
  readonly appVersion: string;
  /** sync (app/sync.ts): runs only while unlocked, and only once turned on; absent in the screen harness */
  readonly sync?: AppSync;
  /** joining a synced vault from this device (app/syncJoin.ts); absent in the screen harness */
  readonly join?: AppJoin;
}

export type ScreenId = 'today' | 'look' | 'habit' | 'week' | 'month' | 'diary' | 'notyet' | 'plan' | 'settings' | 'support'
  | 'restore' | 'secret' | 'reminders';

export { startReminders, readNotifAsked, writeNotifAsked } from './reminders.ts';
export { CONFIRM_KEY_WORDS, INSPECTED_NOTICE, LOST_DEVICE_STEPS, noteWords, REMOVE_BEHIND_WORDS, REMOVE_EXPLAIN, REMOVE_FULL_EXPLAIN, REMOVE_RESULT_WORDS, REMOVE_UPDATE_APP_WORDS, REMOVE_WORDS_OFF_EXPLAIN, removeResultWords, removeWords, STATUS_WORDS, SURE_LOST_WORDS } from './syncWords.ts';

export interface Nav {
  readonly screen: ScreenId;
  readonly variant: string;
}

export const AppContext = createContext<AppDeps | undefined>(undefined);
export const NavContext = createContext<{ readonly nav: Nav; go(screen: ScreenId, variant?: string): void } | undefined>(undefined);
export const HeldContext = createContext<HeldWords | undefined>(undefined);
export const LeaveContext = createContext<LeaveSaves | undefined>(undefined);
export const BackContext = createContext<BackLayers | undefined>(undefined);
export const HandOffContext = createContext<{ readonly kind: HandOffNoteKind | undefined; dismiss(): void }>({ kind: undefined, dismiss: () => {} });

export function useApp(): AppDeps {
  const deps = useContext(AppContext);
  if (!deps) throw new Error('a screen was drawn outside the app');
  return deps;
}

export const useHandOff = () => useContext(HandOffContext);

/** Words as this device says them (pcWords.ts): the phone's, or on the PC the PC's. */
export function useSay(): <T>(words: T) => T {
  const { device } = useApp();
  return words => said(words, device.onWindows);
}

/** Reports how long a screen took from its first render to its first frame, once (C17). */
export function useDrawnTiming(label: 'lookback'): void {
  const { device } = useApp();
  const started = useRef(performance.now());
  useEffect(() => {
    const at = started.current;
    const frame = requestAnimationFrame(() => device.timing?.(label, performance.now() - at));
    return () => cancelAnimationFrame(frame);
  }, [device, label]);
}

export function useNav(): { readonly nav: Nav; go(screen: ScreenId, variant?: string): void } {
  const nav = useContext(NavContext);
  if (!nav) throw new Error('a screen was drawn outside the app');
  return nav;
}

/** Words whose save didn't go through, held for the visit; the screen draws again when they change. */
export function useHeld(): HeldWords {
  const held = useContext(HeldContext);
  if (!held) throw new Error('a screen was drawn outside the app');
  useSyncExternalStore(held.subscribe, held.revision);
  return held;
}

/**
 * A field saved when it is left: while it has focus, leaving the app saves it too, before the lock
 * (the screen going off doesn't wait for the field's blur).
 */
export function useSaveAtLeave(field: RefObject<HTMLElement | null>, save: () => void): void {
  const saves = useContext(LeaveContext);
  if (!saves) throw new Error('a screen was drawn outside the app');
  const latest = useRef(save);
  latest.current = save;
  useEffect(() => saves.add(() => {
    if (field.current && field.current === document.activeElement) latest.current();
  }), [saves, field]);
}

/** While `open`, Back closes this before anything else. */
export function useBackLayer(open: boolean, close: () => void): void {
  const layers = useContext(BackContext);
  const latest = useRef(close);
  latest.current = close;
  useEffect(() => (open && layers ? layers.push(() => latest.current()) : undefined), [open, layers]);
}

/** The open record's model, or undefined while locked; the screen draws again after every change. */
export function useModel(): Model | undefined {
  const { core, store } = useApp();
  useSyncExternalStore(store.subscribe, store.revision);
  return core.session?.model;
}

/** The record's now, to the minute; the screen draws again each minute. */
export function useMinute(): number {
  const { clock } = useApp();
  return useSyncExternalStore(clock.subscribe, clock.minute);
}

/** Minutes after midnight in the record's home timezone (the device's own while locked). */
export function useClockMinute(): number {
  const minute = useMinute();
  const tz = useModel()?.settings.tz ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  return clockMinuteOf(minute, tz);
}

/** Today, as the record decides it; undefined while locked. */
export function useToday(): LocalDate | undefined {
  const { core } = useApp();
  const minute = useMinute();
  useModel();
  const s = core.session;
  return s ? todayOf(Math.max(minute, core.now()), s.lastWriteMs, dayRule(s)) : undefined;
}

/** The lock screen's note, drawn again when it changes. */
export function useLockNote() {
  const { lock } = useApp();
  return useSyncExternalStore(lock.subscribe, lock.note);
}
