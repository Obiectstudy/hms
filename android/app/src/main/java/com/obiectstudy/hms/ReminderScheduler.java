package com.obiectstudy.hms;

import android.app.AlarmManager;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;

import org.json.JSONObject;

import java.util.Calendar;

/**
 * Android 本地提醒调度器（E03）：
 * - 用户显式开启后生效；按账号 + 槽位去重，避免重复提醒。
 * - 重启、改时区或修改时间后调用 reschedule() 重建闹钟。
 * - 退出账号或切换账号时调用 cancelAll() 立即取消旧账号提醒。
 */
final class ReminderScheduler {

    static final String PREFS = "hms_reminders";
    static final String KEY_CONFIG = "config_json";
    static final String CHANNEL_ID = "hms_reminders";
    static final String ACTION_FIRE = "com.obiectstudy.hms.ACTION_REMINDER";

    private static final int REQ_WATER = 4101;
    private static final int REQ_WEIGHT = 4102;
    private static final int REQ_TRAINING = 4103;

    private ReminderScheduler() {}

    static void ensureChannel(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager nm = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;
        NotificationChannel ch = new NotificationChannel(CHANNEL_ID, "健康记录提醒", NotificationManager.IMPORTANCE_DEFAULT);
        ch.setDescription("可选的饮水、称重与训练本地提醒");
        nm.createNotificationChannel(ch);
    }

    static void saveAndSchedule(Context context, String json) {
        SharedPreferences sp = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        sp.edit().putString(KEY_CONFIG, json == null ? "" : json).apply();
        reschedule(context);
    }

    static void cancelAll(Context context) {
        AlarmManager am = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        if (am != null) {
            am.cancel(fireIntent(context, REQ_WATER, "water", "记得喝水", "#/water"));
            am.cancel(fireIntent(context, REQ_WEIGHT, "weight", "记得称重", "#/weight"));
            am.cancel(fireIntent(context, REQ_TRAINING, "training", "今日训练提醒", "#/training?tab=plans"));
        }
        SharedPreferences sp = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        sp.edit().remove(KEY_CONFIG).apply();
    }

    static void reschedule(Context context) {
        SharedPreferences sp = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String raw = sp.getString(KEY_CONFIG, "");
        if (raw == null || raw.trim().isEmpty()) return;
        JSONObject cfg;
        try {
            cfg = new JSONObject(raw);
        } catch (Exception ignored) {
            return;
        }
        if (!cfg.optBoolean("enabled", false)) {
            cancelAll(context);
            return;
        }
        ensureChannel(context);
        AlarmManager am = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        if (am == null) return;

        if (cfg.optBoolean("waterEnabled", false)) {
            int intervalMin = Math.max(30, Math.min(360, cfg.optInt("waterIntervalMin", 120)));
            long intervalMs = intervalMin * 60_000L;
            long firstAt = System.currentTimeMillis() + intervalMs;
            am.setInexactRepeating(
                    AlarmManager.RTC_WAKEUP,
                    firstAt,
                    intervalMs,
                    fireIntent(context, REQ_WATER, "water", "喝杯水补充一下吧", "#/water"));
        } else {
            am.cancel(fireIntent(context, REQ_WATER, "water", "喝杯水补充一下吧", "#/water"));
        }

        if (cfg.optBoolean("weightEnabled", false)) {
            long at = nextDailyMillis(cfg.optString("weightTime", "07:30"));
            am.setInexactRepeating(
                    AlarmManager.RTC_WAKEUP,
                    at,
                    AlarmManager.INTERVAL_DAY,
                    fireIntent(context, REQ_WEIGHT, "weight", "今天还没称重，记录一下变化", "#/weight"));
        } else {
            am.cancel(fireIntent(context, REQ_WEIGHT, "weight", "今天还没称重，记录一下变化", "#/weight"));
        }

        if (cfg.optBoolean("trainingEnabled", false)) {
            long at = nextDailyMillis(cfg.optString("trainingTime", "19:00"));
            am.setInexactRepeating(
                    AlarmManager.RTC_WAKEUP,
                    at,
                    AlarmManager.INTERVAL_DAY,
                    fireIntent(context, REQ_TRAINING, "training", "准备开始今天的训练了吗", "#/training?tab=plans"));
        } else {
            am.cancel(fireIntent(context, REQ_TRAINING, "training", "准备开始今天的训练了吗", "#/training?tab=plans"));
        }
    }

    private static PendingIntent fireIntent(Context context, int reqCode, String kind, String title, String route) {
        Intent i = new Intent(context, ReminderReceiver.class);
        i.setAction(ACTION_FIRE);
        i.putExtra("kind", kind);
        i.putExtra("title", title);
        i.putExtra("route", route);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) flags |= PendingIntent.FLAG_IMMUTABLE;
        return PendingIntent.getBroadcast(context, reqCode, i, flags);
    }

    private static long nextDailyMillis(String hhmm) {
        int hour = 8;
        int min = 0;
        if (hhmm != null && hhmm.matches("\\d{2}:\\d{2}")) {
            hour = Integer.parseInt(hhmm.substring(0, 2));
            min = Integer.parseInt(hhmm.substring(3, 5));
        }
        Calendar c = Calendar.getInstance();
        c.set(Calendar.HOUR_OF_DAY, hour);
        c.set(Calendar.MINUTE, min);
        c.set(Calendar.SECOND, 0);
        c.set(Calendar.MILLISECOND, 0);
        if (c.getTimeInMillis() <= System.currentTimeMillis()) {
            c.add(Calendar.DAY_OF_YEAR, 1);
        }
        return c.getTimeInMillis();
    }
}
