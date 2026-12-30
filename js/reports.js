/**
 * 本地周报、对比与趋势纯计算层（D01–D03）。
 * 零 DOM / 零网络 / 零存储：所有统计、分母与摘要均严格可复算，缺测日绝不当作零摄入。
 */
import { localDateStr, parseDateStr, round1, targetMacros } from './nutrition.js';

function num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function addDays(dateStr, delta) {
  const d = parseDateStr(dateStr);
  if (Number.isNaN(d.getTime())) return '';
  d.setDate(d.getDate() + delta);
  return localDateStr(d);
}

/** 获取某日期所在自然周的周一与周日（ISO 周：周一为第 1 天）。 */
export function weekRangeOf(anchorDate) {
  const base = parseDateStr(anchorDate || localDateStr());
  if (Number.isNaN(base.getTime())) return weekRangeOf(localDateStr());
  const dow = base.getDay(); // 0=Sun..6=Sat
  const offsetToMon = dow === 0 ? -6 : 1 - dow;
  base.setDate(base.getDate() + offsetToMon);
  const start = localDateStr(base);
  const end = addDays(start, 6);
  return { start, end };
}

export function shiftWeek(weekStart, deltaWeeks) {
  return addDays(weekStart, Math.round(num(deltaWeeks)) * 7);
}

function dateList(fromDate, toDate) {
  const out = [];
  if (!fromDate || !toDate || fromDate > toDate) return out;
  let cur = fromDate;
  for (let i = 0; i < 400 && cur && cur <= toDate; i += 1) {
    out.push(cur);
    cur = addDays(cur, 1);
  }
  return out;
}

/** 计算截至某日的连续记录天数（饮食/饮水/体重/运动任一项有效即算一天）。 */
export function computeStreak(rowsByDate, throughDate, maxLookback = rowsByDate.size) {
  let streak = 0;
  let cur = throughDate;
  for (let i = 0; i < maxLookback && cur; i += 1) {
    const r = rowsByDate.get(cur);
    const hasAny = Boolean(r && (num(r.kcal) > 0 || num(r.water) > 0 || num(r.burned) > 0 || r.weightKg != null));
    if (!hasAny) break;
    streak += 1;
    cur = addDays(cur, -1);
  }
  return streak;
}

// 只有连续记录一直延伸至查询起点时才向前读。每批 56 天，遇到第一处空白即停。
export async function readStreak(throughDate, loadRange) {
  let end = throughDate, total = 0;
  while (end) {
    const start = addDays(end, -55);
    if (!start) break;
    const rows = await loadRange(start, end);
    const count = computeStreak(new Map(rows.map(row => [row.date, row])), end, 56);
    total += count;
    if (count !== 56) break;
    end = addDays(start, -1);
  }
  return total;
}

export function targetsOn(date, today, snapshots, current) {
  if (date >= today) return current;
  const past = snapshots?.[date] || snapshots?.baseline;
  return past?.calorieTarget > 0 && past.protein?.g > 0 && past.water?.ml > 0 ? past : current;
}

/**
 * 聚合单周（周一至周日）报告。
 * 未结束周按 today 截断，并标注 isPartial=true 与 effectiveEndDate 以便上周同期比较。
 */
