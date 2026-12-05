package app.dailycommit.sync;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.Deque;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Random;
import org.junit.Test;

public class DriveCoreTest {

    private static final String ID = "1AbC_d-EfGh";
    private static final String NAME = "dc1.0123456789abcdef0123.00112233445566778899aabbccddeeff.seg.000001";
    private static final byte[] BYTES = "CANARY-TEST sealed bytes".getBytes(StandardCharsets.UTF_8);

    /** A Drive that answers from a queue and records every request it was sent. */
    private static final class FakeHttp implements DriveHttp {
        final List<DriveCore.Request> sent = new ArrayList<>();
        final Deque<Object> answers = new ArrayDeque<>();

        FakeHttp answer(int code, String body) {
            answers.add(new DriveCore.Response(code, body.getBytes(StandardCharsets.UTF_8)));
            return this;
        }

        FakeHttp answer(int code, byte[] body) {
            answers.add(new DriveCore.Response(code, body));
            return this;
        }

        FakeHttp fail(Exception e) {
            answers.add(e);
            return this;
        }

        @Override
        public DriveCore.Response send(DriveCore.Request request) throws IOException {
            sent.add(request);
            Object next = answers.poll();
            if (next == null) throw new AssertionError("no answer queued for " + request.url());
            if (next instanceof IOException io) throw io;
            if (next instanceof RuntimeException re) throw re;
            return (DriveCore.Response) next;
        }
    }

    /** Hands out t1, t2, ... silently; records the tokens it was told to forget. */
    private static final class FakeTokens implements DriveCore.Tokens {
        final List<String> cleared = new ArrayList<>();
        int given = 0;
        int failAt = -1;                                  // the given count at which token() needs the user

        @Override
        public String token() throws DriveCore.Failed {
            if (given == failAt) throw new DriveCore.Failed(DriveCore.Kind.AUTH);
            given++;
            return "t" + given;
        }

        @Override
        public void clear(String token) { cleared.add(token); }
    }

    private static final class FakePause implements DriveCore.Pause {
        final List<Long> slept = new ArrayList<>();
        @Override public void sleep(long ms) { slept.add(ms); }
    }

    private final FakeHttp http = new FakeHttp();
    private final FakeTokens tokens = new FakeTokens();
    private final FakePause pause = new FakePause();
    private final DriveCore drive = new DriveCore(http, tokens, pause, new Random(7));

    private static String error(int code, String reason) {
        return "{\"error\":{\"code\":" + code + ",\"message\":\"x\",\"errors\":[{\"domain\":\"global\",\"reason\":\"" + reason + "\",\"message\":\"x\"}]}}";
    }

    private static DriveCore.Kind kindOf(ThrowingRunnable body) {
        try {
            body.run();
        } catch (DriveCore.Failed f) {
            return f.kind;
        }
        fail("expected a failure");
        return null;
    }

    private interface ThrowingRunnable { void run() throws DriveCore.Failed; }

    private static String query(DriveCore.Request r, String key) {
        for (String[] kv : r.query()) if (kv[0].equals(key)) return kv[1];
        return null;
    }

    private String sentBody(int i) { return new String(http.sent.get(i).body(), StandardCharsets.UTF_8); }

    // ---- every request: the fixed host, https, no cookie ----

    @Test
    public void everyRequestGoesToTheFixedHostOverHttpsWithTheTokenAndNoCookie() throws Exception {
        http.answer(200, "{\"files\":[]}")
            .answer(200, "{\"kind\":\"drive#generatedIds\",\"space\":\"appDataFolder\",\"ids\":[\"" + ID + "\"]}")
            .answer(200, "{\"id\":\"" + ID + "\"}")
            .answer(200, "{\"id\":\"" + ID + "\"}")
            .answer(200, BYTES)
            .answer(204, "");
        drive.list();
        drive.generateIds(1);
        drive.create(ID, NAME, BYTES);
        drive.update(ID, BYTES);
        drive.read(ID);
        drive.remove(ID);
        assertEquals(6, http.sent.size());
        for (DriveCore.Request r : http.sent) {
            assertTrue(r.url(), r.url().startsWith("https://www.googleapis.com/"));
            String rest = r.url().substring("https://www.googleapis.com".length());
            assertTrue(r.url(), rest.startsWith("/drive/v3/") || rest.startsWith("/upload/drive/v3/"));
            assertEquals("Bearer t1", r.headers().get("Authorization"));
            for (String header : r.headers().keySet()) assertFalse(header, header.equalsIgnoreCase("Cookie"));
            assertNotNull(DriveCore.route(r));
        }
        assertEquals("www.googleapis.com", DriveCore.HOST);
    }

