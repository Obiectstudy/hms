// 设置页（B07 二级菜单）：账号与同步 / 个人档案 / 目标与作息 / 识别设置 / 外观 / 数据与备份 / 关于。
import { el, toast, confirmDialog, applyTheme, fmt1, fmtDateCN, staggerEnter, armPageMotion } from '../js/ui.js';
import { localDateStr, ageFromBirthday, GUIDE, dailyTargets, mealTargetsOf, kgToUnit, weightUnitLabel } from '../js/nutrition.js';
import {
  getProfile, saveProfile, getGoals, saveGoals, currentDailyTargets,
  getSettings, saveSettings, currentAccount, latestWeightOnOrBefore, getSyncState,
  exportJSON, exportCSV, importJSON, previewImport, undoImport, lastImportTime, clearAllData, exportStatus,
  getVisionPrefs, saveVisionPrefs, getFoodCorrections, saveFoodCorrections,
  THEME_MODES, THEME_ACCENTS, DEFAULT_HOME_ORDER,
} from '../js/store.js';
import { dumpAll } from '../js/db.js';
import { readCloudAuth, isCloudConfigured } from '../js/cloud-config.js';
import { syncDigestOf } from '../js/sync.js';
import { normalizeVisionPrefs, normalizeFoodCorrections, privacySummaryCopy } from '../js/pure.js';
import { reminderBridgeAvailable, syncRemindersToNative } from '../js/reminders.js';
import { testConnection, MODEL_CANDIDATES, DEFAULT_BASE_URL, DEFAULT_MODEL } from '../js/vision.js';
import {
  checkForUpdate, clearDismissed, installUpdate, isInstallAvailable,
  updateErrorText, versionLabel, webUpdateGuidance,
} from '../js/update.js';

const ACTIVITIES = [
  { value: 'sedentary', label: '久坐（基本不运动）' },
  { value: 'light', label: '轻度（每周 1~3 次）' },
  { value: 'moderate', label: '中等（每周 3~5 次）' },
  { value: 'active', label: '活跃（每周 6~7 次）' },
  { value: 'very_active', label: '高强度（体力工作/训练）' },
];

export const GOAL_KIND_OPTIONS = [
  { value: 'cut', label: '减脂（热量 −20%）' },
  { value: 'maintain', label: '维持（热量不变）' },
  { value: 'bulk', label: '增肌（热量 +10%）' },
];

export const GOAL_KIND_LABELS = { cut: '减脂', maintain: '维持', bulk: '增肌' };
const MEAL_SLOT_LABELS = { breakfast: '早餐', lunch: '午餐', dinner: '晚餐' };

export const SETTINGS_SECTIONS = [
  { key: 'account', label: '账号与同步', desc: '多账号隔离、云同步与登录' },
  { key: 'profile', label: '个人档案', desc: '昵称、性别、身高与活动水平' },
  { key: 'goals', label: '目标与作息', desc: '每日营养目标、纤维/钠与作息偏移' },
  { key: 'vision', label: '识别设置', desc: 'API Key、模型、测试连接与纠错' },
  { key: 'appearance', label: '外观', desc: '浅色/深色/跟随系统与主题色' },
  { key: 'data', label: '数据与备份', desc: '导出 JSON/CSV、导入、自检与清空' },
  { key: 'about', label: '关于', desc: '版本信息、检查更新与隐私说明' },
];

