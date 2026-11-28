package app.dailycommit.vault;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.EnumMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;
import javax.crypto.AEADBadTagException;
import javax.crypto.Cipher;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;

/**
 * The phone's device copies, one per mode, each under a key the phone's key store holds; the
 * behaviour of tests/vault/fakePlugin.ts, made durable. A copy holds the master key (flavour
 * master), or, on a words-off device, its data keys as one payload of up to 4 KiB (flavour data);
 * the flavour is stored with the copy and bound into its sealing, so a copy can't be relabelled. The copies and the wrong-code
 * count live in one file, rewritten whole and renamed into place. The count is written before each
 * code is compared, so closing the app never gives a guess back, and the fifth wrong code deletes
 * the code's and the fingerprint's copies and keys. A new copy waits in memory beside the current
 * one and replaces it only once it has opened back to the very key it was made from.
 * Plain Java, so the JVM tests run it as it is.
 */
public final class VaultCore {

    public static final int MAX_CODE_TRIES = 5;
    public static final int KEY_BYTES = 32;
    /** the largest payload a data copy holds */
    public static final int MAX_DATA_BYTES = 4096;
    static final String ALIAS_PREFIX = "dc.";
    private static final Pattern CODE = Pattern.compile("[0-9]{6,}");
    private static final byte[] CODE_INFO = "dc/owncode/v1".getBytes(StandardCharsets.UTF_8);

    public enum Mode {
        PHONE_LOCK("phone-lock", "A", KeyStoreLike.Kind.PHONE_LOCK),
        OWN_CODE("own-code", "B", KeyStoreLike.Kind.CODE),
        FINGERPRINT("fingerprint", "C", KeyStoreLike.Kind.FINGERPRINT);

        public final String id;
        final String letter;
        final KeyStoreLike.Kind kind;

        Mode(String id, String letter, KeyStoreLike.Kind kind) { this.id = id; this.letter = letter; this.kind = kind; }

        public static Mode of(String id) {
            for (Mode m : values()) if (m.id.equals(id)) return m;
            throw new IllegalArgumentException("no such mode");
        }

        /** A master copy keeps the binding it always had; a data copy's names its flavour too. */
        byte[] aad(Flavour flavour) {
            String text = "dc1/copy/" + id + (flavour == Flavour.MASTER ? "" : "/" + flavour.id);
            return text.getBytes(StandardCharsets.UTF_8);
        }
    }

    /** What a copy holds: the master key (32 bytes), or a words-off device's data keys (1 to 4096 bytes). */
    public enum Flavour {
        MASTER("master", 0), DATA("data", 1);

        public final String id;
        /** as the copies file stores it */
        final int code;

        Flavour(String id, int code) { this.id = id; this.code = code; }

        public static Flavour of(String id) {
            for (Flavour f : values()) if (f.id.equals(id)) return f;
            throw new IllegalArgumentException("no such flavour");
        }

        static Flavour ofCode(int code) {
            for (Flavour f : values()) if (f.code == code) return f;
            throw new IllegalArgumentException("no such flavour");
        }

        boolean fits(byte[] secret) {
            if (secret == null) return false;
            return this == MASTER ? secret.length == KEY_BYTES : secret.length >= 1 && secret.length <= MAX_DATA_BYTES;
        }
    }

    /** One use of a phone-lock or fingerprint key, waiting for the phone's prompt to allow its cipher. */
    public static final class Step {
        public final Mode mode;
        public final boolean enrol;
        /** for the prompt's CryptoObject */
        public final Cipher cipher;
        final String alias;
        final CopyFile.Copy copy;     // open: the copy being opened
        final boolean waiting;        // open: the new copy, not yet in the file
        final byte[] secret;          // enrol: what the copy will hold, zero-filled once used
        final Flavour flavour;

        Step(Mode mode, boolean enrol, Cipher cipher, String alias, CopyFile.Copy copy, boolean waiting, byte[] secret, Flavour flavour) {
            this.mode = mode; this.enrol = enrol; this.cipher = cipher; this.alias = alias;
            this.copy = copy; this.waiting = waiting; this.secret = secret; this.flavour = flavour;
        }
    }

