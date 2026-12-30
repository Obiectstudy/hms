// 今日总览（SPEC §7「今日」）。只读聚合；写入口都在各自的专页（饮水 / 运动 / 饮食），今日页不再做快捷写入。
import { el, ring, bar, toast, emptyState, fmtKcal, fmtDateCN, fmt1, armPageMotion, staggerEnter, countUp } from '../js/ui.js';
import { localDateStr, daysAgo, targetMacros, weightStats, round1, kgToUnit, weightUnitLabel } from '../js/nutrition.js';
import { calorieComparison } from '../js/pure.js';
import { daySummary, rangeSummary, getGoals, recentWeights, getSettings, exportStatus, currentAccount, getSyncState, DEFAULT_HOME_ORDER } from '../js/store.js';
import { syncLabelOf, getDbName, observeSync } from '../js/db.js';
import { isCloudConfigured, readCloudAuth } from '../js/cloud-config.js';
// currentDailyTargets 走命名空间导入：命名导入缺导出会在模块链接期直接抛 SyntaxError（整页连同套件一起崩），
// 而这条接口由并行的实现方交付 —— 中间态必须能降级。与 views/food.js 里 foodsLib.foodUnits 同一套防御。
import * as storeApi from '../js/store.js';
// 导出下载只有一份实现（view 之间共用，避免两处逻辑漂移）。
import { exportBackupJSON } from './settings.js';

// 提醒阈值：从未备份，或上次备份已满 7 天。
const BACKUP_REMIND_DAYS = 7;
let stopObserving;
const go = (hash) => window.HMS.navigate(hash);

/** 「还没有备份过」/「已 N 天没备份」。 */
export function backupReminderText(status) {
  const days = status && status.days;
  if (days == null || !Number.isFinite(Number(days))) return '还没有备份过';
  return `已 ${Math.max(0, Math.round(Number(days)))} 天没备份`;
}

/** hasData 且（从未备份 或 距上次 ≥ 7 天）才提醒；没数据时提醒等于噪音。 */
export function needsBackupReminder(status) {
  const s = status || {};
  if (!s.hasData) return false;
  if (s.days == null) return true;
  const days = Number(s.days);
  return Number.isFinite(days) && days >= BACKUP_REMIND_DAYS;
}

function macroRow({ label, value, target, color, unit = 'g', note }) {
  return el('div', { className: 'col macro' },
    el('div', { className: 'row row--between' },
      el('span', { className: 'label', text: label }),
      el('span', { className: 'macro__nums' },
        el('span', { className: 'strong', text: fmt1(value) }),
        // 目标用与「每日目标」表同一套数字文本：同屏两处不该出现 126 / 125.5 这种分歧。
        el('span', { className: 'muted', text: ` / ${numText(target) || '0'} ${unit}` }),
      ),
    ),
    bar({ value, max: target, color }),
    note ? el('div', { className: 'macro__note muted', text: note }) : null,
  );
}

/**
 * 三大宏量进度条的上限：优先用 currentDailyTargets() 的克数（与「每日目标」表同源），
 * 目标拿不到时才回落到 goals 占比的 4/4/9 反算 —— 降级不等于让进度条消失。
 */
function targetMacroGrams(targets, goals) {
  const fallback = targetMacros(Number(goals.calorieTarget) || 1, {
    carb: goals.carbPct, protein: goals.proteinPct, fat: goals.fatPct,
  });
  const t = normalizeDailyTargets(targets);
  if (!t) return fallback;
  const pick = (key) => {
    const grams = Number(t[key] && t[key].g);
    return Number.isFinite(grams) && grams > 0 ? grams : fallback[key];
  };
  return { carb: pick('carb'), protein: pick('protein'), fat: pick('fat') };
}

/* ---------- 每日目标（用户决策：指南口径 + 蛋白 g/kg + 纤维 / 钠纳入目标） ---------- */

/** 数字文本：整数不带小数点、有小数保留 1 位；非有限值（脏数据 / 溢出）返回空串，由调用方整行不渲染。 */
function numText(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '';
  const r = Math.round(v * 10) / 10;
  if (!Number.isFinite(r)) return '';
  return Number.isInteger(r) ? String(r) : r.toFixed(1);
}

