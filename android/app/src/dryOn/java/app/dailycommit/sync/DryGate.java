package app.dailycommit.sync;

/** The tests app's half of the dry switch (Task 4.4): DriveSync's dry mode talks to a Drive held in memory. */
final class DryGate {
    private DryGate() { }

    static DriveHttp stand() { return new DryDrive(); }
}