export function computeWeeklyReport({
  rows = [],
  sessions = [],
  goals = {},
  snapshots = {},
  weekStart,
  today = localDateStr(),
  maxDays = null,
} = {}) {
  const { start, end } = weekRangeOf(weekStart || today);
  const isFutureWeek = start > today;
  const isPartial = !isFutureWeek && today >= start && today < end;
  let throughDate = isPartial ? today : end;
  if (maxDays != null && maxDays > 0) {
    const capped = addDays(start, Math.min(6, Math.max(0, Math.round(maxDays) - 1)));
    if (capped < throughDate) throughDate = capped;
  }
  const days = isFutureWeek ? [] : dateList(start, throughDate);
  const byDate = new Map((Array.isArray(rows) ? rows : []).filter((r) => r && r.date).map((r) => [r.date, r]));

  const calorieTarget = Math.max(1, num(goals.calorieTarget, 1800));
  const proteinTarget = Math.max(
    1,
    num(goals.protein?.g) || num(goals.proteinG) || targetMacros(calorieTarget, {
      carb: num(goals.carbPct, 50),
      protein: num(goals.proteinPct, 20),
      fat: num(goals.fatPct, 30),
    }).protein || 65,
  );
  const waterTarget = Math.max(1, num(goals.water?.ml ?? goals.waterMl, 2000));
  let fallbackDays = 0;

  let intakeSum = 0;
  let intakeDays = 0;
  let proteinDays = 0;
  let proteinHitDays = 0;
  let waterDays = 0;
  let waterHitDays = 0;
  let weightSum = 0;
  let weightDays = 0;
  let burnedSum = 0;
  let activeDays = 0;

  const daily = days.map((date) => {
    const r = byDate.get(date) || null;
    const kcal = r ? num(r.kcal) : 0;
    const protein = r ? num(r.protein) : 0;
    const water = r ? num(r.water) : 0;
    const burned = r ? num(r.burned) : 0;
    const weightKg = r && r.weightKg != null && num(r.weightKg) > 0 ? round1(num(r.weightKg)) : null;
    const hasIntake = kcal > 0;
    const target = targetsOn(date, today, snapshots, goals);
    const proteinGoal = num(target.protein?.g, proteinTarget);
    const waterGoal = num(target.water?.ml, waterTarget);
    if ((hasIntake || water > 0) && date < today && (!snapshots[date] || target.estimated)) fallbackDays++;
    if (hasIntake) {
      intakeSum += kcal;
      intakeDays += 1;
      proteinDays += 1;
      if (protein >= proteinGoal) proteinHitDays += 1;
    }
    if (water > 0) {
      waterDays += 1;
      if (water >= waterGoal) waterHitDays += 1;
    }
    if (weightKg != null) {
      weightSum += weightKg;
      weightDays += 1;
    }
    if (burned > 0) burnedSum += burned;
    const recorded = hasIntake || water > 0 || burned > 0 || weightKg != null;
    if (recorded) activeDays += 1;
    return { date, proteinGoal, waterGoal, kcal: Math.round(kcal), protein: round1(protein), carb: round1(r ? num(r.carb) : 0), fat: round1(r ? num(r.fat) : 0), water: Math.round(water), burned: Math.round(burned), weightKg, recorded };
  });

  const validSessions = (Array.isArray(sessions) ? sessions : []).filter((s) => (
    s && s.status === 'completed' && !s.deletedAt && s.date >= start && s.date <= throughDate
  ));
  const trainingSessions = validSessions.length;
  const trainingMinutes = Math.round(validSessions.reduce((acc, s) => acc + num(s.minutes), 0));

  return {
    start,
    end,
    throughDate: isFutureWeek ? start : throughDate,
    elapsedDays: days.length,
    isPartial,
    isFutureWeek,
    goalsUsed: { calorieTarget: Math.round(calorieTarget), proteinTarget: round1(proteinTarget), waterTarget: Math.round(waterTarget) },
    goalsNote: fallbackDays
      ? '按当日目标的 100% 统计，其中 ' + fallbackDays + ' 天缺少原始目标，使用估算值。'
      : '蛋白质和饮水达到当日目标的 100% 计为达标。',
    avgIntakeKcal: intakeDays > 0 ? Math.round(intakeSum / intakeDays) : null,
    intakeDays,
    proteinHitDays,
    proteinDays,
    waterHitDays,
    waterDays,
    avgWeightKg: weightDays > 0 ? round1(weightSum / weightDays) : null,
    weightDays,
    burnedTotal: Math.round(burnedSum),
    trainingSessions,
    trainingMinutes,
    activeDays,
    streakDays: isFutureWeek ? 0 : computeStreak(byDate, throughDate),
    daily,
  };
}

