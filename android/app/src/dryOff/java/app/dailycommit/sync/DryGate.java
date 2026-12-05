package app.dailycommit.sync;

/** The release app's half of the dry switch (Task 4.4): there is no stand-in, so DriveSync refuses dry mode. */
final class DryGate {
    private DryGate() { }

    static DriveHttp stand() { return null; }

    static String dump(DriveHttp h) { throw new IllegalStateException(); }

    static void load(DriveHttp h, String folder) { throw new IllegalStateException(); }
}
