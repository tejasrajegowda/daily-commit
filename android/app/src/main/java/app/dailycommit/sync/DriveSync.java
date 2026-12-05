package app.dailycommit.sync;

import android.accounts.Account;
import android.os.SystemClock;
import androidx.activity.result.ActivityResult;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.IntentSenderRequest;
import androidx.activity.result.contract.ActivityResultContracts;
import app.dailycommit.shell.HandOff;
import app.dailycommit.shell.ShellPlugin;
import app.dailycommit.vault.Codec;
import com.getcapacitor.Bridge;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginHandle;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.google.android.gms.auth.api.identity.AuthorizationClient;
import com.google.android.gms.auth.api.identity.AuthorizationRequest;
import com.google.android.gms.auth.api.identity.AuthorizationResult;
import com.google.android.gms.auth.api.identity.ClearTokenRequest;
import com.google.android.gms.auth.api.identity.Identity;
import com.google.android.gms.auth.api.signin.GoogleSignInAccount;
import com.google.android.gms.common.api.ApiException;
import com.google.android.gms.common.api.CommonStatusCodes;
import com.google.android.gms.common.api.Scope;
import com.google.android.gms.tasks.Tasks;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import org.json.JSONException;

/**
 * The app's one door to the internet (design §7.2): Google's Drive host only, for the app's own hidden
 * folder. The page hands it sealed bytes and file names and gets sealed bytes back; it never sees a
 * key. Tokens come from Play services (AuthorizationClient), asked for exactly the scopes and account
 * the page names, never with earlier grants riding along. Google's consent screen, when needed, is a
 * hand-off our own code started. Every call runs on one thread, in order. Nothing here logs, and
 * nothing here revokes Google's grant (ruling T0-6: a revoke signs every device out).
 */
@CapacitorPlugin(name = "DriveSync")
public class DriveSync extends Plugin {

    private interface Body { void run() throws Exception; }

    private static final long ASK_SECONDS = 30;

    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private AuthorizationClient client;
    private DriveCore core;
    private DriveCore.Grant grant;                     // worker thread only
    private ActivityResultLauncher<IntentSenderRequest> consent;
    private PluginCall waiting;                        // main thread only: the authorize call behind the consent screen
    private boolean dry;                               // worker thread only: the tests app's dry mode is on
    private DriveHttp stand;                           // worker thread only: dry mode's Drive held in memory
    private NetworkWatch network;

    @Override
    public void load() {
        client = Identity.getAuthorizationClient(getContext());
        core = live();
        network = new NetworkWatch(getContext());
        // Registered while the bridge is being built, before the activity starts, as Android requires.
        consent = getBridge().registerForActivityResult(new ActivityResultContracts.StartIntentSenderForResult(), this::consented);
    }

    /**
     * The activity is going (an overlay change or the system ending it). Calls of the old page still queued
     * are dropped and the one running is interrupted, so nothing runs on for a page that is gone; the thread
     * ends, and the token held by this instance goes with it. The network watch stops too. The new activity's
     * DriveSync starts empty.
     */
    @Override
    protected void handleOnDestroy() {
        worker.shutdownNow();
        network.stop();
    }

    /**
     * { on } (D-52a): on, the page hears "network" { network: key } each time the phone's default network changes (the
     * first: the network it is on now), so sync can run again by itself; off, it stops hearing. The page asks for it
     * only while the record is unlocked, so nothing runs while locked; a recreated activity stops it too.
     */
    @PluginMethod
    public void watchNetwork(PluginCall call) {
        if (Boolean.TRUE.equals(call.getBoolean("on", false))) {
            network.start(key -> {
                JSObject o = new JSObject();
                o.put("network", key);
                notifyListeners("network", o);
            });
        } else {
            network.stop();
        }
        call.resolve();
    }

    /** { interactive, scopes, account? } → { kind: "ready", account } or { kind: "auth" | "offline" | "refused" }. */
    @PluginMethod
    public void authorize(PluginCall call) {
        run(call, () -> {
            boolean interactive = Boolean.TRUE.equals(call.getBoolean("interactive", false));
            DriveCore.Grant asked = DriveCore.Grant.of(strings(call.getArray("scopes")), call.getString("account"));
            grant = asked;
            core.useToken(null);
            if (dry) {                                    // the tests app's dry mode: no Play services, a made-up token
                core.useToken(DRY_TOKEN);
                JSObject out = kind("ready");
                out.put("account", JSObject.NULL);
                call.resolve(out);
                return;
            }
            AuthorizationResult result;
            try {
                result = ask(asked);
            } catch (DriveCore.Failed f) {
                call.resolve(kind(f.kind.id()));
                return;
            }
            if (!result.hasResolution()) {
                ready(call, result);
                return;
            }
            if (!interactive || result.getPendingIntent() == null) {
                call.resolve(kind("auth"));
                return;
            }
            getActivity().runOnUiThread(() -> {
                if (waiting != null) {
                    call.reject("Already asking.", "refused");
                    return;
                }
                waiting = call;
                HandOff.begin(SystemClock.elapsedRealtime());
                try {
                    consent.launch(new IntentSenderRequest.Builder(result.getPendingIntent()).build());
                } catch (RuntimeException e) {
                    waiting = null;
                    endHandOff();
                    call.resolve(kind("auth"));
                }
            });
        });
    }

