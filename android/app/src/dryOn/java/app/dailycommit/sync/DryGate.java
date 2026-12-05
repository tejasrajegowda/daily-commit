package app.dailycommit.sync;

/** The tests app's half of the dry switch (Task 4.4): DriveSync's dry mode talks to a Drive held in memory. */
final class DryGate {
    private DryGate() { }

    static DriveHttp stand() { return new DryDrive(); }

    /** The dry Drive's folder as one text, for the two-device check's host relay (Task 6.2). */
    static String dump(DriveHttp h) { return ((DryDrive) h).dump(); }

    /** The dry Drive's folder replaced by a dump. */
    static void load(DriveHttp h, String folder) { ((DryDrive) h).load(folder); }
}
