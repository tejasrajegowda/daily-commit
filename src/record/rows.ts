import type { Envelope } from '../vault/cipher.ts';
import type { KdfSettings } from '../vault/kdf.ts';
import type { StoredVault, StoredWrap } from '../vault/stored.ts';

// The rows as stored. Only ids, dates and change stamps are plain; everything else is inside the
// locked values `r` (under the record key) and `w` (under the words key). A deleted row is a
// tombstone: it keeps its key, its other plain fields and its stamps, and has no `r` or `w`.

/** The change stamps every synced row carries, in plain. */
export interface Stamps {
  readonly updated_at: number;
  /** the device that made the change */
  readonly updated_by: string;
  /** set when the row became a tombstone */
  readonly deleted_at?: number;
}

export interface Locked {
  readonly r?: Envelope;
  readonly w?: Envelope;
}

export interface SettingRow extends Stamps, Locked { readonly key: string }
export interface HabitRow extends Stamps, Locked { readonly id: string }
export interface ObservationRow extends Stamps, Locked { readonly habit_id: string; readonly local_date: string }
export interface DayRow extends Stamps, Locked { readonly local_date: string }
export interface EntryRow extends Stamps, Locked { readonly id: string; readonly local_date: string }
export interface NotYetRow extends Stamps, Locked { readonly id: string }
export interface CueRow extends Stamps, Locked { readonly id: string }
export interface ReviewRow extends Stamps, Locked { readonly key: string; readonly period_start: string; readonly period_end: string }

/** How a key-wrapping key is derived; kept with the wrap so it can be opened again later. */
export type Kdf = KdfSettings;

/** A portable copy of the master key, wrapped by the passphrase or by the recovery code. */
export type WrapperRow = StoredWrap;

/** The one vault row. That it exists means first run finished. */
export type VaultRow = StoredVault;

/** This device's own plain values; never exported, never synced. */
export interface DeviceRow {
  readonly key: string;
  readonly value: string | number | boolean;
}

/**
 * One line of the change log (D-25): written once, never edited. `at` and `ref` are plain only on
 * change lines, for the `[ref+at]` lookup; the line itself is sealed under `r` or `w`, never both.
 */
export interface ChangeRow {
  readonly id: string;
  readonly at?: number;
  /** `<table>|<row key>` */
  readonly ref?: string;
  readonly r?: Envelope;
  readonly w?: Envelope;
  /**
   * Plain: the order this device stored the line in (schema 3), 1, 2, 3, … whatever the line's own
   * time, so a line received late with an old time still comes after every line stored before it.
   * Local only: a restore numbers the lines it stores afresh.
   */
  readonly seq?: number;
}

/**
 * A row's merge registers (schema 3): each field's current heads, sealed under `r` and, for a field
 * that ever sat under the words key, `w`. Derived from the change log and rebuilt from it at any time;
 * never synced, never in a backup.
 */
export interface RegisterRow {
  /** `<table>|<row key>`, as on the change lines */
  readonly ref: string;
  readonly r?: Envelope;
  readonly w?: Envelope;
}

/** How far a change to locked values has got, so it can carry on after a stop. */
export interface MigrationRow {
  readonly id: string;
  readonly done_at?: number;
  readonly cursor?: string;
}
