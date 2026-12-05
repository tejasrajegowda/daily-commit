package app.dailycommit.sync;

import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * The tests build's dry Drive (Task 4.4): a DriveHttp that answers DriveCore's requests from a Drive held
 * in memory and opens nothing. It is compiled into the tests app only (src/dry, added by Gradle's
 * -PdcTests); the release app has no class of this name, and the APK check refuses one that does. It
 * answers the way Drive answered in Task 0.2: a create with a used id is 409 fileIdInUse, a read, update
 * or delete of a missing file is 404 notFound, sizes are decimal strings, listings come in pages.
 */
public final class DryDrive implements DriveHttp {

    private static final String ID_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";

    private final Map<String, String> names = new LinkedHashMap<>();
    private final Map<String, byte[]> bytes = new LinkedHashMap<>();
    private final int pageSize;
    private final SecureRandom random = new SecureRandom();
    private int pagesServed = 0;

    public DryDrive() { this(1000); }

    DryDrive(int pageSize) { this.pageSize = pageSize; }

    int pagesServed() { return pagesServed; }

    /**
     * The whole folder as one text, {"files":[{"id","name","b64"}]} in the order the files were made: what the
     * two-device check's host relay carries from one device's dry Drive to the other's (Task 6.2). Bytes travel
     * as base64.
     */
    public synchronized String dump() {
        StringBuilder b = new StringBuilder("{\"files\":[");
        boolean first = true;
        for (Map.Entry<String, byte[]> e : bytes.entrySet()) {
            if (!first) b.append(',');
            first = false;
            b.append("{\"id\":").append(DriveJson.quote(e.getKey()))
                .append(",\"name\":").append(DriveJson.quote(names.get(e.getKey())))
                .append(",\"b64\":").append(DriveJson.quote(Base64.getEncoder().encodeToString(e.getValue()))).append('}');
        }
        return b.append("]}").toString();
    }

    /** Replaces the whole folder with a dump; one that isn't exactly that shape is refused and nothing changes. */
    public synchronized void load(String folder) {
        Object parsed;
        try {
            parsed = DriveJson.parse(folder);
        } catch (RuntimeException e) {
            throw new IllegalArgumentException("not a folder");
        }
        if (!(parsed instanceof Map) || !(((Map<?, ?>) parsed).get("files") instanceof List)) throw new IllegalArgumentException("not a folder");
        Map<String, String> nextNames = new LinkedHashMap<>();
        Map<String, byte[]> nextBytes = new LinkedHashMap<>();
        for (Object f : (List<?>) ((Map<?, ?>) parsed).get("files")) {
            if (!(f instanceof Map)) throw new IllegalArgumentException("not a file");
            Object id = ((Map<?, ?>) f).get("id");
            Object name = ((Map<?, ?>) f).get("name");
            Object b64 = ((Map<?, ?>) f).get("b64");
            if (!(id instanceof String) || !(name instanceof String) || !(b64 instanceof String)) throw new IllegalArgumentException("not a file");
            byte[] data;
            try {
                data = Base64.getDecoder().decode((String) b64);
            } catch (IllegalArgumentException e) {
                throw new IllegalArgumentException("not base64");
            }
            nextNames.put((String) id, (String) name);
            nextBytes.put((String) id, data);
        }
        names.clear();
        bytes.clear();
        names.putAll(nextNames);
        bytes.putAll(nextBytes);
    }

    @Override
    public synchronized DriveCore.Response send(DriveCore.Request r) {
        DriveCore.Route route = DriveCore.route(r);
        if (route == null) return error(400, "badRequest");
        if (!"Bearer dry".equals(r.headers().get("Authorization"))) return error(401, "authError");
        String method = r.effectiveMethod();
        String path = r.path();
        if (method.equals("GET") && path.equals("/drive/v3/files")) return list(param(r, "pageToken"));
        if (method.equals("GET") && path.equals("/drive/v3/files/generateIds")) return ids(Integer.parseInt(param(r, "count")));
        if (method.equals("POST") && path.equals("/upload/drive/v3/files")) return create(r);
        String id = path.substring(path.lastIndexOf('/') + 1);
        if (!bytes.containsKey(id)) return error(404, "notFound");
        if (method.equals("PATCH")) {
            bytes.put(id, r.body() == null ? new byte[0] : r.body().clone());
            return json(200, "{\"id\":" + DriveJson.quote(id) + "}");
        }
        if (method.equals("GET")) return new DriveCore.Response(200, bytes.get(id).clone());
        if (method.equals("DELETE")) {
            bytes.remove(id);
            names.remove(id);
            return new DriveCore.Response(204, new byte[0]);
        }
        return error(400, "badRequest");
    }

