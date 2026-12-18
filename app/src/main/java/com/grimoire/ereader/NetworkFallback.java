package com.grimoire.ereader;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkRequest;
import android.os.SystemClock;
import android.util.Log;

import org.json.JSONException;
import org.json.JSONObject;

/**
 * Mobile data for a download whose Wi-Fi has stopped reaching the internet.
 *
 * A build left overnight on Wi-Fi stops when the router is still there but the
 * line behind it is not: Android keeps Wi-Fi as the phone's network, every page
 * times out, and the build waits out its tries and stops. With "Use mobile data
 * if Wi-Fi drops" ticked in Build, the download asks here, once, for the phone's
 * mobile data instead, and carries on over it -- at the reader's own delay, one
 * page at a time as before. Nothing is asked of the site that would not have
 * been asked over Wi-Fi.
 *
 * Asked only when it can help:
 *  - Wi-Fi is the phone's network and Android, asked to look again, finds it
 *    has no internet. A site down or slow over working Wi-Fi is the site's
 *    trouble, and mobile data would not mend it: answered "wifi_ok".
 *  - Mobile data is there to have. Turned off, no SIM, no signal: Android
 *    offers no such network within NETWORK_WAIT_MS and it is answered
 *    "no_mobile" -- and the download goes on exactly as it did before this
 *    existed (a pause, one more try, Overnight's 15 minutes).
 *
 * Never two networks at once: the whole app moves to mobile data (the hidden
 * browser too -- a WebView has no network of its own to set), and back to the
 * phone's own network once Wi-Fi has had the internet again for WIFI_BACK_MS,
 * when the download is done, or when mobile data goes away.
 */
final class NetworkFallback {

    private static final String TAG = "GrimoireNet";
    /** How long Android is given to offer mobile data before it counts as off. */
    private static final int NETWORK_WAIT_MS = 10000;
    /** How long Android is given to look at Wi-Fi again after a page could not reach the site. */
    private static final long RECHECK_MS = 8000;
    private static final long RECHECK_POLL_MS = 500;
    /** Wi-Fi with the internet this long, unbroken, before the app goes back to it: no flapping. */
    static final long WIFI_BACK_MS = 60000;

    private final ConnectivityManager connectivity;
    private final Object lock = new Object();

    private Network mobile;                         // the network the app is bound to, or null
    private ConnectivityManager.NetworkCallback mobileCallback;
    private ConnectivityManager.NetworkCallback wifiCallback;
    private long wifiGoodSince;                     // elapsedRealtime Wi-Fi was last seen validated, 0: not
    private boolean asking;

    NetworkFallback(Context context) {
        connectivity = (ConnectivityManager) context.getSystemService(Context.CONNECTIVITY_SERVICE);
    }

    interface Answer {
        void with(String json);
    }