    @Test
    public void aRequestOutsideTheRouteTableIsNeverSent() {
        DriveCore.Request odd = new DriveCore.Request("GET", "/drive/v3/about", Collections.emptyList(), new LinkedHashMap<>(), null);
        assertNull(DriveCore.route(odd));
        assertEquals(DriveCore.Kind.REFUSED, kindOf(() -> drive.send(odd)));
        assertTrue(http.sent.isEmpty());
    }

    // ---- create ----

    @Test
    public void createSendsOneMultipartUploadWithTheIdTheNameAndTheAppDataParent() throws Exception {
        http.answer(200, "{\"id\":\"" + ID + "\"}");
        assertTrue(drive.create(ID, NAME, BYTES));
        DriveCore.Request r = http.sent.get(0);
        assertEquals("POST", r.method());
        assertEquals("/upload/drive/v3/files", r.path());
        assertEquals("multipart", query(r, "uploadType"));
        String type = r.headers().get("Content-Type");
        assertTrue(type, type.startsWith("multipart/related; boundary="));
        String boundary = type.substring("multipart/related; boundary=".length());
        String expected = "--" + boundary + "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n"
            + "{\"id\":\"" + ID + "\",\"name\":\"" + NAME + "\",\"parents\":[\"appDataFolder\"]}"
            + "\r\n--" + boundary + "\r\nContent-Type: application/octet-stream\r\n\r\n"
            + "CANARY-TEST sealed bytes" + "\r\n--" + boundary + "--";
        assertEquals(expected, sentBody(0));
    }

    @Test
    public void theBoundaryNeverOccursInTheBytes() throws Exception {
        // the first boundary the seeded random makes, planted in the content: a second one is drawn
        FakeHttp probe = new FakeHttp().answer(200, "{\"id\":\"" + ID + "\"}");
        new DriveCore(probe, new FakeTokens(), new FakePause(), new Random(7)).create(ID, NAME, BYTES);
        String first = probe.sent.get(0).headers().get("Content-Type").substring("multipart/related; boundary=".length());
        byte[] planted = ("x" + first + "y").getBytes(StandardCharsets.UTF_8);
        http.answer(200, "{\"id\":\"" + ID + "\"}");
        drive.create(ID, NAME, planted);
        String second = http.sent.get(0).headers().get("Content-Type").substring("multipart/related; boundary=".length());
        assertFalse(first.equals(second));
        assertFalse(new String(planted, StandardCharsets.UTF_8).contains(second));
    }

    @Test
    public void aCreateAnswered409IsExists() throws Exception {
        http.answer(409, error(409, "fileIdInUse"));
        assertFalse(drive.create(ID, NAME, BYTES));
        assertEquals(1, http.sent.size());
    }

    @Test
    public void aCreateAnsweredWithAnotherIdIsRefused() {
        http.answer(200, "{\"id\":\"another\"}");
        assertEquals(DriveCore.Kind.REFUSED, kindOf(() -> drive.create(ID, NAME, BYTES)));
    }