/** 目标对象是否可用：热量是有限正数才算（空对象 / 脏值 / 接口没落地一律 null → 降级卡）。 */
export function normalizeDailyTargets(raw) {
  const t = raw && typeof raw === 'object' ? raw : null;
  if (!t) return null;
  const kcal = Number(t.calorieTarget);
  return Number.isFinite(kcal) && kcal > 0 ? t : null;
}

/**
 * 目标载入守卫：接口没落地 / 读库抛错 一律降级成 null（目标卡退化成一行说明，不整页白屏）。
 * fetcher 只用于测试注入，生产路径永远是 store.currentDailyTargets()。
 */
export async function dailyTargetsOrNull(fetcher) {
  const load = typeof fetcher === 'function'
    ? fetcher
    : (typeof storeApi.currentDailyTargets === 'function' ? () => storeApi.currentDailyTargets() : null);
  if (!load) return null;
  try {
    return await load();
  } catch (error) {
    if (typeof console !== 'undefined') console.warn('[HMS] 每日目标不可用：', error);
    return null;
  }
}

/** 目标表：热量 + 三大宏量，宏量一行里同时给克数与供能比（如「碳水 260 g · 52%」）。 */
export function dailyTargetRows(targets) {
  const t = normalizeDailyTargets(targets);
  if (!t) return [];
  const rows = [];
  const kcal = numText(t.calorieTarget);
  if (kcal) rows.push({ key: 'kcal', label: '热量', text: `${kcal} kcal` });
  for (const [key, label] of [['carb', '碳水'], ['protein', '蛋白质'], ['fat', '脂肪']]) {
    const grams = numText(t[key] && t[key].g);
    const pct = numText(t[key] && t[key].pct);
    if (!grams || !pct) continue;
    rows.push({ key, label, text: `${grams} g · ${pct}%` });
  }
  return rows;
}

/** 推算依据一行：按减脂目标 · 蛋白 1.4 g/kg · 热量 −20%（缺字段就只说能说的那几段）。 */
export function basisText(basis) {
  const b = basis && typeof basis === 'object' ? basis : {};
  if (b.manual) return '按自定义营养比例';
  const kind = { cut: '减脂', maintain: '维持', bulk: '增肌' }[b.goalKind];
  const adjust = Number(b.calorieAdjustPct);
  const parts = [];
  if (kind) parts.push(`按${kind}目标`);
  const perKg = numText(b.gPerKg);
  if (perKg) parts.push(`蛋白 ${perKg} g/kg`);
  if (Number.isFinite(adjust) && adjust !== 0) parts.push(`热量 ${adjust > 0 ? '+' : '−'}${numText(Math.abs(adjust))}%`);
  return parts.join(' · ');
}

/**
 * 上限型目标（钠）的进度：超了说「已超」，没超说「距上限」。
 * 方向不能反 —— 钠是「不超过」，超了是风险，不是「完成得更多」。
 */
export function limitProgress(value, limit, unit = '') {
  const v = Number(value);
  const m = Number(limit);
  if (!Number.isFinite(v) || !Number.isFinite(m) || m <= 0) return null;
  const over = v > m;
  return {
    warn: over,
    main: `${numText(v)} / ${numText(m)}${unit}`,
    note: over
      ? `已超 ${numText(round1(v - m))}${unit} · 钠是上限目标`
      : `距上限还有 ${numText(round1(m - v))}${unit}`,
  };
}

/** 下限型目标（纤维）的进度：「还差 X」/「已达标」；超了不是问题。 */
export function floorProgress(value, target, unit = '') {
  const v = Number(value);
  const m = Number(target);
  if (!Number.isFinite(v) || !Number.isFinite(m) || m <= 0) return null;
  const done = v >= m;
  return {
    warn: false,
    main: `${numText(v)} / ${numText(m)}${unit}`,
    note: done ? '已达标' : `还差 ${numText(round1(m - v))}${unit}`,
  };
}

/**
 * 纤维 / 钠的进度行。缺数据的条目只报「暂无数据」，不画进度条 —— 缺数据不是 0。
 * missing > 0 时追加一句实话（与 views/food.js 的纤维口径一致），免得用户以为这就是全部摄入。
 */
