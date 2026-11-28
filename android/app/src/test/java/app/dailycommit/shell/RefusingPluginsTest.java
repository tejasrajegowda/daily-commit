package app.dailycommit.shell;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.List;
import java.util.Set;
import java.util.TreeSet;
import org.junit.Test;

public class RefusingPluginsTest {

    /** A call that records how it was answered instead of sending the answer to a page. */
    private static final class FakeCall extends PluginCall {
        final List<String> rejected = new ArrayList<>();
        int resolved = 0;

        FakeCall(String method) {
            super(null, "test", "1", method, null);
        }

        @Override public void reject(String msg, String code, Exception ex, JSObject data) { rejected.add(msg); }
        @Override public void resolve() { resolved++; }
        @Override public void resolve(JSObject data) { resolved++; }
    }

    private static Set<String> pluginMethods(Class<?> cls) {
        Set<String> names = new TreeSet<>();
        for (Method m : cls.getDeclaredMethods()) if (m.isAnnotationPresent(PluginMethod.class)) names.add(m.getName());
        return names;
    }

    private static void everyCallRefused(Class<? extends Plugin> stub, Class<? extends Plugin> builtIn) throws Exception {
        // the stub answers every call the built-in answers, so none reaches anything but a refusal
        assertEquals(pluginMethods(builtIn), pluginMethods(stub));
        Plugin plugin = stub.getDeclaredConstructor().newInstance();
        for (Method m : stub.getDeclaredMethods()) {
            if (!m.isAnnotationPresent(PluginMethod.class)) continue;
            FakeCall call = new FakeCall(m.getName());
            m.invoke(plugin, call);
            assertEquals(m.getName(), List.of("refused"), call.rejected);
            assertEquals(m.getName(), 0, call.resolved);
        }
        // load() puts nothing on the page: with no bridge, a stub that touched the web view would throw
        plugin.load();
    }

    @Test
    public void everyHttpCallIsRefused() throws Exception {
        everyCallRefused(RefusingHttp.class, com.getcapacitor.plugin.CapacitorHttp.class);
        assertFalse(pluginMethods(RefusingHttp.class).isEmpty());
        assertTrue(pluginMethods(RefusingHttp.class).contains("request"));
    }

    @Test
    public void everyCookieCallIsRefused() throws Exception {
        everyCallRefused(RefusingCookies.class, com.getcapacitor.plugin.CapacitorCookies.class);
        assertTrue(pluginMethods(RefusingCookies.class).contains("setCookie"));
    }

    @Test
    public void theRefusalIsOneWord() {
        assertEquals("refused", PageWalls.REFUSED);
    }
}
