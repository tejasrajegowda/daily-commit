package app.dailycommit.sync;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.CookieHandler;
import java.net.URI;
import java.net.URL;
import java.util.Map;
import javax.net.ssl.HttpsURLConnection;

/**
 * Sends one request built by DriveCore. The interface is what DriveCore and its tests see; Https,
 * below, is the app's only network code: this file is the only one of ours that imports java.net or
 * javax.net for a connection (a source check holds it to that).
 */
public interface DriveHttp {

    DriveCore.Response send(DriveCore.Request request) throws IOException;

    /**
     * HttpsURLConnection to the fixed host: no cookies (no process cookie handler may be set, and no
     * Cookie header goes out), no redirect followed (a 3xx comes back as it is and DriveCore refuses
     * it), nothing cached, 20 s to connect and 20 s between reads, answers at most 16 MiB. Every
     * check runs before a connection is opened. Nothing is logged.
     */
    final class Https implements DriveHttp {
        static final int TIMEOUT_MS = 20_000;
        static final int MAX_BODY = 16 * 1024 * 1024;

        @Override
        public DriveCore.Response send(DriveCore.Request request) throws IOException {
            if (DriveCore.route(request) == null) throw new IllegalArgumentException("route");
            for (String header : request.headers().keySet()) {
                if (header.equalsIgnoreCase("Cookie") || header.equalsIgnoreCase("Cookie2")) throw new IllegalArgumentException("cookie");
            }
            if (CookieHandler.getDefault() != null) throw new IllegalStateException("cookie handler");
            URL url = URI.create(request.url()).toURL();
            if (!"https".equals(url.getProtocol()) || !DriveCore.HOST.equals(url.getHost()) || url.getPort() != -1
                    || url.getUserInfo() != null || url.getRef() != null) {
                throw new IllegalArgumentException("host");
            }
            HttpsURLConnection c = (HttpsURLConnection) url.openConnection();
            try {
                c.setInstanceFollowRedirects(false);
                c.setUseCaches(false);
                c.setConnectTimeout(TIMEOUT_MS);
                c.setReadTimeout(TIMEOUT_MS);
                c.setRequestMethod(request.method());
                for (Map.Entry<String, String> h : request.headers().entrySet()) c.setRequestProperty(h.getKey(), h.getValue());
                byte[] body = request.body();
                if (body != null) {
                    c.setDoOutput(true);
                    c.setFixedLengthStreamingMode(body.length);
                    try (OutputStream out = c.getOutputStream()) {
                        out.write(body);
                    }
                }
                int code = c.getResponseCode();
                InputStream in = code >= 400 ? c.getErrorStream() : c.getInputStream();
                return new DriveCore.Response(code, in == null ? new byte[0] : readAll(in));
            } finally {
                c.disconnect();
            }
        }

        static byte[] readAll(InputStream in) throws IOException {
            try (InputStream i = in) {
                ByteArrayOutputStream out = new ByteArrayOutputStream();
                byte[] buf = new byte[16384];
                int n;
                while ((n = i.read(buf)) > 0) {
                    if (out.size() + n > MAX_BODY) throw new IllegalStateException("too large");
                    out.write(buf, 0, n);
                }
                return out.toByteArray();
            }
        }
    }
}