function progressRow({ label, totals, targets, unit, kind, color }) {
  const value = totals.value;
  const target = Number(targets);
  const progress = value == null
    ? null
    : (kind === 'limit' ? limitProgress(value, target, unit) : floorProgress(value, target, unit));
  const main = progress
    ? progress.main
    : (value == null ? '暂无数据' : `${numText(value)}${unit}`);
  const note = progress
    ? `${progress.note}${totals.missing > 0 ? '（部分食物无数据）' : ''}`
    : (value == null ? '食物库暂无这项数据' : '目标数据不完整');
  return el('div', { className: 'col macro target-row' },
    el('div', { className: 'row row--between' },
      el('span', { className: 'label', text: label }),
      el('span', { className: 'macro__nums strong', text: main }),
    ),
    progress ? bar({ value, max: target, color: progress.warn ? 'var(--warn)' : color }) : null,
    note ? el('div', { className: `muted${progress && progress.warn ? ' trend-up' : ''}`, text: note }) : null,
  );
}

/**
 * 每日目标卡：目标表（比例 + 克数）+ 纤维进度 + 推算依据。
 * 钠不在这张卡里 —— 用户要求钠作为宏量营养素之一，与碳水 / 蛋白质 / 脂肪并列（见 macroCard）。
 * 数据一律来自 currentDailyTargets()：这里不重算 BM / TDEE，也没有第二套口径。
 */
function targetCard(targets, dayItems) {
  const card = el('div', { className: 'card col card--half' },
    el('div', { className: 'card__head', style: { marginBottom: '0' } },
      el('div', { className: 'card__title', text: '每日目标' }),
    ),
  );
  const t = normalizeDailyTargets(targets);
  if (!t) {
    card.appendChild(el('div', { className: 'muted', text: '目标数据暂不可用' }));
    return card;
  }
  for (const row of dailyTargetRows(t)) {
    card.appendChild(el('div', { className: 'col macro target-row' },
      el('div', { className: 'row row--between' },
        el('span', { className: 'label', text: row.label }),
        el('span', { className: 'macro__nums strong', text: row.text }),
      ),
    ));
  }
  card.appendChild(progressRow({
    label: '膳食纤维', totals: nutrientTotals(dayItems, 'fiber'), targets: t.fiber && t.fiber.g,
    unit: ' g', kind: 'floor', color: 'var(--brand-2)',
  }));
  const basis = basisText(t.basis);
  if (basis) card.appendChild(el('div', { className: 'muted', text: basis }));
  return card;
}

/** 顶部备份提醒条：--warn 系配色，导出成功后自己消失；关闭只作用于当前这次渲染，不写进设置。 */
function backupBar(status) {
  const exportBtn = el('button', { className: 'btn btn--sm backup-bar__btn', text: '导出' });
  const closeBtn = el('button', {
    className: 'backup-bar__close',
    text: '×',
    attr: { type: 'button', 'aria-label': '关闭备份提醒' },
  });
  const bar = el('div', { className: 'backup-bar', attr: { role: 'status' } },
    el('div', { className: 'backup-bar__text' },
      el('span', { className: 'backup-bar__icon', text: '!', attr: { 'aria-hidden': 'true' } }),
      el('span', { text: `${backupReminderText(status)}，建议导出备份` }),
    ),
    el('div', { className: 'backup-bar__actions' }, exportBtn, closeBtn),
  );
  closeBtn.addEventListener('click', () => {
    // 只关掉这一次：不持久化，下次打开仍会提醒，不会变成「永不提醒」。
    bar.remove();
  });
  exportBtn.addEventListener('click', async () => {
    exportBtn.disabled = true;
    try {
      await exportBackupJSON();
      const next = await exportStatus();
      if (!needsBackupReminder(next)) bar.remove();
      else exportBtn.disabled = false;
      toast('备份已导出', 'ok');
    } catch (err) {
      toast(`导出失败：${err && err.message ? err.message : err}`, 'error');
      exportBtn.disabled = false;
    }
  });
  return bar;
}

/**
 * 只累加有已知值的条目，并把「有多少条缺数据」一起带出来。
 * known = 0 时 value 是 null —— 界面据此说「暂无数据」，而不是报一个看起来像「一点都没吃」的 0。
 */
function nutrientTotals(items, key) {
  let total = 0;
  let known = 0;
  let sum = 0;
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item !== 'object') continue;
    total += 1;
    const raw = item[key];
    if (raw == null || !Number.isFinite(Number(raw))) continue;
    known += 1;
    sum += Number(raw);
  }
  return { value: known ? round1(sum) : null, known, total, missing: total - known };
}