    @Test
    public void aBadIdOrNameIsRefusedBeforeAnythingIsSent() {
        for (String id : new String[] { "", "../x", "a/b", "a b", "a%2Fb", "a.b", "x".repeat(201) }) {
            assertEquals(id, DriveCore.Kind.REFUSED, kindOf(() -> drive.create(id, NAME, BYTES)));
            assertEquals(id, DriveCore.Kind.REFUSED, kindOf(() -> drive.update(id, BYTES)));
            assertEquals(id, DriveCore.Kind.REFUSED, kindOf(() -> drive.read(id)));
            assertEquals(id, DriveCore.Kind.REFUSED, kindOf(() -> drive.remove(id)));
        }
        for (String name : new String[] { "", "a\"b", "a/b", "a\nb", "a\\b", "x".repeat(256) }) {
            assertEquals(name, DriveCore.Kind.REFUSED, kindOf(() -> drive.create(ID, name, BYTES)));
        }
        assertEquals(DriveCore.Kind.REFUSED, kindOf(() -> drive.create(ID, NAME, null)));
        assertTrue(http.sent.isEmpty());
    }

    // ---- update, read, remove ----

    @Test
    public void updateIsAPostWithThePatchOverrideAndTheBytesAsTheMedia() throws Exception {
        http.answer(200, "{\"id\":\"" + ID + "\"}");
        drive.update(ID, BYTES);
        DriveCore.Request r = http.sent.get(0);
        assertEquals("POST", r.method());
        assertEquals("PATCH", r.headers().get("X-HTTP-Method-Override"));
        assertEquals("PATCH", r.effectiveMethod());
        assertEquals("/upload/drive/v3/files/" + ID, r.path());
        assertEquals("media", query(r, "uploadType"));
        assertEquals("application/octet-stream", r.headers().get("Content-Type"));
        assertArrayEquals(BYTES, r.body());
    }

    @Test
    public void readGetsTheMediaAndAnswersItsBytes() throws Exception {
        http.answer(200, BYTES);
        assertArrayEquals(BYTES, drive.read(ID));
        DriveCore.Request r = http.sent.get(0);
        assertEquals("GET", r.method());
        assertEquals("/drive/v3/files/" + ID, r.path());
        assertEquals("media", query(r, "alt"));
        assertNull(r.body());
    }

    @Test
    public void aMissingFileIsMissingForReadAndUpdate() {
        http.answer(404, error(404, "notFound")).answer(404, error(404, "notFound"));
        assertEquals(DriveCore.Kind.MISSING, kindOf(() -> drive.read(ID)));
        assertEquals(DriveCore.Kind.MISSING, kindOf(() -> drive.update(ID, BYTES)));
    }

    @Test
    public void removeIsFilesDeleteNeverTrashAndA404IsDone() throws Exception {
        http.answer(204, "").answer(404, error(404, "notFound"));
        drive.remove(ID);
        drive.remove(ID);                                 // a retried delete: already gone is done
        for (DriveCore.Request r : http.sent) {
            assertEquals("DELETE", r.method());
            assertEquals("/drive/v3/files/" + ID, r.path());
            assertTrue(r.query().isEmpty());
            assertNull(r.body());
            assertFalse(r.url().contains("trash"));
        }
    }

    // ---- list and generateIds ----

    @Test
    public void listingFollowsNextPageTokenToTheEnd() throws Exception {
        http.answer(200, "{\"nextPageToken\":\"p/2+\",\"files\":[{\"id\":\"a1\",\"name\":\"dc1.a\",\"size\":\"4096\"}]}")
            .answer(200, "{\"nextPageToken\":\"p3\",\"files\":[{\"id\":\"b1\",\"name\":\"dc1.b\",\"size\":\"16384\"},{\"id\":\"b2\",\"name\":\"dc1.c\",\"size\":\"0\"}]}")
            .answer(200, "{\"files\":[{\"id\":\"c1\",\"name\":\"dc1.d\",\"size\":\"1048576\"}]}");
        List<DriveCore.FileInfo> files = drive.list();
        assertEquals(Arrays.asList("a1", "b1", "b2", "c1"), files.stream().map(f -> f.id).toList());
        assertEquals(Arrays.asList("dc1.a", "dc1.b", "dc1.c", "dc1.d"), files.stream().map(f -> f.name).toList());
        assertEquals(Arrays.asList(4096L, 16384L, 0L, 1048576L), files.stream().map(f -> f.size).toList());
        assertEquals(3, http.sent.size());
        assertNull(query(http.sent.get(0), "pageToken"));
        assertEquals("p/2+", query(http.sent.get(1), "pageToken"));
        assertTrue(http.sent.get(1).url(), http.sent.get(1).url().contains("pageToken=p%2F2%2B"));
        assertEquals("p3", query(http.sent.get(2), "pageToken"));
        for (DriveCore.Request r : http.sent) {
            assertEquals("GET", r.method());
            assertEquals("/drive/v3/files", r.path());
            assertEquals("appDataFolder", query(r, "spaces"));
        }
    }

