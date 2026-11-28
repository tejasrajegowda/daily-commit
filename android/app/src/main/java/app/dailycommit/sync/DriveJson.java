package app.dailycommit.sync;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * The little JSON DriveCore needs: Drive's answers read into maps, lists, strings, numbers (as their
 * text), booleans and NULL; strings written with their escapes. Plain Java, so the JVM tests run it
 * as it is (Android's own org.json is a stub there). Strict: anything that isn't JSON is refused.
 */
final class DriveJson {

    /** JSON's null, so a missing field and a null one are told apart. */
    static final Object NULL = new Object();
    private static final int MAX_DEPTH = 32;

    private final String s;
    private int at;

    private DriveJson(String s) { this.s = s; }

    /** The value the whole text holds; IllegalArgumentException when it isn't exactly one JSON value. */
    static Object parse(String text) {
        DriveJson p = new DriveJson(text);
        p.space();
        Object v = p.value(0);
        p.space();
        if (p.at != text.length()) throw new IllegalArgumentException("json");
        return v;
    }

    /** A JSON string literal holding `v`. */
    static String quote(String v) {
        StringBuilder b = new StringBuilder(v.length() + 2).append('"');
        for (int i = 0; i < v.length(); i++) {
            char c = v.charAt(i);
            switch (c) {
                case '"': b.append("\\\""); break;
                case '\\': b.append("\\\\"); break;
                case '\n': b.append("\\n"); break;
                case '\r': b.append("\\r"); break;
                case '\t': b.append("\\t"); break;
                default:
                    if (c < 0x20) b.append(String.format("\\u%04x", (int) c));
                    else b.append(c);
            }
        }
        return b.append('"').toString();
    }

    private Object value(int depth) {
        if (depth > MAX_DEPTH || at >= s.length()) throw new IllegalArgumentException("json");
        char c = s.charAt(at);
        if (c == '{') return object(depth);
        if (c == '[') return array(depth);
        if (c == '"') return string();
        if (word("true")) return Boolean.TRUE;
        if (word("false")) return Boolean.FALSE;
        if (word("null")) return NULL;
        return number();
    }

    private Map<String, Object> object(int depth) {
        Map<String, Object> out = new LinkedHashMap<>();
        at++;
        space();
        if (peek('}')) return out;
        while (true) {
            space();
            if (at >= s.length() || s.charAt(at) != '"') throw new IllegalArgumentException("json");
            String key = string();
            space();
            expect(':');
            space();
            if (out.put(key, value(depth + 1)) != null) throw new IllegalArgumentException("json");
            space();
            if (peek('}')) return out;
            expect(',');
        }
    }

    private List<Object> array(int depth) {
        List<Object> out = new ArrayList<>();
        at++;
        space();
        if (peek(']')) return out;
        while (true) {
            space();
            out.add(value(depth + 1));
            space();
            if (peek(']')) return out;
            expect(',');
        }
    }

    private String string() {
        StringBuilder b = new StringBuilder();
        at++;
        while (true) {
            if (at >= s.length()) throw new IllegalArgumentException("json");
            char c = s.charAt(at++);
            if (c == '"') return b.toString();
            if (c < 0x20) throw new IllegalArgumentException("json");
            if (c != '\\') {
                b.append(c);
                continue;
            }
            if (at >= s.length()) throw new IllegalArgumentException("json");
            char e = s.charAt(at++);
            switch (e) {
                case '"': b.append('"'); break;
                case '\\': b.append('\\'); break;
                case '/': b.append('/'); break;
                case 'b': b.append('\b'); break;
                case 'f': b.append('\f'); break;
                case 'n': b.append('\n'); break;
                case 'r': b.append('\r'); break;
                case 't': b.append('\t'); break;
                case 'u':
                    if (at + 4 > s.length()) throw new IllegalArgumentException("json");
                    int code = 0;
                    for (int i = 0; i < 4; i++) {
                        int d = Character.digit(s.charAt(at++), 16);
                        if (d < 0) throw new IllegalArgumentException("json");
                        code = code * 16 + d;
                    }
                    b.append((char) code);
                    break;
                default: throw new IllegalArgumentException("json");
            }
        }
    }

    /** A number, kept as its text (Drive's sizes come as strings anyway). */
    private String number() {
        int start = at;
        if (peekChar('-')) at++;
        int digits = digits();
        if (digits == 0 || (digits > 1 && s.charAt(at - digits) == '0')) throw new IllegalArgumentException("json");
        if (peekChar('.')) {
            at++;
            if (digits() == 0) throw new IllegalArgumentException("json");
        }
        if (peekChar('e') || peekChar('E')) {
            at++;
            if (peekChar('+') || peekChar('-')) at++;
            if (digits() == 0) throw new IllegalArgumentException("json");
        }
        return s.substring(start, at);
    }

    private int digits() {
        int n = 0;
        while (at < s.length() && s.charAt(at) >= '0' && s.charAt(at) <= '9') {
            at++;
            n++;
        }
        return n;
    }

    private boolean word(String w) {
        if (!s.startsWith(w, at)) return false;
        at += w.length();
        return true;
    }

    private boolean peek(char c) {
        if (at < s.length() && s.charAt(at) == c) {
            at++;
            return true;
        }
        return false;
    }

    private boolean peekChar(char c) { return at < s.length() && s.charAt(at) == c; }

    private void expect(char c) {
        if (!peek(c)) throw new IllegalArgumentException("json");
    }

    private void space() {
        while (at < s.length() && (s.charAt(at) == ' ' || s.charAt(at) == '\t' || s.charAt(at) == '\n' || s.charAt(at) == '\r')) at++;
    }
}