/**
 * 膳食纤维一行（宏量营养素卡里的「当日摄取」口径：只报摄取量，进度在「每日目标」卡里给）。
 * 缺数据的条目不参与累加，但必须说出来：一个不声不响的和会让人以为这就是全部摄入。
 * 文案口径与 views/food.js 的 fiberSummaryText() 一致（两页说同一件事，用户不会看到两种解释）。
 */
function fiberRow(items) {
  const { value, known, total } = nutrientTotals(items, 'fiber');
  if (!total) return null;
  const shown = value == null ? '暂无数据' : `${fmt1(value)} g`;
  const note = !known ? '食物库暂无纤维数据' : total > known ? '部分食物无数据' : '';
  return el('div', { className: 'col macro' },
    el('div', { className: 'row row--between' },
      el('span', { className: 'label', text: '膳食纤维' }),
      el('span', { className: 'macro__nums' }, el('span', { className: 'strong', text: shown })),
    ),
    note ? el('div', { className: 'muted', text: note }) : null,
  );
}

/**
 * 钠一行：用户要求钠是宏量营养素之一，与碳水 / 蛋白质 / 脂肪并列 —— 同一张卡、同一套进度条。
 * 口径与「每日目标」卡里的纤维行完全一致（nutrientTotals 只累加有值的条目、缺数据说缺数据），
 * 但方向必须反过来：钠是「不超过」型上限，超了说「已超」，没超说「距上限」。
 *
 * 缺数据不是 0（与膳食纤维「缺数据不显示纤 0」同一条红线）：食物库里多数条目没有 sodium 字段，
 * 照常画 0.0 会被读成「今天完全没摄入钠」，真相是「数据未知」。所以这一行单独特判：
 *   · 一条钠数据都没有   → 主数值位说「暂无数据」，且不画进度条（0% 的假进度同样会被读成没吃钠）；
 *   · 部分条目有钠数据   → 报已知值之和，并标注「（部分食物无数据）」；
 *   · 全部条目都有钠数据 → 照常「X / 上限 mg」+ 进度条。
 * 只有钠这一行特判：macroRow 的通用格式契约（碳水 / 蛋白质 / 脂肪）一个字不动。
 */
function sodiumRow(items, targets) {
  const totals = nutrientTotals(items, 'sodium');
  const limit = Number(targets && targets.sodium && targets.sodium.mg);
  const usable = Number.isFinite(limit) && limit > 0;
  const known = totals.value != null;
  const progress = known && usable ? limitProgress(totals.value, limit, ' mg') : null;

  // 已知读数沿用 macroRow 的数字文本（fmt1，一位小数）：同屏四行口径必须一致，两种精度会互相打架。
  const main = known ? fmt1(totals.value) : '暂无数据';
  const note = known
    ? `${progress ? progress.note : '目标数据不完整'}${totals.missing > 0 ? '（部分食物无数据）' : ''}`
    : (totals.total ? '食物库暂无这项数据' : '暂无钠数据');

  return el('div', { className: 'col macro' },
    el('div', { className: 'row row--between' },
      el('span', { className: 'label', text: '钠' }),
      el('span', { className: 'macro__nums' },
        el('span', { className: `strong${known ? '' : ' macro__unknown'}`, text: main }),
        // 上限跟着读数位一起给：没有读数时也保留「/ 2000 mg」，与碳水/蛋白/脂肪同一列对齐
        el('span', { className: 'muted', text: usable ? ` / ${numText(limit)} mg` : ' mg' }),
      ),
    ),
    // 没有已知读数就不画进度：一条 0% 的空填充和「0.0」一样会被读成「今天没吃钠」。
    progress ? bar({ value: totals.value, max: limit, color: progress.warn ? 'var(--warn)' : 'var(--brand-2)' }) : null,
    note ? el('div', { className: `macro__note muted${progress && progress.warn ? ' trend-up' : ''}`, text: note }) : null,
  );
}

/**
 * 宏量营养素卡：碳水 / 蛋白质 / 脂肪 / 钠（并列，同一套进度条）+ 膳食纤维（只报摄取量）。
 * 「每日目标」卡只管目标口径与推算依据，不再重复画钠的进度 —— 同屏两处同一个读数只会互相打架。
 */