    /** → { files: [{ id, name, size }] }, every file of the app's folder. */
    @PluginMethod
    public void list(PluginCall call) {
        run(call, () -> {
            JSArray files = new JSArray();
            for (DriveCore.FileInfo f : core.list()) {
                JSObject o = new JSObject();
                o.put("id", f.id);
                o.put("name", f.name);
                o.put("size", f.size);
                files.put(o);
            }
            JSObject out = new JSObject();
            out.put("files", files);
            call.resolve(out);
        });
    }

    /** { count } → { ids } */
    @PluginMethod
    public void generateIds(PluginCall call) {
        run(call, () -> {
            JSArray ids = new JSArray();
            for (String id : core.generateIds(call.getInt("count", 0))) ids.put(id);
            JSObject out = new JSObject();
            out.put("ids", ids);
            call.resolve(out);
        });
    }

    /** { id, name, bytes } → { result: "created" | "exists" } */
    @PluginMethod
    public void create(PluginCall call) {
        run(call, () -> {
            boolean made = core.create(call.getString("id"), call.getString("name"), bytes(call));
            JSObject out = new JSObject();
            out.put("result", made ? "created" : "exists");
            call.resolve(out);
        });
    }

    /** { id, bytes } */
    @PluginMethod
    public void update(PluginCall call) {
        run(call, () -> {
            core.update(call.getString("id"), bytes(call));
            call.resolve();
        });
    }

    /** { id } → { bytes } */
    @PluginMethod
    public void read(PluginCall call) {
        run(call, () -> {
            JSObject out = new JSObject();
            out.put("bytes", Codec.toBase64url(core.read(call.getString("id"))));
            call.resolve(out);
        });
    }

    /** { id }: deleted for good; already gone is done. */
    @PluginMethod
    public void remove(PluginCall call) {
        run(call, () -> {
            core.remove(call.getString("id"));
            call.resolve();
        });
    }

    /** Forgets the held token and the grant asked for. Google's grant stays: nothing here revokes it. */
    @PluginMethod
    public void forget(PluginCall call) {
        run(call, () -> {
            core.forget();
            grant = null;
            call.resolve();
        });
    }

    /**
     * { on } — the tests app's dry switch (Task 4.4): on, every call goes to a Drive held in memory and
     * nothing is opened (no connection, no Play services); off, back to Google. The release app carries
     * no stand-in (DryGate there has none), so it refuses; the APK check refuses a release that has one.
     * Either way the held token and the grant asked for are dropped.
     */
    @PluginMethod
    public void dry(PluginCall call) {
        run(call, () -> {
            DriveHttp stand = DryGate.stand();
            if (stand == null) throw new DriveCore.Failed(DriveCore.Kind.REFUSED);
            boolean on = Boolean.TRUE.equals(call.getBoolean("on", false));
            grant = null;
            dry = on;
            this.stand = on ? stand : null;
            core = on ? new DriveCore(stand, new MadeUpTokens(), ms -> { }, new SecureRandom()) : live();
            call.resolve();
        });
    }

    /**
     * { load? } → { folder } — the tests app's dry Drive as one text, for the two-device check's host relay
     * (Task 6.2): with `load`, the folder is first replaced by it. Refused unless dry mode is on (the release
     * app has no stand-in, and its gate can neither dump nor load one).
     */
    @PluginMethod
    public void dryFolder(PluginCall call) {
        run(call, () -> {
            if (!dry || stand == null) throw new DriveCore.Failed(DriveCore.Kind.REFUSED);
            String load = call.getString("load");
            if (load != null) DryGate.load(stand, load);
            JSObject out = new JSObject();
            out.put("folder", DryGate.dump(stand));
            call.resolve(out);
        });
    }

    private DriveCore live() {
        return new DriveCore(new DriveHttp.Https(), new PlayTokens(), Thread::sleep, new SecureRandom());
    }

    private static final String DRY_TOKEN = "dry";

    /** Dry mode's tokens: always the same made-up one; nothing to forget. */
    private static final class MadeUpTokens implements DriveCore.Tokens {
        @Override public String token() { return DRY_TOKEN; }
        @Override public void clear(String token) { }
    }

    // ---- Play services ----