    private DriveCore.Response list(String token) {
        pagesServed++;
        List<String> all = new ArrayList<>(bytes.keySet());
        int from = token == null ? 0 : Integer.parseInt(token.substring(1));
        int to = Math.min(all.size(), from + pageSize);
        StringBuilder b = new StringBuilder("{\"files\":[");
        for (int i = from; i < to; i++) {
            String id = all.get(i);
            if (i > from) b.append(',');
            b.append("{\"id\":").append(DriveJson.quote(id)).append(",\"name\":").append(DriveJson.quote(names.get(id)))
                .append(",\"size\":\"").append(bytes.get(id).length).append("\"}");
        }
        b.append(']');
        if (to < all.size()) b.append(",\"nextPageToken\":\"p").append(to).append('"');
        return json(200, b.append('}').toString());
    }

    private DriveCore.Response ids(int count) {
        StringBuilder b = new StringBuilder("{\"kind\":\"drive#generatedIds\",\"space\":\"appDataFolder\",\"ids\":[");
        for (int i = 0; i < count; i++) {
            StringBuilder id = new StringBuilder("1");
            for (int k = 0; k < 32; k++) id.append(ID_CHARS.charAt(random.nextInt(ID_CHARS.length())));
            if (i > 0) b.append(',');
            b.append(DriveJson.quote(id.toString()));
        }
        return json(200, b.append("]}").toString());
    }

    /** The multipart body DriveCore builds: the metadata part (id, name, parents = the app folder), then the bytes. */
    private DriveCore.Response create(DriveCore.Request r) {
        String type = r.headers().get("Content-Type");
        String prefix = "multipart/related; boundary=";
        if (type == null || !type.startsWith(prefix) || r.body() == null) return error(400, "badRequest");
        String boundary = type.substring(prefix.length());
        String body = new String(r.body(), StandardCharsets.ISO_8859_1);   // one char per byte, so indexes are byte offsets
        String open = "--" + boundary + "\r\n";
        String between = "\r\n--" + boundary + "\r\n";
        String close = "\r\n--" + boundary + "--";
        if (!body.startsWith(open) || !body.endsWith(close)) return error(400, "badRequest");
        int metaStart = body.indexOf("\r\n\r\n", open.length());
        int metaEnd = body.indexOf(between, Math.max(metaStart, 0));
        int dataStart = metaEnd < 0 ? -1 : body.indexOf("\r\n\r\n", metaEnd + between.length());
        int dataEnd = body.length() - close.length();
        if (metaStart < 0 || metaEnd < 0 || dataStart < 0 || dataStart + 4 > dataEnd) return error(400, "badRequest");
        Map<?, ?> meta;
        try {
            Object parsed = DriveJson.parse(new String(r.body(), metaStart + 4, metaEnd - metaStart - 4, StandardCharsets.UTF_8));
            if (!(parsed instanceof Map)) return error(400, "badRequest");
            meta = (Map<?, ?>) parsed;
        } catch (IllegalArgumentException e) {
            return error(400, "badRequest");
        }
        Object id = meta.get("id");
        Object name = meta.get("name");
        Object parents = meta.get("parents");
        if (!(id instanceof String) || !(name instanceof String) || !(parents instanceof List)
                || ((List<?>) parents).size() != 1 || !DriveCore.APPDATA.equals(((List<?>) parents).get(0))) {
            return error(400, "badRequest");
        }
        if (bytes.containsKey(id)) return error(409, "fileIdInUse");
        byte[] data = new byte[dataEnd - dataStart - 4];
        System.arraycopy(r.body(), dataStart + 4, data, 0, data.length);
        names.put((String) id, (String) name);
        bytes.put((String) id, data);
        return json(200, "{\"id\":" + DriveJson.quote((String) id) + "}");
    }

    private static String param(DriveCore.Request r, String key) {
        for (String[] kv : r.query()) if (kv[0].equals(key)) return kv[1];
        return null;
    }

    private static DriveCore.Response json(int code, String text) {
        return new DriveCore.Response(code, text.getBytes(StandardCharsets.UTF_8));
    }

    private static DriveCore.Response error(int code, String reason) {
        return json(code, "{\"error\":{\"code\":" + code + ",\"errors\":[{\"reason\":" + DriveJson.quote(reason) + "}]}}");
    }
}
