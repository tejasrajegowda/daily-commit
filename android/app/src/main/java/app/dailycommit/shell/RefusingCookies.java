package app.dailycommit.shell;

import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Takes the name of Capacitor's own cookie tool, the same way as RefusingHttp: every call is
 * refused, and nothing is put on the page or set as the process's cookie handler (no load()).
 */
@CapacitorPlugin(name = "CapacitorCookies")
public class RefusingCookies extends Plugin {

    @PluginMethod
    public void getCookies(PluginCall call) {
        call.reject(PageWalls.REFUSED);
    }

    @PluginMethod
    public void setCookie(PluginCall call) {
        call.reject(PageWalls.REFUSED);
    }

    @PluginMethod
    public void deleteCookie(PluginCall call) {
        call.reject(PageWalls.REFUSED);
    }

    @PluginMethod
    public void clearCookies(PluginCall call) {
        call.reject(PageWalls.REFUSED);
    }

    @PluginMethod
    public void clearAllCookies(PluginCall call) {
        call.reject(PageWalls.REFUSED);
    }
}
