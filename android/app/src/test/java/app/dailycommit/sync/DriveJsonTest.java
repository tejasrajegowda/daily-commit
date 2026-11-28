package app.dailycommit.sync;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertSame;
import static org.junit.Assert.assertThrows;

import java.util.Arrays;
import java.util.List;
import java.util.Map;
import org.junit.Test;

public class DriveJsonTest {

    @Test
    public void readsWhatDriveAnswers() {
        Object v = DriveJson.parse(" {\"a\":\"x\\\"\\\\\\/\\n\\u00e9\",\"b\":[1,-2.5e3,true,false,null],\"c\":{}} ");
        Map<?, ?> m = (Map<?, ?>) v;
        assertEquals("x\"\\/\n\u00e9", m.get("a"));
        List<?> b = (List<?>) m.get("b");
        assertEquals(Arrays.asList("1", "-2.5e3", Boolean.TRUE, Boolean.FALSE), b.subList(0, 4));
        assertSame(DriveJson.NULL, b.get(4));
        assertEquals(0, ((Map<?, ?>) m.get("c")).size());
    }

    @Test
    public void refusesWhatIsNotJson() {
        for (String bad : new String[] { "", "{", "{\"a\":1,}", "[1 2]", "{\"a\":1}x", "\"\u0001\"", "01", "{\"a\":1,\"a\":2}", "tru", "\"\\x\"", "[" + "[".repeat(40) + "]".repeat(41) }) {
            assertThrows(bad, IllegalArgumentException.class, () -> DriveJson.parse(bad));
        }
    }

    @Test
    public void quotesEveryCharacterThatNeedsIt() {
        assertEquals("\"a\\\"b\\\\c\\nd\\u0001\"", DriveJson.quote("a\"b\\c\nd\u0001"));
    }
}
