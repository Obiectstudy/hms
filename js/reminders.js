/**
 * 本地提醒与 Android 桌面小组件桥接层（E03 / E04）。
 * - 提醒默认全部关闭，需用户显式开启并可配置时间段、频次与免打扰。
 * - 拒绝通知权限不影响任何健康记录操作。
 * - Web 端如实降级并提示能力限制。
 * - 切换账号或退出登录时立即清除旧账号提醒与小组件摘要（隐私隔离）。
 */

export const DEFAULT_REMINDER_PREFS = Object.freeze({
  enabled: false,
  waterEnabled: false,
  waterIntervalMin: 120,
  weightEnabled: false,
  weightTime: '07:30',
  trainingEnabled: false,
  trainingTime: '19:00',
  windowStart: '08:00',
  windowEnd: '21:00',
  dndEnabled: true,
  dndStart: '22:00',
  dndEnd: '07:30',
});

export function normalizeReminderPrefs(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const interval = Math.max(30, Math.min(360, Math.round(Number(src.waterIntervalMin) || 120)));
  const hhmm = (v, fb) => (typeof v === 'string' && /^\d{2}:\d{2}$/.test(v.trim()) ? v.trim() : fb);
  return {
    enabled: Boolean(src.enabled),
    waterEnabled: Boolean(src.waterEnabled),
    waterIntervalMin: interval,
    weightEnabled: Boolean(src.weightEnabled),
    weightTime: hhmm(src.weightTime, '07:30'),
    trainingEnabled: Boolean(src.trainingEnabled),
    trainingTime: hhmm(src.trainingTime, '19:00'),
    windowStart: hhmm(src.windowStart, '08:00'),
    windowEnd: hhmm(src.windowEnd, '21:00'),
    dndEnabled: src.dndEnabled === false ? false : true,
    dndStart: hhmm(src.dndStart, '22:00'),
    dndEnd: hhmm(src.dndEnd, '07:30'),
  };
}

export function reminderBridgeAvailable() {
  return typeof window !== 'undefined'
    && Boolean(window.HmsBridge)
    && typeof window.HmsBridge.syncReminders === 'function';
}

export function widgetBridgeAvailable() {
  return typeof window !== 'undefined'
    && Boolean(window.HmsBridge)
    && typeof window.HmsBridge.updateWidgetSummary === 'function';
}

/** 同步提醒计划到 Android 原生端；Web 端返回降级说明。 */
export function syncRemindersToNative({ accountId, prefs } = {}) {
  const normalized = normalizeReminderPrefs(prefs);
  if (!reminderBridgeAvailable()) {
    return {
      ok: true,
      supported: false,
      message: '网页端暂不支持后台定时提醒；安装安卓 APK 版后可开启系统级饮水/称重/训练提醒。',
      prefs: normalized,
    };
  }
  try {
    const payload = JSON.stringify({ accountId: String(accountId || 'default'), ...normalized });
    window.HmsBridge.syncReminders(payload);
    return { ok: true, supported: true, message: normalized.enabled ? '已同步系统提醒' : '已关闭系统提醒', prefs: normalized };
  } catch (err) {
    return { ok: false, supported: true, message: `提醒设置失败（不影响正常记录）：${err && err.message ? err.message : err}`, prefs: normalized };
  }
}

export function cancelNativeReminders() {
  if (!reminderBridgeAvailable()) return false;
  try {
    if (typeof window.HmsBridge.cancelAllReminders === 'function') window.HmsBridge.cancelAllReminders();
    return true;
  } catch { return false; }
}

/** 刷新 Android 桌面小组件摘要（最少数据，支持隐私隐藏）。 */
export function pushWidgetSummary({ accountId, waterMl = 0, waterTarget = 2000, kcalSummary = '', privacyHidden = false } = {}) {
  if (!widgetBridgeAvailable()) return false;
  try {
    const payload = privacyHidden
      ? { accountId: String(accountId || ''), privacyHidden: true, waterMl: 0, waterTarget: 0, summaryText: '已开启隐私隐藏' }
      : {
        accountId: String(accountId || ''),
        privacyHidden: false,
        waterMl: Math.max(0, Math.round(Number(waterMl) || 0)),
        waterTarget: Math.max(1, Math.round(Number(waterTarget) || 2000)),
        summaryText: String(kcalSummary || '').slice(0, 60),
      };
    window.HmsBridge.updateWidgetSummary(JSON.stringify(payload));
    return true;
  } catch { return false; }
}

/** 切换账号或退出时立即清除桌面小组件旧摘要，避免隐私泄露。 */
export function clearWidgetSummary() {
  if (typeof window === 'undefined' || !window.HmsBridge || typeof window.HmsBridge.clearWidgetSummary !== 'function') {
    return false;
  }
  try {
    window.HmsBridge.clearWidgetSummary();
    return true;
  } catch { return false; }
}
