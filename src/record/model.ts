import type { ClockMinute, DayMinute, Habit, HabitKind, LocalDate, Observation } from '../rules/types.ts';
import type { Cue } from '../rules/cues.ts';
import type { DayShapes } from '../rules/dayLine.ts';
import type { StoredLine } from './changes.ts';

// The record as the app works with it once unlocked: the rules' own shapes and units, plus the
// words and bookkeeping the rules never see. Held in memory only while unlocked.

export interface HabitRecord extends Habit {
  readonly name: string;
  readonly sub?: string;
  /** where it sits in its list */
  readonly order: number;
  /** when the offer to stop asking was taken (ms) */
  readonly settledAt?: number;
  /** the habit this one took over from, when the way it is recorded changed */
  readonly replaces?: string;
}

export interface ObservationRecord extends Observation {
  /** the habit's kind when this was logged: a second guard, since a kind never changes */
  readonly kind: HabitKind;
  /** when it was logged (ms) */
  readonly loggedAt: number;
  /** logged for a day before the day it was logged on */
  readonly isBackfill: boolean;
  /** changed after its day was closed */
  readonly editedAfterClose: boolean;
  /** a plan: whether it was made before its day began, judged once when first saved */
  readonly inAdvance?: boolean;
  /** a plan: the app day it was first saved on */
  readonly markedOn?: LocalDate;
}

export interface DayRecord {
  readonly date: LocalDate;
  readonly closedAt?: number;
  readonly lightsOut?: DayMinute;
  readonly restDay: boolean;
  /** a rest day: marked before its day began (always, since D-31; absent on one from before the rule) */
  readonly restInAdvance?: boolean;
  /** a rest day: the app day it was marked on */
  readonly restMarkedOn?: LocalDate;
  readonly reopenedCount: number;
  readonly intent?: string;
  readonly remark?: string;
  readonly badNightNote?: string;
}

export interface EntryRecord {
  readonly id: string;
  readonly date: LocalDate;
  readonly body: string;
  /** set while it waits in the trash (ms) */
  readonly trashedAt?: number;
}

export interface NotYetRecord {
  readonly id: string;
  readonly text: string;
  readonly why?: string;
  readonly startedAt?: number;
  readonly trashedAt?: number;
  /** a Back Pocket line shown as dots until tapped (D-49, D-50 Q1); absent means not secret */
  readonly secret?: boolean;
}

export interface CueRecord extends Cue {
  /** a private reminder's words stay locked under the words key and never reach a notification */
  readonly private: boolean;
}

export interface ReviewRecord {
  /** `w:<the Monday>` or `m:YYYY-MM` */
  readonly key: string;
  readonly periodStart: LocalDate;
  readonly periodEnd: LocalDate;
  readonly answers: Readonly<Record<string, string>>;
  readonly closedAt?: number;
}

export interface Settings {
  /** the home timezone: days follow it, never the phone's */
  readonly tz: string;
  readonly boundary: ClockMinute;
  readonly journeyStart: LocalDate;
  readonly wakePlan: ClockMinute;
  readonly lightsOutPlan: ClockMinute;
  readonly cuesOn: boolean;
  readonly contact?: string;
  /** the standing note for a bad night, written in advance; shown only in Support */
  readonly badNightNote?: string;
  /** the blocks and steps of a weekday and of a weekend day; the app's plain default until set */
  readonly dayShapes?: DayShapes;
  /** tracking paused: habits hidden, nothing sent; the diary carries on */
  readonly paused?: boolean;
}

/** Everything open, in memory. Changed only by record/, after a write has committed. */
export interface Model {
  settings: Settings;
  readonly habits: Map<string, HabitRecord>;
  /** keyed `<habit id>|<date>` */
  readonly observations: Map<string, ObservationRecord>;
  readonly days: Map<LocalDate, DayRecord>;
  readonly entries: Map<string, EntryRecord>;
  readonly notyet: Map<string, NotYetRecord>;
  readonly cues: Map<string, CueRecord>;
  readonly reviews: Map<string, ReviewRecord>;
  /**
   * The change log's record-key lines about habits, observations and days, for working out counted days
   * (record/counted.ts); read at unlock and added to by each local write and each received batch. Absent on a
   * record built in memory, whose marks count as stored.
   */
  readonly countLog?: StoredLine[];
}
