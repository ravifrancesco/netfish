package app.netfish.tv;

import android.app.Activity;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.PictureInPictureParams;
import android.app.RemoteAction;
import android.content.ActivityNotFoundException;
import android.content.BroadcastReceiver;
import android.content.Intent;
import android.app.UiModeManager;
import android.content.Context;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.content.pm.ActivityInfo;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.drawable.Icon;
import android.media.AudioManager;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.SystemClock;
import android.provider.Settings;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.view.inputmethod.InputMethodManager;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;

import androidx.annotation.OptIn;
import androidx.annotation.RequiresApi;
import androidx.core.content.ContextCompat;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.ui.PlayerView;

import org.json.JSONException;
import org.json.JSONObject;
import org.json.JSONTokener;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.Proxy;
import java.net.URL;

/**
 * Netfish for Android: phones, tablets, Fire TV and Android TV. A full-screen
 * web view of the Netfish server on your network (on TVs in its TV mode, for
 * the remote). The app only remembers the server address; everything else
 * comes from the server, so updating the Netfish container updates the app
 * too. Films play in ExoPlayer underneath the page (see VideoEngine), with
 * Netfish's own player controls on top. Phones and tablets can download films
 * to watch offline (see OfflineStore).
 */
@OptIn(markerClass = UnstableApi.class)
public class MainActivity extends Activity {
    private static final String SETUP = "file:///android_asset/setup.html";
    private static final String LOADING = "file:///android_asset/loading.html";

