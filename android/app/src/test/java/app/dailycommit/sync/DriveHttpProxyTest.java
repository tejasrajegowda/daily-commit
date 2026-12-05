package app.dailycommit.sync;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertSame;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.Proxy;
import java.net.ProxySelector;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.SocketAddress;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.security.SecureRandom;
import java.security.cert.CertPathValidatorException;
import java.security.cert.CertificateException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.Collections;
import java.util.List;
import javax.net.ssl.KeyManagerFactory;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLHandshakeException;
import javax.net.ssl.SSLPeerUnverifiedException;
import javax.net.ssl.SSLSocket;
import org.junit.After;
import org.junit.Test;

/**
 * D-52 REVISED: DriveSync follows the system proxy, through a CONNECT tunnel only, and the Google-only certificate
 * check stays as strict. A proxy that opens secure traffic shows a certificate that isn't Google's, so the handshake
 * fails before anything of the request goes out: no token, no request line, no byte of the body. Each test here runs
 * a fake proxy on the loopback; nothing reaches the internet (through an HTTP proxy the client hands the host name to
 * the proxy and never looks it up itself).
 */
public class DriveHttpProxyTest {

    /**
     * What an inspecting proxy shows: a throwaway self-signed certificate naming www.googleapis.com, made with keytool
     * for this test only (EC P-256, valid 100 years, store password "changeit"). No trust store holds it.
     */
    private static final String NOT_GOOGLE_P12 =
          "MIIEOAIBAzCCA+IGCSqGSIb3DQEHAaCCA9MEggPPMIIDyzCCASIGCSqGSIb3DQEHAaCCARMEggEPMIIBCzCCAQcGCyqGSIb3DQEM"
          + "CgECoIG9MIG6MGYGCSqGSIb3DQEFDTBZMDgGCSqGSIb3DQEFDDArBBQT9tbNQ44+dqzFwAQxWlpQIXAsSwICJxACASAwDAYIKoZI"
          + "hvcNAgkFADAdBglghkgBZQMEASoEENeagJOYZ0KpEjr+D37UNg4EUN7fJU2WHsyM/kNqG+Bj6lhc06hywQmj2CzFgApH9kG9fVjx"
          + "IAVPsTrmyIjUgV5671TYYUT5/zyMOr795BKqd3F4vSwda9VjznJQGeUaayI6MTgwEwYJKoZIhvcNAQkUMQYeBABuAGcwIQYJKoZI"
          + "hvcNAQkVMRQEElRpbWUgMTc5NjQ3Njg2OTQ3NzCCAqEGCSqGSIb3DQEHBqCCApIwggKOAgEAMIIChwYJKoZIhvcNAQcBMGYGCSqG"
          + "SIb3DQEFDTBZMDgGCSqGSIb3DQEFDDArBBQYW8tiqwOSwZHvofjudEttpQey0AICJxACASAwDAYIKoZIhvcNAgkFADAdBglghkgB"
          + "ZQMEASoEEO/FmRllaXXR3vlacKalS1SAggIQapkgPZCKLKvsk7ogXv2SmO4XFwDi5c67KiZ9cgKIsMRhaZeTfkgCXg79zsokYJxP"
          + "qUsG+5ZP/9n+jUGlzi9KsAxZMG+U9GIBPOVfEy5qlC59rgargFl+hW84kMjWjZv6B0vWwVJnvgVPVph1XzD+6ly1bfdtZ3bnPjlz"
          + "5/+vobXyc14qMkA4o169twxcAseQAhUcKPs9HaH4C6aqXTBGPH38GZu457qQBhH2lpO0O2TdtexmqGFOYe9BGRrMyHVylrwlKq1W"
          + "bHJvRc3lkIEjM0bpKQCG2Bxcwf3/i3Lk039Bm5/I88FcpxgBzrepybFZ+CXLOemF4HaIoXp7+UTi6Sqhm9fREHfDCrhMTfu8NyXk"
          + "5hqlE7o7P7gRxMvSxNfpfX9LBth9pIjd6ZTr5hsOUMkvjRo6iswYUe1XwJzRg7WT2mnamu6ZNNPCteZTqEzyuckJorFslDl2YPG7"
          + "egBg299l5gjWgtd6IqUdKlrrTIumCyMD5detzZ2LNg4Ag00B2Xa/79eqIBM0YNgexgdIc3DJI4PC+WBaz237rHKaCOGvzZJEA71P"
          + "THdWAMvT5Ylsn8uWx/OPPn5eEAcz24Gkk9hkTx3zNXa2y1HXQXKqq4ULBMV9l8a+KVvRGwLJbpZO2zaTgGAnQDPHPdeJedk/xRa+"
          + "h4W17LZnKDhhjqQOlr2Q3hDBYPTj3chYutZiK+44ME0wMTANBglghkgBZQMEAgEFAAQgNpsEYbDYHnlhJ91Sbbifml6oGKccVdoi"
          + "93GhaLDbUfoEFPk6vFtvqoyE8PcplUj/UPabDTC4AgInEA==";
    private static final char[] PASS = "changeit".toCharArray();