    @Test
    public void aListingThatRepeatsAPageTokenOrLacksAFieldIsRefused() {
        http.answer(200, "{\"nextPageToken\":\"p2\",\"files\":[]}").answer(200, "{\"nextPageToken\":\"p2\",\"files\":[]}");
        assertEquals(DriveCore.Kind.REFUSED, kindOf(drive::list));
        http.answer(200, "{\"files\":[{\"id\":\"a1\",\"name\":\"dc1.a\"}]}");
        assertEquals(DriveCore.Kind.REFUSED, kindOf(drive::list));
        http.answer(200, "not json");
        assertEquals(DriveCore.Kind.REFUSED, kindOf(drive::list));
    }

    @Test
    public void generateIdsAsksForTheCountInTheAppDataSpace() throws Exception {
        http.answer(200, "{\"kind\":\"drive#generatedIds\",\"space\":\"appDataFolder\",\"ids\":[\"i1\",\"i2\",\"i3\"]}");
        assertEquals(Arrays.asList("i1", "i2", "i3"), drive.generateIds(3));
        DriveCore.Request r = http.sent.get(0);
        assertEquals("/drive/v3/files/generateIds", r.path());
        assertEquals("3", query(r, "count"));
        assertEquals("appDataFolder", query(r, "space"));
        assertEquals("files", query(r, "type"));
    }

    @Test
    public void generateIdsRefusesABadCountOrAShortAnswer() {
        assertEquals(DriveCore.Kind.REFUSED, kindOf(() -> drive.generateIds(0)));
        assertEquals(DriveCore.Kind.REFUSED, kindOf(() -> drive.generateIds(1001)));
        assertTrue(http.sent.isEmpty());
        http.answer(200, "{\"ids\":[\"i1\"]}");
        assertEquals(DriveCore.Kind.REFUSED, kindOf(() -> drive.generateIds(2)));
        http.answer(200, "{\"ids\":[\"i1\",\"../x\"]}");
        assertEquals(DriveCore.Kind.REFUSED, kindOf(() -> drive.generateIds(2)));
    }

    // ---- 401: one fresh token, then auth ----

    @Test
    public void a401ClearsTheTokenAsksSilentlyOnceAndRetries() throws Exception {
        http.answer(401, error(401, "authError")).answer(200, BYTES);
        assertArrayEquals(BYTES, drive.read(ID));
        assertEquals(Arrays.asList("t1"), tokens.cleared);
        assertEquals("Bearer t1", http.sent.get(0).headers().get("Authorization"));
        assertEquals("Bearer t2", http.sent.get(1).headers().get("Authorization"));
        assertTrue(pause.slept.isEmpty());
    }

    @Test
    public void aSecond401IsAuth() {
        http.answer(401, error(401, "authError")).answer(401, error(401, "authError"));
        assertEquals(DriveCore.Kind.AUTH, kindOf(() -> drive.read(ID)));
        assertEquals(2, http.sent.size());
        assertEquals(Arrays.asList("t1", "t2"), tokens.cleared);
    }

    @Test
    public void aSilentAskThatNeedsTheUserIsAuth() {
        tokens.failAt = 1;                                // the first token is given, the second needs the user
        http.answer(401, error(401, "authError"));
        assertEquals(DriveCore.Kind.AUTH, kindOf(() -> drive.read(ID)));
        assertEquals(1, http.sent.size());
        tokens.failAt = tokens.given;
        assertEquals(DriveCore.Kind.AUTH, kindOf(() -> drive.read(ID)));
        assertEquals(1, http.sent.size());
    }

