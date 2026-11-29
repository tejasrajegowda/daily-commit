package app.dailycommit.shell;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import java.net.CookieHandler;
import java.net.CookieManager;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.junit.After;
import org.junit.Test;

public class PageWallsTest {

    /** A web view and bridge that only record what the walls ask of them. */
    private static final class FakePage implements PageWalls.Page {
        final List<String> removed = new ArrayList<>();
        final Map<String, Class<?>> plugins = new HashMap<>();
        int blocked = 0;
        int serviceWorkers = 0;

        FakePage() {
            plugins.put("CapacitorHttp", RefusingHttp.class);
            plugins.put("CapacitorCookies", RefusingCookies.class);
        }

        @Override public void removeJavascriptInterface(String name) { removed.add(name); }
        @Override public void blockNetworkLoads() { blocked++; }
        @Override public Class<?> pluginClass(String id) { return plugins.get(id); }
        @Override public void wallServiceWorkers() { serviceWorkers++; }
    }

    @After
    public void clearHandler() {
        CookieHandler.setDefault(null);
    }

    @Test
    public void applyRemovesBothPageObjectsBlocksTheNetworkAndLeavesNoCookieHandler() {
        CookieHandler.setDefault(new CookieManager());     // what Capacitor's cookie tool leaves behind
        FakePage page = new FakePage();
        PageWalls.apply(page);
        assertEquals(Arrays.asList("CapacitorHttpAndroidInterface", "CapacitorCookiesAndroidInterface"), page.removed);
        assertEquals(1, page.blocked);
        assertEquals(1, page.serviceWorkers);
        assertNull(CookieHandler.getDefault());
    }

    @Test
    public void everyFrameOfTheOriginGetsTheScriptAndAWebViewThatCantRunItStopsTheApp() {
        List<String> got = new ArrayList<>();
        PageWalls.wallFrames((script, origin) -> { got.add(script); got.add(origin); return true; });
        assertEquals(Arrays.asList(PageWalls.FRAME_SCRIPT, "https://localhost"), got);
        assertThrows(IllegalStateException.class, () -> PageWalls.wallFrames((script, origin) -> false));
        for (String name : new String[] { "RTCPeerConnection", "webkitRTCPeerConnection", "RTCDataChannel" }) {
            assertTrue(name, PageWalls.FRAME_SCRIPT.contains("\"" + name + "\""));
        }
    }

    @Test
    public void applyRefusesABridgeWhoseHttpOrCookieToolIsNotOurs() {
        for (String id : new String[] { "CapacitorHttp", "CapacitorCookies" }) {
            for (Class<?> other : new Class<?>[] { com.getcapacitor.plugin.CapacitorHttp.class, com.getcapacitor.plugin.CapacitorCookies.class, null }) {
                FakePage page = new FakePage();
                page.plugins.put(id, other);
                assertThrows(id, IllegalStateException.class, () -> PageWalls.apply(page));
            }
        }
    }

    @Test
    public void onlyTheAppsOwnOriginIsANavigation() {
        for (String ok : new String[] {
            "https://localhost", "https://localhost/", "https://localhost/index.html", "https://localhost/?x=1", "https://localhost#top",
        }) assertTrue(ok, PageWalls.allowsNavigation(ok));
        for (String no : new String[] {
            "https://www.googleapis.com/", "https://example.com/", "http://localhost/", "https://localhost:8443/",
            "https://localhost.example.com/", "https://user@localhost/", "https://localhostx/", "HTTPS://LOCALHOST/",
            "data:text/html,hi", "blob:https://localhost/1", "file:///android_asset/public/index.html",
            "content://app.dailycommit/x", "intent://scan/#Intent;end", "javascript:alert(1)", "about:blank", "", null,
        }) assertFalse(String.valueOf(no), PageWalls.allowsNavigation(no));
    }

    @Test
    public void onlyTheAppsOwnFilesAndInlineDataAreRequests() {
        for (String ok : new String[] {
            "https://localhost/", "https://localhost/assets/index.js", "https://localhost/_capacitor_filex", "data:font/woff2;base64,AAAA",
            "https://localhost/a%20b.js", "https://localhost/x%", "https://localhost/x%G1",
        }) assertTrue(ok, PageWalls.allowsRequest(ok));
        for (String no : new String[] {
            "https://www.googleapis.com/drive/v3/files", "https://example.com/", "http://localhost/x", "https://localhost.example.com/",
            "https://localhost/_capacitor_http_interceptor_?u=https%3A%2F%2Fexample.com%2F",
            "https://localhost/_capacitor_https_interceptor_/example.com/",
            "https://localhost/%5Fcapacitor_http_interceptor_?u=https%3A%2F%2Fexample.com%2F",
            "https://localhost/%5fcapacitor%5Fhttp_interceptor_?u=x", "https://localhost/_capacitor_http",
                        "https://localhost/_capacitor_file_/data/user/0/app.dailycommit/files/x", "https://localhost/_capacitor_content_/a.b/x",
            "https://localhost/%5Fcapacitor_file_/x", "https://localhost/_capacitor%5Fcontent_/x",
            "wss://localhost/", "file:///data/x", "content://x/y", "", null,
        }) assertFalse(String.valueOf(no), PageWalls.allowsRequest(no));
    }

    @Test
    public void onlyTheBridgesOwnPageObjectIsTaken() {
        assertTrue(PageWalls.allowsInterface("androidBridge"));
        for (String no : new String[] { "CapacitorHttpAndroidInterface", "CapacitorCookiesAndroidInterface", "AndroidBridge", "", null }) {
            assertFalse(String.valueOf(no), PageWalls.allowsInterface(no));
        }
    }
}
