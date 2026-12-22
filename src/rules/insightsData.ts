// What Insights reads: every recorded fact a number could come from, and every chart with the facts it
// reads. The two lists are declared so that a test (checkDeclared) refuses a chart that reads something
// not stored, never shown, kept only in an event line or the log, or narrowed to another chart.
//
// A text or a tag is only ever read as a count: such a point's id ends in `_count`, and the text itself
// is a second point, never shown.
//
// Pure: no storage, no screen, no clock.
import type { DataPoint, Insight } from './modules.ts';

/** The sentence under a chart, by key; `sentence` in insights.ts writes each one. */
export const SENTENCE_FORMS = [
  'month', 'commitment', 'yearGrid', 'commitmentMonth', 'byWeekday', 'whenTicked', 'wakeLights', 'doneAgainstPlan', 'byTitle', 'together', 'months',
  'writingWeeks', 'timeAtPage', 'wordsByDay', 'writingYear', 'whenIWrite', 'booksKinds', 'tags', 'devices', 'writingDays', 'longestEntries',
  'hoursBooked', 'weekdayHours', 'eventsWithNote',
] as const;
export type SentenceForm = typeof SENTENCE_FORMS[number];

/** A chart: the plug's `Insight`, its sentence one of the forms above. */
export interface Chart extends Insight { readonly sentence: SentenceForm }

// ---------- the recorded facts ----------

type Release = 'beta-1' | '0.3.0';
type Extra = Partial<Pick<DataPoint, 'shown' | 'onlyIn'>>;

/** Points of one group: the release that first records them, and whether a device without the words lacks them. */
const group = (since: Release, words: boolean) => (id: string, table: string, field: string, extra: Extra = {}): DataPoint =>
  ({ id, from: { table, field }, since, words, shown: 'insights', ...extra });

const writing = group('0.3.0', true);
const oldWriting = group('beta-1', true);
const calendar = group('0.3.0', false);
const record = group('beta-1', false);
const never = { shown: 'never' } as const;

/** Facts kept only as an event line, or only in the change log: recorded, and never charted. */
const event = (id: string, name: string, since: Release): DataPoint => ({ id, from: { event: name }, since, words: false, ...never });
const log = (id: string, name: string, since: Release): DataPoint => ({ id, from: { log: name }, since, words: false, ...never });