    /** Asks Play services for the grant without a screen; the answer may say a screen is needed. Worker thread only. */
    private AuthorizationResult ask(DriveCore.Grant g) throws DriveCore.Failed {
        List<Scope> scopes = new ArrayList<>();
        for (String s : g.scopes) scopes.add(new Scope(s));
        AuthorizationRequest.Builder b = AuthorizationRequest.builder()
            .setRequestedScopes(scopes)
            .setOptOutIncludingGrantedScopes(g.optOutIncludingGrantedScopes);
        if (g.account != null) b.setAccount(new Account(g.account, "com.google"));
        try {
            return Tasks.await(client.authorize(b.build()), ASK_SECONDS, TimeUnit.SECONDS);
        } catch (ExecutionException e) {
            Throwable cause = e.getCause();
            int status = cause instanceof ApiException api ? api.getStatusCode() : -1;
            if (status == CommonStatusCodes.NETWORK_ERROR || status == CommonStatusCodes.TIMEOUT) throw new DriveCore.Failed(DriveCore.Kind.OFFLINE);
            if (status == CommonStatusCodes.DEVELOPER_ERROR) throw new DriveCore.Failed(DriveCore.Kind.REFUSED);
            throw new DriveCore.Failed(DriveCore.Kind.AUTH);
        } catch (TimeoutException e) {
            throw new DriveCore.Failed(DriveCore.Kind.OFFLINE);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new DriveCore.Failed(DriveCore.Kind.OFFLINE);
        }
    }

    /** The tokens DriveCore asks for: silent only. Without a grant asked by the page, there is none. */
    private final class PlayTokens implements DriveCore.Tokens {
        @Override
        public String token() throws DriveCore.Failed {
            DriveCore.Grant g = grant;
            if (g == null) throw new DriveCore.Failed(DriveCore.Kind.AUTH);
            AuthorizationResult r = ask(g);
            if (r.hasResolution() || r.getAccessToken() == null) throw new DriveCore.Failed(DriveCore.Kind.AUTH);
            return r.getAccessToken();
        }

        @Override
        public void clear(String token) {
            try {
                Tasks.await(client.clearToken(ClearTokenRequest.builder().setToken(token).build()), ASK_SECONDS, TimeUnit.SECONDS);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            } catch (Exception e) {
                // Not cleared on Play services' side: the next ask may hand the same token back, and its 401 ends in "auth".
            }
        }
    }

    /** Google's consent screen answered (main thread). */
    private void consented(ActivityResult answer) {
        endHandOff();
        PluginCall call = waiting;
        waiting = null;
        if (call == null) return;                         // the app was ended while the screen was up: nothing waits
        run(call, () -> {
            AuthorizationResult result;
            try {
                result = client.getAuthorizationResultFromIntent(answer.getData());
            } catch (ApiException | RuntimeException e) {
                call.resolve(kind("auth"));               // backed out: sync stays off
                return;
            }
            ready(call, result);
        });
    }

    /** Worker thread: the token is held for the next call; the page learns the account it is for, if Google says. */
    private void ready(PluginCall call, AuthorizationResult result) {
        String token = result.getAccessToken();
        if (token == null) {
            call.resolve(kind("auth"));
            return;
        }
        core.useToken(token);
        GoogleSignInAccount account = result.toGoogleSignInAccount();
        JSObject out = kind("ready");
        out.put("account", account == null || account.getEmail() == null ? JSObject.NULL : account.getEmail());
        // the scopes Google says this grant holds (names only): the emulator check reads them to see that only
        // drive.appdata came with the token and no earlier grant rode along (0.3.0 ask A8); the app ignores them
        JSArray granted = new JSArray();
        for (String s : result.getGrantedScopes()) granted.put(s);
        out.put("granted", granted);
        call.resolve(out);
    }

    // ---- the bridge ----

    /** The shell is the one place a hand-off ends. If it is not loaded, the mark still ends. */
    private void endHandOff() {
        Bridge bridge = getBridge();
        PluginHandle handle = bridge == null ? null : bridge.getPlugin("Shell");
        if (handle != null && handle.getInstance() instanceof ShellPlugin shell) {
            shell.endHandOff();
            return;
        }
        HandOff.end();
    }

    private void run(PluginCall call, Body body) {
        worker.execute(() -> {
            try {
                body.run();
            } catch (DriveCore.Failed f) {
                call.reject("Drive: " + f.kind.id(), f.kind.id());
            } catch (Exception e) {
                call.reject("Drive: refused", DriveCore.Kind.REFUSED.id());
            }
        });
    }

    private static byte[] bytes(PluginCall call) throws DriveCore.Failed {
        String b = call.getString("bytes");
        if (b == null) throw new DriveCore.Failed(DriveCore.Kind.REFUSED);
        try {
            return Codec.fromBase64url(b);
        } catch (IllegalArgumentException e) {
            throw new DriveCore.Failed(DriveCore.Kind.REFUSED);
        }
    }

    private static List<String> strings(JSArray array) throws DriveCore.Failed {
        if (array == null) throw new DriveCore.Failed(DriveCore.Kind.REFUSED);
        try {
            List<String> out = new ArrayList<>();
            for (int i = 0; i < array.length(); i++) {
                Object v = array.get(i);
                if (!(v instanceof String s)) throw new DriveCore.Failed(DriveCore.Kind.REFUSED);
                out.add(s);
            }
            return out;
        } catch (JSONException e) {
            throw new DriveCore.Failed(DriveCore.Kind.REFUSED);
        }
    }

    private static JSObject kind(String kind) {
        JSObject out = new JSObject();
        out.put("kind", kind);
        return out;
    }
}
