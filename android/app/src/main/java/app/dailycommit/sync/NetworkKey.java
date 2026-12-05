package app.dailycommit.sync;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

/**
 * Which network the phone is on, as a key that stays the same each time it joins that network and differs between
 * networks (D-52a: "this network inspects secure traffic" is told once per network). Made from what the system says
 * of the network without any location permission: its kind (Wi-Fi, mobile), its proxy, its DNS servers, its search
 * domains and its private DNS name. Only a digest leaves here (SHA-256, the first 16 bytes as hex): it names nothing.
 */
final class NetworkKey {
    private NetworkKey() { }

    static String of(String transport, String proxy, List<String> dnsServers, String domains, String privateDns) {
        List<String> dns = new ArrayList<>(dnsServers == null ? Collections.emptyList() : dnsServers);
        Collections.sort(dns);
        StringBuilder b = new StringBuilder("dc-network-1");
        for (String part : new String[] { transport, proxy, String.join(",", dns), domains, privateDns }) {
            String p = part == null ? "" : part;
            b.append('\n').append(p.length()).append(':').append(p);
        }
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(b.toString().getBytes(StandardCharsets.UTF_8));
            StringBuilder hex = new StringBuilder();
            for (int i = 0; i < 16; i++) hex.append(Character.forDigit((digest[i] >> 4) & 15, 16)).append(Character.forDigit(digest[i] & 15, 16));
            return hex.toString();
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException("SHA-256");
        }
    }
}
