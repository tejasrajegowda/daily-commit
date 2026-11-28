package app.dailycommit;

import android.os.Bundle;
import android.view.WindowManager;
import app.dailycommit.shell.PageWalls;
import app.dailycommit.shell.RefusingCookies;
import app.dailycommit.shell.RefusingHttp;
import app.dailycommit.shell.ShellPlugin;
import app.dailycommit.sync.DriveSync;
import app.dailycommit.vault.VaultPlugin;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.CapConfig;
import com.getcapacitor.Logger;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        // No screenshots, no recording, and a blank picture in recent apps, from the first frame.
        getWindow().setFlags(WindowManager.LayoutParams.FLAG_SECURE, WindowManager.LayoutParams.FLAG_SECURE);
        setRecentsScreenshotEnabled(false);
        // Capacitor's logger logs until it has read the config ("no logging"), and its first line comes
        // before that; giving it the config first means nothing is logged from the first line.
        Logger.init(CapConfig.loadDefault(this));
        // Before the notification plugin starts and makes the same channel its own way.
        ReminderChannel.ensure(this);
        // The vault and the shell, before the bridge is built.
        registerPlugin(VaultPlugin.class);
        registerPlugin(ShellPlugin.class);
        // Capacitor's own HTTP and cookie tools, taken over by refusing stubs under the same names: the
        // bridge registers its built-ins first and these after them, so these are what the page reaches.
        registerPlugin(RefusingHttp.class);
        registerPlugin(RefusingCookies.class);
        // The one native door to the internet: Google's Drive host only, sealed bytes only.
        registerPlugin(DriveSync.class);
        super.onCreate(savedInstanceState);
        // The bridge is built and its first page asked for but not yet loaded: the walls go up now.
        PageWalls.apply(bridge);
        // The plugin renamed the channel; a second create puts the name back and changes nothing else.
        ReminderChannel.ensure(this);
    }
}
