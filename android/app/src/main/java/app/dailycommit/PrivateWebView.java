package app.dailycommit;

import android.content.Context;
import android.util.AttributeSet;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputConnection;
import android.webkit.WebViewClient;
import app.dailycommit.shell.PageWalls;
import app.dailycommit.shell.WalledClient;
import com.getcapacitor.CapacitorWebView;

/**
 * The app's web view. Every field it opens asks the keyboard not to learn what is typed into it.
 * A keyboard may ignore the request; Task 9 checks the phone's own.
 *
 * It is also where the page walls hold whatever the bridge does: every client it is given is put
 * behind WalledClient (no request or navigation outside https://localhost), and it takes no page
 * object but the bridge's own, so Capacitor's HTTP and cookie tools never reach the page at all. From
 * the moment it is made, every frame of the app's origin loses the peer-connection constructors before
 * its own script runs (PageWalls.wallFrames).
 */
public class PrivateWebView extends CapacitorWebView {

    public PrivateWebView(Context context, AttributeSet attrs) {
        super(context, attrs);
        PageWalls.wallFrames(this);
    }

    @Override
    public void setWebViewClient(WebViewClient client) {
        super.setWebViewClient(client instanceof WalledClient ? client : new WalledClient(client));
    }

    @Override
    public void addJavascriptInterface(Object object, String name) {
        if (!PageWalls.allowsInterface(name)) return;
        super.addJavascriptInterface(object, name);
    }

    @Override
    public InputConnection onCreateInputConnection(EditorInfo outAttrs) {
        InputConnection connection = super.onCreateInputConnection(outAttrs);
        outAttrs.imeOptions |= EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING;
        return connection;
    }
}