    public static final class Opened {
        public enum Kind { KEY, CANCELLED, MISSING }
        public final Kind kind;
        /** what the copy held, when it opened */
        public final Flavour flavour;
        private final byte[] key;
        private Opened(Kind kind, Flavour flavour, byte[] key) { this.kind = kind; this.flavour = flavour; this.key = key; }
        static Opened key(Flavour flavour, byte[] key) { return new Opened(Kind.KEY, flavour, key); }
        static Opened cancelled() { return new Opened(Kind.CANCELLED, null, null); }
        static Opened missing() { return new Opened(Kind.MISSING, null, null); }
        /** the master key or the data payload; the caller zero-fills it once it has crossed the bridge */
        public byte[] key() { return key; }
    }

    public static final class CodeCheck {
        public enum Kind { KEY, WRONG_CODE, MISSING }
        public final Kind kind;
        public final int triesLeft;
        /** what the copy held, when it opened */
        public final Flavour flavour;
        private final byte[] key;
        private CodeCheck(Kind kind, int triesLeft, Flavour flavour, byte[] key) { this.kind = kind; this.triesLeft = triesLeft; this.flavour = flavour; this.key = key; }
        static CodeCheck key(Flavour flavour, byte[] key) { return new CodeCheck(Kind.KEY, 0, flavour, key); }
        static CodeCheck wrong(int triesLeft) { return new CodeCheck(Kind.WRONG_CODE, Math.max(triesLeft, 0), null, null); }
        static CodeCheck missing() { return new CodeCheck(Kind.MISSING, 0, null, null); }
        public byte[] key() { return key; }
    }

    private static final class Waiting {
        final CopyFile.Copy copy;
        final byte[] digest;
        Waiting(CopyFile.Copy copy, byte[] digest) { this.copy = copy; this.digest = digest; }
    }

    private final File dir;
    private final KeyStoreLike keys;
    private final SecureRandom random;
    /** new copies that haven't opened back yet; memory only, so a process that ends drops them */
    private final Map<Mode, Waiting> waiting = new EnumMap<>(Mode.class);

    public VaultCore(File dir, KeyStoreLike keys, SecureRandom random) {
        this.dir = dir;
        this.keys = keys;
        this.random = random;
        sweep();
    }

    /** The modes with a copy now, in a fixed order; the unlock choices come only from this. */
    public synchronized List<Mode> status() throws IOException {
        CopyFile.State state = CopyFile.read(dir);
        List<Mode> modes = new ArrayList<>();
        for (Mode m : Mode.values()) if (state.copies.containsKey(m)) modes.add(m);
        return modes;
    }

    /** What each copy holds, by mode. */
    public synchronized Map<Mode, Flavour> flavours() throws IOException {
        Map<Mode, Flavour> out = new EnumMap<>(Mode.class);
        for (Map.Entry<Mode, CopyFile.Copy> e : CopyFile.read(dir).copies.entrySet()) out.put(e.getKey(), e.getValue().flavour);
        return out;
    }

    /** The key alias a mode's copy uses now, or null; for the plugin's report of where the code key lives. */
    public synchronized String aliasOf(Mode mode) throws IOException {
        CopyFile.Copy copy = CopyFile.read(dir).copies.get(mode);
        return copy == null ? null : copy.alias;
    }

    /** Own code for the master key. */
    public void enrolCode(byte[] masterKey, String code) throws GeneralSecurityException, IOException {
        enrolCode(Flavour.MASTER, masterKey, code);
    }