/**
 * 营养与目标合并卡（B03）：避免重复展示两张「目标」卡，保留碳水/蛋白质/脂肪/钠（上限语义）/纤维（下限语义），
 * 并用可展开的 <details> 收纳计算依据与各项目标克数。
 */
function macroCard(intake, dayItems, targets, goals) {
  const grams = targetMacroGrams(targets, goals);
  const t = normalizeDailyTargets(targets);
  const card = el('div', { className: 'card col card--span2', attr: { 'data-card-id': 'macros' } },
    el('div', { className: 'card__head', style: { marginBottom: '0' } },
      el('div', { className: 'card__title', text: '宏量营养素与目标' }),
      t ? el('span', { className: 'muted', text: `目标 ${numText(t.calorieTarget)} kcal` }) : null,
    ),
    macroRow({ label: '碳水', value: intake.carb, target: grams.carb, color: 'var(--carb)' }),
    macroRow({ label: '蛋白质', value: intake.protein, target: grams.protein, color: 'var(--protein)' }),
    macroRow({ label: '脂肪', value: intake.fat, target: grams.fat, color: 'var(--fat)' }),
  );
  if (t) {
    const basis = basisText(t.basis);
    const details = el('details', { className: 'details' },
      el('summary', { className: 'muted', text: basis ? `计算依据 · ${basis}` : '查看计算依据与每日目标' }),
      el('div', { className: 'col', style: { paddingTop: '8px', gap: '4px' } },
        dailyTargetRows(t).map((row) => el('div', { className: 'row row--between target-row' },
          el('span', { className: 'label', text: row.label }),
          el('span', { className: 'strong', text: row.text }),
        )),
        basis ? el('div', { className: 'muted', text: `依据：${basis}（《中国居民膳食指南(2022)》口径）` }) : null,
      ),
    );
    card.appendChild(details);
  } else {
    card.appendChild(el('div', { className: 'muted', text: '目标数据暂不可用' }));
  }
  card.appendChild(el('details', { className: 'nutrition-more' },
    el('summary', { text: '钠与膳食纤维' }),
    sodiumRow(dayItems, t),
    t ? progressRow({
      label: '膳食纤维', totals: nutrientTotals(dayItems, 'fiber'), targets: t.fiber && t.fiber.g,
      unit: ' g', kind: 'floor', color: 'var(--brand-2)',
    }) : fiberRow(dayItems),
  ));
  return card;
}

/**
 * 一格数字。motion 传 { from, to, format } 时走 countUp —— 它先把终值同步写进 DOM，
 * 「滚动」只是叠在上面的视觉层；不传就保持原来的静态写法（两条路径的文字完全一样）。
 */
function statBlock(label, value, unit, motion) {
  const valueNode = el('span', { className: 'stat__value', text: value });
  if (motion) countUp(valueNode, motion.from == null ? 0 : motion.from, motion.to, motion.format || fmtKcal);
  return el('div', { className: 'stat' },
    el('div', { className: 'stat__line' },
      valueNode,
      unit ? el('span', { className: 'stat__unit', text: unit }) : null,
    ),
    el('div', { className: 'stat__label', text: label }),
  );
}

function greetingOf(hour = new Date().getHours()) {
  if (hour < 6) return '夜深了';
  if (hour < 11) return '早上好';
  if (hour < 14) return '中午好';
  if (hour < 18) return '下午好';
  return '晚上好';
}