    private static final String ID = "1AbC_d-EfGh";
    private static final String NAME = "dc1.0123456789abcdef0123.00112233445566778899aabbccddeeff.seg.000001";
    private static final String TOKEN = "TOKEN-CANARY-0123456789";
    private static final String PAYLOAD = "PAYLOAD-CANARY sealed bytes";

    private static final String OK_TUNNEL = "HTTP/1.1 200 Connection established\r\n\r\n";

    /**
     * A proxy on the loopback. Each connection: reads the request head up to the blank line and records it, then sends
     * `answer`; after a 200 it speaks TLS as the server with the not-Google certificate and records whatever plain
     * bytes reach it through TLS (none may).
     */
    private static final class FakeProxy implements AutoCloseable {
        final ServerSocket server = new ServerSocket(0, 50, InetAddress.getLoopbackAddress());
        final List<String> heads = Collections.synchronizedList(new ArrayList<>());
        private final ByteArrayOutputStream inside = new ByteArrayOutputStream();
        final Thread thread;

        FakeProxy(String answer) throws IOException {
            server.setSoTimeout(30_000);
            thread = new Thread(() -> {
                while (!server.isClosed()) {
                    try (Socket s = server.accept()) {
                        s.setSoTimeout(10_000);
                        heads.add(head(s.getInputStream()));
                        OutputStream out = s.getOutputStream();
                        out.write(answer.getBytes(StandardCharsets.US_ASCII));
                        out.flush();
                        if (answer.startsWith("HTTP/1.1 200")) tls(s);
                    } catch (IOException | RuntimeException e) {
                        // a closed server, or a connection the client ended: the next one, if any
                    }
                }
            });
            thread.setDaemon(true);
            thread.start();
        }

        int port() { return server.getLocalPort(); }

        private void tls(Socket s) throws IOException {
            SSLSocket t = (SSLSocket) serverContext().getSocketFactory().createSocket(s, "localhost", s.getPort(), false);
            t.setUseClientMode(false);
            try {
                t.startHandshake();
                byte[] buf = new byte[4096];
                int n;
                InputStream in = t.getInputStream();
                while ((n = in.read(buf)) > 0) {
                    synchronized (inside) {
                        inside.write(buf, 0, n);
                    }
                }
            } catch (IOException refused) {
                // the client refused the certificate: the expected end
            }
        }

        byte[] inside() {
            synchronized (inside) {
                return inside.toByteArray();
            }
        }

        @Override
        public void close() throws Exception {
            server.close();
            thread.join(10_000);
        }
    }

    private static String head(InputStream in) throws IOException {
        ByteArrayOutputStream b = new ByteArrayOutputStream();
        int c;
        while ((c = in.read()) != -1) {
            b.write(c);
            byte[] got = b.toByteArray();
            int n = got.length;
            if (n >= 4 && got[n - 4] == '\r' && got[n - 3] == '\n' && got[n - 2] == '\r' && got[n - 1] == '\n') break;
            if (n > 64 * 1024) break;
        }
        return new String(b.toByteArray(), StandardCharsets.ISO_8859_1);
    }

