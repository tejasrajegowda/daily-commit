package app.dailycommit.shell;

import android.graphics.Bitmap;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import java.io.ByteArrayInputStream;
import java.util.Collections;

/**
 * Stands in front of whatever client the bridge gives the web view (PrivateWebView wraps every one).
 * A request outside the app's own files is answered here with an empty refusal, so it never reaches
 * the network; a navigation outside https://localhost is cancelled, so nothing is opened in the page
 * or handed to another app. Everything else is passed on to the bridge's client unchanged.
 */
public final class WalledClient extends WebViewClient {

    private final WebViewClient inner;

    public WalledClient(WebViewClient inner) {
        this.inner = inner == null ? new WebViewClient() : inner;
    }

    /** The empty refusal every walled request gets (service workers' too: RefusingServiceWorkers). */
    static WebResourceResponse refused() {
        return new WebResourceResponse("text/plain", "utf-8", 403, "Refused", Collections.emptyMap(), new ByteArrayInputStream(new byte[0]));
    }

    @Override
    public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
        if (!PageWalls.allowsRequest(request.getUrl().toString())) return refused();
        return inner.shouldInterceptRequest(view, request);
    }

    @Override
    @SuppressWarnings("deprecation")
    public WebResourceResponse shouldInterceptRequest(WebView view, String url) {
        if (!PageWalls.allowsRequest(url)) return refused();
        return inner.shouldInterceptRequest(view, url);
    }

    @Override
    public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
        if (!PageWalls.allowsNavigation(request.getUrl().toString())) return true;
        return inner.shouldOverrideUrlLoading(view, request);
    }

    @Override
    @SuppressWarnings("deprecation")
    public boolean shouldOverrideUrlLoading(WebView view, String url) {
        if (!PageWalls.allowsNavigation(url)) return true;
        return inner.shouldOverrideUrlLoading(view, url);
    }

    @Override
    public void onPageStarted(WebView view, String url, Bitmap favicon) {
        inner.onPageStarted(view, url, favicon);
    }

    @Override
    public void onPageFinished(WebView view, String url) {
        inner.onPageFinished(view, url);
    }

    @Override
    public void onPageCommitVisible(WebView view, String url) {
        inner.onPageCommitVisible(view, url);
    }

    @Override
    public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
        inner.onReceivedError(view, request, error);
    }

    @Override
    public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse errorResponse) {
        inner.onReceivedHttpError(view, request, errorResponse);
    }

    @Override
    public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
        return inner.onRenderProcessGone(view, detail);
    }
}
