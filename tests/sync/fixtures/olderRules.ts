// An older app's merge rules, for mixed-version tests (0.3.0 asks A1, A7): today's rules without one table, standing
// in for the app a device still runs while another device's newer app already writes a table it doesn't know.
import { RULES, type MergeRules } from '../../../src/sync/merge/rules.ts';

/** `rules` without `table`: its fields, words, crossing, authority and composites all gone. */
export function withoutTable(rules: MergeRules, table: string): MergeRules {
  const drop = <V>(o: Readonly<Record<string, V>>) => Object.fromEntries(Object.entries(o).filter(([k]) => k !== table));
  return {
    fields: drop(rules.fields), words: drop(rules.words), crossing: drop(rules.crossing), authority: drop(rules.authority),
    composites: Object.fromEntries(Object.entries(rules.composites).filter(([, c]) => c.table !== table)),
  };
}

/** The table the older app doesn't know: reminders, which have private text, a wipe and a words-off authority rule. */
export const NEWER_TABLE = 'cues';

/** The older app's rules. */
export const OLDER_RULES: MergeRules = withoutTable(RULES, NEWER_TABLE);