function buildTrendCard(rows, calorieTarget) {
  const dates = [];
  for (let i = 6; i >= 0; i -= 1) dates.push(daysAgo(i));
  const byDate = new Map((Array.isArray(rows) ? rows : []).map((r) => [r.date, r]));
  const maxVal = Math.max(
    calorieTarget,
    ...dates.map((d) => Number(byDate.get(d)?.kcal) || 0),
    1,
  );
  let recordedDays = 0;
  const cols = dates.map((d) => {
    const rec = byDate.get(d);
    const hasRecord = Boolean(rec && (rec.kcal > 0 || rec.burned > 0 || rec.water > 0 || rec.weightKg != null));
    if (rec && rec.kcal > 0) recordedDays += 1;
    const kcal = rec ? Number(rec.kcal) || 0 : 0;
    const hPct = kcal > 0 ? Math.max(8, Math.min(100, Math.round((kcal / maxVal) * 100))) : 0;
    const isOver = kcal > calorieTarget;
    const dayLabel = d.slice(8);
    return el('div', {
      className: 'dash-trend-col',
      attr: { title: hasRecord ? `${d}：摄入 ${Math.round(kcal)} kcal` : `${d}：暂无记录` },
    },
      el('div', {
        className: `dash-trend-bar${kcal <= 0 ? ' dash-trend-bar--empty' : ''}${isOver ? ' dash-trend-bar--over' : ''}`,
        style: kcal > 0 ? { height: `${hPct}%` } : null,
      }),
      el('span', { className: 'dash-trend-day', text: dayLabel }),
    );
  });
  return el('div', { className: 'card col card--span2', attr: { 'data-card-id': 'trend' } },
    el('div', { className: 'card__head', style: { marginBottom: '0' } },
      el('div', { className: 'card__title', text: '近 7 日趋势' }),
      el('button', {
        className: 'btn btn--ghost btn--sm',
        text: '周报 ›',
        onClick: () => go('#/reports'),
      }),
    ),
    el('div', { className: 'dash-trend-bars', attr: { role: 'img', 'aria-label': `近 7 日饮食热量柱状图，有效记录 ${recordedDays} 天` } }, cols),
    el('div', { className: 'muted', text: `近 7 天有效饮食记录 ${recordedDays}/7 天（灰点表示无记录，非零摄入）` }),
  );
}

/**
 * targets 只用于测试注入（钉住「读数全部来自 currentDailyTargets()」这条契约）；
 * 生产路径不传，走 store.currentDailyTargets()。
 */
