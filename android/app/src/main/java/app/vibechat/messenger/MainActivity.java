package app.vibechat.messenger;

import android.Manifest;
import android.app.Activity;
import android.app.NotificationManager;
import android.content.pm.PackageManager;
import android.provider.MediaStore;
import android.provider.Settings;
import android.webkit.JavascriptInterface;
import android.widget.Toast;
import android.webkit.PermissionRequest;

import com.google.firebase.messaging.FirebaseMessaging;

import java.lang.ref.WeakReference;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.graphics.Insets;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.webkit.CookieManager;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.window.OnBackInvokedDispatcher;

import java.util.ArrayList;
import java.util.List;

/**
 * Vibe Messenger for Android.
 * Opens the messenger's permanent link (R.string.start_url) full screen. The link forwards to the server's
 * current address, so the app keeps working after the server restarts.
 * Pages of the messenger stay in the app; every other link opens in the phone's browser.
 */
public class MainActivity extends Activity {
    static final String EXTRA_CHAT = "chatId";
    private static final int PICK_FILES = 1;
    private static final int ASK_NOTIFICATIONS = 2;
    private static final int ASK_MICROPHONE = 3;
    private PermissionRequest micRequest; // the page asked for the microphone (voice messages)
    private static volatile boolean onScreen;
    private static WeakReference<MainActivity> current = new WeakReference<>(null);
    private static final int NAVY = 0xFF13306E;

    private FrameLayout root;
    private WebView web;
    private ValueCallback<Uri[]> filePick;
    private View fullscreenView;
    private WebChromeClient.CustomViewCallback fullscreenCallback;
    private boolean showingOffline;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        root = new FrameLayout(this);
        root.setBackgroundColor(NAVY);
        web = new WebView(this);
        root.addView(web, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        setContentView(root);
        setUpEdgeToEdge();
        setUpWebView();
        setUpBackButton();

        current = new WeakReference<>(this);
        PushService.createChannel(this);
        FirebaseMessaging.getInstance().getToken().addOnSuccessListener(token -> {
            PushService.saveToken(this, token);
            tokenChanged();
        });

        int chatId = getIntent().getIntExtra(EXTRA_CHAT, 0);
        if (savedInstanceState != null) web.restoreState(savedInstanceState);
        else web.loadUrl(chatId > 0 ? startUrl() + "/?chat=" + chatId : startUrl()); // opened from a notification
    }