export const DATA_POINTS: readonly DataPoint[] = [
  // writing: none of it exists on a device without the words
  writing('diary.day', 'nb_pages', 'local_date'),
  writing('diary.book', 'nb_pages', 'notebook'),
  writing('diary.started_at', 'nb_pages', 'started_at'),
  writing('diary.kind', 'nb_pages', 'kind'),
  writing('diary.started_from', 'nb_pages', 'from'),
  writing('diary.title', 'nb_pages', 'title', never),
  writing('diary.closed', 'nb_pages', 'closed', never),
  writing('diary.event', 'nb_pages', 'event'),
  writing('diary.sitting_from', 'nb_sessions', 'from'),
  writing('diary.sitting_to', 'nb_sessions', 'to'),
  writing('diary.sitting_words_from', 'nb_sessions', 'words_from'),
  writing('diary.sitting_words_to', 'nb_sessions', 'words_to'),
  writing('diary.sitting_device', 'nb_sessions', 'on'),
  writing('diary.continued_day', 'nb_days', 'local_date'),
  writing('diary.tag', 'nb_labels', 'tag', never),
  writing('diary.tag_count', 'nb_labels', 'tag'),
  writing('diary.photos', 'nb_parts', 'kind'),
  writing('diary.text', 'nb_parts', 'body', never),
  writing('diary.text_words_count', 'nb_parts', 'body'),                          // how long a page is, where no sitting says it
  oldWriting('diary.old_day', 'entries', 'local_date'),
  oldWriting('diary.old_started', 'entries', 'id'),                               // the time inside the id
  oldWriting('diary.old_text', 'entries', 'body', never),
  oldWriting('diary.old_text_words_count', 'entries', 'body'),
  oldWriting('pocket.line', 'notyet', 'text', never),

  // the calendar: own events, and Google's two counts of a sealed day
  calendar('calendar.day', 'blocks', 'local_date'),
  calendar('calendar.kind', 'blocks', 'kind'),
  calendar('calendar.start', 'blocks', 'start'),
  calendar('calendar.end', 'blocks', 'end'),
  calendar('calendar.title', 'blocks', 'title'),
  calendar('calendar.state', 'blocks', 'state'),
  calendar('calendar.did_start', 'blocks', 'did_start'),
  calendar('calendar.did_end', 'blocks', 'did_end'),
  calendar('calendar.logged_at', 'blocks', 'logged_at'),
  calendar('calendar.origin', 'blocks', 'origin'),
  calendar('calendar.private', 'blocks', 'private'),
  calendar('calendar.remind', 'blocks', 'remind', never),
  calendar('calendar.heads_up', 'blocks', 'heads_up', never),
  calendar('calendar.alarm', 'blocks', 'alarm', never),
  calendar('calendar.counts', 'blocks', 'counts', never),
  calendar('calendar.google', 'blocks', 'google', never),
  calendar('calendar.habit', 'blocks', 'habit_id', never),
  calendar('calendar.hidden', 'blocks', 'hidden', never),
  calendar('calendar.google_events', 'cal_days', 'g_n'),
  calendar('calendar.google_minutes', 'cal_days', 'g_min'),
  log('calendar.moved', 'moved', '0.3.0'),                                        // rule 22
  event('calendar.reminder_shown', 'reminder-shown', '0.3.0'),                    // rule 28; from 0.3.0 the line names its event
  event('calendar.reminder_tapped', 'reminder-tapped', '0.3.0'),

  // commitments
  record('commitments.answer', 'observations', 'value'),
  record('commitments.mood', 'observations', 'value', { onlyIn: ['C13'] }),
  record('commitments.answer_kind', 'observations', 'kind'),
  record('commitments.logged_at', 'observations', 'logged_at'),
  record('commitments.planned', 'observations', 'planned'),
  record('commitments.in_advance', 'observations', 'in_advance'),
  record('commitments.marked_on', 'observations', 'marked_on'),
  record('commitments.tiers', 'habits', 'tiers'),
  record('commitments.schedule', 'habits', 'schedule'),
  record('commitments.target', 'habits', 'target'),
  record('commitments.periods', 'habits', 'periods'),
  record('commitments.backfill', 'observations', 'is_backfill', never),           // rule 22
  record('commitments.edited_after_close', 'observations', 'edited_after_close', never),
  log('commitments.device', 'device', 'beta-1'),                                  // no row keeps who ticked
  event('commitments.reminder_shown', 'reminder-shown', 'beta-1'),                // rule 28
  event('commitments.reminder_tapped', 'reminder-tapped', 'beta-1'),

  // the day
  record('day.closed_at', 'days', 'closed_at'),
  record('day.lights_out', 'days', 'lights_out'),
  record('day.rest_day', 'days', 'rest_day'),
  record('day.rest_in_advance', 'days', 'rest_in_advance'),
  record('day.rest_marked_on', 'days', 'rest_marked_on'),
  record('day.reopened', 'days', 'reopened_count', never),                        // rule 22
  oldWriting('day.intent', 'days', 'intent', never),
  oldWriting('day.remark', 'days', 'remark', never),
  oldWriting('day.bad_night_note', 'days', 'bad_night_note', never),
  oldWriting('day.review_answers', 'reviews', 'answers', never),
  oldWriting('day.review_closed', 'reviews', 'closed_at', never),
  record('day.boundary', 'settings', 'value'),
  record('day.home_zone', 'settings', 'value'),
  record('day.first_day', 'settings', 'value'),
  event('day.opened', 'opened', 'beta-1'),                                        // rule 28: never counted
];

// ---------- the charts ----------

const SITTING = ['diary.sitting_from', 'diary.sitting_to', 'diary.sitting_words_from', 'diary.sitting_words_to'];
const WRITING_DAYS = ['diary.day', 'diary.continued_day', 'diary.old_day'];
const TEXT_LENGTH = ['diary.text_words_count', 'diary.old_text_words_count'];
const EVENT = ['calendar.day', 'calendar.kind', 'calendar.start', 'calendar.end'];
const DONE = ['calendar.origin', 'calendar.state', 'calendar.did_start', 'calendar.did_end'];
const GOOGLE = ['calendar.google_events', 'calendar.google_minutes'];
/** Whether an event was done: its own tick, or the answer of the commitment it is tied to. */
const TICK = [...DONE, 'commitments.answer'];
const PLAN = ['commitments.periods', 'commitments.schedule', 'commitments.target', 'commitments.tiers'];
const REST = ['day.rest_day', 'commitments.planned'];

