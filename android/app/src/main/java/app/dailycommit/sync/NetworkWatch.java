package app.dailycommit.sync;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.LinkProperties;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.ProxyInfo;
import android.net.Uri;
import java.util.ArrayList;
import java.util.List;

/**
 * Hears when the phone's default network changes (D-52a: sync runs again by itself on a new network), only between
 * the page's start and stop, which it asks for while the record is unlocked. It only listens: it never asks for a
 * network, never binds the app to one, and changes nothing about how connections go. Each new network (or the same
 * one joined again) is told once, with its NetworkKey; the first is the network the phone is on at the start.
 */
final class NetworkWatch {

    interface Listener {
        void changed(String key);
    }

    private final Context context;
    private ConnectivityManager.NetworkCallback callback;

    NetworkWatch(Context context) {
        this.context = context;
    }

    synchronized void start(Listener listener) {
        if (callback != null) return;
        ConnectivityManager cm = context.getSystemService(ConnectivityManager.class);
        if (cm == null) return;
        ConnectivityManager.NetworkCallback c = new ConnectivityManager.NetworkCallback() {
            private Network current;
            private String key;

            @Override
            public void onLinkPropertiesChanged(Network network, LinkProperties lp) {
                String k = keyOf(cm, network, lp);
                if (network.equals(current) && k.equals(key)) return;
                current = network;
                key = k;
                listener.changed(k);
            }

            @Override
            public void onLost(Network network) {
                if (network.equals(current)) {
                    current = null;
                    key = null;
                }
            }
        };
        try {
            cm.registerDefaultNetworkCallback(c);
            callback = c;
        } catch (RuntimeException e) {
            // no watch: sync still runs on unlock and after writes
        }
    }

    synchronized void stop() {
        ConnectivityManager.NetworkCallback c = callback;
        callback = null;
        if (c == null) return;
        ConnectivityManager cm = context.getSystemService(ConnectivityManager.class);
        try {
            if (cm != null) cm.unregisterNetworkCallback(c);
        } catch (RuntimeException e) {
            // already gone
        }
    }

    private static String keyOf(ConnectivityManager cm, Network network, LinkProperties lp) {
        NetworkCapabilities caps = cm.getNetworkCapabilities(network);
        String transport = caps == null ? "unknown"
            : caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ? "wifi"
            : caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) ? "cellular"
            : caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) ? "ethernet"
            : caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN) ? "vpn" : "other";
        ProxyInfo p = lp.getHttpProxy();
        String proxy = null;
        if (p != null) {
            Uri pac = p.getPacFileUrl();
            proxy = pac != null && !Uri.EMPTY.equals(pac) ? "pac " + pac : p.getHost() + " " + p.getPort();
        }
        List<String> dns = new ArrayList<>();
        for (Object server : lp.getDnsServers()) dns.add(String.valueOf(server));
        return NetworkKey.of(transport, proxy, dns, lp.getDomains(), lp.getPrivateDnsServerName());
    }
}
