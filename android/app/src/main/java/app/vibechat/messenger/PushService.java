package app.vibechat.messenger;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;
import android.service.notification.StatusBarNotification;

import com.google.firebase.messaging.FirebaseMessagingService;
import com.google.firebase.messaging.RemoteMessage;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * Receives pushes from the Vibe Messenger server (through Firebase) and shows them as notifications.
 * One notification per chat; it lists the latest few messages and opens that chat when tapped.
 */
public class PushService extends FirebaseMessagingService {
    static final String CHANNEL = "messages";
    private static final String PREFS = "push";
    private static final int MAX_LINES = 6;
    private static final Map<Integer, List<String>> lines = new HashMap<>(); // chatId -> recent lines

    @Override
    public void onNewToken(String token) {
        saveToken(this, token);
        MainActivity.tokenChanged(); // the open app (if any) sends it to the server
    }

    @Override
    public void onMessageReceived(RemoteMessage remote) {
        Map<String, String> d = remote.getData();
        // An announcement from the admin center: shown even while the app is open.
        // (While the app is closed, Android shows these by itself.)
        if ("notice".equals(d.get("type"))) {
            showNotice(this, d.get("title"), d.get("body"));
            return;
        }
        if (!"message".equals(d.get("type"))) return;
        int chatId;
        try {
            chatId = Integer.parseInt(d.get("chatId"));
        } catch (Exception e) {
            return;
        }
        // While the app is on screen, the messenger itself shows new messages live.
        if (MainActivity.isOnScreen()) return;
        show(this, chatId, d.get("title"), d.get("body"), d.get("chatName"));
    }

    /* ------------------------------ helpers ------------------------------ */
    static void saveToken(Context c, String token) {
        c.getSharedPreferences(PREFS, MODE_PRIVATE).edit().putString("token", token).apply();
    }

    static String savedToken(Context c) {
        SharedPreferences p = c.getSharedPreferences(PREFS, MODE_PRIVATE);
        return p.getString("token", "");
    }

    static void createChannel(Context c) {
        NotificationChannel ch = new NotificationChannel(CHANNEL, c.getString(R.string.channel_messages), NotificationManager.IMPORTANCE_HIGH);
        ch.setDescription(c.getString(R.string.channel_messages_about));
        ch.enableVibration(true);
        c.getSystemService(NotificationManager.class).createNotificationChannel(ch);
    }

    private static void show(Context c, int chatId, String title, String body, String chatName) {
        if (title == null) title = "Vibe Messenger";
        if (body == null) body = "";
        createChannel(c);

        List<String> recent;
        synchronized (lines) {
            recent = lines.computeIfAbsent(chatId, k -> new ArrayList<>());
            // Swiped away (or tapped)? Then start fresh instead of listing old messages again.
            if (!isShowing(c, chatId)) recent.clear();
            recent.add(title.contains(" · ") ? title.substring(0, title.indexOf(" · ")) + ": " + body : body);
            while (recent.size() > MAX_LINES) recent.remove(0);
            recent = new ArrayList<>(recent);
        }

        Intent open = new Intent(c, MainActivity.class)
                .setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP)
                .putExtra(MainActivity.EXTRA_CHAT, chatId);
        PendingIntent tap = PendingIntent.getActivity(c, chatId, open, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Notification.Builder b = new Notification.Builder(c, CHANNEL)
                .setSmallIcon(R.drawable.ic_notification)
                .setColor(0xFF13306E)
                .setContentTitle(recent.size() > 1 && chatName != null ? chatName : title)
                .setContentText(recent.get(recent.size() - 1))
                .setAutoCancel(true)
                .setCategory(Notification.CATEGORY_MESSAGE)
                .setShowWhen(true)
                .setContentIntent(tap);
        if (recent.size() > 1) {
            Notification.InboxStyle style = new Notification.InboxStyle();
            for (String l : recent) style.addLine(l);
            style.setSummaryText(recent.size() + " new messages");
            b.setStyle(style).setNumber(recent.size());
        } else {
            b.setStyle(new Notification.BigTextStyle().bigText(body));
        }
        try {
            c.getSystemService(NotificationManager.class).notify("chat", chatId, b.build());
        } catch (SecurityException ignored) {
            // notifications are turned off for the app
        }
    }

    private static boolean isShowing(Context c, int chatId) {
        for (StatusBarNotification n : c.getSystemService(NotificationManager.class).getActiveNotifications())
            if (n.getId() == chatId && "chat".equals(n.getTag())) return true;
        return false;
    }

    private static void showNotice(Context c, String title, String body) {
        createChannel(c);
        Intent open = new Intent(c, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent tap = PendingIntent.getActivity(c, 0, open, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification n = new Notification.Builder(c, CHANNEL)
                .setSmallIcon(R.drawable.ic_notification)
                .setColor(0xFF13306E)
                .setContentTitle(title == null ? "Vibe Messenger" : title)
                .setContentText(body == null ? "" : body)
                .setStyle(new Notification.BigTextStyle().bigText(body == null ? "" : body))
                .setAutoCancel(true)
                .setContentIntent(tap)
                .build();
        try {
            c.getSystemService(NotificationManager.class).notify("notice", (int) (System.currentTimeMillis() / 1000), n);
        } catch (SecurityException ignored) {
            // notifications are turned off for the app
        }
    }

    /** Removes a chat's notification (called when you open that chat). */
    static void clearChat(Context c, int chatId) {
        synchronized (lines) {
            lines.remove(chatId);
        }
        c.getSystemService(NotificationManager.class).cancel("chat", chatId);
    }
}
