package app.dailycommit.shell;

import android.webkit.ServiceWorkerClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;

/**
 * The service workers' client (PageWalls.apply). The app has no service worker and its policy lets the page
 * start none; should one run anyway, every request it makes, its own script included, gets the empty
 * refusal, so nothing it asks for reaches the network or Capacitor's local server.
 */
public final class RefusingServiceWorkers extends ServiceWorkerClient {

    @Override
    public WebResourceResponse shouldInterceptRequest(WebResourceRequest request) {
        return WalledClient.refused();
    }
}
