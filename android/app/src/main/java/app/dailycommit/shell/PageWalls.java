package app.dailycommit.shell;

import android.webkit.ServiceWorkerController;
import android.webkit.ServiceWorkerWebSettings;
import android.webkit.WebView;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;
import com.getcapacitor.Bridge;
import com.getcapacitor.PluginHandle;
import java.net.CookieHandler;
import java.util.Collections;

/**
 * The walls between the page and the network, put up once the bridge is built and before its first
 * page has loaded (MainActivity). The page reaches nothing but its own origin: Capacitor's HTTP and
 * cookie tools are replaced by refusing stubs and their page objects removed, no cookie handler is
 * left for native code, the web view itself loads nothing from the network, and the walled client
 * (WalledClient) refuses every request and navigation outside https://localhost.
 *
 * Chromium also has network paths beside the page's requests, which only a missing INTERNET used to stop
 * (review R4): service workers have their own client and settings, so they get a client that refuses
 * everything and their own loads blocked; every frame of the app's origin, not only the top one, loses
 * the peer-connection constructors before its own script runs (wallFrames, from the web view itself);
 * and the page's policy (index.html) starts no worker and loads no frame.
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

    /** Capacitor's local server also hands the page any file of the app, and any content provider, under these. The app uses neither. */
    static final String FILE_PATHS = "/_capacitor_file_";
    static final String CONTENT_PATHS = "/_capacitor_content_";

    /**
     * Run at the start of every frame of the app's origin, before the frame's own script: the frame loses
     * the constructors that open peer connections (src/device/walls.ts PAGE_PATHS, kept equal by a test).
     */
    static final String FRAME_SCRIPT = "(function(){var n=[\"RTCPeerConnection\",\"webkitRTCPeerConnection\",\"RTCDataChannel\"];for(var i=0;i<n.length;i++){try{delete window[n[i]];}catch(e){}}})();";

    /** What the walls need of the web view and the bridge, so the rules run on the JVM as they are. */
    public interface Page {
        void removeJavascriptInterface(String name);
        void blockNetworkLoads();
        /** The class registered under a plugin name, or null. */
        Class<?> pluginClass(String id);
        /** Service workers: their own network loads blocked, file and content access off, every request refused. */
        void wallServiceWorkers();
    }

    /** What the frame script needs of the web view: false when it can't run a script at the start of every frame. */
    public interface Frames {
        boolean addScript(String script, String origin);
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
            @Override public void wallServiceWorkers() {
                // Process-wide; the bridge set its own client while it was built, so this one replaces it.
                ServiceWorkerController workers = ServiceWorkerController.getInstance();
                ServiceWorkerWebSettings settings = workers.getServiceWorkerWebSettings();
                settings.setBlockNetworkLoads(true);
                settings.setAllowContentAccess(false);
                settings.setAllowFileAccess(false);
                workers.setServiceWorkerClient(new RefusingServiceWorkers());
            }
        });
    }

    /**
     * Puts the frame script on the web view, before it loads anything (PrivateWebView's constructor). A web
     * view that can't run it stops the app, as a wrong plugin table does: the walls are not optional.
     */
    public static void wallFrames(WebView view) {
        wallFrames((script, origin) -> {
            if (!WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) return false;
            WebViewCompat.addDocumentStartJavaScript(view, script, Collections.singleton(origin));
            return true;
        });
    }

    static void wallFrames(Frames frames) {
        if (!frames.addScript(FRAME_SCRIPT, ORIGIN)) throw new IllegalStateException("frame script");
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
        page.wallServiceWorkers();
        CookieHandler.setDefault(null);
    }

    /** A navigation stays on the app's own origin: exactly https://localhost, then a path, query or fragment. */
    public static boolean allowsNavigation(String url) {
        if (url == null || !url.startsWith(ORIGIN)) return false;
        if (url.length() == ORIGIN.length()) return true;
        char next = url.charAt(ORIGIN.length());
        return next == '/' || next == '?' || next == '#';
    }

    /**
     * A request is for the app's own files, never Capacitor's proxy or its paths to the app's files and content
     * providers, or inline data that never leaves the device.
     */
    public static boolean allowsRequest(String url) {
        if (url == null) return false;
        if (url.startsWith("data:")) return true;
        if (!allowsNavigation(url)) return false;
        // Capacitor matches these on the decoded path (Uri.getPath), so the check does too.
        String path = decoded(url.substring(ORIGIN.length()));
        return !path.startsWith(PROXY_PATHS) && !path.startsWith(FILE_PATHS) && !path.startsWith(CONTENT_PATHS);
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