    private static SSLContext serverContext() {
        try {
            KeyStore ks = KeyStore.getInstance("PKCS12");
            ks.load(new ByteArrayInputStream(Base64.getDecoder().decode(NOT_GOOGLE_P12)), PASS);
            KeyManagerFactory kmf = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm());
            kmf.init(ks, PASS);
            SSLContext ctx = SSLContext.getInstance("TLS");
            ctx.init(kmf.getKeyManagers(), null, new SecureRandom());
            return ctx;
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
    }

    /** The system's proxy setting as Java reads it: here, always the fake proxy. */
    private static ProxySelector through(int port) {
        return new ProxySelector() {
            @Override
            public List<Proxy> select(URI uri) {
                return Collections.singletonList(new Proxy(Proxy.Type.HTTP, new InetSocketAddress(InetAddress.getLoopbackAddress(), port)));
            }

            @Override
            public void connectFailed(URI uri, SocketAddress sa, IOException ioe) { }
        };
    }

    /** Hands out one token and records whether one was ever asked to be forgotten. */
    private static final class OneToken implements DriveCore.Tokens {
        final List<String> cleared = new ArrayList<>();
        @Override public String token() { return TOKEN; }
        @Override public void clear(String token) { cleared.add(token); }
    }

    private static DriveCore.Kind kindOf(DriveCore core) {
        try {
            core.create(ID, NAME, PAYLOAD.getBytes(StandardCharsets.UTF_8));
        } catch (DriveCore.Failed f) {
            return f.kind;
        }
        fail("expected a failure");
        return null;
    }

    private final ProxySelector systemDefault = ProxySelector.getDefault();

    @After
    public void putBackTheSystemProxy() {
        ProxySelector.setDefault(systemDefault);
    }

    /** The proxy saw a CONNECT to Google's host and port, and nothing of the request inside it. */
    private static void assertNothingOfTheRequest(String head) {
        assertTrue(head, head.startsWith("CONNECT www.googleapis.com:443 HTTP/1.1\r\n"));
        for (String secret : new String[] { "Authorization", TOKEN, "Bearer", PAYLOAD, "/upload", "/drive/v3", "uploadType", NAME, ID, "Cookie" }) {
            assertFalse("the proxy saw " + secret + ": " + head, head.contains(secret));
        }
    }

    @Test
    public void anInspectingProxyFailsThePinnedHandshakeBeforeAnyTokenOrBodyIsSent() throws Exception {
        try (FakeProxy proxy = new FakeProxy(OK_TUNNEL)) {
            OneToken tokens = new OneToken();
            DriveCore core = new DriveCore(new DriveHttp.Https(through(proxy.port())), tokens, ms -> { }, new SecureRandom());
            assertEquals(DriveCore.Kind.INSPECTED, kindOf(core));
            assertEquals("one try, never a loop", 1, proxy.heads.size());
            assertNothingOfTheRequest(proxy.heads.get(0));
            assertEquals("not one byte through the tunnel", 0, proxy.inside().length);
            assertTrue("Google never saw the token, so nothing is forgotten", tokens.cleared.isEmpty());
        }
    }

    @Test
    public void theSystemProxyIsReadAtEachRequest() throws Exception {
        try (FakeProxy proxy = new FakeProxy(OK_TUNNEL)) {
            ProxySelector.setDefault(through(proxy.port()));
            DriveCore core = new DriveCore(new DriveHttp.Https(), new OneToken(), ms -> { }, new SecureRandom());
            assertEquals(DriveCore.Kind.INSPECTED, kindOf(core));
            assertEquals(1, proxy.heads.size());
            assertNothingOfTheRequest(proxy.heads.get(0));
        }
    }

