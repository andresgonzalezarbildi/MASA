package uy.com.andresgonzalez.masa;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.widget.RemoteViews;
import java.text.SimpleDateFormat;
import java.util.Calendar;
import java.util.Locale;

public class MasaWeightWidget extends AppWidgetProvider {
    public static final String ACTION_WEIGH = "uy.com.andresgonzalez.masa.WIDGET_WEIGH";
    static final String PREFS = "masa_weight_widget";

    static String operationalDate() {
        Calendar now = Calendar.getInstance();
        now.add(Calendar.HOUR_OF_DAY, -3);
        return new SimpleDateFormat("yyyy-MM-dd", Locale.US).format(now.getTime());
    }

    static void setStatus(Context context, boolean ready, String loggedDate, String accountId) {
        SharedPreferences prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        boolean wasReady = prefs.getBoolean("ready", false);
        String account = accountId == null ? "" : accountId;
        ready = ready && !account.isEmpty();
        prefs.edit().putBoolean("ready", ready).putString("accountId", account)
            .putString("loggedDate", ready && loggedDate != null ? loggedDate : "").commit();
        refreshAll(context);
        MasaWeightReminder.onWeightStatus(context, wasReady, ready, loggedDate);
    }

    static void refreshAll(Context context) {
        AppWidgetManager manager = AppWidgetManager.getInstance(context);
        int[] ids = manager.getAppWidgetIds(new ComponentName(context, MasaWeightWidget.class));
        for (int id : ids) render(context, manager, id);
    }

    private static void render(Context context, AppWidgetManager manager, int id) {
        SharedPreferences prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String account = MasaWeightQueue.activeUser(context);
        boolean ready = !account.isEmpty();
        boolean done = ready && (operationalDate().equals(prefs.getString("loggedDate", ""))
            || MasaWeightQueue.hasDate(context, account, operationalDate()));
        RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.masa_weight_widget);
        views.setTextViewText(R.id.widget_title, !ready ? "M" : done ? "✓" : "kg");
        views.setTextViewText(R.id.widget_subtitle, !ready ? "MASA" : done ? "Listo" : "Peso");
        views.setTextColor(R.id.widget_title, done ? 0xffc8ff46 : 0xfff2efe6);
        Intent intent = new Intent(context, ready ? MasaWeightEntryActivity.class : MainActivity.class);
        intent.setAction(ready ? ACTION_WEIGH : Intent.ACTION_MAIN);
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent click = PendingIntent.getActivity(context, id, intent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        views.setOnClickPendingIntent(R.id.widget_root, click);
        manager.updateAppWidget(id, views);
    }

    @Override
    public void onUpdate(Context context, AppWidgetManager manager, int[] ids) {
        for (int id : ids) render(context, manager, id);
    }

    @Override
    public void onReceive(Context context, Intent intent) {
        super.onReceive(context, intent);
        String action = intent.getAction();
        if (Intent.ACTION_DATE_CHANGED.equals(action) || Intent.ACTION_TIME_CHANGED.equals(action)
            || Intent.ACTION_TIMEZONE_CHANGED.equals(action)) refreshAll(context);
    }
}
