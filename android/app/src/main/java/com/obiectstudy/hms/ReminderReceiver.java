package com.obiectstudy.hms;

import android.app.Notification;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.Build;

/**
 * 接收本地提醒闹钟、系统重启及时间/时区变化广播（E03）。
 * 免打扰或权限被拒绝时静默跳过，绝不崩溃。
 */
public class ReminderReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null) return;
        String action = intent.getAction();
        if (Intent.ACTION_BOOT_COMPLETED.equals(action)
                || Intent.ACTION_TIMEZONE_CHANGED.equals(action)
                || Intent.ACTION_TIME_CHANGED.equals(action)) {
            ReminderScheduler.reschedule(context);
            return;
        }
        if (!ReminderScheduler.ACTION_FIRE.equals(action)) return;
        try {
            ReminderScheduler.ensureChannel(context);
            NotificationManager nm = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
            if (nm == null) return;
            String title = intent.getStringExtra("title");
            String route = intent.getStringExtra("route");
            String kind = intent.getStringExtra("kind");
            Intent open = new Intent(context, MainActivity.class);
            open.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            if (route != null) open.putExtra("hms_route", route);
            int flags = PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) flags |= PendingIntent.FLAG_IMMUTABLE;
            PendingIntent pi = PendingIntent.getActivity(context, Math.abs((kind == null ? "hms" : kind).hashCode()), open, flags);

            Notification.Builder b = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                    ? new Notification.Builder(context, ReminderScheduler.CHANNEL_ID)
                    : new Notification.Builder(context);
            b.setSmallIcon(R.mipmap.ic_launcher)
                    .setContentTitle("HMS 家庭健康")
                    .setContentText(title == null ? "记录一下今天的健康状态" : title)
                    .setAutoCancel(true)
                    .setContentIntent(pi);
            nm.notify(Math.abs(("hms_" + kind).hashCode()), b.build());
        } catch (RuntimeException ignored) {
            // 用户未授予通知权限时静默降级
        }
    }
}
