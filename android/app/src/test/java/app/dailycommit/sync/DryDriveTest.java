package app.dailycommit.sync;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Random;
import org.junit.Test;

/** The tests build's dry Drive, driven through DriveCore exactly as DriveSync drives the real one. */
public class DryDriveTest {

    private static final String NAME_A = "dc1.0123456789abcdef0123.00112233445566778899aabbccddeeff.seg.000001";
    private static final String NAME_B = "dc1.0123456789abcdef0123.00112233445566778899aabbccddeeff.seg.000002";
    private static final byte[] A = "CANARY-TEST a".getBytes(StandardCharsets.UTF_8);
    private static final byte[] B = "CANARY-TEST b, longer".getBytes(StandardCharsets.UTF_8);

    private static final class Tokens implements DriveCore.Tokens {
        int asked = 0;
        @Override public String token() { asked++; return "dry"; }
        @Override public void clear(String token) { }
    }

    private static DriveCore core(DryDrive drive, Tokens tokens) {
        return new DriveCore(drive, tokens, ms -> { }, new Random(7));
    }

    @Test
    public void everyCallAnswersAsDriveDoes() throws Exception {
        DryDrive drive = new DryDrive();
        DriveCore core = core(drive, new Tokens());
        assertTrue(core.list().isEmpty());
        List<String> ids = core.generateIds(3);
        assertEquals(3, ids.size());
        assertEquals(3, new HashSet<>(ids).size());
        assertTrue(core.create(ids.get(0), NAME_A, A));
        assertFalse("a create retried with a used id is exists (409 fileIdInUse)", core.create(ids.get(0), NAME_A, A));
        assertTrue(core.create(ids.get(1), NAME_B, B));
        assertArrayEquals(A, core.read(ids.get(0)));
        core.update(ids.get(0), B);
        assertArrayEquals(B, core.read(ids.get(0)));
        List<DriveCore.FileInfo> files = core.list();
        assertEquals(2, files.size());
        assertEquals(ids.get(0), files.get(0).id);
        assertEquals(NAME_A, files.get(0).name);
        assertEquals(B.length, files.get(0).size);
        core.remove(ids.get(0));
        core.remove(ids.get(0));                         // already gone is done (404)
        assertEquals(1, core.list().size());
        try {
            core.read(ids.get(0));
            fail("a removed file reads as missing");
        } catch (DriveCore.Failed f) {
            assertEquals(DriveCore.Kind.MISSING, f.kind);
        }
        try {
            core.update(ids.get(0), A);
            fail("an update of a removed file is missing");
        } catch (DriveCore.Failed f) {
            assertEquals(DriveCore.Kind.MISSING, f.kind);
        }
    }

    @Test
    public void itTakesOnlyTheRouteTableAndTheBearerToken() throws Exception {
        DryDrive drive = new DryDrive();
        DriveCore.Request outside = new DriveCore.Request("GET", "/drive/v3/about", new ArrayList<>(), new LinkedHashMap<>(), null);
        assertEquals(400, drive.send(outside).code);
        DriveCore.Request noToken = new DriveCore.Request("GET", "/drive/v3/files/generateIds",
            List.of(new String[] { "count", "1" }, new String[] { "space", "appDataFolder" }, new String[] { "type", "files" }), new LinkedHashMap<>(), null);
        assertEquals(401, drive.send(noToken).code);
    }

    @Test
    public void aCreateMustNameTheAppFolderAndTheGivenId() throws Exception {
        DryDrive drive = new DryDrive();
        String boundary = "b0b0";
        String meta = "{\"id\":\"abcDEF123\",\"name\":\"" + NAME_A + "\",\"parents\":[\"root\"]}";
        byte[] body = ("--" + boundary + "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n" + meta
            + "\r\n--" + boundary + "\r\nContent-Type: application/octet-stream\r\n\r\nx\r\n--" + boundary + "--").getBytes(StandardCharsets.UTF_8);
        LinkedHashMap<String, String> headers = new LinkedHashMap<>();
        headers.put("Content-Type", "multipart/related; boundary=" + boundary);
        headers.put("Authorization", "Bearer dry");
        DriveCore.Request create = new DriveCore.Request("POST", "/upload/drive/v3/files",
            List.of(new String[] { "uploadType", "multipart" }, new String[] { "fields", "id" }), headers, body);
        assertEquals(400, drive.send(create).code);
    }

    @Test
    public void listingGoesPageByPage() throws Exception {
        DryDrive drive = new DryDrive(2);
        DriveCore core = core(drive, new Tokens());
        List<String> ids = core.generateIds(5);
        for (int i = 0; i < 5; i++) assertTrue(core.create(ids.get(i), NAME_A, A));
        assertEquals(5, core.list().size());
        assertTrue(drive.pagesServed() >= 3);
    }

    @Test
    public void theFolderGoesOutAsOneTextAndComesBackWhole() throws Exception {
        // the two-device check's host relay (Task 6.2): one device's folder dumped, loaded into another's, read back
        DryDrive one = new DryDrive();
        DriveCore a = core(one, new Tokens());
        List<String> ids = a.generateIds(2);
        assertTrue(a.create(ids.get(0), NAME_A, A));
        assertTrue(a.create(ids.get(1), NAME_B, B));
        String folder = one.dump();
        assertFalse(folder.contains("CANARY"));          // the bytes travel as base64, never as text
        DryDrive two = new DryDrive();
        two.load(folder);
        DriveCore b = core(two, new Tokens());
        assertEquals(2, b.list().size());
        assertArrayEquals(A, b.read(ids.get(0)));
        assertArrayEquals(B, b.read(ids.get(1)));
        assertEquals(folder, two.dump());
        // a load replaces the whole folder: a file gone from the dump is gone here too
        b.remove(ids.get(0));
        one.load(two.dump());
        assertEquals(1, a.list().size());
        try {
            a.read(ids.get(0));
            fail("a file gone from the dump still read");
        } catch (DriveCore.Failed f) {
            assertEquals(DriveCore.Kind.MISSING, f.kind);
        }
    }

    @Test
    public void aDumpThatIsNotOneRefusesAndChangesNothing() throws Exception {
        DryDrive drive = new DryDrive();
        DriveCore core = core(drive, new Tokens());
        List<String> ids = core.generateIds(1);
        assertTrue(core.create(ids.get(0), NAME_A, A));
        for (String bad : new String[] { "", "[]", "{\"files\":3}", "{\"files\":[{\"id\":\"x\",\"name\":\"y\"}]}", "{\"files\":[{\"id\":\"x\",\"name\":\"y\",\"b64\":\"%%%\"}]}" }) {
            try {
                drive.load(bad);
                fail("loaded " + bad);
            } catch (IllegalArgumentException expected) {
                assertEquals(1, core.list().size());
            }
        }
    }
}