export async function render(root, options = {}) {
  // 视觉层：只给页面根节点加一个网格类（styles.css 的 .dash-grid），不新增节点、不改顺序。
  if (root && root.classList && typeof root.classList.add === 'function') root.classList.add('dash-grid');
  const date = localDateStr();
  const injected = options && 'targets' in options ? options.targets : undefined;
  const owner = getDbName();
  const [summary, goals, weights, settings, targets, account, syncState, profile] = await Promise.all([
    daySummary(date),
    getGoals(),
    recentWeights(30),
    getSettings(),
    injected !== undefined ? Promise.resolve(injected) : dailyTargetsOrNull(),
    currentAccount().catch(() => null),
    getSyncState().catch(() => null),
    typeof storeApi.getProfile === 'function' ? storeApi.getProfile().catch(() => null) : Promise.resolve(null),
  ]);
  const weightUnit = settings && settings.weightUnit === 'jin' ? 'jin' : 'kg';
  const weightLabel = weightUnitLabel(weightUnit);
  const showWeight = (kg) => kgToUnit(kg, weightUnit);

  const intake = summary.intake || { kcal: 0, carb: 0, protein: 0, fat: 0 };
  const dayItems = [];
  for (const meal of (Array.isArray(summary.meals) ? summary.meals : [])) {
    for (const item of (Array.isArray(meal.items) ? meal.items : [])) dayItems.push(item);
  }
  const burned = Number(summary.burned) || 0;
  const waterMl = Number(summary.water) || 0;
  const waterTarget = Number(goals.waterMl) || 2000;
  const calorieTarget = Number(targets?.calorieTarget || goals.calorieTarget) || 1;
  const exerciseCount = Array.isArray(summary.exercises) ? summary.exercises.length : 0;

  const nickname = (profile && profile.nickname) || (account && account.name) || '我';
  const avatarText = String(nickname).trim().slice(0, 1) || '我';
  const cloudAuth = isCloudConfigured() && account && account.id ? readCloudAuth(account.id) : null;
  const loggedIn = Boolean(cloudAuth && cloudAuth.token);
  const syncButton = el('button', { type: 'button', onClick: () => go('#/account') });
  const showStatus = state => {
    const auth = isCloudConfigured() && account?.id ? readCloudAuth(account.id) : null;
    const label = auth?.needsLogin ? '需重新登录' : syncLabelOf(Boolean(auth?.token), state);
    const tone = label === '已同步' ? 'ok' : 'warn';
    syncButton.className = 'dash-sync-pill' + (loggedIn ? ' dash-sync-pill--' + tone : '');
    syncButton.textContent = label;
    syncButton.setAttribute('aria-label', `同步状态：${label}，点击管理账号与同步`);
  };
  showStatus(syncState);
  stopObserving?.();
  if (loggedIn) {
    const unsubscribe = observeSync(async (name, result) => {
      if (!root.isConnected) return unsubscribe();
      if (owner !== name || getDbName() !== owner) return;
      if (result.ok && ['pull', 'conflict-pull'].includes(result.action)) return window.HMS.refresh();
      showStatus(await getSyncState());
    });
    stopObserving = unsubscribe;
  }

  root.appendChild(el('div', { className: 'dash-head dash-hero-head' },
    el('div', { className: 'dash-hero-head__left' },
      el('div', { className: 'h1', text: `${greetingOf()}，${nickname}` }),
      el('div', { className: 'muted' }, fmtDateCN(date), el('span', { className: 'dash-heading-note', text: ' · 今日总览' })),
    ),
    el('div', { className: 'dash-hero-head__right' },
      el('button', { className: 'report-link', type: 'button', text: '周报', onClick: () => go('#/reports') }),
      syncButton,
      el('button', {
        className: 'dash-avatar',
        type: 'button',
        text: avatarText,
        attr: { 'aria-label': '设置', title: '设置' },
        onClick: () => go('#/settings'),
      }),
    ),
  ));

  // 构建各卡片，并按账号偏好（homeLayout，D04）控制显隐与排序。
  const cal = calorieComparison({ intakeKcal: intake.kcal, burnedKcal: burned, calorieTarget });
  const ringLabel = cal.isNetOver ? `净摄入（超 ${fmtKcal(cal.overNet)}）` : `净摄入（约 ${cal.netPct}%）`;
  const balanceBlock = cal.isNetOver
    ? el('div', { className: 'stat' },
      el('div', { className: 'stat__line' },
        el('span', { className: 'stat__value trend-up', text: fmtKcal(cal.overNet) }),
        el('span', { className: 'stat__unit', text: 'kcal' }),
      ),
      el('div', { className: 'stat__label trend-up', text: '超出' }),
    )
    : statBlock('剩余', fmtKcal(cal.remaining), 'kcal', { from: 0, to: cal.remaining });
  const formulaNote = cal.intake === 0 && cal.burned === 0
    ? `净摄入 = 总摄入 − 运动消耗（今日暂无记录，目标 ${fmtKcal(cal.target)} kcal）`
    : `净摄入 = 总摄入 − 运动消耗 = ${fmtKcal(cal.intake)} − ${fmtKcal(cal.burned)} = ${fmtKcal(cal.net)} kcal（约 ${cal.netPct}%${cal.isNetOver ? `，超出 ${fmtKcal(cal.overNet)} kcal` : ''}）`;

  const caloriesCard = el('div', { className: 'card card--span2 energy', attr: { 'data-card-id': 'calories' } },
    el('div', { className: 'card__head energy-label' }, '净摄入', el('span', { className: 'card__title', text: '热量' })),
    el('div', { className: 'energy-top' },
      el('div', {},
        el('div', { className: 'primary-number' }, fmtKcal(cal.net), el('span', { text: ' kcal' })),
        el('div', { className: 'energy-target', text: `目标 ${fmtKcal(cal.target)} kcal` }),
      ),
      el('div', { className: 'energy-ring', attr: { 'aria-label': ringLabel, role: 'img' } },
        ring({ value: cal.net, max: cal.target, label: ringLabel, unit: 'kcal', color: cal.isNetOver ? 'var(--energy-warn)' : 'var(--energy-arc)' }),
        el('strong', { text: `${cal.netPct}%` }),
      ),
    ),
    el('div', { className: 'dash-cal-stats' },
      statBlock('总摄入', fmtKcal(cal.intake), 'kcal', { from: 0, to: cal.intake }),
      statBlock('运动', fmtKcal(cal.burned), 'kcal', { from: 0, to: cal.burned }),
      balanceBlock,
    ),
    el('details', { className: 'energy-info' },
      el('summary', { text: '计算明细' }),
      el('div', { text: formulaNote }),
    ),
  );

  const stats = weightStats(Array.isArray(weights) ? weights : []);
  const delta7Text = stats.delta7 == null
    ? '暂无7日对比'
    : `${stats.delta7 > 0 ? '+' : ''}${fmt1(showWeight(stats.delta7))} ${weightLabel}`;

  const weightMini = el('button', {
    className: 'dash-mini-card',
    type: 'button',
    attr: { 'data-card-id': 'weight', 'aria-label': '查看体重详情' },
    onClick: () => go('#/weight'),
  },
    el('span', { className: 'dash-mini-card__label', text: '体重' }),
    el('span', { className: 'dash-mini-card__val', text: stats.latest == null ? '未记录' : `${fmt1(showWeight(stats.latest))} ${weightLabel}` }),
    el('span', { className: 'dash-mini-card__sub', text: delta7Text }),
  );
  const waterMini = el('button', {
    className: 'dash-mini-card',
    type: 'button',
    attr: { 'data-card-id': 'water', 'aria-label': '查看饮水详情' },
    onClick: () => go('#/water'),
  },
    el('span', { className: 'dash-mini-card__label', text: '饮水' }),
    el('span', { className: 'dash-mini-card__val', text: `${fmtKcal(waterMl)} ml` }),
    el('span', { className: 'dash-mini-card__sub', text: `目标 ${fmtKcal(waterTarget)} ml` }),
  );
  const trainingMini = el('button', {
    className: 'dash-mini-card',
    type: 'button',
    attr: { 'data-card-id': 'training', 'aria-label': '查看训练与运动记录' },
    onClick: () => go('#/training?tab=log'),
  },
    el('span', { className: 'dash-mini-card__label', text: '运动' }),
    el('span', { className: 'dash-mini-card__val', text: `${fmtKcal(burned)} kcal` }),
    el('span', { className: 'dash-mini-card__sub', text: exerciseCount ? `${exerciseCount} 次记录` : '今日暂无记录' }),
  );

  const cardMap = {
    calories: caloriesCard,
    macros: macroCard(intake, dayItems, targets, goals),
    weight: weightMini,
    water: waterMini,
    training: trainingMini,
    trend: el('div', { hidden: true }),
  };

  const layout = settings && settings.homeLayout && typeof settings.homeLayout === 'object' ? settings.homeLayout : {};
  const hiddenSet = new Set(Array.isArray(layout.hidden) ? layout.hidden : []);
  const rawOrder = Array.isArray(layout.order) ? layout.order : DEFAULT_HOME_ORDER;
  const order = [...rawOrder.filter((id) => id in cardMap), ...DEFAULT_HOME_ORDER.filter((id) => !rawOrder.includes(id))];

  const cards = [];
  const miniIds = new Set(['weight', 'water', 'training']);
  const visibleMini = order.filter((id) => miniIds.has(id) && !hiddenSet.has(id)).map((id) => cardMap[id]);
  let miniMounted = false;

  for (const id of order) {
    if (hiddenSet.has(id)) continue;
    if (miniIds.has(id)) {
      if (!miniMounted && visibleMini.length) {
        const strip = el('div', { className: 'card--span2 dash-summary-strip' }, visibleMini);
        root.appendChild(strip);
        cards.push(...visibleMini);
        miniMounted = true;
      }
      continue;
    }
    const node = cardMap[id];
    if (!node) continue;
    cards.push(node);
    root.appendChild(node);
  }

  // 先把首屏放进页面。趋势只查前六天，第七天复用上面的同一份摘要。
  const needTrend = cards.includes(cardMap.trend);
  const [past, backup] = await Promise.all([
    needTrend ? rangeSummary(daysAgo(6), daysAgo(1)).catch(() => []) : [],
    exportStatus().catch(() => null),
  ]);
  if (getDbName() !== owner) return;
  if (needTrend) {
    const trend = buildTrendCard([...past, { date, kcal: intake.kcal, burned, water: waterMl, weightKg: summary.weight?.weightKg }], cal.target);
    root.insertBefore(trend, cardMap.trend);
    cardMap.trend.remove();
    cards[cards.indexOf(cardMap.trend)] = trend;
  }
  if (needsBackupReminder(backup)) {
    const children = Array.from(root.childNodes);
    const core = children.includes(caloriesCard) ? caloriesCard : children[1];
    root.insertBefore(backupBar(backup), children[children.indexOf(core) + 1] || null);
  }
  import('../js/update.js').then(({ initUpdateBanner }) => {
    initUpdateBanner({ mount: node => root.insertBefore(node, root.firstChild) });
  }).catch(() => {});
  staggerEnter(cards, { stepMs: 40 });
  armPageMotion(root);
}