    // ---- 403, 5xx, 429: quota, retries with backoff, refused ----

    @Test
    public void aFullDriveIsQuotaAndIsNotRetried() {
        http.answer(403, error(403, "storageQuotaExceeded"));
        assertEquals(DriveCore.Kind.QUOTA, kindOf(() -> drive.create(ID, NAME, BYTES)));
        assertEquals(1, http.sent.size());
        assertTrue(pause.slept.isEmpty());
    }

    @Test
    public void aRateLimit403IsRetriedWithBackoff() throws Exception {
        for (String reason : new String[] { "rateLimitExceeded", "userRateLimitExceeded" }) {
            http.sent.clear();
            pause.slept.clear();
            http.answer(403, error(403, reason)).answer(403, error(403, reason)).answer(200, BYTES);
            assertArrayEquals(reason, BYTES, drive.read(ID));
            assertEquals(reason, 3, http.sent.size());
            assertBackoff(pause.slept);
        }
    }

    @Test
    public void anyOther403IsRefusedAtOnce() {
        for (String body : new String[] { error(403, "insufficientPermissions"), error(403, "forbidden"), "not json", "" }) {
            http.sent.clear();
            http.answer(403, body);
            assertEquals(body, DriveCore.Kind.REFUSED, kindOf(() -> drive.read(ID)));
            assertEquals(body, 1, http.sent.size());
        }
        assertTrue(pause.slept.isEmpty());
    }

    @Test
    public void aServerErrorIsTriedThreeTimesWithBackoffThenServer() {
        http.answer(500, "").answer(503, "").answer(502, "");
        assertEquals(DriveCore.Kind.SERVER, kindOf(() -> drive.read(ID)));
        assertEquals(3, http.sent.size());
        assertBackoff(pause.slept);
    }

    @Test
    public void aServerErrorThatClearsIsNotAFailure() throws Exception {
        http.answer(503, "").answer(204, "");
        drive.remove(ID);
        assertEquals(2, http.sent.size());
        assertEquals(1, pause.slept.size());
    }

    @Test
    public void tooManyRequestsIsRetriedLikeARateLimit() {
        http.answer(429, "").answer(429, "").answer(429, "");
        assertEquals(DriveCore.Kind.SERVER, kindOf(() -> drive.read(ID)));
        assertEquals(3, http.sent.size());
        assertBackoff(pause.slept);
    }

    private static void assertBackoff(List<Long> slept) {
        assertEquals(2, slept.size());
        assertTrue(String.valueOf(slept), slept.get(0) >= 1000 && slept.get(0) < 2000);
        assertTrue(String.valueOf(slept), slept.get(1) >= 2000 && slept.get(1) < 3000);
    }

    // ---- offline, redirects, anything else ----

    @Test
    public void noConnectionIsOfflineAndIsNotRetried() {
        http.fail(new IOException("timeout"));
        assertEquals(DriveCore.Kind.OFFLINE, kindOf(() -> drive.read(ID)));
        assertEquals(1, http.sent.size());
        assertTrue(pause.slept.isEmpty());
    }

    @Test
    public void aCertificateThatIsNotGooglesIsItsOwnKindAndIsNotRetried() {
        // D-52 REVISED: a network that inspects secure traffic fails the pinned handshake; said once, never retried
        http.fail(new DriveHttp.NotGoogle());
        assertEquals(DriveCore.Kind.INSPECTED, kindOf(() -> drive.read(ID)));
        assertEquals(1, http.sent.size());
        assertTrue(pause.slept.isEmpty());
        assertTrue("the token is kept: Google never saw it", tokens.cleared.isEmpty());
        http.fail(new DriveHttp.NotGoogle());
        assertEquals(DriveCore.Kind.INSPECTED, kindOf(() -> drive.list()));
        assertEquals(2, http.sent.size());
    }