    /** Own code: the new copy is made at once (no prompt) and waits until verifyCode opens it. */
    public synchronized void enrolCode(Flavour flavour, byte[] secret, String code) throws GeneralSecurityException, IOException {
        checkSecret(flavour, secret);
        if (code == null || !CODE.matcher(code).matches()) throw new IllegalArgumentException("a code is six or more digits");
        dropWaiting(Mode.OWN_CODE);
        String alias = nextAlias(Mode.OWN_CODE);
        keys.create(alias, KeyStoreLike.Kind.CODE);
        byte[] salt = randomBytes(16);
        byte[] iv = randomBytes(12);
        byte[] kek = null;
        try {
            kek = codeKey(alias, code, salt);
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, new SecretKeySpec(kek, "AES"), new GCMParameterSpec(128, iv));
            cipher.updateAAD(Mode.OWN_CODE.aad(flavour));
            byte[] ct = cipher.doFinal(secret);
            waiting.put(Mode.OWN_CODE, new Waiting(new CopyFile.Copy(alias, iv, ct, salt, flavour), digest(secret)));
        } catch (GeneralSecurityException | RuntimeException e) {
            deleteQuietly(alias);
            throw e;
        } finally {
            if (kek != null) Arrays.fill(kek, (byte) 0);
        }
    }

    /** Phone lock or fingerprint for the master key. */
    public Step beginEnrol(Mode mode, byte[] masterKey) throws GeneralSecurityException, IOException {
        return beginEnrol(mode, Flavour.MASTER, masterKey);
    }

    /** Phone lock or fingerprint: a new key, and the encrypt step the phone's prompt must allow. */
    public synchronized Step beginEnrol(Mode mode, Flavour flavour, byte[] secret) throws GeneralSecurityException, IOException {
        if (mode == Mode.OWN_CODE) throw new IllegalArgumentException("own-code is enrolled with its code");
        checkSecret(flavour, secret);
        dropWaiting(mode);
        String alias = nextAlias(mode);
        keys.create(alias, mode.kind);
        try {
            return new Step(mode, true, keys.encrypter(alias), alias, null, false, secret.clone(), flavour);
        } catch (GeneralSecurityException | RuntimeException e) {
            deleteQuietly(alias);
            throw e;
        }
    }

    /** The prompt allowed it: the new copy waits beside the current one until the next open of its mode. */
    public synchronized void finishEnrol(Step step) throws GeneralSecurityException {
        try {
            step.cipher.updateAAD(step.mode.aad(step.flavour));
            byte[] ct = step.cipher.doFinal(step.secret);
            waiting.put(step.mode, new Waiting(new CopyFile.Copy(step.alias, step.cipher.getIV(), ct, null, step.flavour), digest(step.secret)));
        } catch (GeneralSecurityException | RuntimeException e) {
            deleteQuietly(step.alias);
            throw e;
        } finally {
            Arrays.fill(step.secret, (byte) 0);
        }
    }

    /** The copy to open, a waiting new one first; null when there is none or its key is gone (Missing). */
    public synchronized Step beginOpen(Mode mode) throws GeneralSecurityException, IOException {
        if (mode == Mode.OWN_CODE) throw new IllegalArgumentException("own-code opens with verifyCode");
        Waiting w = waiting.get(mode);
        CopyFile.Copy copy = w != null ? w.copy : CopyFile.read(dir).copies.get(mode);
        if (copy == null) return null;
        try {
            return new Step(mode, false, keys.decrypter(copy.alias, copy.iv), copy.alias, copy, w != null, null, copy.flavour);
        } catch (KeyStoreLike.KeyGone gone) {
            if (w != null) dropWaiting(mode);
            return null;                        // an invalidated key: Missing, and the copy stays until removed
        }
    }

    /** The prompt allowed it: the key, after which a waiting copy has replaced the old one. */
    public synchronized Opened finishOpen(Step step) throws GeneralSecurityException, IOException {
        byte[] key;
        try {
            step.cipher.updateAAD(step.mode.aad(step.copy.flavour));
            key = step.cipher.doFinal(step.copy.ct);
        } catch (AEADBadTagException damaged) {
            if (step.waiting) dropWaiting(step.mode);
            return Opened.missing();
        } catch (GeneralSecurityException | RuntimeException e) {
            if (step.waiting) dropWaiting(step.mode);
            throw e;
        }
        if (!step.copy.flavour.fits(key)) {
            Arrays.fill(key, (byte) 0);
            if (step.waiting) dropWaiting(step.mode);
            return Opened.missing();
        }
        if (!step.waiting) return Opened.key(step.copy.flavour, key);
        Waiting w = waiting.remove(step.mode);
        if (w == null || w.copy != step.copy || !MessageDigest.isEqual(w.digest, digest(key))) {
            Arrays.fill(key, (byte) 0);
            if (w != null) deleteQuietly(w.copy.alias);
            return Opened.missing();
        }
        try {
            promote(step.mode, w.copy);
        } catch (IOException e) {
            Arrays.fill(key, (byte) 0);
            throw e;
        }
        return Opened.key(w.copy.flavour, key);
    }

    /** The person backed out of the prompt, or it failed: a new key goes, a waiting copy goes, a current copy stays. */
    public synchronized Opened cancelled(Step step) {
        if (step.enrol) {
            Arrays.fill(step.secret, (byte) 0);
            deleteQuietly(step.alias);
        } else if (step.waiting) {
            dropWaiting(step.mode);
        }
        return Opened.cancelled();
    }

    /** Checks the own code and opens its copy. The count is written before the code is compared. */
    public synchronized CodeCheck verifyCode(String code) throws GeneralSecurityException, IOException {
        Waiting w = waiting.remove(Mode.OWN_CODE);
        if (w != null) {
            byte[] key = openCodeQuietly(w.copy, code);
            if (key == null || !MessageDigest.isEqual(w.digest, digest(key))) {
                if (key != null) Arrays.fill(key, (byte) 0);
                deleteQuietly(w.copy.alias);
                return CodeCheck.missing();          // the new code never took; the old one still opens
            }
            try {
                promote(Mode.OWN_CODE, w.copy);
            } catch (IOException e) {
                Arrays.fill(key, (byte) 0);
                throw e;
            }
            return CodeCheck.key(w.copy.flavour, key);
        }
        CopyFile.State state = CopyFile.read(dir);
        CopyFile.Copy copy = state.copies.get(Mode.OWN_CODE);
        if (copy == null) return CodeCheck.missing();
        state.wrongTries += 1;
        CopyFile.write(dir, state);                   // counted, and on disk, before the code is compared
        byte[] key;
        try {
            key = openCode(copy, code);
        } catch (KeyStoreLike.KeyGone gone) {
            return CodeCheck.missing();
        }
        if (key == null) {
            int left = MAX_CODE_TRIES - state.wrongTries;
            if (left > 0) return CodeCheck.wrong(left);
            CopyFile.Copy finger = state.copies.remove(Mode.FINGERPRINT);
            state.copies.remove(Mode.OWN_CODE);
            dropWaiting(Mode.FINGERPRINT);
            CopyFile.write(dir, state);
            deleteQuietly(copy.alias);
            if (finger != null) deleteQuietly(finger.alias);
            return CodeCheck.wrong(0);
        }
        state.wrongTries = 0;
        try {
            CopyFile.write(dir, state);
        } catch (IOException e) {
            Arrays.fill(key, (byte) 0);
            throw e;
        }
        return CodeCheck.key(copy.flavour, key);
    }

    /** Deletes a mode's copy, then its key. Throws if the copy couldn't be removed; removing a mode that isn't there does nothing. */
    public synchronized void remove(Mode mode) throws IOException {
        dropWaiting(mode);
        CopyFile.State state = CopyFile.read(dir);
        CopyFile.Copy copy = state.copies.remove(mode);
        if (copy == null) return;
        CopyFile.write(dir, state);                   // if this fails, the copy is still on the phone, and the caller is told
        deleteQuietly(copy.alias);                    // a key without its copy opens nothing; a refused one is swept at the next start
    }

    /** Deletes this app's keys that no copy uses: left by a process that ended mid-change, or refused once. */
    public synchronized void sweep() {
        try {
            Set<String> used = new HashSet<>();
            for (CopyFile.Copy c : CopyFile.read(dir).copies.values()) used.add(c.alias);
            for (Waiting w : waiting.values()) used.add(w.copy.alias);
            for (String alias : keys.aliases()) if (alias.startsWith(ALIAS_PREFIX) && !used.contains(alias)) deleteQuietly(alias);
        } catch (IOException | GeneralSecurityException | RuntimeException e) {
            // tried again at the next start
        }
    }

    private void promote(Mode mode, CopyFile.Copy copy) throws IOException {
        CopyFile.State state = CopyFile.read(dir);
        CopyFile.Copy old = state.copies.put(mode, copy);
        if (mode == Mode.OWN_CODE) state.wrongTries = 0;
        try {
            CopyFile.write(dir, state);               // the swap is this one rename
        } catch (IOException e) {
            deleteQuietly(copy.alias);
            throw e;
        }
        if (old != null && !old.alias.equals(copy.alias)) deleteQuietly(old.alias);
    }

    private String nextAlias(Mode mode) throws IOException {
        CopyFile.Copy current = CopyFile.read(dir).copies.get(mode);
        String first = ALIAS_PREFIX + mode.letter + ".0";
        return current != null && current.alias.equals(first) ? ALIAS_PREFIX + mode.letter + ".1" : first;
    }

    private byte[] codeKey(String alias, String code, byte[] salt) throws GeneralSecurityException {
        byte[] typed = code.getBytes(StandardCharsets.UTF_8);
        byte[] input = Arrays.copyOf(typed, typed.length + salt.length);
        System.arraycopy(salt, 0, input, typed.length, salt.length);
        byte[] mac = keys.hmac(alias, input);
        try {
            return Hkdf.sha256(mac, salt, CODE_INFO, KEY_BYTES);
        } finally {
            Arrays.fill(typed, (byte) 0);
            Arrays.fill(input, (byte) 0);
            Arrays.fill(mac, (byte) 0);
        }
    }

    /** What the copy holds, or null for a wrong code; throws KeyGone if the code key is gone. */
    private byte[] openCode(CopyFile.Copy copy, String code) throws GeneralSecurityException {
        if (code == null) return null;
        byte[] kek = codeKey(copy.alias, code, copy.salt);
        try {
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, new SecretKeySpec(kek, "AES"), new GCMParameterSpec(128, copy.iv));
            cipher.updateAAD(Mode.OWN_CODE.aad(copy.flavour));
            byte[] key = cipher.doFinal(copy.ct);
            if (copy.flavour.fits(key)) return key;
            Arrays.fill(key, (byte) 0);
            return null;
        } catch (AEADBadTagException wrong) {
            return null;
        } finally {
            Arrays.fill(kek, (byte) 0);
        }
    }

    private byte[] openCodeQuietly(CopyFile.Copy copy, String code) {
        try {
            return openCode(copy, code);
        } catch (GeneralSecurityException | RuntimeException e) {
            return null;
        }
    }

    private void dropWaiting(Mode mode) {
        Waiting w = waiting.remove(mode);
        if (w != null) deleteQuietly(w.copy.alias);
    }

    private void deleteQuietly(String alias) {
        try {
            keys.delete(alias);
        } catch (GeneralSecurityException | RuntimeException e) {
            // swept at the next start
        }
    }

    private static void checkSecret(Flavour flavour, byte[] secret) {
        if (flavour == null) throw new IllegalArgumentException("a copy has a flavour");
        if (!flavour.fits(secret)) throw new IllegalArgumentException("a master key is 32 bytes, a data payload 1 to 4096");
    }

    private byte[] randomBytes(int n) {
        byte[] b = new byte[n];
        random.nextBytes(b);
        return b;
    }

    private static byte[] digest(byte[] bytes) {
        try {
            return MessageDigest.getInstance("SHA-256").digest(bytes);
        } catch (GeneralSecurityException e) {
            throw new IllegalStateException(e);
        }
    }
}