    @Test
    public void aProxyThatAsksForCredentialsGetsNoneAndSyncWaitsWithItsOwnKind() throws Exception {
        String ask = "HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=\"office\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
        try (FakeProxy proxy = new FakeProxy(ask)) {
            DriveCore core = new DriveCore(new DriveHttp.Https(through(proxy.port())), new OneToken(), ms -> { }, new SecureRandom());
            assertEquals(DriveCore.Kind.PROXY_PASSWORD, kindOf(core));
            assertFalse(proxy.heads.isEmpty());
            for (String head : proxy.heads) {
                assertNothingOfTheRequest(head);
                assertFalse("no credentials are ever offered: " + head, head.contains("Proxy-Authorization"));
            }
        }
    }

    @Test
    public void onlyAConnectTunnelOrADirectConnectionIsTaken() throws Exception {
        Proxy http = new Proxy(Proxy.Type.HTTP, InetSocketAddress.createUnresolved("proxy.example", 3128));
        Proxy socks = new Proxy(Proxy.Type.SOCKS, InetSocketAddress.createUnresolved("socks.example", 1080));
        assertSame(http, DriveHttp.Https.route(Arrays.asList(http)));
        assertSame(http, DriveHttp.Https.route(Arrays.asList(socks, http)));
        assertSame(Proxy.NO_PROXY, DriveHttp.Https.route(Arrays.asList(Proxy.NO_PROXY)));
        assertSame(Proxy.NO_PROXY, DriveHttp.Https.route(Arrays.asList(socks, Proxy.NO_PROXY, http)));
        assertSame(Proxy.NO_PROXY, DriveHttp.Https.route(Collections.emptyList()));
        assertSame(Proxy.NO_PROXY, DriveHttp.Https.route(null));
        assertThrows(IOException.class, () -> DriveHttp.Https.route(Arrays.asList(socks)));
    }

    @Test
    public void onlyAProxyAskingForAPasswordCountsAsOne() {
        // the desktop JDK's words, and Android's (its okhttp-based connection, when no authenticator answers)
        assertTrue(DriveHttp.Https.proxyWantsPassword(new IOException("Unable to tunnel through proxy. Proxy returns \"HTTP/1.1 407 Proxy Authentication Required\"")));
        assertTrue(DriveHttp.Https.proxyWantsPassword(new IOException("Failed to authenticate with proxy")));
        IOException wrapped = new IOException("connect");
        wrapped.initCause(new IOException("Failed to authenticate with proxy"));
        assertTrue("found in the causes", DriveHttp.Https.proxyWantsPassword(wrapped));
        // any other failure to tunnel, or a number that merely contains 407, is not one
        assertFalse(DriveHttp.Https.proxyWantsPassword(new IOException("Unable to tunnel through proxy. Proxy returns \"HTTP/1.1 502 Bad Gateway\"")));
        assertFalse(DriveHttp.Https.proxyWantsPassword(new IOException("Unexpected response code for CONNECT: 403")));
        assertFalse(DriveHttp.Https.proxyWantsPassword(new IOException("read 14072 bytes")));
        assertFalse(DriveHttp.Https.proxyWantsPassword(new IOException((String) null)));
        assertNull(new DriveHttp.ProxyWantsPassword().getCause());
    }

    @Test
    public void onlyACertificateRefusalCountsAsNotGoogle() {
        IOException pinned = new SSLHandshakeException("handshake");
        pinned.initCause(new CertificateException("Pin verification failed"));
        IOException untrusted = new SSLHandshakeException("handshake");
        untrusted.initCause(new CertificateException(new CertPathValidatorException("Trust anchor for certification path not found.")));
        IOException path = new SSLHandshakeException("handshake");
        path.initCause(new CertPathValidatorException("no path"));
        assertTrue(DriveHttp.Https.notGoogle(pinned));
        assertTrue(DriveHttp.Https.notGoogle(untrusted));
        assertTrue(DriveHttp.Https.notGoogle(path));
        assertTrue(DriveHttp.Https.notGoogle(new SSLPeerUnverifiedException("Hostname www.googleapis.com not verified")));
        // a connection cut during the handshake is a lost connection, not an inspecting network
        assertFalse(DriveHttp.Https.notGoogle(new SSLHandshakeException("Connection reset by peer")));
        assertFalse(DriveHttp.Https.notGoogle(new IOException("timeout")));
        assertNull(new DriveHttp.NotGoogle().getCause());
    }
}
