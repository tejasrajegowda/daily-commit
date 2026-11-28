package app.dailycommit.shell;

import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Takes the name of Capacitor's own HTTP tool, which would let the page make requests through native
 * code. The bridge registers its built-in first and ours after it under the same name, so this one is
 * what the page reaches: every call is refused, and nothing is put on the page (no load()).
 */
@CapacitorPlugin(name = "CapacitorHttp")
public class RefusingHttp extends Plugin {

    @PluginMethod
    public void request(PluginCall call) {
        call.reject(PageWalls.REFUSED);
    }

    @PluginMethod
    public void get(PluginCall call) {
        call.reject(PageWalls.REFUSED);
    }

    @PluginMethod
    public void post(PluginCall call) {
        call.reject(PageWalls.REFUSED);
    }

    @PluginMethod
    public void put(PluginCall call) {
        call.reject(PageWalls.REFUSED);
    }

    @PluginMethod
    public void patch(PluginCall call) {
        call.reject(PageWalls.REFUSED);
    }

    @PluginMethod
    public void delete(PluginCall call) {
        call.reject(PageWalls.REFUSED);
    }
}