/** 对比本周与上周同期指标（仅双方都有有效数据时给出差值）。 */
export function compareReports(cur, prev) {
  const diff = (a, b, fn = (x) => x) => (a != null && b != null ? fn(a - b) : null);
  return {
    avgIntakeDelta: diff(cur?.avgIntakeKcal, prev?.avgIntakeKcal, Math.round),
    avgWeightDelta: diff(cur?.avgWeightKg, prev?.avgWeightKg, round1),
    trainingSessionsDelta: num(cur?.trainingSessions) - num(prev?.trainingSessions),
    trainingMinutesDelta: num(cur?.trainingMinutes) - num(prev?.trainingMinutes),
    proteinHitDelta: num(cur?.proteinHitDays) - num(prev?.proteinHitDays),
    waterHitDelta: num(cur?.waterHitDays) - num(prev?.waterHitDays),
  };
}

/** 7 日 / 30 日趋势序列（跨月/跨年安全，缺测保留 null，不填 0）。 */
export function buildTrendSeries({ rows = [], days = 7, today = localDateStr() } = {}) {
  const span = Math.max(1, Math.min(90, Math.round(num(days, 7))));
  const from = addDays(today, -(span - 1));
  const byDate = new Map((Array.isArray(rows) ? rows : []).filter((r) => r && r.date).map((r) => [r.date, r]));
  return dateList(from, today).map((date) => {
    const r = byDate.get(date);
    return {
      date,
      kcal: r && num(r.kcal) > 0 ? Math.round(num(r.kcal)) : null,
      burned: r && num(r.burned) > 0 ? Math.round(num(r.burned)) : null,
      water: r && num(r.water) > 0 ? Math.round(num(r.water)) : null,
      weightKg: r && r.weightKg != null && num(r.weightKg) > 0 ? round1(num(r.weightKg)) : null,
    };
  });
}

/**
 * 基于实际记录生成 1–3 条可追溯中文摘要（D03）：
 * 默认离线，零付费调用，不虚构趋势、诊断或预测；数据不足时只说明缺口。
 */
export function generateReportInsights(report, prevReport) {
  const lines = [];
  if (!report || report.activeDays === 0) {
    return ['本周暂无有效记录，无法生成对比或趋势摘要；先记录饮食、饮水或称重即可自动复算。'];
  }
  const cmp = prevReport ? compareReports(report, prevReport) : null;

  if (report.intakeDays > 0 && report.avgIntakeKcal != null) {
    const deltaPart = cmp && cmp.avgIntakeDelta != null
      ? `，较上周同期 ${cmp.avgIntakeDelta > 0 ? '+' : ''}${cmp.avgIntakeDelta} kcal`
      : '';
    lines.push(`饮食有效记录 ${report.intakeDays}/${report.elapsedDays} 天，日均总摄入 ${report.avgIntakeKcal} kcal（蛋白达标 ${report.proteinHitDays}/${report.proteinDays} 天${deltaPart}）。`);
  } else {
    lines.push(`饮食暂无有效记录（0/${report.elapsedDays} 天），未将缺测日折算为零摄入。`);
  }

  if (report.waterDays > 0) {
    lines.push(`饮水有效记录 ${report.waterDays}/${report.elapsedDays} 天，达标 ${report.waterHitDays}/${report.waterDays} 天（按当日目标）。`);
  } else {
    lines.push(`饮水暂无记录（0/${report.elapsedDays} 天）。`);
  }

  if (report.weightDays > 0 && report.avgWeightKg != null) {
    const wDelta = cmp && cmp.avgWeightDelta != null
      ? `，较上周均重 ${cmp.avgWeightDelta > 0 ? '+' : ''}${cmp.avgWeightDelta} kg`
      : '';
    lines.push(`体重有效记录 ${report.weightDays}/${report.elapsedDays} 天，周均 ${report.avgWeightKg} kg${wDelta}；完成训练 ${report.trainingSessions} 次 / ${report.trainingMinutes} 分钟。`);
  } else if (report.trainingSessions > 0) {
    lines.push(`本周完成训练 ${report.trainingSessions} 次（共 ${report.trainingMinutes} 分钟）；暂无称重记录，未计算周均体重。`);
  } else {
    lines.push(`本周暂无称重与完成训练记录；当前连续记录 ${report.streakDays} 天。`);
  }

  return lines.slice(0, 3);
}
