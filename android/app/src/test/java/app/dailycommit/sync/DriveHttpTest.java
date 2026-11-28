package app.dailycommit.sync;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import java.io.ByteArrayInputStream;
import java.net.CookieHandler;
import java.net.CookieManager;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.junit.After;
import org.junit.Test;

/** The network class's own checks. Each runs before a connection is opened, so no test here touches the network. */
public class DriveHttpTest {

    private static DriveCore.Request read(Map<String, String> headers) {
        List<String[]> q = new ArrayList<>();
        q.add(new String[] { "alt", "media" });
        return new DriveCore.Request("GET", "/drive/v3/files/abc", q, headers, null);
    }

    @After
    public void clearHandler() {
        CookieHandler.setDefault(null);
    }

    @Test
    public void aProcessCookieHandlerStopsEveryRequest() {
        CookieHandler.setDefault(new CookieManager());
        assertThrows(IllegalStateException.class, () -> new DriveHttp.Https().send(read(new LinkedHashMap<>())));
    }

    @Test
    public void aCookieHeaderIsNeverSent() {
        for (String name : new String[] { "Cookie", "cookie", "COOKIE", "Cookie2" }) {
            Map<String, String> h = new LinkedHashMap<>();
            h.put(name, "a=b");
            assertThrows(name, IllegalArgumentException.class, () -> new DriveHttp.Https().send(read(h)));
        }
    }

    @Test
    public void aRequestOutsideTheRouteTableIsNeverSent() {
        DriveCore.Request odd = new DriveCore.Request("GET", "/oauth2/v3/tokeninfo", Collections.emptyList(), new LinkedHashMap<>(), null);
        assertThrows(IllegalArgumentException.class, () -> new DriveHttp.Https().send(odd));
    }

    @Test
    public void anAnswerIsReadWholeUpToTheCap() throws Exception {
        byte[] small = new byte[40000];
        small[39999] = 7;
        assertArrayEquals(small, DriveHttp.Https.readAll(new ByteArrayInputStream(small)));
        assertThrows(IllegalStateException.class, () -> DriveHttp.Https.readAll(new ByteArrayInputStream(new byte[DriveHttp.Https.MAX_BODY + 1])));
        assertEquals(20_000, DriveHttp.Https.TIMEOUT_MS);
        assertTrue(DriveHttp.Https.MAX_BODY >= 2 * 1024 * 1024);
    }
}
