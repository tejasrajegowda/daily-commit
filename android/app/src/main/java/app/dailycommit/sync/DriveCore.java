package app.dailycommit.sync;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Random;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * The Drive calls the app makes, as plain Java: every request built from the one route table below,
 * sent through a DriveHttp to the one fixed host, and every answer read into a result or an error kind.
 * It holds the access token between calls and asks for a fresh one once after a 401. One thread at a
 * time (DriveSync's worker). It never sees a key: only sealed bytes and file names pass through it.
 */
public final class DriveCore {

    /** The only host the app ever contacts. Every URL is "https://" + HOST + a path from ROUTES. */
    public static final String HOST = "www.googleapis.com";
    /** The one scope asked for: the app's own hidden folder in the user's Drive (ruling T0-1). */
    public static final String APPDATA_SCOPE = "https://www.googleapis.com/auth/drive.appdata";
    public static final String APPDATA = "appDataFolder";
    public static final String LIST_FIELDS = "nextPageToken,files(id,name,size)";
    static final String OVERRIDE = "X-HTTP-Method-Override";

    /** A first try, then two more, each after a backoff: a server error, too many requests, a rate limit. */
    static final int TRIES = 3;
    static final int MAX_PAGES = 1000;
    static final int MAX_IDS = 1000;
    private static final Pattern ID = Pattern.compile("[A-Za-z0-9_-]{1,200}");
    private static final Pattern NAME = Pattern.compile("[A-Za-z0-9._-]{1,255}");
    private static final Set<String> SCOPES = Collections.singleton(APPDATA_SCOPE);
    /** The methods that go on the wire (HttpsURLConnection has no PATCH; an update is a POST with the override). */
    private static final Set<String> WIRE = new HashSet<>(Arrays.asList("GET", "POST", "DELETE"));
    private static final Set<String> RATE_LIMITS = new HashSet<>(Arrays.asList("rateLimitExceeded", "userRateLimitExceeded"));

    /** Query values: a fixed value must be exactly that; ANY is any value, required; OPTIONAL any value, may be left out. */
    static final String ANY = "\u0000any";
    static final String OPTIONAL = "\u0000optional";

    /**
     * Every request the app can make, one row each: method (the effective one: an update is a POST
     * carrying the PATCH override), exact path ("{id}" one file id segment) and the query keys it takes.
     * Nothing outside this table is sent. 0.3.0 adds its rows here.
     */
    public static final List<Route> ROUTES = Collections.unmodifiableList(Arrays.asList(
        new Route("GET", "/drive/v3/files", "spaces", APPDATA, "pageSize", "1000", "fields", LIST_FIELDS, "pageToken", OPTIONAL),
        new Route("GET", "/drive/v3/files/generateIds", "count", ANY, "space", APPDATA, "type", "files"),
        new Route("POST", "/upload/drive/v3/files", "uploadType", "multipart", "fields", "id"),
        new Route("PATCH", "/upload/drive/v3/files/{id}", "uploadType", "media", "fields", "id"),
        new Route("GET", "/drive/v3/files/{id}", "alt", "media"),
        new Route("DELETE", "/drive/v3/files/{id}")));

    /**
     * What the page is told when a call fails. INSPECTED: the network showed a certificate that isn't Google's (it
     * inspects secure traffic, D-52 REVISED); nothing of the request was sent, and it is not tried again.
     * PROXY_PASSWORD: the network's proxy asked for a password, which is never given (Ruling 5 Dec 2026); likewise
     * nothing was sent and it is not tried again. The page's name is the enum's in lower case, with a hyphen.
     */
    public enum Kind {
        OFFLINE, AUTH, QUOTA, EXISTS, MISSING, SERVER, REFUSED, INSPECTED, PROXY_PASSWORD;

        public String id() { return name().toLowerCase(Locale.ROOT).replace('_', '-'); }
    }

    public static final class Failed extends Exception {
        public final Kind kind;

        public Failed(Kind kind) {
            super(kind.id(), null, false, false);
            this.kind = kind;
        }
    }

    /** Play services' tokens, asked without a screen. */
    public interface Tokens {
        /** A token for the grant, asked silently; Failed(AUTH) when only the user can give one, (OFFLINE) with no network. */
        String token() throws Failed;
        /** Tells Play services to forget a token Google refused, so the next ask gets a fresh one. */
        void clear(String token);
    }

    public interface Pause {
        void sleep(long ms) throws InterruptedException;
    }

    public static final class FileInfo {
        public final String id;
        public final String name;
        public final long size;

        FileInfo(String id, String name, long size) {
            this.id = id;
            this.name = name;
            this.size = size;
        }
    }

    /** The scopes and account asked of Play services. Earlier grants never ride along (0.3.0 ask A8). */
    public static final class Grant {
        public final List<String> scopes;
        public final String account;
        public final boolean optOutIncludingGrantedScopes = true;

        private Grant(List<String> scopes, String account) {
            this.scopes = scopes;
            this.account = account;
        }

        /** Only known scopes, each once; the account a plain address or none (the first sign-in, when Google asks). */
        public static Grant of(List<String> scopes, String account) throws Failed {
            if (scopes == null || scopes.isEmpty() || new HashSet<>(scopes).size() != scopes.size() || !SCOPES.containsAll(scopes)) {
                throw new Failed(Kind.REFUSED);
            }
            if (account != null && !goodAccount(account)) throw new Failed(Kind.REFUSED);
            return new Grant(Collections.unmodifiableList(new ArrayList<>(scopes)), account);
        }

        private static boolean goodAccount(String a) {
            if (a.length() < 3 || a.length() > 254) return false;
            int at = a.indexOf('@');
            if (at <= 0 || at != a.lastIndexOf('@') || at == a.length() - 1) return false;
            for (int i = 0; i < a.length(); i++) if (a.charAt(i) <= ' ' || a.charAt(i) == 0x7f) return false;
            return true;
        }
    }

    public static final class Route {
        final String method;
        final String[] segments;
        final Map<String, String> query = new LinkedHashMap<>();

        Route(String method, String path, String... query) {
            this.method = method;
            this.segments = path.substring(1).split("/", -1);
            for (int i = 0; i < query.length; i += 2) this.query.put(query[i], query[i + 1]);
        }

        boolean matches(String effective, String[] parts, List<String[]> q) {
            if (!method.equals(effective) || parts.length != segments.length) return false;
            for (int i = 0; i < parts.length; i++) {
                if (segments[i].equals("{id}") ? !ID.matcher(parts[i]).matches() : !segments[i].equals(parts[i])) return false;
            }
            Set<String> seen = new HashSet<>();
            for (String[] kv : q) {
                String want = query.get(kv[0]);
                if (want == null || !seen.add(kv[0])) return false;
                if (want != ANY && want != OPTIONAL && !want.equals(kv[1])) return false;
            }
            for (Map.Entry<String, String> e : query.entrySet()) {
                if (e.getValue() != OPTIONAL && !seen.contains(e.getKey())) return false;
            }
            return true;
        }
    }

    /** One request: the wire method, a path, the query in order, headers, and a body or none. */
    public static final class Request {
        private final String method;
        private final String path;
        private final List<String[]> query;
        private final Map<String, String> headers;
        private final byte[] body;

        public Request(String method, String path, List<String[]> query, Map<String, String> headers, byte[] body) {
            this.method = method;
            this.path = path;
            List<String[]> q = new ArrayList<>();
            for (String[] kv : query) q.add(new String[] { kv[0], kv[1] });
            this.query = Collections.unmodifiableList(q);
            this.headers = Collections.unmodifiableMap(new LinkedHashMap<>(headers));
            this.body = body;
        }

        public String method() { return method; }
        public String path() { return path; }
        public List<String[]> query() { return query; }
        public Map<String, String> headers() { return headers; }
        public byte[] body() { return body; }

        /** The method Drive acts on: an update goes out as a POST with the PATCH override (HttpsURLConnection has no PATCH). */
        public String effectiveMethod() {
            String o = headers.get(OVERRIDE);
            return method.equals("POST") && o != null ? o : method;
        }

        public String url() {
            StringBuilder b = new StringBuilder("https://").append(HOST).append(path);
            for (int i = 0; i < query.size(); i++) b.append(i == 0 ? '?' : '&').append(query.get(i)[0]).append('=').append(encode(query.get(i)[1]));
            return b.toString();
        }

        Request withToken(String token) {
            Map<String, String> h = new LinkedHashMap<>(headers);
            h.put("Authorization", "Bearer " + token);
            return new Request(method, path, query, h, body);
        }
    }

    public static final class Response {
        public final int code;
        public final byte[] body;

        public Response(int code, byte[] body) {
            this.code = code;
            this.body = body == null ? new byte[0] : body;
        }
    }

    private final DriveHttp http;
    private final Tokens tokens;
    private final Pause pause;
    private final Random random;
    private String token;

    public DriveCore(DriveHttp http, Tokens tokens, Pause pause, Random random) {
        this.http = http;
        this.tokens = tokens;
        this.pause = pause;
        this.random = random;
    }

    /** Takes a token just given by Play services (after the user's yes), so the next call needn't ask again. */
    public void useToken(String fresh) { token = fresh; }

    /** Drops the held token and tells Play services to forget it. Google's grant itself stays (ruling T0-6: never revoke). */
    public void forget() {
        String held = token;
        token = null;
        if (held != null) tokens.clear(held);
    }

    /**
     * The row of ROUTES this request is, or null. Matched on the path exactly as built, which must already
     * be normal: no empty, "." or ".." segment, no escape; and on the query keys, each once.
     */
    public static Route route(Request r) {
        String p = r.path();
        if (p == null || !p.startsWith("/") || p.indexOf('%') >= 0 || p.indexOf('?') >= 0 || p.indexOf('#') >= 0) return null;
        String[] parts = p.substring(1).split("/", -1);
        for (String part : parts) if (part.isEmpty() || part.equals(".") || part.equals("..")) return null;
        if (!WIRE.contains(r.method())) return null;
        String override = r.headers().get(OVERRIDE);
        if (r.headers().containsKey(OVERRIDE) && !(r.method().equals("POST") && "PATCH".equals(override))) return null;
        String effective = r.effectiveMethod();
        for (Route route : ROUTES) if (route.matches(effective, parts, r.query())) return route;
        return null;
    }

    // ---- the calls ----

    /** Every file in the app's folder, following nextPageToken to the end (R2-20). */
    public List<FileInfo> list() throws Failed {
        List<FileInfo> out = new ArrayList<>();
        Set<String> pages = new HashSet<>();
        String page = null;
        for (int n = 0; n < MAX_PAGES; n++) {
            List<String[]> q = query("spaces", APPDATA, "pageSize", "1000", "fields", LIST_FIELDS);
            if (page != null) q.add(new String[] { "pageToken", page });
            Response r = send(new Request("GET", "/drive/v3/files", q, new LinkedHashMap<>(), null));
            if (!ok(r)) throw failure(r);
            Map<String, Object> answer = object(r);
            for (Object f : list(answer.get("files"))) {
                Map<String, Object> file = asObject(f);
                String id = text(file.get("id"));
                String name = text(file.get("name"));
                long size = size(file.get("size"));
                if (!ID.matcher(id).matches()) throw new Failed(Kind.REFUSED);
                out.add(new FileInfo(id, name, size));
            }
            Object next = answer.get("nextPageToken");
            if (next == null || next == DriveJson.NULL || "".equals(next)) return out;
            page = text(next);
            if (!pages.add(page)) throw new Failed(Kind.REFUSED);
        }
        throw new Failed(Kind.REFUSED);
    }

    /** `count` new file ids in the app's space, for creates that can be retried safely. */
    public List<String> generateIds(int count) throws Failed {
        if (count < 1 || count > MAX_IDS) throw new Failed(Kind.REFUSED);
        Response r = send(new Request("GET", "/drive/v3/files/generateIds",
            query("count", String.valueOf(count), "space", APPDATA, "type", "files"), new LinkedHashMap<>(), null));
        if (!ok(r)) throw failure(r);
        List<String> ids = new ArrayList<>();
        for (Object id : list(object(r).get("ids"))) {
            String s = text(id);
            if (!ID.matcher(s).matches()) throw new Failed(Kind.REFUSED);
            ids.add(s);
        }
        if (ids.size() != count) throw new Failed(Kind.REFUSED);
        return ids;
    }

    /** A new file under the given id, in the app's folder. False when the id is already taken (409: a create retried after a lost answer). */
    public boolean create(String id, String name, byte[] bytes) throws Failed {
        checkId(id);
        if (name == null || !NAME.matcher(name).matches() || bytes == null) throw new Failed(Kind.REFUSED);
        String boundary = boundary(bytes);
        String meta = "{\"id\":" + DriveJson.quote(id) + ",\"name\":" + DriveJson.quote(name) + ",\"parents\":[" + DriveJson.quote(APPDATA) + "]}";
        ByteArrayOutputStream body = new ByteArrayOutputStream();
        try {
            body.write(("--" + boundary + "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n" + meta
                + "\r\n--" + boundary + "\r\nContent-Type: application/octet-stream\r\n\r\n").getBytes(StandardCharsets.UTF_8));
            body.write(bytes);
            body.write(("\r\n--" + boundary + "--").getBytes(StandardCharsets.UTF_8));
        } catch (IOException e) {
            throw new Failed(Kind.REFUSED);
        }
        Map<String, String> headers = new LinkedHashMap<>();
        headers.put("Content-Type", "multipart/related; boundary=" + boundary);
        Response r = send(new Request("POST", "/upload/drive/v3/files", query("uploadType", "multipart", "fields", "id"), headers, body.toByteArray()));
        if (r.code == 409) return false;
        if (!ok(r)) throw failure(r);
        if (!id.equals(text(object(r).get("id")))) throw new Failed(Kind.REFUSED);
        return true;
    }

    /** Replaces a file's bytes (POST with the PATCH override, uploadType=media; proven in Task 0.2). */
    public void update(String id, byte[] bytes) throws Failed {
        checkId(id);
        if (bytes == null) throw new Failed(Kind.REFUSED);
        Map<String, String> headers = new LinkedHashMap<>();
        headers.put(OVERRIDE, "PATCH");
        headers.put("Content-Type", "application/octet-stream");
        Response r = send(new Request("POST", "/upload/drive/v3/files/" + id, query("uploadType", "media", "fields", "id"), headers, bytes));
        if (!ok(r)) throw failure(r);
    }

    public byte[] read(String id) throws Failed {
        checkId(id);
        Response r = send(new Request("GET", "/drive/v3/files/" + id, query("alt", "media"), new LinkedHashMap<>(), null));
        if (!ok(r)) throw failure(r);
        return r.body;
    }

    /** Deletes for good (files.delete: app-folder files never go to the bin). Already gone counts as done: a retried delete answers 404. */
    public void remove(String id) throws Failed {
        checkId(id);
        Response r = send(new Request("DELETE", "/drive/v3/files/" + id, new ArrayList<>(), new LinkedHashMap<>(), null));
        if (r.code == 404 || ok(r)) return;
        throw failure(r);
    }

    // ---- one request, with the token, the 401 rule and the retries ----

    /**
     * Sends a request of the route table with the held token. A 401: the token is forgotten, a fresh one
     * asked silently, and the request sent once more; a second 401 is AUTH. A server error, 429 or a
     * rate-limit 403: up to TRIES sends with a growing pause between; then SERVER. No connection: OFFLINE. A
     * certificate that isn't Google's: INSPECTED, and a proxy wanting a password: PROXY_PASSWORD, each at once (the
     * network won't change between tries).
     */
    Response send(Request request) throws Failed {
        if (route(request) == null) throw new Failed(Kind.REFUSED);
        boolean fresh = false;
        for (int tried = 0; ; ) {
            if (token == null) token = tokens.token();
            Response r;
            try {
                r = http.send(request.withToken(token));
            } catch (DriveHttp.NotGoogle e) {
                throw new Failed(Kind.INSPECTED);
            } catch (DriveHttp.ProxyWantsPassword e) {
                throw new Failed(Kind.PROXY_PASSWORD);
            } catch (IOException e) {
                throw new Failed(Kind.OFFLINE);
            } catch (RuntimeException e) {
                throw new Failed(Kind.REFUSED);
            }
            if (r.code == 401) {
                String dead = token;
                token = null;
                tokens.clear(dead);
                if (fresh) throw new Failed(Kind.AUTH);
                fresh = true;
                continue;
            }
            if (!retried(r)) return r;
            if (++tried >= TRIES) throw new Failed(Kind.SERVER);
            try {
                pause.sleep((1000L << (tried - 1)) + random.nextInt(1000));
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                throw new Failed(Kind.OFFLINE);
            }
        }
    }

    private static boolean retried(Response r) {
        if (r.code >= 500 && r.code <= 599) return true;
        if (r.code == 429) return true;
        if (r.code != 403) return false;
        for (String reason : reasons(r)) if (RATE_LIMITS.contains(reason)) return true;
        return false;
    }

    private static boolean ok(Response r) { return r.code >= 200 && r.code <= 299; }

    /** A final answer that isn't a success: a full Drive, a missing file, or refused (a redirect, a 409 outside create, anything else). */
    private static Failed failure(Response r) {
        if (r.code == 403 && reasons(r).contains("storageQuotaExceeded")) return new Failed(Kind.QUOTA);
        if (r.code == 404) return new Failed(Kind.MISSING);
        return new Failed(Kind.REFUSED);
    }

    /** The reasons in a Google error answer (error.errors[].reason and error.details[].reason); none when it isn't one. */
    static Set<String> reasons(Response r) {
        Set<String> out = new HashSet<>();
        try {
            Object error = asObject(DriveJson.parse(new String(r.body, StandardCharsets.UTF_8))).get("error");
            if (!(error instanceof Map)) return out;
            for (String key : new String[] { "errors", "details" }) {
                Object items = ((Map<?, ?>) error).get(key);
                if (!(items instanceof List)) continue;
                for (Object item : (List<?>) items) {
                    if (item instanceof Map && ((Map<?, ?>) item).get("reason") instanceof String reason) out.add(reason);
                }
            }
        } catch (RuntimeException | Failed e) {
            return out;
        }
        return out;
    }

    // ---- small helpers ----

    private String boundary(byte[] bytes) {
        while (true) {
            StringBuilder b = new StringBuilder("dc");
            for (int i = 0; i < 32; i++) b.append(Character.forDigit(random.nextInt(16), 16));
            String boundary = b.toString();
            if (!contains(bytes, boundary.getBytes(StandardCharsets.US_ASCII))) return boundary;
        }
    }

    private static boolean contains(byte[] hay, byte[] needle) {
        outer:
        for (int i = 0; i + needle.length <= hay.length; i++) {
            for (int j = 0; j < needle.length; j++) if (hay[i + j] != needle[j]) continue outer;
            return true;
        }
        return false;
    }

    private static void checkId(String id) throws Failed {
        if (id == null || !ID.matcher(id).matches()) throw new Failed(Kind.REFUSED);
    }

    private static List<String[]> query(String... kv) {
        List<String[]> q = new ArrayList<>();
        for (int i = 0; i < kv.length; i += 2) q.add(new String[] { kv[i], kv[i + 1] });
        return q;
    }

    /** Percent-encoding of a query value: unreserved characters as they are, every other byte of its UTF-8 as %XX. */
    static String encode(String v) {
        StringBuilder b = new StringBuilder();
        for (byte x : v.getBytes(StandardCharsets.UTF_8)) {
            int c = x & 0xff;
            if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-' || c == '.' || c == '_' || c == '~') {
                b.append((char) c);
            } else {
                b.append('%').append(Character.toUpperCase(Character.forDigit(c >> 4, 16))).append(Character.toUpperCase(Character.forDigit(c & 15, 16)));
            }
        }
        return b.toString();
    }

    private static Map<String, Object> object(Response r) throws Failed {
        try {
            return asObject(DriveJson.parse(new String(r.body, StandardCharsets.UTF_8)));
        } catch (IllegalArgumentException e) {
            throw new Failed(Kind.REFUSED);
        }
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> asObject(Object v) throws Failed {
        if (!(v instanceof Map)) throw new Failed(Kind.REFUSED);
        return (Map<String, Object>) v;
    }

    private static List<?> list(Object v) throws Failed {
        if (!(v instanceof List)) throw new Failed(Kind.REFUSED);
        return (List<?>) v;
    }

    private static String text(Object v) throws Failed {
        if (!(v instanceof String)) throw new Failed(Kind.REFUSED);
        return (String) v;
    }

    /** Drive gives sizes as decimal strings. */
    private static long size(Object v) throws Failed {
        String s = text(v);
        if (!s.matches("[0-9]{1,18}")) throw new Failed(Kind.REFUSED);
        return Long.parseLong(s);
    }
}
