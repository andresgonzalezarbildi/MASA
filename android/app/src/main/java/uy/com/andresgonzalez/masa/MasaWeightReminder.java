package uy.com.andresgonzalez.masa;

import android.app.AlarmManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;
import java.util.Calendar;

public class MasaWeightReminder extends BroadcastReceiver {
    private static final String CHANNEL = "masa_daily_weight";
    private static final String ALARM = "uy.com.andresgonzalez.masa.DAILY_WEIGHT_REMINDER";
    private static final int NOTIFICATION_ID = 9012;
    private static final int ALARM_ID = 9013;

    private static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences(MasaWeightWidget.PREFS, Context.MODE_PRIVATE);
    }

    static boolean isEnabled(Context context) {
        return prefs(context).getBoolean("reminderEnabled", false);
    }

    static void createChannel(Context context) {
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel channel = new NotificationChannel(CHANNEL, "Recordatorio de peso", NotificationManager.IMPORTANCE_DEFAULT);
            channel.setDescription("Un recordatorio diario cuando todavía falta registrar el peso.");
            context.getSystemService(NotificationManager.class).createNotificationChannel(channel);
        }
    }

    static boolean canNotify(Context context) {
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (!manager.areNotificationsEnabled()) return false;
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel channel = manager.getNotificationChannel(CHANNEL);
            if (channel != null && channel.getImportance() == NotificationManager.IMPORTANCE_NONE) return false;
        }
        return true;
    }

    private static PendingIntent alarmIntent(Context context) {
        return PendingIntent.getBroadcast(context, ALARM_ID,
            new Intent(context, MasaWeightReminder.class).setAction(ALARM),
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    static void setEnabled(Context context, boolean enabled) {
        prefs(context).edit().putBoolean("reminderEnabled", enabled).apply();
        schedule(context);
        if (!enabled) dismiss(context);
    }

    private static void dismiss(Context context) {
        context.getSystemService(NotificationManager.class).cancel(NOTIFICATION_ID);
    }

    static void onWeightStatus(Context context, boolean wasReady, boolean ready, String loggedDate) {
        if (!ready || MasaWeightWidget.operationalDate().equals(loggedDate)) dismiss(context);
        if (ready != wasReady) schedule(context);
    }

    static void schedule(Context context) {
        AlarmManager manager = context.getSystemService(AlarmManager.class);
        PendingIntent alarm = alarmIntent(context);
        manager.cancel(alarm);
        if (!isEnabled(context) || !prefs(context).getBoolean("ready", false)) return;
        Calendar next = Calendar.getInstance();
        next.set(Calendar.HOUR_OF_DAY, 9);
        next.set(Calendar.MINUTE, 0);
        next.set(Calendar.SECOND, 0);
        next.set(Calendar.MILLISECOND, 0);
        if (next.getTimeInMillis() <= System.currentTimeMillis()) next.add(Calendar.DAY_OF_YEAR, 1);
        // Inexact delivery: no special exact-alarm permission is needed.
        manager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, next.getTimeInMillis(), alarm);
    }

    static boolean shouldNotify(boolean enabled, boolean ready, boolean allowed, String today,
                                String loggedDate, String notifiedDate, int hour) {
        return enabled && ready && allowed && hour >= 9 && hour < 21
            && !today.equals(loggedDate) && !today.equals(notifiedDate);
    }

    @Override
    public void onReceive(Context context, Intent intent) {
        if (ALARM.equals(intent.getAction())) {
            SharedPreferences p = prefs(context);
            String today = MasaWeightWidget.operationalDate();
            createChannel(context);
            if (shouldNotify(isEnabled(context), !MasaWeightQueue.activeUser(context).isEmpty(), canNotify(context), today,
                p.getString("loggedDate", ""), p.getString("notifiedDate", ""), Calendar.getInstance().get(Calendar.HOUR_OF_DAY))
                && !MasaWeightQueue.hasDate(context, MasaWeightQueue.activeUser(context), today)) {
                Intent open = new Intent(context, MasaWeightEntryActivity.class).setAction(MasaWeightWidget.ACTION_WEIGH)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
                PendingIntent tap = PendingIntent.getActivity(context, NOTIFICATION_ID, open,
                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
                Notification.Builder builder = Build.VERSION.SDK_INT >= 26
                    ? new Notification.Builder(context, CHANNEL) : new Notification.Builder(context);
                Notification notification = builder.setSmallIcon(android.R.drawable.ic_menu_edit)
                    .setContentTitle("MASA · Peso diario")
                    .setContentText("¿Querés registrar tu peso de hoy?")
                    .setContentIntent(tap).setAutoCancel(true).setShowWhen(true)
                    .setVisibility(Notification.VISIBILITY_PRIVATE).build();
                try {
                    context.getSystemService(NotificationManager.class).notify(NOTIFICATION_ID, notification);
                    p.edit().putString("notifiedDate", today).apply();
                } catch (SecurityException ignored) { }
            }
        }
        MasaWeightWidget.refreshAll(context);
        schedule(context);
    }
}