const chart = (
  id: string, module: string, shelf: Insight['shelf'], form: Insight['form'], opensAfterDays: number, sentence: SentenceForm, reads: readonly string[],
): Chart => ({ id, module, shelf, form, reads, opensAfterDays, sentence });

/**
 * Every chart of 0.3.0. `opensAfterDays` counts what its "Opens after" says: ended days with data for that
 * thing, but entries for W6 and W10, tags for W7, and the day of the record for C13 and C15. 0 = at once.
 */
export const INSIGHTS: readonly Chart[] = [
  chart('C1', 'core', 'month', 'fact', 1, 'month', [
    ...WRITING_DAYS, 'diary.event', ...SITTING, 'diary.photos', ...TEXT_LENGTH, 'day.closed_at', 'day.rest_day', ...EVENT, 'calendar.origin', ...GOOGLE,
  ]),
  chart('C2', 'commitments', 'one', 'line', 0, 'commitment', ['commitments.answer', ...PLAN]),
  chart('C3', 'commitments', 'one', 'days', 14, 'yearGrid', ['commitments.answer', ...REST]),
  chart('C4', 'commitments', 'one', 'days', 7, 'commitmentMonth', ['commitments.answer', ...REST]),
  chart('C5', 'commitments', 'one', 'bars', 28, 'byWeekday', ['commitments.answer', 'commitments.schedule']),
  chart('C6', 'commitments', 'one', 'bars', 28, 'whenTicked', ['commitments.logged_at', 'commitments.answer', 'calendar.logged_at', 'day.home_zone']),
  chart('C7', 'day', 'one', 'line', 0, 'wakeLights', ['commitments.answer', 'day.lights_out']),
  chart('C9', 'calendar', 'one', 'bars', 14, 'doneAgainstPlan', [...EVENT, ...TICK]),
  chart('C10', 'calendar', 'one', 'list', 7, 'byTitle', [...EVENT, ...TICK, 'calendar.private', 'calendar.title']),
  chart('C13', 'commitments', 'together', 'pair', 60, 'together', ['commitments.answer', 'commitments.mood']),
  chart('C15', 'commitments', 'one', 'days', 35, 'months', ['commitments.answer', 'commitments.tiers']),

  chart('W1', 'diary', 'one', 'bars', 7, 'writingWeeks', [...SITTING, 'diary.day', 'diary.old_day']),
  chart('W2', 'diary', 'one', 'bars', 7, 'timeAtPage', ['diary.sitting_from', 'diary.sitting_to']),
  chart('W3', 'diary', 'one', 'bars', 7, 'wordsByDay', ['diary.sitting_from', 'diary.sitting_words_from', 'diary.sitting_words_to']),
  chart('W4', 'diary', 'one', 'days', 14, 'writingYear', WRITING_DAYS),
  chart('W5', 'diary', 'one', 'bars', 14, 'whenIWrite', ['diary.sitting_from', 'diary.old_started']),
  chart('W6', 'diary', 'one', 'list', 1, 'booksKinds', ['diary.book', 'diary.kind', 'diary.sitting_words_to', ...TEXT_LENGTH]),
  chart('W7', 'diary', 'one', 'list', 1, 'tags', ['diary.tag_count']),
  chart('W8', 'diary', 'one', 'list', 14, 'devices', ['diary.sitting_device']),
  chart('W9', 'diary', 'one', 'fact', 7, 'writingDays', WRITING_DAYS),
  chart('W10', 'diary', 'one', 'list', 10, 'longestEntries', ['diary.sitting_words_to', ...TEXT_LENGTH]),

  chart('K1', 'calendar', 'one', 'bars', 14, 'hoursBooked', [...EVENT, ...GOOGLE]),
  chart('K2', 'calendar', 'one', 'bars', 28, 'weekdayHours', [...EVENT, ...GOOGLE]),
  chart('K3', 'calendar', 'one', 'fact', 7, 'eventsWithNote', ['diary.event', ...EVENT, 'calendar.google_events']),
];
