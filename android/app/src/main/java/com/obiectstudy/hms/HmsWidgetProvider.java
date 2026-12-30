package com.obiectstudy.hms;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;
import android.widget.RemoteViews;

import org.json.JSONObject;

/**
 * Android 桌面小组件（E04）：
 * - 优先展示今日饮水进度与快捷入口，支持可选摘要与隐私隐藏。
 * - 切换账号或退出时立即调用 clearSummary() 清除旧摘要。
 */
public class HmsWidgetProvider extends AppWidgetProvider {

    static final String PREFS = "hms_widget";
    static final String KEY_WATER_ML = "water_ml";
    static final String KEY_WATER_TARGET = "water_target";
    static final String KEY_SUMMARY = "summary_text";
    static final String KEY_PRIVACY = "privacy_hidden";

    @Override
    public void onUpdate(Context context, AppWidgetManager mgr, int[] widgetIds) {
        for (int id : widgetIds) {
            updateOne(context, mgr, id);
        }
    }

    static void saveAndRefresh(Context context, String json) {
        SharedPreferences sp = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        try {
            JSONObject obj = new JSONObject(json == null ? "{}" : json);
            sp.edit()
                    .putInt(KEY_WATER_ML, Math.max(0, obj.optInt("waterMl", 0)))
                    .putInt(KEY_WATER_TARGET, Math.max(0, obj.optInt("waterTarget", 2000)))
                    .putString(KEY_SUMMARY, obj.optString("summaryText", ""))
                    .putBoolean(KEY_PRIVACY, obj.optBoolean("privacyHidden", false))
                    .apply();
        } catch (Exception ignored) {
            return;
        }
        refreshAll(context);
    }

    static void clearAndRefresh(Context context) {
        SharedPreferences sp = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        sp.edit().clear().apply();
        refreshAll(context);
    }

    private static void refreshAll(Context context) {
        AppWidgetManager mgr = AppWidgetManager.getInstance(context);
        int[] ids = mgr.getAppWidgetIds(new ComponentName(context, HmsWidgetProvider.class));
        for (int id : ids) updateOne(context, mgr, id);
    }

    private static void updateOne(Context context, AppWidgetManager mgr, int id) {
        SharedPreferences sp = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        boolean privacy = sp.getBoolean(KEY_PRIVACY, false);
        int ml = sp.getInt(KEY_WATER_ML, 0);
        int target = sp.getInt(KEY_WATER_TARGET, 0);
        String summary = sp.getString(KEY_SUMMARY, "");

        RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.widget_hms);
        if (privacy) {
            views.setTextViewText(R.id.widget_water, "已隐藏");
            views.setTextViewText(R.id.widget_summary, "点击打开 HMS");
        } else if (target > 0) {
            views.setTextViewText(R.id.widget_water, ml + " / " + target + " ml");
            views.setTextViewText(R.id.widget_summary, summary == null || summary.isEmpty() ? "今日饮水进度" : summary);
        } else {
            views.setTextViewText(R.id.widget_water, "HMS 健康");
            views.setTextViewText(R.id.widget_summary, "点击快速记录");
        }

        views.setOnClickPendingIntent(R.id.widget_root, openRoute(context, 5001, "#/water"));
        views.setOnClickPendingIntent(R.id.widget_btn_home, openRoute(context, 5002, "#/"));
        views.setOnClickPendingIntent(R.id.widget_btn_water, openRoute(context, 5003, "#/water"));
        mgr.updateAppWidget(id, views);
    }

    private static PendingIntent openRoute(Context context, int reqCode, String route) {
        Intent i = new Intent(context, MainActivity.class);
        i.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        i.putExtra("hms_route", route);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) flags |= PendingIntent.FLAG_IMMUTABLE;
        return PendingIntent.getActivity(context, reqCode, i, flags);
    }
}