export function targetInputFrom(profile, currentWeightKg, goalKind, form = {}) {
  const p = profile && typeof profile === 'object' ? profile : {};
  const f = form && typeof form === 'object' ? form : {};
  const asNum = (v) => {
    if (v == null || (typeof v === 'string' && v.trim() === '')) return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  const weight = asNum(currentWeightKg);
  const formTarget = asNum(f.weightTargetKg);
  const profileTarget = asNum(p.weightTargetKg);
  const fiber = asNum(f.fiberG);
  const sodium = asNum(f.sodiumMg);
  return {
    sex: p.sex,
    weightKg: weight != null && weight > 0 ? weight : undefined,
    heightCm: asNum(p.heightCm) ?? undefined,
    age: p.birthday ? ageFromBirthday(p.birthday) : undefined,
    activity: p.activity,
    weightTargetKg: formTarget != null ? formTarget : profileTarget,
    goalKind,
    proteinGPerKg: asNum(f.proteinGPerKg) ?? asNum(p.proteinGPerKg) ?? undefined,
    fiberG: fiber != null && fiber > 0 ? fiber : undefined,
    sodiumMg: sodium != null && sodium > 0 ? sodium : undefined,
  };
}

export const SLOT_OFFSET_OPTIONS = [
  { value: 0, label: '不偏移（默认）' },
  { value: 60, label: '+1 小时' },
  { value: 90, label: '+1.5 小时' },
  { value: 120, label: '+2 小时（新疆常见）' },
  { value: 150, label: '+2.5 小时' },
  { value: 180, label: '+3 小时' },
  { value: -60, label: '-1 小时（作息偏早）' },
];

export const SLOT_OFFSET_HINT = '按你的用餐时间整体后移：选 +2 小时，14:00 的午饭按 12:00 判定（记为午餐），21:30 的晚饭也还算晚餐。只影响「现在该记哪一餐」的默认选择，不改任何已有记录的日期。';

function slotOffsetLabel(minutes) {
  const m = Number(minutes) || 0;
  if (!m) return '不偏移';
  const hours = Math.round((m / 60) * 10) / 10;
  return `${hours > 0 ? '+' : ''}${hours} 小时`;
}

const go = (hash) => window.HMS.navigate(hash);
const inputBox = (props = {}) => el('input', { className: 'input', ...props });
const selectBox = (options, value) => {
  const node = el('select', { className: 'select' }, options.map((o) => el('option', { value: o.value, text: o.label })));
  if (value != null) node.value = String(value);
  return node;
};
const labeled = (label, control) => el('label', { className: 'field' }, el('span', { className: 'field__label', text: label }), control);
const numberOrNull = (value) => {
  if (value === '' || value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

function download(filename, text, mime) {
  const blob = new Blob([text], { type: `${mime};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const a = el('a', { href: url, download: filename });
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export async function exportBackupJSON() {
  const payload = await exportJSON();
  download(`hms-${localDateStr()}.json`, JSON.stringify(payload, null, 2), 'application/json');
  return payload;
}

export function backupStatusText(status) {
  const s = status || {};
  if (!s.lastExportedAt) return '从未备份';
  const days = Number(s.days);
  if (!Number.isFinite(days) || days <= 0) return '今天';
  return `${Math.round(days)} 天前`;
}

export function refHintView(rawPrefs) {
  const { refHint } = normalizeVisionPrefs(rawPrefs);
  return {
    refHint,
    statusText: refHint ? '当前：开' : '当前：关',
    toggleText: refHint ? '关闭参照物提示' : '打开参照物提示',
    pressed: refHint ? 'true' : 'false',
    hintText: refHint
      ? '拍照识别时会先提示「放个硬币/卡片当参照物」，估克数更准。'
      : '拍照识别时不再提示参照物，克数全交给模型估。',
  };
}

export function correctionsView(rawCorrections) {
  const count = normalizeFoodCorrections(rawCorrections).length;
  return {
    count,
    countText: `已完成 ${count} 条纠正`,
    canClear: count > 0,
    hintText: count > 0
      ? '识别出的这些名字会优先换成你纠正后的写法；记错了可以清空重来。'
      : '还没有纠正记录：识别出的名字就按食物库原来的叫法显示。',
  };
}

export async function readVisionPanel({
  readPrefs = getVisionPrefs,
  readCorrections = getFoodCorrections,
} = {}) {
  const [prefs, corrections] = await Promise.all([
    Promise.resolve().then(readPrefs).catch(() => null),
    Promise.resolve().then(readCorrections).catch(() => null),
  ]);
  return { refHint: refHintView(prefs), corrections: correctionsView(corrections) };
}

function buildVersionLabel() {
  try {
    if (typeof window !== 'undefined' && window.HmsBridge && typeof window.HmsBridge.version === 'function') {
      const info = JSON.parse(window.HmsBridge.version());
      if (info && info.versionName) return 'v' + info.versionName + '（' + info.versionCode + '）';
    }
  } catch { /* 忽略 */ }
  return '网页版（自动更新） · v2.3.4';
}

const THEME_LABELS = { light: '浅色', dark: '深色', system: '跟随系统' };
const ACCENT_META = {
  purple: { label: '紫', color: '#7B6CF6' },
  teal: { label: '青', color: '#0D9488' },
  blue: { label: '蓝', color: '#2563EB' },
  rose: { label: '玫红', color: '#E11D48' },
};

export async function render(root, options = {}) {
  const [profileRaw, goals, settings, account, syncState] = await Promise.all([
    getProfile(), getGoals(), getSettings(),
    currentAccount().catch(() => null),
    getSyncState().catch(() => null),
  ]);
  const profile = profileRaw || {};
  const currentSettings = settings || {};
  const weightUnit = currentSettings.weightUnit === 'jin' ? 'jin' : 'kg';
  const weightLabel = weightUnitLabel(weightUnit);
  const visionPanel = await readVisionPanel();

  const routeParams = (typeof window !== 'undefined' && window.HMS && typeof window.HMS.getRouteParams === 'function')
    ? window.HMS.getRouteParams()
    : {};
  const returnToFood = routeParams.returnTo === 'food';
  const returnDate = typeof routeParams.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(routeParams.date) ? routeParams.date : '';
  const callerBackHash = returnToFood ? `#/food${returnDate ? `?date=${encodeURIComponent(returnDate)}` : ''}` : '#/';
  const callerBackText = returnToFood ? '返回饮食' : '返回今日';

  const rawSection = options.section || routeParams.section || '';
  const activeSection = SETTINGS_SECTIONS.some((s) => s.key === rawSection) ? rawSection : '';

  const cloudAuth = isCloudConfigured() && account && account.id ? readCloudAuth(account.id) : null;
  const loggedIn = Boolean(cloudAuth && cloudAuth.token);
  let syncDirty = null;
  if (loggedIn) {
    try {
      const digest = syncDigestOf(await dumpAll());
      const syncedChecksum = syncState && typeof syncState.checksum === 'string' && syncState.checksum ? syncState.checksum : null;
      syncDirty = syncedChecksum ? digest.checksum !== syncedChecksum : true;
    } catch { syncDirty = null; }
  }
  const privacy = privacySummaryCopy({
    loggedIn,
    username: cloudAuth ? (cloudAuth.username || cloudAuth.serverId) : '',
    savedAt: syncState ? syncState.savedAt : null,
    dirty: syncDirty,
  });

  if (cloudAuth?.needsLogin) privacy.shortText = '云同步已暂停，请重新登录';
  // 一级菜单视图（B07）
  if (!activeSection) {
    root.appendChild(el('div', { className: 'row row--between' },
      el('div', { className: 'col' },
        el('div', { className: 'h1', text: '设置' }),
        el('div', { className: 'muted', text: `${privacy.shortText} · 点击分项进入设置` }),
      ),
      el('button', { className: 'btn btn--ghost btn--sm', text: callerBackText, onClick: () => go(callerBackHash) }),
    ));

    const summaryValue = {
      account: account && account.name ? `${account.name} · ${privacy.shortText}` : privacy.shortText,
      profile: profile.nickname || (profile.heightCm ? `${profile.heightCm} cm` : '未完善'),
      goals: `${Math.round(goals.calorieTarget || 0)} kcal · ${GOAL_KIND_LABELS[goals.goalKind] || '维持'}`,
      vision: currentSettings.apiKey ? '已配置 Key' : '未配置 Key',
      appearance: `${THEME_LABELS[currentSettings.themeMode] || '浅色'} · ${ACCENT_META[currentSettings.themeAccent]?.label || '紫'}`,
      data: 'JSON / CSV / 清空',
      about: buildVersionLabel(),
    };

    const menu = el('div', { className: 'card settings-menu' },
      SETTINGS_SECTIONS.map((sec) => el('button', {
        className: 'settings-menu__item',
        type: 'button',
        attr: { 'data-section': sec.key },
        onClick: () => {
          if (sec.key === 'account') go('#/account');
          else go(`#/settings?section=${sec.key}${returnToFood ? `&returnTo=food${returnDate ? `&date=${encodeURIComponent(returnDate)}` : ''}` : ''}`);
        },
      },
        el('div', { className: 'settings-menu__main' },
          el('span', { className: 'settings-menu__title', text: sec.label }),
          el('span', { className: 'settings-menu__desc', text: `${sec.desc} · ${summaryValue[sec.key]}` }),
        ),
        el('span', { className: 'settings-menu__caret', text: '›', attr: { 'aria-hidden': 'true' } }),
      )),
    );
    root.appendChild(menu);
    staggerEnter([menu], { stepMs: 40 });
    armPageMotion(root);
    return;
  }

  // 二级子页头部
  const meta = SETTINGS_SECTIONS.find((s) => s.key === activeSection);
  const subBackHash = returnToFood ? callerBackHash : '#/settings';
  const subBackText = returnToFood ? '返回饮食' : '‹ 返回设置';
  root.appendChild(el('div', { className: 'row row--between' },
    el('div', { className: 'col' },
      el('div', { className: 'h1', text: meta ? meta.label : '设置' }),
      el('div', { className: 'muted', text: meta ? meta.desc : '' }),
    ),
    el('button', { className: 'btn btn--ghost btn--sm', text: subBackText, onClick: () => go(subBackHash) }),
  ));

  const cards = [];
  const mount = (node) => { cards.push(node); root.appendChild(node); };

  if (activeSection === 'account') {
    mount(el('div', { className: 'card col' },
      el('div', { className: 'muted', text: privacy.cloudDetail }),
      el('button', { className: 'btn btn--primary btn--block', text: '打开账号与同步管理', onClick: () => go('#/account') }),
    ));
  }

  if (activeSection === 'profile') {
    const nickname = inputBox({ type: 'text', value: profile.nickname || '', placeholder: '怎么称呼你' });
    const sexSelect = selectBox([{ value: 'male', label: '男' }, { value: 'female', label: '女' }], profile.sex || 'male');
    const birthday = inputBox({ type: 'date', value: profile.birthday || '' });
    const heightCm = inputBox({ type: 'number', inputmode: 'numeric', min: '80', max: '250', step: '1', value: profile.heightCm != null ? String(profile.heightCm) : '', placeholder: '例如 172' });
    const activity = selectBox(ACTIVITIES, profile.activity || 'light');
    const weightTarget = inputBox({ type: 'number', inputmode: 'decimal', step: '0.1', value: profile.weightTargetKg != null ? String(profile.weightTargetKg) : '', placeholder: '可选' });

    const profileSave = el('button', { className: 'btn btn--primary btn--block', text: '保存档案' });
    profileSave.addEventListener('click', async () => {
      const h = Number(heightCm.value);
      if (!Number.isFinite(h) || h < 80 || h > 250) { toast('身高请填写 80~250 cm', 'error'); heightCm.focus(); return; }
      if (!birthday.value) { toast('请选择出生日期', 'error'); birthday.focus(); return; }
      profileSave.disabled = true;
      try {
        await saveProfile({
          nickname: nickname.value.trim(), sex: sexSelect.value, birthday: birthday.value,
          heightCm: h, activity: activity.value, weightTargetKg: numberOrNull(weightTarget.value) || undefined,
        });
        toast('档案已保存', 'ok');
        await window.HMS.refresh();
      } catch (err) {
        toast(`保存失败：${err && err.message ? err.message : err}`, 'error');
        profileSave.disabled = false;
      }
    });

    mount(el('div', { className: 'card col' },
      el('div', { className: 'card__head', style: { marginBottom: '0' } },
        el('div', { className: 'card__title', text: '个人档案' }),
        el('div', { className: 'muted', text: '用于估算基础代谢' }),
      ),
      labeled('昵称', nickname),
      el('div', { className: 'grid-2' }, labeled('性别', sexSelect), labeled('出生日期', birthday)),
      el('div', { className: 'grid-2' }, labeled('身高 (cm)', heightCm), labeled('目标体重 (kg)', weightTarget)),
      labeled('活动水平', activity),
      profileSave,
    ));
  }

  if (activeSection === 'goals') {
    const calorieTarget = inputBox({ type: 'number', inputmode: 'numeric', step: '10', value: String(goals.calorieTarget || '') });
    const carbPct = inputBox({ type: 'number', inputmode: 'numeric', step: '1', value: String(goals.carbPct || '') });
    const proteinPct = inputBox({ type: 'number', inputmode: 'numeric', step: '1', value: String(goals.proteinPct || '') });
    const fatPct = inputBox({ type: 'number', inputmode: 'numeric', step: '1', value: String(goals.fatPct || '') });
    const waterMl = inputBox({ type: 'number', inputmode: 'numeric', step: '50', value: String(goals.waterMl || '') });
    const fiberG = inputBox({ type: 'number', inputmode: 'decimal', step: '1', value: String(goals.fiberG != null ? goals.fiberG : GUIDE.fiberDefaultG) });
    const sodiumMg = inputBox({ type: 'number', inputmode: 'numeric', step: '50', value: String(goals.sodiumMg != null ? goals.sodiumMg : GUIDE.sodiumMaxMg) });
    const goalWeightTarget = inputBox({ type: 'number', inputmode: 'decimal', step: '0.1', value: goals.weightTargetKg != null ? String(goals.weightTargetKg) : '' });
    const goalKind = selectBox(GOAL_KIND_OPTIONS, goals.goalKind || 'maintain');
    const ratioHint = el('div', { className: 'muted', text: '' });
    const basisLine = el('div', { className: 'muted', text: '' });
    const planBox = el('div', { className: 'col' });
    const basis = el('div', { className: 'col' });

    const sumRatio = () => Number(carbPct.value) + Number(proteinPct.value) + Number(fatPct.value);
    const updateRatioHint = () => {
      const sum = sumRatio();
      ratioHint.textContent = `碳水 + 蛋白质 + 脂肪 = ${Number.isFinite(sum) ? Math.round(sum) : 0}%（应为 100%）`;
    };
    let manualRatio = goals.macroMode === 'manual';
    for (const node of [carbPct, proteinPct, fatPct]) node.addEventListener('input', () => {
      manualRatio = true;
      updateRatioHint();
    });
    updateRatioHint();

    const proteinBand = () => GUIDE.proteinGPerKg[goalKind.value] || GUIDE.proteinGPerKg.maintain;
    let latestWeightRecord = null;
    const computeTargets = async (kind = goalKind.value) => {
      latestWeightRecord = await latestWeightOnOrBefore(localDateStr()).catch(() => null);
      return dailyTargets(targetInputFrom(profileRaw, latestWeightRecord && latestWeightRecord.weightKg, kind, {
        weightTargetKg: goalWeightTarget.value,
        proteinGPerKg: goals.proteinGPerKg != null ? goals.proteinGPerKg : undefined,
        fiberG: fiberG.value,
        sodiumMg: sodiumMg.value,
      }));
    };

    const targetRow = (label, grams, ratio, unit = 'g') =>
      el('div', { className: 'row row--between' }, el('span', { text: label }), el('span', { className: 'muted', text: `${fmt1(grams)} ${unit} · 占 ${ratio}` }));

    const renderPlan = (t) => {
      planBox.textContent = '';
      planBox.appendChild(el('div', { className: 'card__head', style: { marginBottom: '0' } },
        el('div', { className: 'card__title', text: '每日营养目标（比例 + 克数）' }),
        el('div', { className: 'muted', text: `${Math.round(t.calorieTarget)} kcal` }),
      ));
      planBox.appendChild(targetRow('热量', t.calorieTarget, '100%', 'kcal'));
      planBox.appendChild(targetRow('蛋白质', t.protein.g, t.basis.manual ? t.protein.pct + '% · 自定义比例' : `${t.protein.pct}% · 按 ${fmt1(t.protein.gPerKg)} g/kg（${GOAL_KIND_LABELS[t.basis.goalKind] || ''}）`));
      planBox.appendChild(targetRow('碳水', t.carb.g, `${t.carb.pct}%（指南 50~65%）`));
      planBox.appendChild(targetRow('脂肪', t.fat.g, `${t.fat.pct}%（指南 20~30%）`));
      planBox.appendChild(targetRow('膳食纤维', t.fiber.g, `指南 ${GUIDE.fiberMinG}~${GUIDE.fiberMaxG} g`));
      planBox.appendChild(targetRow('钠', t.sodium.mg, `不超过 ${GUIDE.sodiumMaxMg} mg（盐 <${GUIDE.saltMaxG} g）`, 'mg'));
      planBox.appendChild(targetRow('饮水', t.water.ml, '每日目标', 'ml'));
      const meals = Object.keys(MEAL_SLOT_LABELS).map((slot) => {
        const m = mealTargetsOf(t, slot);
        return m ? `${MEAL_SLOT_LABELS[slot]} ${m.kcal} kcal（碳 ${fmt1(m.carbG)} / 蛋 ${fmt1(m.proteinG)} / 脂 ${fmt1(m.fatG)} 克）` : '';
      });
      planBox.appendChild(el('div', { className: 'muted', text: meals.filter(Boolean).join(' · ') }));
    };

    const renderBasis = (t) => {
      const b = t.basis;
      if (b.manual) { basis.textContent = '按自定义比例计算，修改后保存生效。'; return; }
      basisLine.textContent = `推算：基础代谢 ${Math.round(Number(b.bmr) || 0)} kcal → 每日消耗 ${Math.round(Number(b.tdee) || 0)} kcal → 按「${GOAL_KIND_LABELS[b.goalKind] || b.goalKind}」调整 ${b.calorieAdjustPct >= 0 ? '+' : ''}${b.calorieAdjustPct}% = ${t.calorieTarget} kcal`;
      basis.textContent = '';
      basis.appendChild(basisLine);
      if (latestWeightRecord && Number(latestWeightRecord.weightKg) > 0) {
        const shown = weightUnit === 'jin' ? kgToUnit(latestWeightRecord.weightKg, 'jin') : latestWeightRecord.weightKg;
        basis.appendChild(el('div', { className: 'muted', text: `体重依据：${shown} ${weightLabel}（${fmtDateCN(latestWeightRecord.date)}，已排除未来记录）` }));
      } else {
        const fallbackShown = weightUnit === 'jin' ? kgToUnit(60, 'jin') : 60;
        basis.appendChild(el('div', { className: 'row row--between' },
          el('span', { className: 'muted', text: `体重依据：尚未记录体重，按默认 ${fallbackShown} ${weightLabel} 估算` }),
          el('button', { className: 'btn btn--ghost btn--sm', text: '去记录体重', onClick: () => go('#/weight') }),
        ));
      }
      basis.appendChild(el('div', { className: 'muted', text: `蛋白质档位：${GOAL_KIND_LABELS[b.goalKind] || b.goalKind} ${fmt1(proteinBand().min)}~${fmt1(proteinBand().max)} g/kg，实际按 ${fmt1(b.gPerKg)} g/kg。` }));
    };

    let lastTargets = null;
    const fillInputs = (computed) => {
      manualRatio = false;
      lastTargets = computed;
      calorieTarget.value = String(computed.calorieTarget);
      carbPct.value = String(computed.carb.pct);
      proteinPct.value = String(computed.protein.pct);
      fatPct.value = String(computed.fat.pct);
      waterMl.value = String(computed.water.ml);
      fiberG.value = String(computed.fiber.g);
      sodiumMg.value = String(computed.sodium.mg);
      updateRatioHint();
    };
    const refreshTargets = async (kind = goalKind.value, initial = false) => {
      try {
        const t = initial ? await currentDailyTargets() : await computeTargets(kind);
        latestWeightRecord = await latestWeightOnOrBefore(localDateStr()).catch(() => null);
        lastTargets = t;
        if (initial && !manualRatio) {
          carbPct.value = String(t.carb.pct);
          proteinPct.value = String(t.protein.pct);
          fatPct.value = String(t.fat.pct);
          updateRatioHint();
        }
        renderPlan(t);
        renderBasis(t);
      } catch (err) {
        basis.textContent = '';
        basis.appendChild(el('div', { className: 'muted', text: '目标推算失败，可手动填写。' }));
        toast(`目标推算失败：${err && err.message ? err.message : err}`, 'error');
      }
    };
    goalKind.addEventListener('change', async () => {
      try { fillInputs(await computeTargets(goalKind.value)); await refreshTargets(goalKind.value); toast(`已按「${GOAL_KIND_LABELS[goalKind.value]}」重算，记得保存`, 'info'); } catch (err) { toast(`重算失败：${err.message || err}`, 'error'); }
    });
    goalWeightTarget.addEventListener('change', async () => {
      try { fillInputs(await computeTargets(goalKind.value)); } catch { /* 忽略 */ }
      await refreshTargets(goalKind.value);
    });
    const estimateBtn = el('button', { className: 'btn btn--ghost btn--block', text: '按档案自动估算', onClick: async () => {
      try { const c = await computeTargets(goalKind.value); fillInputs(c); renderPlan(c); renderBasis(c); toast('已按 BMR/TDEE 估算，记得保存', 'info'); } catch (err) { toast(`估算失败：${err.message || err}`, 'error'); }
    } });
    const goalsSave = el('button', { className: 'btn btn--primary btn--block', text: '保存目标' });
    goalsSave.addEventListener('click', async () => {
      const calories = Number(calorieTarget.value);
      if (!Number.isFinite(calories) || calories < GUIDE.calorieTargetMin || calories > GUIDE.calorieTargetMax) { toast('热量目标请填写 1200~4000 kcal', 'error'); return; }
      const sum = sumRatio();
      if (!Number.isFinite(sum) || sum !== 100 || [carbPct, proteinPct, fatPct].some(n => !Number.isInteger(Number(n.value)) || Number(n.value) <= 0)) { toast('三项比例之和需为 100%', 'error'); return; }
      const water = Number(waterMl.value);
      if (!Number.isFinite(water) || water < 500 || water > 6000) { toast('饮水目标请填写 500~6000 ml', 'error'); return; }
      goalsSave.disabled = true;
      try {
        await saveGoals({
          macroMode: manualRatio ? 'manual' : 'auto',
          calorieTarget: Math.round(calories), carbPct: Math.round(Number(carbPct.value)), proteinPct: Math.round(Number(proteinPct.value)), fatPct: Math.round(Number(fatPct.value)),
          waterMl: Math.round(water), weightTargetKg: numberOrNull(goalWeightTarget.value) || undefined, goalKind: goalKind.value,
          proteinGPerKg: (goals.proteinGPerKg != null ? goals.proteinGPerKg : (lastTargets ? lastTargets.basis.gPerKg : undefined)),
          fiberG: numberOrNull(fiberG.value) || undefined, sodiumMg: numberOrNull(sodiumMg.value) || undefined,
        });
        toast('目标已保存', 'ok');
        await window.HMS.refresh();
      } catch (err) { toast(`保存失败：${err.message || err}`, 'error'); goalsSave.disabled = false; }
    });

    mount(el('div', { className: 'card col' },
      el('div', { className: 'card__head', style: { marginBottom: '0' } },
        el('div', { className: 'card__title', text: '每日目标' }),
        el('div', { className: 'muted', text: `当前 ${fmt1(goals.calorieTarget)} kcal` }),
      ),
      labeled('目标方向', goalKind),
      labeled('热量目标 (kcal)', calorieTarget),
      el('div', { className: 'grid-3' }, labeled('碳水 %', carbPct), labeled('蛋白质 %', proteinPct), labeled('脂肪 %', fatPct)),
      ratioHint,
      el('div', { className: 'grid-2' }, labeled('膳食纤维 (g)', fiberG), labeled('钠 (mg)', sodiumMg)),
      el('div', { className: 'grid-2' }, labeled('饮水目标 (ml)', waterMl), labeled('目标体重 (kg)', goalWeightTarget)),
      planBox, basis, estimateBtn, goalsSave,
    ));
    refreshTargets(goals.goalKind || 'maintain', true);

    const offsetOptions = SLOT_OFFSET_OPTIONS.slice();
    const savedOffset = Number(currentSettings.slotOffsetMinutes) || 0;
    if (savedOffset && !offsetOptions.some((o) => o.value === savedOffset)) {
      offsetOptions.unshift({ value: savedOffset, label: `${slotOffsetLabel(savedOffset)}（当前）` });
    }
    const slotOffset = selectBox(offsetOptions, savedOffset);
    const slotOffsetSave = el('button', { className: 'btn btn--primary btn--block', text: '保存作息偏移' });
    slotOffsetSave.addEventListener('click', async () => {
      slotOffsetSave.disabled = true;
      try { await saveSettings({ slotOffsetMinutes: Number(slotOffset.value) }); toast('作息偏移已保存', 'ok'); await window.HMS.refresh(); } catch (err) { toast(`保存失败：${err.message || err}`, 'error'); slotOffsetSave.disabled = false; }
    });
    mount(el('div', { className: 'card col' },
      el('div', { className: 'card__title', text: '作息偏移' }),
      labeled('作息偏移', slotOffset),
      el('div', { className: 'muted', text: SLOT_OFFSET_HINT }),
      slotOffsetSave,
    ));

    // E03：可选提醒（Android 原生支持；网页端如实降级）
    const remSupported = reminderBridgeAvailable();
    const remCard = el('div', { className: 'card col' },
      el('div', { className: 'card__title', text: '提醒设置（可选）' }),
      remSupported
        ? el('div', { className: 'col' },
          el('div', { className: 'muted', text: '默认全部关闭；开启后将按设定频次发送本地系统提醒，退出账号或切换账号会自动取消。' }),
          el('button', { className: 'btn btn--ghost btn--block', type: 'button', text: '开启饮水与称重提醒', onClick: () => {
            const res = syncRemindersToNative({ accountId: account?.id, prefs: { enabled: true, waterEnabled: true, waterIntervalMin: 120, weightEnabled: true, weightTime: '07:30' } });
            toast(res.message, res.ok ? 'ok' : 'error');
          } }),
          el('button', { className: 'btn btn--ghost btn--block', type: 'button', text: '关闭全部提醒', onClick: () => {
            const res = syncRemindersToNative({ accountId: account?.id, prefs: { enabled: false } });
            toast(res.message, res.ok ? 'ok' : 'error');
          } }),
        )
        : el('div', { className: 'muted', text: '网页端暂不支持后台定时提醒；安装安卓 APK 版后可开启可选的饮水、称重与训练提醒。拒绝通知权限不会影响任何记录。' }),
    );
    mount(remCard);
  }

  if (activeSection === 'vision') {
    const modelOptions = MODEL_CANDIDATES.map((m) => ({ value: m, label: m }));
    if (currentSettings.model && !MODEL_CANDIDATES.includes(currentSettings.model)) {
      modelOptions.unshift({ value: currentSettings.model, label: `${currentSettings.model}（当前）` });
    }
    const apiKey = inputBox({ type: 'password', value: currentSettings.apiKey || '', placeholder: 'sk-...', attr: { autocomplete: 'off' } });
    const model = selectBox(modelOptions, currentSettings.model || DEFAULT_MODEL);
    const baseUrl = inputBox({ type: 'text', value: currentSettings.baseUrl || DEFAULT_BASE_URL, placeholder: DEFAULT_BASE_URL });
    const testResult = el('div', { className: 'result muted', text: privacy.visionDetail });

    const settingsSave = el('button', { className: 'btn btn--primary btn--block', text: returnToFood ? '保存并返回饮食' : '保存识别设置' });
    settingsSave.addEventListener('click', async () => {
      settingsSave.disabled = true;
      try {
        await saveSettings({ apiKey: apiKey.value.trim(), model: model.value, baseUrl: baseUrl.value.trim() || DEFAULT_BASE_URL });
        toast('识别设置已保存', 'ok');
        if (returnToFood) go(callerBackHash);
        else await window.HMS.refresh();
      } catch (err) { toast(`保存失败：${err.message || err}`, 'error'); settingsSave.disabled = false; }
    });
    const testBtn = el('button', { className: 'btn btn--ghost btn--block', text: '测试连接' });
    testBtn.addEventListener('click', async () => {
      const key = apiKey.value.trim();
      if (!key) { toast('请先填写 API Key', 'error'); apiKey.focus(); return; }
      testBtn.disabled = true;
      testResult.textContent = '正在测试连接…';
      try {
        const result = await testConnection({ apiKey: key, model: model.value, baseUrl: baseUrl.value.trim() || DEFAULT_BASE_URL });
        testResult.className = `result ${result && result.ok ? 'result--ok' : 'result--fail'}`;
        testResult.textContent = `${result && result.ok ? '✓ ' : '✗ '}${(result && result.message) || '没有返回信息'}${result && result.model ? `（模型 ${result.model}）` : ''}`;
      } catch (err) {
        testResult.className = 'result result--fail';
        testResult.textContent = `✗ ${err && err.message ? err.message : err}`;
      } finally { testBtn.disabled = false; }
    });

    mount(el('div', { className: 'card col', attr: { id: 'settings-vision' } },
      el('div', { className: 'card__title', text: '视觉识别（阿里百炼）' }),
      labeled('API Key', apiKey),
      labeled('模型', model),
      labeled('Base URL', baseUrl),
      testBtn, testResult, settingsSave,
      returnToFood ? el('button', { className: 'btn btn--ghost btn--block', text: '取消并返回饮食', onClick: () => go(callerBackHash) }) : null,
    ));

    let refHintState = visionPanel.refHint;
    let correctionsState = visionPanel.corrections;
    const refHintStatus = el('span', { className: 'muted' });
    const refHintHint = el('div', { className: 'muted' });
    const refHintBtn = el('button', { className: 'btn btn--ghost btn--block' });
    const correctionsCount = el('span', { className: 'muted' });
    const correctionsHint = el('div', { className: 'muted' });
    const clearCorrectionsBtn = el('button', { className: 'btn btn--ghost btn--block', text: '清空纠正记录' });
    const paintVisionPanel = () => {
      refHintStatus.textContent = refHintState.statusText;
      refHintHint.textContent = refHintState.hintText;
      refHintBtn.textContent = refHintState.toggleText;
      refHintBtn.setAttribute('aria-pressed', refHintState.pressed);
      correctionsCount.textContent = correctionsState.countText;
      correctionsHint.textContent = correctionsState.hintText;
      clearCorrectionsBtn.disabled = !correctionsState.canClear;
    };
    paintVisionPanel();
    refHintBtn.addEventListener('click', async () => {
      refHintBtn.disabled = true;
      try {
        const next = !refHintState.refHint;
        refHintState = refHintView(await saveVisionPrefs({ refHint: next }));
        paintVisionPanel();
        toast(next ? '已开启参照物提示' : '已关闭参照物提示', 'ok');
      } catch (err) { toast(`保存失败：${err.message || err}`, 'error'); } finally { refHintBtn.disabled = false; }
    });
    clearCorrectionsBtn.addEventListener('click', async () => {
      if (clearCorrectionsBtn.disabled) return;
      const ok = await confirmDialog({ title: '清空纠正记录？', message: `将删除全部 ${correctionsState.count} 条映射，无法撤销。`, okText: '确认清空' });
      if (!ok) return;
      clearCorrectionsBtn.disabled = true;
      try {
        await saveFoodCorrections([]);
        correctionsState = correctionsView(await getFoodCorrections().catch(() => null));
        paintVisionPanel();
        toast('纠正记录已清空', 'ok');
      } catch (err) { toast(`清空失败：${err.message || err}`, 'error'); }
    });
    mount(el('div', { className: 'card col set-group' },
      el('div', { className: 'card__title', text: '识别偏好' }),
      el('div', { className: 'row row--between set-row' }, el('span', { className: 'label', text: '参照物提示' }), refHintStatus),
      refHintHint, refHintBtn,
      el('div', { className: 'divider' }),
      el('div', { className: 'row row--between set-row' }, el('span', { className: 'label', text: '纠正记录' }), correctionsCount),
      correctionsHint, clearCorrectionsBtn,
    ));
  }

  if (activeSection === 'appearance') {
    let curMode = currentSettings.themeMode || 'light';
    let curAccent = currentSettings.themeAccent || 'purple';
    const modeBtns = THEME_MODES.map((m) => el('button', {
      className: `btn ${curMode === m ? 'btn--primary' : 'btn--ghost'} btn--sm`,
      type: 'button',
      text: THEME_LABELS[m],
      attr: { 'data-theme-mode': m, 'aria-pressed': String(curMode === m) },
      onClick: async () => {
        curMode = m;
        applyTheme({ themeMode: curMode, themeAccent: curAccent });
        for (const b of modeBtns) {
          const on = b.dataset.themeMode === curMode;
          b.className = `btn ${on ? 'btn--primary' : 'btn--ghost'} btn--sm`;
          b.setAttribute('aria-pressed', String(on));
        }
        try { await saveSettings({ themeMode: curMode }); toast(`已切换为${THEME_LABELS[m]}模式`, 'ok'); } catch (err) { toast(`保存失败：${err.message || err}`, 'error'); }
      },
    }));
    const accentBtns = THEME_ACCENTS.map((a) => el('button', {
      className: `btn ${curAccent === a ? 'btn--primary' : 'btn--ghost'} btn--sm`,
      type: 'button',
      attr: { 'data-accent-key': a, 'aria-pressed': String(curAccent === a) },
      onClick: async () => {
        curAccent = a;
        applyTheme({ themeMode: curMode, themeAccent: curAccent });
        for (const b of accentBtns) {
          const on = b.dataset.accentKey === curAccent;
          b.className = `btn ${on ? 'btn--primary' : 'btn--ghost'} btn--sm`;
          b.setAttribute('aria-pressed', String(on));
        }
        try { await saveSettings({ themeAccent: curAccent }); toast(`已切换主题色：${ACCENT_META[a].label}`, 'ok'); } catch (err) { toast(`保存失败：${err.message || err}`, 'error'); }
      },
    },
      el('span', { className: 'accent-dot', style: { background: ACCENT_META[a].color } }),
      el('span', { text: ACCENT_META[a].label }),
    ));
    mount(el('div', { className: 'card col' },
      el('div', { className: 'card__title', text: '主题模式' }),
      el('div', { className: 'seg-choice' }, modeBtns),
      el('div', { className: 'divider' }),
      el('div', { className: 'card__title', text: '主题色预设' }),
      el('div', { className: 'accent-choice' }, accentBtns),
      el('div', { className: 'muted', text: '主题色不影响风险提示与宏量营养素语义色；切换后按当前账号保存。' }),
    ));

    // D04：首页卡片显隐、排序与恢复默认（隐藏卡片不删除记录）
    const CARD_LABELS = {
      calories: '热量环与平衡',
      macros: '宏量营养素与目标',
      weight: '体重摘要',
      water: '饮水摘要',
      training: '运动摘要',
      trend: '近 7 日趋势',
    };
    const rawLayout = currentSettings.homeLayout && typeof currentSettings.homeLayout === 'object' ? currentSettings.homeLayout : {};
    let order = [...(Array.isArray(rawLayout.order) ? rawLayout.order : DEFAULT_HOME_ORDER).filter((k) => k in CARD_LABELS)];
    for (const k of DEFAULT_HOME_ORDER) if (!order.includes(k)) order.push(k);
    let hidden = new Set(Array.isArray(rawLayout.hidden) ? rawLayout.hidden : []);
    const layoutList = el('div', { className: 'list' });
    const persistLayout = async () => {
      await saveSettings({ homeLayout: { order: order.slice(), hidden: [...hidden] } });
      toast('首页布局已保存', 'ok');
    };
    const paintLayout = () => {
      layoutList.textContent = '';
      order.forEach((id, idx) => {
        const isHidden = hidden.has(id);
        layoutList.appendChild(el('div', { className: 'list__item' },
          el('span', { className: isHidden ? 'muted' : 'strong', text: CARD_LABELS[id] }),
          el('div', { className: 'row' },
            idx > 0 ? el('button', { className: 'btn btn--ghost btn--sm', type: 'button', text: '↑', attr: { 'aria-label': `上移${CARD_LABELS[id]}` }, onClick: async () => { [order[idx - 1], order[idx]] = [order[idx], order[idx - 1]]; paintLayout(); await persistLayout(); } }) : null,
            idx < order.length - 1 ? el('button', { className: 'btn btn--ghost btn--sm', type: 'button', text: '↓', attr: { 'aria-label': `下移${CARD_LABELS[id]}` }, onClick: async () => { [order[idx + 1], order[idx]] = [order[idx], order[idx + 1]]; paintLayout(); await persistLayout(); } }) : null,
            el('button', { className: 'btn btn--ghost btn--sm', type: 'button', text: isHidden ? '显示' : '隐藏', onClick: async () => { if (isHidden) hidden.delete(id); else hidden.add(id); paintLayout(); await persistLayout(); } }),
          ),
        ));
      });
    };
    paintLayout();
    mount(el('div', { className: 'card col' },
      el('div', { className: 'card__head', style: { marginBottom: '0' } },
        el('div', { className: 'card__title', text: '首页卡片布局' }),
        el('button', { className: 'btn btn--ghost btn--sm', type: 'button', text: '恢复默认', onClick: async () => {
          order = DEFAULT_HOME_ORDER.slice();
          hidden = new Set();
          paintLayout();
          await persistLayout();
        } }),
      ),
      el('div', { className: 'muted', text: '隐藏卡片只影响首页展示，不会删除任何健康记录。' }),
      layoutList,
    ));
  }

  if (activeSection === 'data') {
    const backupLine = el('div', { className: 'muted backup-line', text: '上次备份：读取中…' });
    const refreshBackupLine = async () => {
      try { backupLine.textContent = `上次备份：${backupStatusText(await exportStatus())}`; } catch { backupLine.textContent = '上次备份：读取失败'; }
    };
    const exportJsonBtn = el('button', { className: 'btn btn--ghost btn--block', text: '导出 JSON（全量备份）' });
    exportJsonBtn.addEventListener('click', async () => {
      exportJsonBtn.disabled = true;
      try { await exportBackupJSON(); toast('已开始下载 JSON', 'ok'); await refreshBackupLine(); } catch (err) { toast(`导出失败：${err.message || err}`, 'error'); } finally { exportJsonBtn.disabled = false; }
    });
    const exportCsvBtn = el('button', { className: 'btn btn--ghost btn--block', text: '导出 CSV（明细表格）' });
    exportCsvBtn.addEventListener('click', async () => {
      exportCsvBtn.disabled = true;
      try { download(`hms-${localDateStr()}.csv`, `\uFEFF${await exportCSV()}`, 'text/csv'); toast('已开始下载 CSV', 'ok'); } catch (err) { toast(`导出失败：${err.message || err}`, 'error'); } finally { exportCsvBtn.disabled = false; }
    });
    const fileInput = el('input', { className: 'input', type: 'file', accept: '.json,application/json' });
    const modeSelect = selectBox([
      { value: 'merge', label: '合并（保留现有数据）' },
      { value: 'replace', label: '覆盖（先清空现有数据）' },
    ], 'merge');
    const importBtn = el('button', { className: 'btn btn--ghost btn--block', text: '导入 JSON' });
    const preview = el('div', { className: 'muted', attr: { 'aria-live': 'polite' } });
    const lastImport = await lastImportTime().catch(() => null);
    const undoBtn = lastImport ? el('button', {
      className: 'btn btn--ghost btn--block', text: '恢复导入前数据 · ' + new Date(lastImport).toLocaleString(),
      onClick: async () => {
        if (!await confirmDialog({ title: '恢复导入前数据？', message: '恢复后，当前记录将替换为恢复点，操作前会保存当前数据。', okText: '确认恢复' })) return;
        undoBtn.disabled = true;
        try { await undoImport(); toast('已恢复导入前数据', 'ok'); await window.HMS.refresh(); }
        catch (err) { undoBtn.disabled = false; toast(err.message, 'error'); }
      },
    }) : null;
    let pending = null, revision = 0, fileRevision = 0, reviewed = null;
    const showPreview = async () => {
      const token = ++revision;
      reviewed = null;
      importBtn.disabled = true;
      preview.textContent = '';
      if (!pending) return;
      try {
        const plan = await previewImport(pending, modeSelect.value);
        if (token !== revision) return;
        reviewed = plan;
        preview.textContent = '导入前后记录数 · ' + plan.summary.join(' · ');
        importBtn.disabled = false;
      } catch (err) { if (token === revision) preview.textContent = err.message; }
    };
    modeSelect.addEventListener('change', showPreview);
    fileInput.addEventListener('change', async () => {
      pending = reviewed = null;
      revision++;
      const token = ++fileRevision;
      importBtn.disabled = true;
      preview.textContent = '';
      const file = fileInput.files && fileInput.files[0];
      if (!file) return;
      try {
        const parsed = JSON.parse(await file.text());
        if (!parsed || typeof parsed !== 'object') throw new Error('文件内容不是对象');
        if (token !== fileRevision) return;
        pending = parsed;
        await showPreview();
        toast(`已读取 ${file.name}`, 'ok');
      } catch (err) {
        if (token !== fileRevision) return;
        toast('读取失败：' + (err.message || err), 'error');
        fileInput.value = '';
      }
    });
    importBtn.addEventListener('click', async () => {
      if (!pending || !reviewed) { toast('请先选择要导入的 JSON 文件', 'error'); return; }
      const mode = modeSelect.value;
      const source = pending;
      const token = revision;
      const ok = await confirmDialog({
        title: mode === 'replace' ? '确认覆盖导入？' : '确认合并导入？',
        message: preview.textContent + '\n' + (mode === 'replace'
          ? '将替换当前健康记录。' : '按日期或编号去重，保留现有记录。') + '本机会保留最近一次导入前的恢复点，建议另存 JSON。',
        okText: mode === 'replace' ? '清空并导入' : '合并导入',
      });
      if (!ok || token !== revision) return;
      importBtn.disabled = true;
      try {
        const result = await importJSON(source, mode, reviewed);
        toast(`导入完成：体重 ${result.weights || 0}、饮食 ${result.meals || 0}、运动 ${result.exercises || 0}、饮水 ${result.waters || 0}`, 'ok');
        pending = null; fileInput.value = '';
        await window.HMS.refresh();
      } catch (err) { toast('导入失败：' + (err.message || err), 'error'); await showPreview(); }
    });
    const clearBtn = el('button', { className: 'btn btn--danger btn--block', text: '清空所有健康数据' });
    clearBtn.addEventListener('click', async () => {
      const ok = await confirmDialog({
        title: '清空所有健康数据？',
        message: '将删除全部体重、饮食、运动、饮水记录和照片。档案、目标、API Key 会保留。此操作无法撤销。',
        okText: '确认清空',
      });
      if (!ok) return;
      clearBtn.disabled = true;
      try { await clearAllData(); toast('数据已清空', 'ok'); await window.HMS.refresh(); } catch (err) { toast(`清空失败：${err.message || err}`, 'error'); clearBtn.disabled = false; }
    });
    refreshBackupLine();
    mount(el('div', { className: 'card col set-group' },
      el('div', { className: 'grid-2' }, exportJsonBtn, exportCsvBtn),
      backupLine,
      el('div', { className: 'muted', text: privacy.backupDetail }),
      el('div', { className: 'muted', text: '导入旧备份时会自动忽略其中的 API Key、令牌等敏感字段，保留本机凭据。' }),
      el('div', { className: 'divider' }),
      labeled('选择备份文件', fileInput),
      labeled('导入方式', modeSelect),
      preview, importBtn, undoBtn,
      el('div', { className: 'divider' }),
      el('button', { className: 'btn btn--ghost btn--block', text: '打开自检页', onClick: () => go('#/debug') }),
      clearBtn,
    ));
  }

  if (activeSection === 'about') {
    const updateResult = el('div', { className: 'col update-check' });
    let updateBusy = false;
    const showUpdateText = (text) => { updateResult.textContent = ''; updateResult.appendChild(el('div', { className: 'muted', text })); };
    const showUpdateAction = (remote) => {
      updateResult.textContent = '';
      updateResult.appendChild(el('div', { className: 'update-check__title', text: versionLabel(remote) ? `发现新版本 ${versionLabel(remote)}` : '发现新版本' }));
      if (!isInstallAvailable()) { updateResult.appendChild(el('div', { className: 'muted', text: webUpdateGuidance() })); return; }
      const installBtn = el('button', { className: 'btn btn--primary btn--block update-check__install', text: '下载并安装' });
      installBtn.addEventListener('click', () => {
        if (installBtn.disabled) return;
        installBtn.disabled = true; installBtn.textContent = '准备中…';
        const r = installUpdate(remote);
        if (r && r.ok === false) { installBtn.disabled = false; installBtn.textContent = '下载并安装'; toast(`更新失败：${r.reason || '未知错误'}`, 'error'); }
      });
      updateResult.appendChild(installBtn);
    };
    const checkUpdateNow = async () => {
      if (updateBusy) return;
      updateBusy = true; showUpdateText('正在检查更新…');
      try {
        const result = await checkForUpdate();
        if (result.status === 'unavailable') { showUpdateText(webUpdateGuidance()); return; }
        if (result.status === 'timeout' || result.status === 'error') { showUpdateText(updateErrorText(result)); return; }
        if (result.status === 'latest') { showUpdateText(`已是最新版本${result.local?.versionName ? `（当前 ${result.local.versionName}）` : ''}`); return; }
        clearDismissed();
        showUpdateAction(result.remote);
      } catch (err) { showUpdateText(`检查失败：${err.message || '未知错误'}`); } finally { updateBusy = false; }
    };
    mount(el('div', { className: 'card col set-group' },
      el('div', { className: 'row row--between set-row' }, el('span', { className: 'label', text: '版本' }), el('span', { className: 'muted', text: buildVersionLabel() })),
      el('button', { className: 'btn btn--ghost btn--block', text: '检查更新', onClick: checkUpdateNow }),
      updateResult,
      el('div', { className: 'divider' }),
      el('div', { className: 'muted', text: `隐私说明（${privacy.shortText}）：` }),
      el('div', { className: 'muted', text: `• 仅本机：${privacy.localDetail}` }),
      el('div', { className: 'muted', text: `• 云同步：${privacy.cloudDetail}` }),
      el('div', { className: 'muted', text: `• AI 识别与估算：${privacy.visionDetail}` }),
      el('div', { className: 'muted', text: '建议定期在「数据与备份」导出 JSON；清除浏览器数据会丢失记录。' }),
    ));
  }

  staggerEnter(cards, { stepMs: 40 });
  armPageMotion(root);
}
