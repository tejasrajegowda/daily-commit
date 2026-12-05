package app.dailycommit.sync;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertTrue;

import java.util.Arrays;
import java.util.Collections;
import org.junit.Test;

/** D-52a: a network is told about once, so its key stays the same each time the phone joins it, and differs between networks. */
public class NetworkKeyTest {

    private static String office() {
        return NetworkKey.of("wifi", "proxy.example:3128", Arrays.asList("10.0.0.53", "10.0.0.54"), "corp.example", null);
    }

    @Test
    public void theSameNetworkHasTheSameKeyEachTime() {
        assertEquals(office(), office());
        // the order the phone lists its DNS servers in doesn't matter
        assertEquals(office(), NetworkKey.of("wifi", "proxy.example:3128", Arrays.asList("10.0.0.54", "10.0.0.53"), "corp.example", null));
    }

    @Test
    public void anotherNetworkHasAnotherKey() {
        assertNotEquals(office(), NetworkKey.of("wifi", null, Arrays.asList("10.0.0.53", "10.0.0.54"), "corp.example", null));
        assertNotEquals(office(), NetworkKey.of("wifi", "proxy.example:8080", Arrays.asList("10.0.0.53", "10.0.0.54"), "corp.example", null));
        assertNotEquals(office(), NetworkKey.of("cellular", "proxy.example:3128", Arrays.asList("10.0.0.53", "10.0.0.54"), "corp.example", null));
        assertNotEquals(office(), NetworkKey.of("wifi", "proxy.example:3128", Arrays.asList("192.168.1.1"), "corp.example", null));
        assertNotEquals(office(), NetworkKey.of("wifi", "proxy.example:3128", Arrays.asList("10.0.0.53", "10.0.0.54"), null, null));
        assertNotEquals(office(), NetworkKey.of("wifi", "proxy.example:3128", Arrays.asList("10.0.0.53", "10.0.0.54"), "corp.example", "dns.example"));
        // fields can't run into each other
        assertNotEquals(NetworkKey.of("wifi", "a", Collections.emptyList(), "b", null), NetworkKey.of("wifi", "a\nb", Collections.emptyList(), null, null));
    }

    @Test
    public void theKeyIsADigestThatNamesNothing() {
        String key = office();
        assertTrue(key, key.matches("[0-9a-f]{32}"));
        assertTrue(!key.contains("proxy") && !key.contains("10.0.0"));
        assertTrue(NetworkKey.of(null, null, null, null, null).matches("[0-9a-f]{32}"));
    }
}
