package app.dailycommit.shell;

import android.webkit.WebView;
import com.getcapacitor.Bridge;
import com.getcapacitor.PluginHandle;
import java.net.CookieHandler;

/**
 * The walls between the page and the network, put up once the bridge is built and before its first
 * page has loaded (MainActivity). The page reaches nothing but its own origin: Capacitor's HTTP and
 * cookie tools are replaced by refusing stubs and their page objects removed, no cookie handler is
 * left for native code, the web view itself loads nothing from the network, and the walled client
 * (WalledClient) refuses every request and navigation outside https://localhost.
 */
public final class PageWalls {

    /** The one answer a refused call or request gets. */
    public static final String REFUSED = "refused";

    /** The app's origin (U5: scheme https, host localhost); never changed. */
    static final String ORIGIN = "https://localhost";

    /** The page object Capacitor's own bridge uses; the only one the web view takes. */
    static final String ALLOWED_INTERFACE = "androidBridge";

    /** The page objects Capacitor's HTTP and cookie tools add when they load. */
    static final String[] REMOVED_INTERFACES = { "CapacitorHttpAndroidInterface", "CapacitorCookiesAndroidInterface" };

    /** Capacitor's proxy for page requests (http and https interceptors) lives under this path. */
    static final String PROXY_PATHS = "/_capacitor_http";

    /** What the walls need of the web view and the bridge, so the rules run on the JVM as they are. */
    public interface Page {
        void removeJavascriptInterface(String name);
        void blockNetworkLoads();
        /** The class registered under a plugin name, or null. */
        Class<?> pluginClass(String id);
    }

    private PageWalls() {}

    public static void apply(Bridge bridge) {
        final WebView view = bridge.getWebView();
        apply(new Page() {
            @Override public void removeJavascriptInterface(String name) { view.removeJavascriptInterface(name); }
            @Override public void blockNetworkLoads() { view.getSettings().setBlockNetworkLoads(true); }
            @Override public Class<?> pluginClass(String id) {
                PluginHandle handle = bridge.getPlugin(id);
                return handle == null ? null : handle.getPluginClass();
            }
        });
    }

    static void apply(Page page) {
        // The stubs must be the ones registered under Capacitor's names; if an update changed the
        // order, the app stops here rather than run with a tool that reaches the network.
        if (page.pluginClass("CapacitorHttp") != RefusingHttp.class) throw new IllegalStateException("CapacitorHttp");
        if (page.pluginClass("CapacitorCookies") != RefusingCookies.class) throw new IllegalStateException("CapacitorCookies");
        for (String name : REMOVED_INTERFACES) page.removeJavascriptInterface(name);
        // Without INTERNET this is already the web view's default; it stays so once sync adds INTERNET
        // for native code only. The app's own files never come from the network (WalledClient).
        page.blockNetworkLoads();
        CookieHandler.setDefault(null);
    }

    /** A navigation stays on the app's own origin: exactly https://localhost, then a path, query or fragment. */
    public static boolean allowsNavigation(String url) {
        if (url == null || !url.startsWith(ORIGIN)) return false;
        if (url.length() == ORIGIN.length()) return true;
        char next = url.charAt(ORIGIN.length());
        return next == '/' || next == '?' || next == '#';
    }

    /** A request is for the app's own files, never Capacitor's proxy, or inline data that never leaves the device. */
    public static boolean allowsRequest(String url) {
        if (url == null) return false;
        if (url.startsWith("data:")) return true;
        if (!allowsNavigation(url)) return false;
        // Capacitor matches its proxy on the decoded path (Uri.getPath), so the check does too.
        return !decoded(url.substring(ORIGIN.length())).startsWith(PROXY_PATHS);
    }

    /** One round of %XX decoding, as Uri.getPath does; a broken escape is kept as it is. */
    static String decoded(String s) {
        StringBuilder out = new StringBuilder(s.length());
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c == '%' && i + 2 < s.length()) {
                int hi = Character.digit(s.charAt(i + 1), 16);
                int lo = Character.digit(s.charAt(i + 2), 16);
                if (hi >= 0 && lo >= 0) {
                    out.append((char) (hi * 16 + lo));
                    i += 2;
                    continue;
                }
            }
            out.append(c);
        }
        return out.toString();
    }

    /** The web view takes only the bridge's own page object. */
    public static boolean allowsInterface(String name) {
        return ALLOWED_INTERFACE.equals(name);
    }
}