    // Tapping a notification while the app is already running.
    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        int chatId = intent.getIntExtra(EXTRA_CHAT, 0);
        if (chatId > 0) web.evaluateJavascript("window.vibeOpenChat && window.vibeOpenChat(" + chatId + ")", null);
    }

    static boolean isOnScreen() {
        return onScreen;
    }

    /** Firebase gave us a (new) token: the page sends it to the server. */
    static void tokenChanged() {
        MainActivity a = current.get();
        if (a != null) a.runOnUiThread(() -> a.web.evaluateJavascript("window.dispatchEvent(new Event('vibe-push-token'))", null));
    }

    /** window.VibeAndroid in the page. Only messenger pages are ever loaded in this WebView. */
    private class Bridge {
        @JavascriptInterface
        public String getPushToken() {
            return PushService.savedToken(MainActivity.this);
        }

        @JavascriptInterface
        public boolean notificationsAllowed() {
            if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED)
                return false;
            return getSystemService(NotificationManager.class).areNotificationsEnabled();
        }

        @JavascriptInterface
        public void requestNotifications() {
            if (Build.VERSION.SDK_INT >= 33)
                runOnUiThread(() -> requestPermissions(new String[] { Manifest.permission.POST_NOTIFICATIONS }, ASK_NOTIFICATIONS));
        }

        @JavascriptInterface
        public void openNotificationSettings() {
            runOnUiThread(() -> startActivity(new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                    .putExtra(Settings.EXTRA_APP_PACKAGE, getPackageName())));
        }

        @JavascriptInterface
        public void clearChat(int chatId) {
            PushService.clearChat(MainActivity.this, chatId);
        }
    }

    private String startUrl() {
        return getString(R.string.start_url);
    }

    /* ---------- the status bar, navigation bar and keyboard never cover the messenger ---------- */
    private void setUpEdgeToEdge() {
        if (Build.VERSION.SDK_INT < 30) return; // older Android: the system already keeps the page clear of the bars
        getWindow().setDecorFitsSystemWindows(false);
        WindowInsetsController controller = getWindow().getInsetsController();
        if (controller != null) // white status/navigation icons on the navy bars
            controller.setSystemBarsAppearance(0, WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS);
        root.setOnApplyWindowInsetsListener((v, insets) -> {
            Insets i = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.ime() | WindowInsets.Type.displayCutout());
            v.setPadding(i.left, i.top, i.right, i.bottom);
            return WindowInsets.CONSUMED;
        });
    }

    /* ------------------------------------ the web page ------------------------------------ */
    private void setUpWebView() {
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setMediaPlaybackRequiresUserGesture(true);
        s.setUserAgentString(s.getUserAgentString() + " VibeMessengerAndroid/" + appVersion() + " VibeMessengerCode/" + appVersionCode());
        CookieManager cookies = CookieManager.getInstance();
        cookies.setAcceptCookie(true);
        cookies.setAcceptThirdPartyCookies(web, false);
        web.setBackgroundColor(NAVY);
        web.addJavascriptInterface(new Bridge(), "VibeAndroid");

        // A WebView can't save files: downloads (like an app update) open in the phone's browser.
        web.setDownloadListener((url, userAgent, contentDisposition, mimeType, length) -> openInBrowser(Uri.parse(url)));

        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri url = request.getUrl();
                if (isMessengerUrl(url)) return false; // stays in the app
                openInBrowser(url);
                return true;
            }

            @Override
            public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
                showingOffline = url == null || !url.startsWith("https:"); // our offline screen has no https address
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame()) showOffline();
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            // Photo/video picker for the 📎 button (several files at once when the page allows it).
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
                if (filePick != null) filePick.onReceiveValue(null);
                filePick = callback;
                String[] wanted = mimeTypes(params.getAcceptTypes());
                boolean multiple = params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE;
                // Photos & videos: Android's photo picker (it also shows Google Photos when that's set up on the phone).
                if (Build.VERSION.SDK_INT >= 33 && onlyMedia(wanted)) {
                    Intent photos = new Intent(MediaStore.ACTION_PICK_IMAGES);
                    boolean images = false, videos = false;
                    for (String t : wanted) {
                        if (t.startsWith("image/")) images = true;
                        else videos = true;
                    }
                    if (images != videos) photos.setType(images ? "image/*" : "video/*");
                    if (multiple) photos.putExtra(MediaStore.EXTRA_PICK_IMAGES_MAX, Math.min(10, MediaStore.getPickImagesMaxLimit()));
                    try {
                        startActivityForResult(photos, PICK_FILES);
                        return true;
                    } catch (ActivityNotFoundException ignored) {
                        // no photo picker: use the file picker below
                    }
                }
                Intent pick = new Intent(Intent.ACTION_GET_CONTENT);
                pick.addCategory(Intent.CATEGORY_OPENABLE);
                pick.setType("*/*");
                String[] types = mimeTypes(params.getAcceptTypes());
                if (types.length == 1) pick.setType(types[0]);
                else if (types.length > 1) pick.putExtra(Intent.EXTRA_MIME_TYPES, types);
                if (params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE) pick.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                try {
                    startActivityForResult(Intent.createChooser(pick, null), PICK_FILES);
                    return true;
                } catch (ActivityNotFoundException e) {
                    filePick = null;
                    return false;
                }
            }

            // Voice messages: the page wants the microphone. Ask Android once, then let the page use it.
            @Override
            public void onPermissionRequest(PermissionRequest request) {
                boolean audioOnly = true;
                for (String r : request.getResources()) if (!PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(r)) audioOnly = false;
                if (!audioOnly || !isMessengerUrl(request.getOrigin())) {
                    request.deny();
                    return;
                }
                if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                    request.grant(new String[] { PermissionRequest.RESOURCE_AUDIO_CAPTURE });
                } else {
                    if (micRequest != null) micRequest.deny();
                    micRequest = request;
                    requestPermissions(new String[] { Manifest.permission.RECORD_AUDIO }, ASK_MICROPHONE);
                }
            }

            // Full-screen videos.
            @Override
            public void onShowCustomView(View view, CustomViewCallback callback) {
                if (fullscreenView != null) {
                    callback.onCustomViewHidden();
                    return;
                }
                fullscreenView = view;
                fullscreenCallback = callback;
                web.setVisibility(View.GONE);
                root.addView(view, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
            }

            @Override
            public void onHideCustomView() {
                closeFullscreen();
            }
        });
    }

    /** The messenger's own pages: the permanent link and the server's current Cloudflare address. */
    private boolean isMessengerUrl(Uri url) {
        String host = url.getHost();
        if (host == null || !"https".equals(url.getScheme())) return false;
        String home = Uri.parse(startUrl()).getHost();
        return host.equals(home) || host.endsWith(".trycloudflare.com");
    }

    private void openInBrowser(Uri url) {
        try {
            startActivity(new Intent(Intent.ACTION_VIEW, url));
        } catch (ActivityNotFoundException ignored) {
            // no app can open it
        }
    }

    private static boolean onlyMedia(String[] types) {
        if (types.length == 0) return false;
        for (String t : types) if (!t.startsWith("image/") && !t.startsWith("video/")) return false;
        return true;
    }

    private static String[] mimeTypes(String[] accept) {
        List<String> out = new ArrayList<>();
        if (accept != null)
            for (String part : accept)
                for (String t : part.split(",")) {
                    t = t.trim();
                    if (t.startsWith(".")) return new String[0]; // documents by extension: show every file
                    if (t.contains("/")) out.add(t);
                }
        return out.toArray(new String[0]);
    }

    private void showOffline() {
        String home = startUrl();
        String html = "<!DOCTYPE html><html><head><meta name='viewport' content='width=device-width,initial-scale=1'>"
                + "<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#13306e;color:#fff;"
                + "font-family:system-ui,sans-serif;text-align:center;padding:24px;box-sizing:border-box}"
                + ".card{max-width:340px}.icon{font-size:52px}h1{font-size:22px;margin:12px 0 8px}p{opacity:.85;line-height:1.45}"
                + "a{display:inline-block;margin-top:18px;background:#fff;color:#13306e;padding:12px 26px;border-radius:12px;"
                + "font-weight:700;text-decoration:none}</style></head><body><div class='card'><div class='icon'>📡</div>"
                + "<h1>Can't reach Vibe Messenger</h1><p>Check your internet. If the server just restarted, it can take "
                + "2–3 minutes to come back. Trying again by itself…</p><a href='" + home + "'>Try again</a></div>"
                + "<script>setTimeout(function(){location.href='" + home + "'},15000)</script></body></html>";
        web.loadDataWithBaseURL(null, html, "text/html", "utf-8", null);
        showingOffline = true;
    }

    private void closeFullscreen() {
        if (fullscreenView == null) return;
        root.removeView(fullscreenView);
        fullscreenView = null;
        web.setVisibility(View.VISIBLE);
        if (fullscreenCallback != null) fullscreenCallback.onCustomViewHidden();
        fullscreenCallback = null;
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != PICK_FILES || filePick == null) return;
        Uri[] result = null;
        if (resultCode == RESULT_OK && data != null) {
            if (data.getClipData() != null) {
                result = new Uri[data.getClipData().getItemCount()];
                for (int i = 0; i < result.length; i++) result[i] = data.getClipData().getItemAt(i).getUri();
            } else if (data.getData() != null) {
                result = new Uri[] { data.getData() };
            }
        }
        filePick.onReceiveValue(result);
        filePick = null;
    }

    /* ----------------------------- back button / back gesture ----------------------------- */
    private void setUpBackButton() {
        if (Build.VERSION.SDK_INT >= 33)
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT, this::goBack);
    }

    private long lastBackAt = 0;

    // Back always goes one step: the messenger page closes what's on top (photo, menu, settings, chat…).
    // Only when nothing is left: "Press back again to exit", and a second Back within 2 seconds closes the app.
    private void goBack() {
        if (fullscreenView != null) {
            closeFullscreen();
            return;
        }
        if (showingOffline) {
            exitOnSecondPress();
            return;
        }
        web.evaluateJavascript("typeof window.vmBack === 'function' ? window.vmBack() : null", result -> {
            if ("true".equals(result)) return; // the page went one step back
            if (!"false".equals(result) && web.canGoBack()) web.goBack(); // another page (e.g. reset password)
            else exitOnSecondPress();
        });
    }

    private void exitOnSecondPress() {
        long now = System.currentTimeMillis();
        if (now - lastBackAt < 2000) {
            finish();
        } else {
            lastBackAt = now;
            Toast.makeText(this, R.string.press_back_again, Toast.LENGTH_SHORT).show();
        }
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() { // Android 12 and older
        goBack();
    }

    /* ------------------------------------ lifecycle ------------------------------------ */
    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        web.saveState(outState);
    }

    @Override
    protected void onPause() {
        super.onPause();
        onScreen = false;
        web.onPause();
        CookieManager.getInstance().flush(); // stay logged in after the app is closed
    }

    @Override
    protected void onResume() {
        super.onResume();
        onScreen = true;
        web.onResume();
    }

    @Override
    protected void onDestroy() {
        root.removeAllViews();
        web.destroy();
        super.onDestroy();
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(requestCode, permissions, results);
        if (requestCode == ASK_MICROPHONE && micRequest != null) {
            if (results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED)
                micRequest.grant(new String[] { PermissionRequest.RESOURCE_AUDIO_CAPTURE });
            else micRequest.deny();
            micRequest = null;
        }
    }

    private long appVersionCode() {
        try {
            android.content.pm.PackageInfo p = getPackageManager().getPackageInfo(getPackageName(), 0);
            return Build.VERSION.SDK_INT >= 28 ? p.getLongVersionCode() : p.versionCode;
        } catch (Exception e) {
            return 0;
        }
    }

    private String appVersion() {
        try {
            return getPackageManager().getPackageInfo(getPackageName(), 0).versionName;
        } catch (Exception e) {
            return "?";
        }
    }
}