    private WebView web;
    private VideoEngine video;
    private OfflineStore offline;
    private Updater updater;
    private CastEngine cast;
    private boolean castReady;
    private SharedPreferences prefs;
    private boolean tv;
    private volatile String currentUrl = "";
    private String returnUrl;
    private boolean forgetHistory;
    private View splash;
    /** Phones and tablets: a film carries on in a small window when you leave the app (picture in picture). */
    private boolean pip;
    /** Away from home: WireGuard inside the app, when the server doesn't answer directly. */
    private Tunnel tunnel;
    /** A page waiting for the file someone's choosing. */
    private ValueCallback<Uri[]> chosen;
    private static final int CHOOSE_FILE = 7;
    private BroadcastReceiver pipButtons;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        prefs = getSharedPreferences("netfish", MODE_PRIVATE);
        tunnel = new Tunnel(this, prefs);
        UiModeManager modes = (UiModeManager) getSystemService(UI_MODE_SERVICE);
        tv = modes.getCurrentModeType() == Configuration.UI_MODE_TYPE_TELEVISION
                || getPackageManager().hasSystemFeature(PackageManager.FEATURE_LEANBACK);
        setVolumeControlStream(AudioManager.STREAM_MUSIC);
        if (tv) {
            getWindow().addFlags(WindowManager.LayoutParams.FLAG_FULLSCREEN);
        } else {
            getWindow().setStatusBarColor(0xff06080b);
            getWindow().setNavigationBarColor(0xff06080b);
            offline = new OfflineStore(this);
        }
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG);

        // The film (ExoPlayer) at the bottom, the Netfish page on top: see-through while a film plays.
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(0xff06080b);
        PlayerView playerView = new PlayerView(this);
        // Black around the picture, not the app's dark blue: on an OLED screen, off.
        playerView.setBackgroundColor(Color.BLACK);
        web = new WebView(this);
        web.setBackgroundColor(Color.TRANSPARENT);
        web.setFocusable(true);
        web.setFocusableInTouchMode(true);
        root.addView(playerView, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        root.addView(web, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        // The fish on top until the first page has drawn: on a slow TV box the web view takes seconds.
        splash = new View(this);
        splash.setBackgroundResource(R.drawable.splash);
        root.addView(splash, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        setContentView(root);
        // Whether the on-screen keyboard is open, for Back (see dispatchKeyEvent).
        if (Build.VERSION.SDK_INT >= 30) {
            getWindow().getDecorView().setOnApplyWindowInsetsListener((v, insets) -> {
                boolean open = insets.isVisible(WindowInsets.Type.ime());
                if (keyboardOpen && !open) keyboardClosedAt = SystemClock.uptimeMillis();
                keyboardOpen = open;
                return v.onApplyWindowInsets(insets);
            });
        }
        video = new VideoEngine(this, playerView, state ->
                web.evaluateJavascript("window.__netfishVideo&&window.__netfishVideo(" + state + ")", null));
        video.setActiveListener(this::filmShowing);
        pip = !tv && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && getPackageManager().hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE);
        if (pip && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) startPip();
        if (offline != null) {
            offline.setListener(list -> web.evaluateJavascript("window.__netfishOfflineChanged&&window.__netfishOfflineChanged(" + list + ")", null));
        }
        updater = new Updater(this, tv, event -> web.evaluateJavascript("window.__netfishUpdate&&window.__netfishUpdate(" + event + ")", null));
        // Chromecast (phones and tablets with Google Play services).
        cast = new CastEngine(this, state -> runOnUiThread(() ->
                web.evaluateJavascript("window.__netfishCast&&window.__netfishCast(" + state + ")", null)));
        castReady = !tv && cast.start();
        // Home or away as the network changes (Wi-Fi to mobile data): the tunnel on or off, no reload.
        ConnectivityManager networks = getSystemService(ConnectivityManager.class);
        if (networks != null) {
            networks.registerDefaultNetworkCallback(new ConnectivityManager.NetworkCallback() {
                @Override
                public void onAvailable(Network network) {
                    reroute();
                }
            });
        }

        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        // Pages fit the screen as they are: no pinch zoom (Netfish's pages size themselves).
        settings.setSupportZoom(false);
        settings.setBuiltInZoomControls(false);
        settings.setDisplayZoomControls(false);
        // TVs: "NetfishTV" switches the interface to TV mode (remote-control navigation).
        settings.setUserAgentString(settings.getUserAgentString() + (tv ? " NetfishTV/" : " NetfishAndroid/") + BuildConfig.NETFISH_VERSION);

        Bridge bridge = new Bridge();
        web.addJavascriptInterface(bridge, "NetfishAndroid");
        web.addJavascriptInterface(bridge, "NetfishTV"); // the name earlier versions used
        web.setWebChromeClient(new WebChromeClient() {
            // A page's "choose a file" (Settings → Away from home: a WireGuard file): Android's own picker.
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (chosen != null) chosen.onReceiveValue(null);
                chosen = callback;
                try {
                    startActivityForResult(new Intent(Intent.ACTION_GET_CONTENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*"), CHOOSE_FILE);
                } catch (ActivityNotFoundException e) {
                    // (A TV without a file picker: pasting is the way there.)
                    chosen.onReceiveValue(null);
                    chosen = null;
                }
                return true;
            }
        });
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                String url = request.getUrl().toString();
                String server = server();
                // Stay on the Netfish server (and the app's own pages).
                if (url.startsWith("file:///android_asset/") || url.startsWith(OfflineStore.ORIGIN) || (server != null && url.startsWith(server))) return false;
                // Anything else (IMDb, What's new…) opens in the browser, where there is one.
                if (request.isForMainFrame() && (url.startsWith("https://") || url.startsWith("http://"))) {
                    try {
                        startActivity(new Intent(Intent.ACTION_VIEW, request.getUrl()));
                    } catch (android.content.ActivityNotFoundException ignored) {
                        // TVs often have no browser
                    }
                }
                return true;
            }

            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                if (offline != null && OfflineStore.HOST.equals(request.getUrl().getHost())) return offline.serve(request.getUrl(), request.getRequestHeaders());
                return null;
            }

            @Override
            public void onPageStarted(WebView view, String url, Bitmap favicon) {
                currentUrl = url;
                // A new page never keeps a film playing underneath it.
                video.stop();
            }

            @Override
            public void onPageCommitVisible(WebView view, String url) {
                hideSplash(url.startsWith(LOADING));
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                hideSplash(url.startsWith(LOADING));
                if (forgetHistory && !url.startsWith(SETUP)) {
                    // Back from the home screen shouldn't land on the setup page again.
                    forgetHistory = false;
                    view.clearHistory();
                }
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                String url = request.getUrl().toString();
                if (!request.isForMainFrame() || url.startsWith("file:") || url.startsWith(OfflineStore.ORIGIN)) return;
                // The server stopped answering (offline, or away from home): offline mode. TVs have
                // no downloads, so there it's the server's address again.
                if (offline != null) showOffline(offlineMode());
                else showSetup(getString(R.string.error_server_unreachable, server(), error.getDescription()));
            }
        });

        String server = server();
        if (server == null) showSetup(null);
        else start(server);
        web.requestFocus();
    }

    /**
     * The fish while a quick check finds the server (a few seconds at most), then Netfish,
     * or, away from home, the downloads, rather than a blank screen while the web view gives up.
     */
    private void start(String server) {
        // Opened from a notification: straight to that page.
        String path = getIntent() != null ? getIntent().getStringExtra("path") : null;
        String page = path != null && path.startsWith("/") ? server.replaceAll("/+$", "") + path : server;
        web.loadUrl(LOADING);
        new Thread(() -> {
            // Away from home, the loading fish says so: a ring ahead of it, then through it.
            Route route = route(server, () -> runOnUiThread(() -> loadingSays("connecting")));
            runOnUiThread(() -> tunnel.applyToPage(() -> {
                if (isDestroyed()) return;
                forgetHistory = true; // back never lands on the fish
                if (route == Route.AWAY) {
                    // The fish swims into the tunnel (timed from when the page has it); Netfish (#tunnel)
                    // takes the tunnel over and has it come out.
                    loadingSays("connected", () -> web.postDelayed(() -> web.loadUrl(page.contains("#") ? page : page + "#tunnel"), 900));
                } else if (route == Route.HOME) {
                    web.loadUrl(page);
                } else if (offline != null) {
                    showOffline(offlineMode());
                } else {
                    showSetup(getString(R.string.error_server_unreachable, server, getString(R.string.nothing_answered)));
                }
            }));
        }, "netfish-start").start();
    }

    private void loadingSays(String tunnelState) {
        loadingSays(tunnelState, null);
    }

    /** Then: once the page has it. */
    private void loadingSays(String tunnelState, Runnable then) {
        if (!LOADING.equals(currentUrl)) {
            if (then != null) then.run();
            return;
        }
        web.evaluateJavascript("window.netfishTunnel&&window.netfishTunnel('" + tunnelState + "')", then == null ? null : result -> then.run());
    }

    /** How the server answers: directly (at home), through the tunnel (away), or not at all. */
    private enum Route { HOME, AWAY, NONE }

    /**
     * How the server answers: directly (at home), else, away, through the tunnel when there is one,
     * started here (`connecting` first). A tunnel that isn't needed (or doesn't get through) stops.
     * Off the main thread, one at a time (the network changing, Netfish starting and coming back all ask).
     */
    private synchronized Route route(String server, Runnable connecting) {
        // An address that only works at home, off Wi-Fi: the tunnel first (trying it waited seconds on
        // mobile data), and the address itself only if the tunnel doesn't get through (another VPN may reach it).
        if (tunnel.onlyAway(server)) {
            tunnel.note("on mobile data: straight through the tunnel");
            Route away = throughTunnel(server, connecting);
            if (away == Route.NONE && reachableDirectly(server)) {
                tunnel.note("the tunnel didn't get through, the address did");
                return Route.HOME;
            }
            return away;
        }
        if (reachableDirectly(server)) {
            if (tunnel.active()) tunnel.note("at home: the tunnel stops");
            tunnel.stop();
            return Route.HOME;
        }
        return throughTunnel(server, connecting);
    }

    /** Away: through the tunnel when there is one, started here (`connecting` first); stopped if it doesn't get through. */
    private Route throughTunnel(String server, Runnable connecting) {
        if (!tunnel.configured()) return Route.NONE;
        connecting.run();
        boolean wasUp = tunnel.running();
        if (tunnel.start(server) && reachable(server)) return Route.AWAY;
        if (tunnel.running()) {
            // A check that fails (the network changing under it, say) is tried again, then, if it was
            // already up, the tunnel's started afresh once (on the same port); only then stopped.
            tunnel.note("away: the tunnel doesn't get through: again in 2 s");
            try {
                Thread.sleep(2000);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
            if (reachable(server)) return Route.AWAY;
            if (wasUp) {
                tunnel.note("away: still not: the tunnel started afresh");
                tunnel.stop();
                if (tunnel.start(server) && reachable(server)) return Route.AWAY;
            }
            tunnel.note("away: the tunnel doesn't get through: stopped");
        }
        tunnel.stop();
        return Route.NONE;
    }

    /** The page takes what the tunnel did, for Netfish's log. */
    private void tunnelLogToPage() {
        web.evaluateJavascript("window.__netfishTunnelLog&&window.__netfishTunnelLog()", null);
    }

    /** The network changed: the tunnel on or off for it, the page following. */
    private void reroute() {
        String server = server();
        if (server == null || !tunnel.configured()) return;
        new Thread(() -> {
            route(server, () -> {});
            runOnUiThread(() -> tunnel.applyToPage(() -> {}));
        }, "netfish-route").start();
    }

    /**
     * The first page has drawn: the start-up fish goes. Over the loading page, whose fish is in the
     * same place, it lingers a moment so the hand-over can't be seen.
     */
    private void hideSplash(boolean overLoadingFish) {
        if (splash == null) return;
        View gone = splash;
        splash = null;
        gone.animate().alpha(0f).setStartDelay(overLoadingFish ? 300 : 0).setDuration(200)
                .withEndAction(() -> ((ViewGroup) gone.getParent()).removeView(gone));
    }

    private static JSONObject offlineMode() {
        JSONObject target = new JSONObject();
        try {
            target.put("offline", true);
        } catch (JSONException ignored) {
            // can't happen
        }
        return target;
    }

    @Override
    protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request != CHOOSE_FILE || chosen == null) return;
        chosen.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(result, data));
        chosen = null;
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        // The system's installer, about an update started from Settings or Home.
        if (Updater.ACTION_STATUS.equals(intent.getAction())) {
            updater.onStatus(intent);
            return;
        }
        setIntent(intent);
        String path = intent.getStringExtra("path");
        if (path != null && path.startsWith("/")) web.evaluateJavascript("window.__netfishOpen && window.__netfishOpen(" + JSONObject.quote(path) + ")", null);
    }

    // ---------- Notifications ("ready to watch"), phones and tablets ----------

    private static final String NOTICES = "ready";

    private void showNotice(String json) {
        JSONObject notice;
        try {
            notice = new JSONObject(json);
        } catch (JSONException e) {
            return;
        }
        // Android 13 and later ask once; this notice is skipped, the next ones show.
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission("android.permission.POST_NOTIFICATIONS") != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[] {"android.permission.POST_NOTIFICATIONS"}, 7);
            return;
        }
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager == null) return;
        if (Build.VERSION.SDK_INT >= 26) {
            manager.createNotificationChannel(new NotificationChannel(NOTICES, getString(R.string.notice_channel), NotificationManager.IMPORTANCE_DEFAULT));
        }
        String path = notice.optString("path", "/");
        Intent open = new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP).putExtra("path", path);
        PendingIntent tap = PendingIntent.getActivity(this, path.hashCode(), open, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder builder = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(this, NOTICES) : new Notification.Builder(this);
        builder.setSmallIcon(R.drawable.ic_notice)
            .setContentTitle(notice.optString("title", "Netfish"))
            .setContentText(notice.optString("body", ""))
            .setContentIntent(tap)
            .setAutoCancel(true);
        manager.notify(path.hashCode(), builder.build());
    }

    private String server() {
        return prefs.getString("server", null);
    }

    private void showSetup(String error) {
        web.loadUrl(SETUP + (error != null ? "?error=" + Uri.encode(error) : ""));
    }

    private void showOffline(JSONObject target) {
        String server = server();
        if (server != null && currentUrl.startsWith(server)) returnUrl = currentUrl;
        Uri.Builder url = Uri.parse(OfflineStore.ORIGIN + "/offline.html").buildUpon();
        if (target.has("play")) url.appendQueryParameter("play", target.optString("play"));
        if (target.has("show")) url.appendQueryParameter("show", target.optString("show"));
        if (target.has("start")) url.appendQueryParameter("start", String.valueOf(Math.max(0, (int) target.optDouble("start", 0))));
        if (target.optBoolean("offline")) url.appendQueryParameter("offline", "1");
        web.loadUrl(url.toString());
    }

    private void showServer() {
        String server = server();
        if (server == null) {
            showSetup(null);
            return;
        }
        web.loadUrl(returnUrl != null && returnUrl.startsWith(server) ? returnUrl : server);
        returnUrl = null;
    }

    /** When the last film stopped (uptime), for {@link #filmGone}. */
    private long filmStoppedAt;

    /** Phones: a film fills the screen, sideways, without the status bar; back to normal after. */
    private void filmShowing(boolean showing) {
        if (tv) return;
        web.removeCallbacks(filmGone);
        if (showing) {
            film(true);
        } else {
            filmStoppedAt = SystemClock.uptimeMillis();
            web.postDelayed(filmGone, 300);
        }
    }

    /**
     * Back to normal once the page has left the player. The next episode or channel stops one film
     * and starts the next on the same page: staying sideways in between, the phone doesn't turn.
     */
    private final Runnable filmGone = new Runnable() {
        @Override
        public void run() {
            String url = web.getUrl();
            String path = url != null ? Uri.parse(url).getPath() : null;
            boolean player = path != null && (path.startsWith("/watch/") || path.matches("/channels/[^/]+"));
            if (player && SystemClock.uptimeMillis() - filmStoppedAt < 8000) web.postDelayed(this, 250);
            else film(false);
        }
    };

    private void film(boolean showing) {
        setRequestedOrientation(showing ? ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE : ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            WindowInsetsController bars = getWindow().getInsetsController();
            if (bars == null) return;
            if (showing) {
                bars.hide(WindowInsets.Type.systemBars());
                bars.setSystemBarsBehavior(WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
            } else {
                bars.show(WindowInsets.Type.systemBars());
            }
        } else {
            getWindow().getDecorView().setSystemUiVisibility(showing
                    ? View.SYSTEM_UI_FLAG_FULLSCREEN | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                    : View.SYSTEM_UI_FLAG_VISIBLE);
        }
        if (showing) getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        else {
            getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            // The screen's own brightness back, after a swipe changed it.
            WindowManager.LayoutParams attributes = getWindow().getAttributes();
            attributes.screenBrightness = WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE;
            getWindow().setAttributes(attributes);
        }
    }

    // ---------- Back (remote, gesture, Esc) ----------

    /** Back went down here, not in the on-screen keyboard: only then does letting go of it go back. */
    private boolean backDown;
    /** The on-screen keyboard: open now, or when it last closed (uptime). */
    private boolean keyboardOpen;
    private long keyboardClosedAt;

    @Override
    public boolean dispatchKeyEvent(KeyEvent event) {
        // Esc too, for keyboards (and the emulator): the remote's Back button sends KEYCODE_BACK.
        if (event.getKeyCode() == KeyEvent.KEYCODE_BACK || event.getKeyCode() == KeyEvent.KEYCODE_ESCAPE) {
            if (event.getAction() == KeyEvent.ACTION_DOWN && event.getRepeatCount() == 0) {
                // The Back that closes the keyboard can reach the app too (Android 16, while the
                // keyboard slides away): it only closes the keyboard.
                backDown = !keyboardOpen && SystemClock.uptimeMillis() - keyboardClosedAt > 700;
                if (keyboardOpen) ((InputMethodManager) getSystemService(INPUT_METHOD_SERVICE)).hideSoftInputFromWindow(web.getWindowToken(), 0);
            } else if (event.getAction() == KeyEvent.ACTION_UP) {
                if (backDown && !event.isCanceled()) back();
                backDown = false;
            }
            return true;
        }
        return super.dispatchKeyEvent(event);
    }

    /** Back closes whatever is open in the page first, then goes back a page; on Home it leaves the app. */
    private void back() {
        web.evaluateJavascript("(function(){try{return !!(window.netfishBack&&window.netfishBack())}catch(e){return false}})()", handled -> {
            if ("true".equals(handled)) return;
            String url = web.getUrl() == null ? "" : web.getUrl();
            String server = server();
            if (url.startsWith(LOADING)) {
                moveTaskToBack(true);
            } else if (url.startsWith(SETUP)) {
                if (server != null && !url.contains("error=")) web.loadUrl(server);
                else moveTaskToBack(true);
            } else if (url.startsWith(OfflineStore.ORIGIN)) {
                // The downloads page handles its own player; otherwise back to Netfish.
                web.evaluateJavascript("(function(){var p=document.getElementById('player');if(p&&!p.hidden){document.getElementById('close').click();return true}return false})()", closed -> {
                    if (!"true".equals(closed)) showServer();
                });
            } else if (server != null && (url.equals(server) || url.equals(server + "/"))) {
                moveTaskToBack(true);
            } else if (web.canGoBack()) {
                web.goBack();
            } else if (server != null) {
                web.loadUrl(server);
            } else {
                moveTaskToBack(true);
            }
        });
    }

    @Override
    protected void onPause() {
        super.onPause();
        // Into the small window: the film carries on (and the page with it, to say how far it got).
        if (isInPictureInPictureMode()) return;
        pauseAll();
    }

    /** When Netfish went out of sight (for the log: how long it was away). */
    private long hiddenAt;

    @Override
    protected void onStart() {
        super.onStart();
        if (tunnel == null) return;
        if (hiddenAt > 0 && tunnel.active()) {
            long s = (System.currentTimeMillis() - hiddenAt) / 1000;
            tunnel.note("back after " + (s / 60) + " min " + (s % 60) + " s" + (tunnel.running() ? ", the tunnel still running" : ", the tunnel's program had ended"));
        }
        hiddenAt = 0;
        // The tunnel may have been ended while Netfish was in the background (Android ends apps' helper
        // programs then): started again where it was, so the page carries on without reconnecting.
        if (tunnel.active() && !tunnel.running()) {
            new Thread(() -> {
                boolean back = tunnel.revive();
                if (!back) tunnel.note("tunnel: couldn't start it again");
                runOnUiThread(() -> {
                    if (back) tunnel.applyToPage(() -> {});
                    tunnelLogToPage();
                });
            }, "netfish-tunnel-revive").start();
        } else {
            tunnelLogToPage();
        }
    }

    @Override
    protected void onStop() {
        super.onStop();
        if (tunnel != null && tunnel.active()) {
            hiddenAt = System.currentTimeMillis();
            tunnel.note("out of sight, the tunnel up");
        }
        // The small window closed: the film stops with it.
        pauseAll();
    }

    /** Pressing Home mid-film pauses it, like any TV app (phones: unless it goes on in the small window). */
    private void pauseAll() {
        web.evaluateJavascript("document.querySelectorAll('video').forEach(function(v){v.pause()})", null);
        video.pause();
        web.onPause();
    }

    // ---------- Picture in picture (phones and tablets) ----------

    private static final String PIP_ACTION = BuildConfig.APPLICATION_ID + ".PIP";

    @RequiresApi(Build.VERSION_CODES.O)
    private void startPip() {
        video.setChangeListener(this::updatePip);
        // The small window's play/pause button.
        pipButtons = new BroadcastReceiver() {
            @Override
            public void onReceive(Context context, Intent intent) {
                video.command(intent.getBooleanExtra("play", false) ? "play" : "pause", null);
            }
        };
        ContextCompat.registerReceiver(this, pipButtons, new IntentFilter(PIP_ACTION), ContextCompat.RECEIVER_NOT_EXPORTED);
    }

    /** What the small window would be like now: the film's shape, play or pause, and (Android 12+) going there by itself while a film plays. */
    @RequiresApi(Build.VERSION_CODES.O)
    private PictureInPictureParams pipParams() {
        boolean playing = video.playing();
        Intent press = new Intent(PIP_ACTION).setPackage(getPackageName()).putExtra("play", !playing);
        PendingIntent pending = PendingIntent.getBroadcast(this, playing ? 1 : 2, press, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        String label = getString(playing ? R.string.pip_pause : R.string.pip_play);
        Icon icon = Icon.createWithResource(this, playing ? android.R.drawable.ic_media_pause : android.R.drawable.ic_media_play);
        PictureInPictureParams.Builder params = new PictureInPictureParams.Builder()
                .setAspectRatio(video.shape())
                .setActions(java.util.Collections.singletonList(new RemoteAction(icon, label, label, pending)));
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) params.setAutoEnterEnabled(playing).setSeamlessResizeEnabled(false);
        return params.build();
    }

    private void updatePip() {
        if (!pip || Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        try {
            setPictureInPictureParams(pipParams());
        } catch (RuntimeException ignored) {
            // turned off for this app in Android's settings
        }
    }

    /** Home or Recents while a film plays (before Android 12, which goes into the small window by itself). */
    @Override
    protected void onUserLeaveHint() {
        super.onUserLeaveHint();
        if (!pip || Build.VERSION.SDK_INT < Build.VERSION_CODES.O || Build.VERSION.SDK_INT >= Build.VERSION_CODES.S || !video.playing()) return;
        try {
            enterPictureInPictureMode(pipParams());
        } catch (RuntimeException ignored) {
            // turned off for this app in Android's settings
        }
    }

    /** In the small window, only the film: Netfish's controls go until it's full size again. */
    @Override
    public void onPictureInPictureModeChanged(boolean small, Configuration config) {
        super.onPictureInPictureModeChanged(small, config);
        web.setVisibility(small ? View.INVISIBLE : View.VISIBLE);
        if (small) video.command("controls", false);
    }

    @Override
    protected void onResume() {
        super.onResume();
        web.onResume();
    }

    @Override
    protected void onDestroy() {
        if (pipButtons != null) unregisterReceiver(pipButtons);
        tunnel.stop();
        video.release();
        cast.release();
        web.destroy();
        super.onDestroy();
    }

    // ---------- Server address ----------

    /** Only the Netfish server's own pages may use the player and downloads. */
    static final class Server {
        static boolean ownsPage(String page, String server) {
            return server != null && page != null && page.startsWith(server);
        }
    }

    /** "192.168.1.50" → "http://192.168.1.50:7777"; real domains keep their own port. */
    static String normalize(Context context, String input) throws Exception {
        String value = input == null ? "" : input.trim();
        if (value.isEmpty()) throw new Exception(context.getString(R.string.error_enter_address));
        if (!value.matches("(?i)^https?://.*")) value = "http://" + value;
        Uri uri = Uri.parse(value);
        String host = uri.getHost();
        if (host == null || host.isEmpty()) throw new Exception(context.getString(R.string.error_not_an_address));
        String scheme = uri.getScheme().toLowerCase();
        boolean local = host.matches("^\\d{1,3}(\\.\\d{1,3}){3}$") || host.endsWith(".local") || !host.contains(".");
        int port = uri.getPort();
        if (port == -1 && scheme.equals("http") && local) port = 7777;
        return scheme + "://" + host + (port == -1 ? "" : ":" + port);
    }

    /** Whether anything answers at the server, quickly: it's on and this device can reach it. */
    static boolean reachable(String origin) {
        return reachable(origin, null);
    }

    /** Straight there, never through the tunnel: at home? */
    static boolean reachableDirectly(String origin) {
        return reachable(origin, Proxy.NO_PROXY);
    }

    private static boolean reachable(String origin, Proxy proxy) {
        HttpURLConnection conn = null;
        try {
            URL health = new URL(origin + "/api/health");
            conn = (HttpURLConnection) (proxy != null ? health.openConnection(proxy) : health.openConnection());
            conn.setConnectTimeout(4000);
            conn.setReadTimeout(4000);
            conn.setUseCaches(false);
            return conn.getResponseCode() > 0;
        } catch (java.io.IOException e) {
            return false;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    /** Make sure the address really is a Netfish server before saving it. */
    static void probe(Context context, String origin) throws Exception {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(origin + "/api/health").openConnection();
            conn.setConnectTimeout(6000);
            conn.setReadTimeout(6000);
            int status = conn.getResponseCode();
            InputStream in = status < 400 ? conn.getInputStream() : conn.getErrorStream();
            ByteArrayOutputStream body = new ByteArrayOutputStream();
            byte[] buffer = new byte[4096];
            for (int n; in != null && (n = in.read(buffer)) > 0; ) body.write(buffer, 0, n);
            JSONObject json = new JSONObject(body.toString("UTF-8"));
            if (status >= 400 || !"netfish".equals(json.optString("name"))) throw new Exception(context.getString(R.string.error_not_netfish, origin));
        } catch (JSONException e) {
            throw new Exception(context.getString(R.string.error_not_netfish, origin));
        } catch (java.io.IOException e) {
            throw new Exception(context.getString(R.string.error_cant_reach, origin, e.getMessage()));
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    /** What pages can ask of the app: window.NetfishAndroid.* (strings in and out). */
    private class Bridge {
        private boolean fromServer() {
            return Server.ownsPage(currentUrl, server());
        }

        private boolean fromApp() {
            return fromServer() || currentUrl.startsWith(OfflineStore.ORIGIN);
        }

        @JavascriptInterface
        public String version() {
            return BuildConfig.NETFISH_VERSION;
        }

        /** A system notification (phones and tablets); tapping it opens that page. */
        @JavascriptInterface
        public void notify(String notice) {
            if (!fromServer() || tv) return;
            runOnUiThread(() -> showNotice(notice));
        }

        // ---------- Chromecast (the page draws the devices and the controls) ----------

        @JavascriptInterface
        public boolean castAvailable() {
            return castReady && fromServer();
        }

        /** Look for Chromecasts while a list of them is on screen (on), not otherwise (off). */
        @JavascriptInterface
        public void castWatch(boolean on) {
            if (castReady && fromServer()) cast.watch(on);
        }

        /** A page that has just loaded: what the Chromecast is doing, told again (earlier news went to the page before). */
        @JavascriptInterface
        public void castRefresh() {
            if (castReady && fromServer()) cast.refresh();
        }

        @JavascriptInterface
        public void castConnect(String id) {
            if (castReady && fromServer()) cast.connect(id);
        }

        @JavascriptInterface
        public void castDisconnect() {
            if (castReady && fromServer()) cast.disconnect();
        }

        @JavascriptInterface
        public void castLoad(String request) {
            if (castReady && fromServer()) cast.load(request);
        }

        @JavascriptInterface
        public void castCommand(String name, String value) {
            if (castReady && fromServer()) cast.command(name, value);
        }

        /** firetv (TVs: remote control, no downloads) or android (phones and tablets). */
        @JavascriptInterface
        public String platform() {
            return tv ? "firetv" : "android";
        }

        @JavascriptInterface
        public String currentServer() {
            String server = server();
            return server == null ? "" : server;
        }

        /** Setup page only. Returns "" on success, otherwise what went wrong. Blocks while checking. */
        @JavascriptInterface
        public String connect(String input) {
            if (!currentUrl.startsWith(SETUP)) return getString(R.string.error_not_allowed);
            try {
                String origin = normalize(MainActivity.this, input);
                probe(MainActivity.this, origin);
                prefs.edit().putString("server", origin).apply();
                runOnUiThread(() -> {
                    forgetHistory = true;
                    web.loadUrl(origin);
                });
                return "";
            } catch (Exception e) {
                return e.getMessage();
            }
        }

        @JavascriptInterface
        public void changeServer() {
            runOnUiThread(() -> showSetup(null));
        }

        /** Keep the screen from dimming while a film plays in the page. */
        @JavascriptInterface
        public void keepAwake(boolean on) {
            runOnUiThread(() -> {
                if (on) getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                else getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            });
        }

        /** On mobile data right now (the page streams at its own quality for it). */
        @JavascriptInterface
        public boolean onMobileData() {
            ConnectivityManager networks = (ConnectivityManager) getSystemService(CONNECTIVITY_SERVICE);
            NetworkCapabilities now = networks == null ? null : networks.getNetworkCapabilities(networks.getActiveNetwork());
            return now != null && now.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR);
        }

        // ----- The player underneath the page -----

        /** What ExoPlayer plays as-is (a Jellyfin device profile). */
        @JavascriptInterface
        public String videoProfile() {
            return DeviceProfile.build(tv);
        }

        @JavascriptInterface
        public void videoLoad(String request) {
            if (!fromServer()) return;
            try {
                JSONObject parsed = new JSONObject(request);
                if (!Server.ownsPage(parsed.optString("url"), server())) return;
                runOnUiThread(() -> video.load(parsed));
            } catch (JSONException ignored) {
                // nothing to play
            }
        }

        /** play, pause, seek, audio, subtitle, volume, mute, controls, stop (value as JSON). */
        @JavascriptInterface
        public void videoCommand(String name, String value) {
            if (!fromServer()) return;
            Object parsed;
            try {
                parsed = new JSONTokener(value == null ? "null" : value).nextValue();
            } catch (JSONException e) {
                parsed = null;
            }
            Object argument = parsed == JSONObject.NULL ? null : parsed;
            runOnUiThread(() -> video.command(name, argument));
        }

        // ----- The player's swipes: brightness and volume (phones and tablets) -----

        /** The screen's brightness (Netfish's own while it has one) and the volume, 0 to 1, as JSON. */
        @JavascriptInterface
        public String levels() {
            if (!fromServer()) return "{}";
            float brightness = getWindow().getAttributes().screenBrightness;
            if (brightness < 0) {
                try {
                    brightness = Settings.System.getInt(getContentResolver(), Settings.System.SCREEN_BRIGHTNESS) / 255f;
                } catch (Settings.SettingNotFoundException e) {
                    brightness = 0.5f;
                }
            }
            AudioManager audio = (AudioManager) getSystemService(AUDIO_SERVICE);
            float volume = (float) audio.getStreamVolume(AudioManager.STREAM_MUSIC) / Math.max(1, audio.getStreamMaxVolume(AudioManager.STREAM_MUSIC));
            try {
                return new JSONObject().put("brightness", Math.min(1f, brightness)).put("volume", volume).toString();
            } catch (JSONException e) {
                return "{}";
            }
        }

        /** brightness (Netfish's screen only, until the film stops) or volume, 0 to 1. */
        @JavascriptInterface
        public void setLevel(String which, double level) {
            if (!fromServer()) return;
            float value = (float) Math.max(0, Math.min(1, level));
            runOnUiThread(() -> {
                if ("brightness".equals(which)) {
                    WindowManager.LayoutParams attributes = getWindow().getAttributes();
                    attributes.screenBrightness = Math.max(0.01f, value);
                    getWindow().setAttributes(attributes);
                } else if ("volume".equals(which)) {
                    AudioManager audio = (AudioManager) getSystemService(AUDIO_SERVICE);
                    audio.setStreamVolume(AudioManager.STREAM_MUSIC, Math.round(value * audio.getStreamMaxVolume(AudioManager.STREAM_MUSIC)), 0);
                }
            });
        }

        // ----- Downloads (phones and tablets) -----

        @JavascriptInterface
        public String download(String descriptor) {
            if (offline == null || !fromServer()) return OfflineStore.error(getString(R.string.error_downloads_unavailable));
            return offline.start(descriptor, server());
        }

        @JavascriptInterface
        public String offlineList() {
            return offline == null || !fromApp() ? "[]" : offline.list();
        }

        @JavascriptInterface
        public String removeOffline(String itemId) {
            return offline == null || !fromApp() ? "[]" : offline.remove(itemId);
        }

        @JavascriptInterface
        public String removeOfflineSeries(String key) {
            return offline == null || !fromApp() ? "[]" : offline.removeSeries(key);
        }

        @JavascriptInterface
        public String retryOffline(String itemId) {
            return offline == null || !fromApp() ? "[]" : offline.retry(itemId);
        }

        @JavascriptInterface
        public String clearOffline() {
            return offline == null || !fromApp() ? "[]" : offline.clear();
        }

        @JavascriptInterface
        public double offlineUsage() {
            return offline == null ? 0 : offline.usage();
        }

        @JavascriptInterface
        public void openOffline(String target) {
            if (offline == null || !fromApp()) return;
            JSONObject parsed;
            try {
                parsed = new JSONObject(target == null ? "{}" : target);
            } catch (JSONException e) {
                parsed = new JSONObject();
            }
            JSONObject finalTarget = parsed;
            runOnUiThread(() -> showOffline(finalTarget));
        }

        @JavascriptInterface
        public void savePosition(String itemId, double seconds, boolean finished) {
            if (offline != null && fromApp()) offline.savePosition(itemId, seconds, finished);
        }

        @JavascriptInterface
        public String takePositions() {
            return offline == null || !fromApp() ? "[]" : offline.takePositions();
        }

        @JavascriptInterface
        public void saveSnapshot(String snapshot) {
            if (offline != null && fromApp()) offline.saveSnapshot(snapshot);
        }

        @JavascriptInterface
        public String snapshot() {
            return offline == null || !fromApp() ? null : offline.snapshot();
        }

        /** The downloads page, away from home: is the server back? Answers window.__netfishReach(true|false). */
        @JavascriptInterface
        public void checkServer() {
            String server = server();
            if (!fromApp() || server == null) return;
            new Thread(() -> {
                boolean up = route(server, () -> {}) != Route.NONE;
                runOnUiThread(() -> tunnel.applyToPage(() -> web.evaluateJavascript("window.__netfishReach&&window.__netfishReach(" + up + ")", null)));
            }, "netfish-check").start();
        }

        /** What the tunnel did lately, for Netfish's log (JSON: [{at, text}]). */
        @JavascriptInterface
        public String tunnelLog() {
            if (!fromServer()) return "[]";
            return tunnel.takeNotes().toString();
        }

        /** Away from home (Settings): whether a tunnel is set up and in use, never its configuration. */
        @JavascriptInterface
        public String tunnelStatus() {
            if (!fromServer()) return "{}";
            try {
                JSONObject status = new JSONObject().put("configured", tunnel.configured()).put("active", tunnel.active());
                if (tunnel.problem() != null) status.put("problem", tunnel.problem());
                return status.toString();
            } catch (JSONException e) {
                return "{}";
            }
        }

        /** A WireGuard configuration to keep (checked first): "" when it's kept, else what's wrong with it. */
        @JavascriptInterface
        public String tunnelSave(String config) {
            if (!fromServer()) return "Not allowed here";
            String problem = tunnel.save(config == null ? "" : config);
            if (problem == null) reroute();
            return problem == null ? "" : problem;
        }

        @JavascriptInterface
        public void tunnelRemove() {
            if (!fromServer()) return;
            tunnel.remove();
            runOnUiThread(() -> tunnel.applyToPage(() -> {}));
        }

        /** Updates, from the Netfish pages only (apps from 0.6.3 on): answer through window.__netfishUpdate. */
        @JavascriptInterface
        public void updateCheck() {
            if (fromServer()) updater.check();
        }

        @JavascriptInterface
        public void updateInstall() {
            if (fromServer()) updater.install();
        }

        @JavascriptInterface
        public void openServer() {
            runOnUiThread(MainActivity.this::showServer);
        }

        /** The downloads page's own player: full screen and sideways on phones, like the main player. */
        @JavascriptInterface
        public void filmShowing(boolean showing) {
            runOnUiThread(() -> {
                String page = web.getUrl();
                if (page != null && page.startsWith(OfflineStore.ORIGIN)) MainActivity.this.filmShowing(showing);
            });
        }
    }
}
