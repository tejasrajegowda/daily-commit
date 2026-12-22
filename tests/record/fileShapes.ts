// The names the record's private files may have. The PC app takes no others (desktop/src-tauri/src/files.rs), and the
// tests' files in memory refuse any others too, so a file the record starts to keep shows here and not on a PC.
// tests/android/shellFolders.test.ts holds this list and the PC's against each other.

const DAY = String.raw`\d{4}-\d{2}-\d{2}`, MONTH = String.raw`\d{4}-\d{2}(?:\.\d{1,9})?\.dclog`, AT = String.raw`\d{13}`;
const FILE = new RegExp(`^(?:backup/latest\\.dcbak|backup/older/${DAY}\\.dcbak|backup/log/${MONTH}|safety/${AT}\\.(?:dcbak|dcraw)`
  + `|preupgrade/${AT}\\.json\\.gz|log-replaced/${AT}\\.${MONTH})$`);

/** The files on their way to their place, under tmp/. */
export const ON_THE_WAY: readonly string[] = ['snapshot.dcbak', 'older.dcbak', 'month.dclog', 'safety.dcbak', 'safety.dcraw', 'preupgrade.json.gz'];
export const isRecordFile = (path: string): boolean => FILE.test(path) || (path.startsWith('tmp/') && ON_THE_WAY.includes(path.slice(4)));
export const LISTED_FOLDERS: readonly string[] = ['backup/older', 'backup/log', 'safety', 'preupgrade', 'log-replaced'];
