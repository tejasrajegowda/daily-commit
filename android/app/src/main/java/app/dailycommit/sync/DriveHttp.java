package app.dailycommit.sync;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.CookieHandler;
import java.net.Proxy;
import java.net.ProxySelector;
import java.net.URI;
import java.net.URL;
import java.security.cert.CertPathValidatorException;
import java.security.cert.CertificateException;
import java.util.List;
import java.util.Map;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLPeerUnverifiedException;

/**
 * Sends one request built by DriveCore. The interface is what DriveCore and its tests see; Https,
 * below, is the app's only network code: this file is the only one of ours that imports java.net or
 * javax.net for a connection (a source check holds it to that).
 */
public interface DriveHttp {

    DriveCore.Response send(DriveCore.Request request) throws IOException;

    /**
     * The connection showed a certificate that is not Google's: not from a root the system trusts, not one of the
     * pinned Google roots (res/xml/network_security_config.xml), or not for the host. That is a network that opens
     * secure traffic (an inspecting proxy, or anything else in between). TLS refuses it during the handshake, before
     * any header or byte of the body is sent, so nothing of the request, the token included, reaches it (D-52 REVISED).
     */
    final class NotGoogle extends IOException {
        public NotGoogle() {
            super("not google");
        }
    }

    /**
     * The network's proxy answered the tunnel with 407: it wants a password. The app never asks for or keeps proxy
     * credentials, so none is given and nothing of the request was sent; sync waits for another network (Ruling
     * 5 Dec 2026, its own calm status).
     */
    final class ProxyWantsPassword extends IOException {
        public ProxyWantsPassword() {
            super("proxy wants a password");
        }
    }

    /**
     * HttpsURLConnection to the fixed host: no cookies (no process cookie handler may be set, and no
     * Cookie header goes out), no redirect followed (a 3xx comes back as it is and DriveCore refuses
     * it), nothing cached, 20 s to connect and 20 s between reads, answers at most 16 MiB. Every
     * check runs before a connection is opened. Nothing is logged.
     *
     * D-52 REVISED: it follows the system proxy (Android's global or Wi-Fi proxy, a PAC file when the platform
     * resolves it), read at each request, through a CONNECT tunnel only: an HTTPS address over an HTTP proxy is always
     * tunnelled, so the proxy relays the encrypted connection and sees the host name and the sizes, nothing inside.
     * The pins and the one-host route table are as strict through a proxy as without one. A SOCKS proxy is never
     * used, and proxy credentials are never asked for or stored (no authenticator is set, so a proxy asking for them
     * gets none and the call fails as ProxyWantsPassword).
     */
    final class Https implements DriveHttp {
        static final int TIMEOUT_MS = 20_000;
        static final int MAX_BODY = 16 * 1024 * 1024;

        /** The proxy setting to follow; null: the system's, read at each request. */
        private final ProxySelector proxies;

        public Https() { this(null); }

        Https(ProxySelector proxies) { this.proxies = proxies; }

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
            ProxySelector selector = proxies != null ? proxies : ProxySelector.getDefault();
            Proxy proxy = route(selector == null ? null : selector.select(URI.create(request.url())));
            HttpsURLConnection c = (HttpsURLConnection) url.openConnection(proxy);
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
            } catch (IOException e) {
                if (notGoogle(e)) throw new NotGoogle();
                if (proxyWantsPassword(e)) throw new ProxyWantsPassword();
                throw e;
            } finally {
                c.disconnect();
            }
        }

        /**
         * The way to the host among those the proxy setting offers, in its order: the first direct connection or HTTP
         * proxy (a CONNECT tunnel). A SOCKS proxy is passed over; when only SOCKS is offered there is no way (no
         * connection). Nothing offered is a direct connection.
         */
        static Proxy route(List<Proxy> offered) throws IOException {
            if (offered == null || offered.isEmpty()) return Proxy.NO_PROXY;
            for (Proxy p : offered) {
                if (p == null) continue;
                if (p.type() == Proxy.Type.DIRECT) return Proxy.NO_PROXY;
                if (p.type() == Proxy.Type.HTTP) return p;
            }
            throw new IOException("no proxy the app can use");
        }

        /** Whether a failure is the certificate being refused (in its causes, a few deep), not a lost connection. */
        static boolean notGoogle(Throwable e) {
            Throwable t = e;
            for (int depth = 0; t != null && depth < 16; depth++, t = t.getCause()) {
                if (t instanceof CertificateException || t instanceof CertPathValidatorException || t instanceof SSLPeerUnverifiedException) return true;
            }
            return false;
        }

        /**
         * Whether a failure is the proxy refusing the tunnel with 407 (in its causes, a few deep). HttpsURLConnection
         * gives no status for a refused CONNECT, only its words: the desktop JDK names the proxy's answer line, and
         * Android's connection says it could not authenticate with the proxy once no authenticator answers (none is
         * ever set). Any other refused tunnel stays a lost connection.
         */
        static boolean proxyWantsPassword(Throwable e) {
            Throwable t = e;
            for (int depth = 0; t != null && depth < 16; depth++, t = t.getCause()) {
                String m = t.getMessage();
                if (m == null) continue;
                if (m.contains("Failed to authenticate with proxy")) return true;
                if (m.contains("Unable to tunnel through proxy") && m.contains(" 407 ")) return true;
            }
            return false;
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