    @Test
    public void aProxyThatWantsAPasswordIsItsOwnKindAndIsNotRetried() {
        // Ruling 5 Dec 2026: the proxy answered the CONNECT with 407; no credentials are given, nothing reached Google
        http.fail(new DriveHttp.ProxyWantsPassword());
        assertEquals(DriveCore.Kind.PROXY_PASSWORD, kindOf(() -> drive.read(ID)));
        assertEquals(1, http.sent.size());
        assertTrue(pause.slept.isEmpty());
        assertTrue("the token is kept: Google never saw it", tokens.cleared.isEmpty());
    }

    @Test
    public void aRedirectOrAnythingUnexpectedIsRefused() {
        for (int code : new int[] { 301, 302, 307, 308, 400, 409, 410, 412 }) {
            http.sent.clear();
            http.answer(code, "");
            assertEquals(String.valueOf(code), DriveCore.Kind.REFUSED, kindOf(() -> drive.read(ID)));
            assertEquals(1, http.sent.size());
        }
        http.fail(new IllegalStateException("cookie handler"));
        assertEquals(DriveCore.Kind.REFUSED, kindOf(() -> drive.read(ID)));
    }

    @Test
    public void everyKindHasThePagesName() {
        Map<DriveCore.Kind, String> ids = new LinkedHashMap<>();
        for (DriveCore.Kind k : DriveCore.Kind.values()) ids.put(k, k.id());
        Map<DriveCore.Kind, String> expected = new LinkedHashMap<>();
        expected.put(DriveCore.Kind.OFFLINE, "offline");
        expected.put(DriveCore.Kind.AUTH, "auth");
        expected.put(DriveCore.Kind.QUOTA, "quota");
        expected.put(DriveCore.Kind.EXISTS, "exists");
        expected.put(DriveCore.Kind.MISSING, "missing");
        expected.put(DriveCore.Kind.SERVER, "server");
        expected.put(DriveCore.Kind.REFUSED, "refused");
        expected.put(DriveCore.Kind.INSPECTED, "inspected");
        expected.put(DriveCore.Kind.PROXY_PASSWORD, "proxy-password");
        assertEquals(expected, ids);
    }

    // ---- the route table ----

    private static DriveCore.Request req(String method, String path, String... query) {
        List<String[]> q = new ArrayList<>();
        for (int i = 0; i < query.length; i += 2) q.add(new String[] { query[i], query[i + 1] });
        Map<String, String> headers = new LinkedHashMap<>();
        if (method.equals("PATCH")) {
            headers.put("X-HTTP-Method-Override", "PATCH");
            method = "POST";
        }
        return new DriveCore.Request(method, path, q, headers, null);
    }

    /** One request each route accepts, in the table's order. */
    private static List<DriveCore.Request> oneOfEach() {
        return Arrays.asList(
            req("GET", "/drive/v3/files", "spaces", "appDataFolder", "pageSize", "1000", "fields", DriveCore.LIST_FIELDS),
            req("GET", "/drive/v3/files/generateIds", "count", "5", "space", "appDataFolder", "type", "files"),
            req("POST", "/upload/drive/v3/files", "uploadType", "multipart", "fields", "id"),
            req("PATCH", "/upload/drive/v3/files/" + ID, "uploadType", "media", "fields", "id"),
            req("GET", "/drive/v3/files/" + ID, "alt", "media"),
            req("DELETE", "/drive/v3/files/" + ID));
    }

    @Test
    public void everyRouteInTheTableIsReachedByItsOwnRequest() {
        List<DriveCore.Request> each = oneOfEach();
        assertEquals(DriveCore.ROUTES.size(), each.size());
        for (int i = 0; i < each.size(); i++) assertEquals(each.get(i).url(), DriveCore.ROUTES.get(i), DriveCore.route(each.get(i)));
        assertNotNull(DriveCore.route(req("GET", "/drive/v3/files", "spaces", "appDataFolder", "pageSize", "1000", "fields", DriveCore.LIST_FIELDS, "pageToken", "abc")));
    }