    /** Where the app's pages go now, for the progress line: "mobile", "wifi", "other", "none". */
    String state() {
        synchronized (lock) {
            if (mobile != null) return "mobile";
        }
        if (connectivity == null) return "none";
        NetworkCapabilities caps = connectivity.getNetworkCapabilities(connectivity.getActiveNetwork());
        if (caps == null) return "none";
        if (caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) return "wifi";
        if (caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)) return "mobile_default";
        return "other";
    }

    /**
     * Move the app to mobile data if Wi-Fi has no internet and mobile data can be had.
     * Blocks for up to RECHECK_MS + NETWORK_WAIT_MS: called off the main thread.
     * Answers {"ok":true,"on":"mobile"} or {"ok":false,"why":"..."}.
     */
    void useMobileData(Answer answer) {
        synchronized (lock) {
            if (mobile != null) { answer.with(result(true, "already")); return; }
            if (asking) { answer.with(result(false, "busy")); return; }
            asking = true;
        }
        try {
            if (connectivity == null) { answer.with(result(false, "no_mobile")); return; }
            Network active = connectivity.getActiveNetwork();
            NetworkCapabilities caps = active == null ? null : connectivity.getNetworkCapabilities(active);
            // Android has already moved the phone to mobile data, or the phone is on something
            // else (Ethernet, a VPN over it): nothing for the app to change.
            if (caps != null && !caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) {
                answer.with(result(false, caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) ? "on_mobile" : "not_wifi"));
                return;
            }
            // On Wi-Fi: is it the Wi-Fi, or the site? Android is asked to look again
            // (its own check, not a request of the app's), and given a moment to.
            if (active != null && caps != null && caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)) {
                connectivity.reportNetworkConnectivity(active, false);
                long until = SystemClock.elapsedRealtime() + RECHECK_MS;
                boolean good = true;
                while (SystemClock.elapsedRealtime() < until) {
                    SystemClock.sleep(RECHECK_POLL_MS);
                    NetworkCapabilities now = connectivity.getNetworkCapabilities(active);
                    if (now == null || !now.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)) { good = false; break; }
                }
                if (good) { answer.with(result(false, "wifi_ok")); return; }
            }
            answer.with(askForMobile());
        } finally {
            synchronized (lock) { asking = false; }
        }
    }

    private String askForMobile() {
        final java.util.concurrent.CountDownLatch done = new java.util.concurrent.CountDownLatch(1);
        final Network[] got = new Network[1];
        NetworkRequest request = new NetworkRequest.Builder()
                .addTransportType(NetworkCapabilities.TRANSPORT_CELLULAR)
                .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                .build();
        ConnectivityManager.NetworkCallback callback = new ConnectivityManager.NetworkCallback() {
            @Override
            public void onAvailable(Network network) {
                got[0] = network;
                done.countDown();
            }

            @Override
            public void onUnavailable() {
                done.countDown();
            }

            @Override
            public void onLost(Network network) {
                // Mobile data turned off or out of signal while in use: back to the phone's own network.
                synchronized (lock) {
                    if (!network.equals(mobile)) return;
                }
                Log.i(TAG, "Mobile data went away; back to the phone's own network");
                release();
            }
        };
        try {
            connectivity.requestNetwork(request, callback, NETWORK_WAIT_MS);
        } catch (RuntimeException e) {
            // No permission in an old build, or too many requests outstanding.
            Log.w(TAG, "Could not ask for mobile data", e);
            return result(false, "no_mobile");
        }
        try {
            done.await(NETWORK_WAIT_MS + 2000, java.util.concurrent.TimeUnit.MILLISECONDS);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
        if (got[0] == null) {
            unregister(callback);
            return result(false, "no_mobile");
        }
        if (!connectivity.bindProcessToNetwork(got[0])) {
            unregister(callback);
            return result(false, "no_mobile");
        }
        synchronized (lock) {
            mobile = got[0];
            mobileCallback = callback;
            wifiGoodSince = 0;
        }
        watchWifi();
        Log.i(TAG, "Wi-Fi has no internet; the app is on mobile data");
        return result(true, "mobile");
    }

    /** Wi-Fi watched while the app is away from it, so it can go back. */
    private void watchWifi() {
        NetworkRequest wifi = new NetworkRequest.Builder()
                .addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
                .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                .build();
        ConnectivityManager.NetworkCallback callback = new ConnectivityManager.NetworkCallback() {
            @Override
            public void onCapabilitiesChanged(Network network, NetworkCapabilities caps) {
                boolean good = caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED);
                synchronized (lock) {
                    if (!good) wifiGoodSince = 0;
                    else if (wifiGoodSince == 0) wifiGoodSince = SystemClock.elapsedRealtime();
                }
            }

            @Override
            public void onLost(Network network) {
                synchronized (lock) { wifiGoodSince = 0; }
            }
        };
        try {
            // Only listened to: registerNetworkCallback asks Android to bring up nothing.
            connectivity.registerNetworkCallback(wifi, callback);
            synchronized (lock) { wifiCallback = callback; }
        } catch (RuntimeException e) {
            Log.w(TAG, "Could not watch Wi-Fi", e);
        }
    }

    /**
     * On mobile data, and Wi-Fi has had the internet for WIFI_BACK_MS: back to the
     * phone's own network, and true. Asked between pages, never during one.
     */
    boolean wifiBack() {
        synchronized (lock) {
            if (mobile == null || wifiGoodSince == 0) return false;
            if (SystemClock.elapsedRealtime() - wifiGoodSince < WIFI_BACK_MS) return false;
        }
        Log.i(TAG, "Wi-Fi has the internet again; back to it");
        release();
        return true;
    }

    /** Back to the phone's own network (the download is over). Safe to call at any time. */
    void release() {
        ConnectivityManager.NetworkCallback a;
        ConnectivityManager.NetworkCallback b;
        synchronized (lock) {
            if (mobile == null) return;
            mobile = null;
            a = mobileCallback;
            b = wifiCallback;
            mobileCallback = null;
            wifiCallback = null;
            wifiGoodSince = 0;
        }
        if (connectivity == null) return;
        connectivity.bindProcessToNetwork(null);
        unregister(a);
        unregister(b);
    }

    private void unregister(ConnectivityManager.NetworkCallback callback) {
        if (callback == null || connectivity == null) return;
        try {
            connectivity.unregisterNetworkCallback(callback);
        } catch (RuntimeException ignored) {
            // Already let go (a request that timed out is unregistered by Android).
        }
    }

    private static String result(boolean ok, String why) {
        try {
            return new JSONObject().put("ok", ok).put(ok ? "on" : "why", why).toString();
        } catch (JSONException e) {
            return ok ? "{\"ok\":true}" : "{\"ok\":false}";
        }
    }
}