    @Test
    public void aNearMissOfEveryRouteIsRefused() {
        List<DriveCore.Request> misses = new ArrayList<>();
        for (DriveCore.Request r : oneOfEach()) {
            // an extra segment
            misses.add(new DriveCore.Request(r.method(), r.path() + "/extra", r.query(), r.headers(), null));
            // the wrong method (each of the others, override included)
            for (String m : new String[] { "GET", "POST", "PATCH", "DELETE", "PUT" }) {
                if (m.equals(r.effectiveMethod())) continue;
                Map<String, String> h = new LinkedHashMap<>();
                String wire = m;
                if (m.equals("PATCH")) {
                    h.put("X-HTTP-Method-Override", "PATCH");
                    wire = "POST";
                }
                misses.add(new DriveCore.Request(wire, r.path(), r.query(), h, null));
            }
            // a query key it does not take
            List<String[]> more = new ArrayList<>(r.query());
            more.add(new String[] { "q", "trashed=false" });
            misses.add(new DriveCore.Request(r.method(), r.path(), more, r.headers(), null));
            // a dot segment, an escape, a doubled slash
            misses.add(new DriveCore.Request(r.method(), r.path() + "/../" + r.path().substring(r.path().lastIndexOf('/') + 1), r.query(), r.headers(), null));
            misses.add(new DriveCore.Request(r.method(), r.path().replace("/v3/", "/v3/%2E/"), r.query(), r.headers(), null));
            misses.add(new DriveCore.Request(r.method(), r.path().replace("/v3/", "/v3//"), r.query(), r.headers(), null));
        }
        // a fixed value changed, a required key dropped
        misses.add(req("GET", "/drive/v3/files", "spaces", "drive", "pageSize", "1000", "fields", DriveCore.LIST_FIELDS));
        misses.add(req("GET", "/drive/v3/files", "pageSize", "1000", "fields", DriveCore.LIST_FIELDS));
        misses.add(req("POST", "/upload/drive/v3/files", "uploadType", "resumable", "fields", "id"));
        misses.add(req("GET", "/drive/v3/files/" + ID));
        misses.add(req("GET", "/drive/v3/files/generateIds", "count", "5", "space", "drive", "type", "files"));
        // the override on a route that is not an update, and a repeated key
        misses.add(req("PATCH", "/drive/v3/files/" + ID, "alt", "media"));
        misses.add(req("GET", "/drive/v3/files/" + ID, "alt", "media", "alt", "media"));
        for (DriveCore.Request miss : misses) assertNull(miss.effectiveMethod() + " " + miss.url(), DriveCore.route(miss));
    }

    // ---- the grant asked of Play services ----

    @Test
    public void theGrantTakesOnlyTheAppFolderScopeTheGivenAccountAndOptsOutOfEarlierGrants() throws Exception {
        DriveCore.Grant g = DriveCore.Grant.of(Arrays.asList(DriveCore.APPDATA_SCOPE), "someone@example.com");
        assertEquals(Arrays.asList("https://www.googleapis.com/auth/drive.appdata"), g.scopes);
        assertEquals("someone@example.com", g.account);
        assertTrue(g.optOutIncludingGrantedScopes);
        assertNull(DriveCore.Grant.of(Arrays.asList(DriveCore.APPDATA_SCOPE), null).account);
        for (List<String> scopes : Arrays.asList(
                Collections.<String>emptyList(),
                Arrays.asList("https://www.googleapis.com/auth/drive"),
                Arrays.asList("https://www.googleapis.com/auth/drive.file"),
                Arrays.asList(DriveCore.APPDATA_SCOPE, "https://www.googleapis.com/auth/drive"),
                Arrays.asList(DriveCore.APPDATA_SCOPE, DriveCore.APPDATA_SCOPE))) {
            try {
                DriveCore.Grant.of(scopes, null);
                fail(String.valueOf(scopes));
            } catch (DriveCore.Failed f) {
                assertEquals(DriveCore.Kind.REFUSED, f.kind);
            }
        }
        for (String account : new String[] { "", "no-at-sign", "a b@example.com", "a@b\n", "x".repeat(250) + "@b.co" }) {
            try {
                DriveCore.Grant.of(Arrays.asList(DriveCore.APPDATA_SCOPE), account);
                fail(account);
            } catch (DriveCore.Failed f) {
                assertEquals(DriveCore.Kind.REFUSED, f.kind);
            }
        }
    }
}
