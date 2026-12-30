/**
 * 本地周报与趋势页（D01–D03）：周一至周日切换、同期对比、7/30 日趋势点击看明细、可追溯中文摘要。
 */
import { el, clear, emptyState, fmtDateCN, fmtKcal, fmt1 } from '../js/ui.js';
import { localDateStr, daysAgo, kgToUnit, weightUnitLabel } from '../js/nutrition.js';
import {
  weekRangeOf, readStreak, targetsOn,
  shiftWeek,
  computeWeeklyReport,
  compareReports,
  buildTrendSeries,
  generateReportInsights,
} from '../js/reports.js';
import { rangeSummary, currentDailyTargets, getGoalSnapshots, getSettings, getWorkoutSessions } from '../js/store.js';

export async function render(root) {
  const today = localDateStr();
  let weekStart = weekRangeOf(today).start;
  let trendDays = 7;

  const [goals, snapshots, settings, sessions] = await Promise.all([
    currentDailyTargets(), getGoalSnapshots(),
    getSettings(),
    getWorkoutSessions().catch(() => []),
  ]);
  const weightUnit = settings && settings.weightUnit === 'jin' ? 'jin' : 'kg';
  const weightLabel = weightUnitLabel(weightUnit);
  const showW = (kg) => (kg == null ? '—' : `${fmt1(kgToUnit(kg, weightUnit))} ${weightLabel}`);

  const stage = el('div', { className: 'col' });
  root.appendChild(el('div', { className: 'row row--between' },
    el('div', { className: 'col' },
      el('div', { className: 'h1', text: '周报与趋势' }),
      el('div', { className: 'muted', text: '缺测日不计入均值' }),
    ),
    el('button', { className: 'btn btn--ghost btn--sm', type: 'button', text: '返回今日', onClick: () => window.HMS.navigate('#/') }),
  ));
  root.appendChild(stage);

  const detailBox = el('div', { className: 'card col', hidden: true });

  let revision = 0;
  const paint = async () => {
    const token = ++revision;
    const prevStart = shiftWeek(weekStart, -1);
    const curRange = weekRangeOf(weekStart);
    const prevRange = weekRangeOf(prevStart);
    const through = curRange.end < today ? curRange.end : today;
    const [rows, recent, streak] = await Promise.all([
      rangeSummary(prevRange.start, through),
      trendDays === 30 ? rangeSummary(daysAgo(29), today) : null,
      readStreak(through, rangeSummary),
    ]);
    if (token !== revision) return;
    clear(stage);
    detailBox.hidden = true;
    const report = computeWeeklyReport({ rows, sessions, goals, snapshots, weekStart: curRange.start, today });
    report.streakDays = streak;
    const prevReport = computeWeeklyReport({
      rows, sessions, goals, snapshots, weekStart: prevRange.start, today,
      maxDays: report.isPartial ? report.elapsedDays : null,
    });
    const cmp = compareReports(report, prevReport);
    const insights = generateReportInsights(report, prevReport);
    const trendSeries = trendDays === 30
      ? buildTrendSeries({ rows: recent, days: 30, today })
      : buildTrendSeries({ rows, days: report.elapsedDays, today: report.throughDate });

    // 周切换条
    stage.appendChild(el('div', { className: 'date-nav' },
      el('button', { className: 'btn btn--ghost btn--sm', type: 'button', text: '‹ 上一周', onClick: () => { weekStart = shiftWeek(weekStart, -1); paint(); } }),
      el('div', { className: 'col', style: { alignItems: 'center', gap: '2px' } },
        el('span', { className: 'strong', text: `${curRange.start.slice(5)} ~ ${curRange.end.slice(5)}` }),
      ),
      el('button', {
        className: 'btn btn--ghost btn--sm', type: 'button', text: '下一周 ›',
        disabled: curRange.end >= today,
        onClick: () => { if (curRange.end < today) { weekStart = shiftWeek(weekStart, 1); paint(); } },
      }),
    ));

    if (report.isPartial) stage.appendChild(el('div', { className: 'muted',
      text: `截至 ${report.throughDate.slice(5)} · 对比上周前 ${report.elapsedDays} 天` }));
    const insightsBox = el('details', { className: 'card report-details' },
      el('summary', {},
        el('div', { className: 'card__title', text: '查看本周摘要' }),
        el('span', { className: 'pill', text: `连续 ${report.streakDays} 天` }),
      ),
      insights.map((line) => el('div', { className: 'detail-row' }, el('span', { text: `• ${line}` }))),
      el('div', { className: 'muted', text: report.goalsNote }),
    );

    // 指标网格（明确有效天数与分母）
    const metric = (label, val, sub) => el('div', { className: 'stat' },
      el('div', { className: 'stat__value stat__value--sm', text: val }),
      el('div', { className: 'stat__label', text: label }),
      el('div', { className: 'muted', text: sub }),
    );
    const intakeSub = `有效 ${report.intakeDays}/${report.elapsedDays} 天${cmp.avgIntakeDelta != null ? ` · 较上周 ${cmp.avgIntakeDelta > 0 ? '+' : ''}${cmp.avgIntakeDelta}` : ''}`;
    const proteinSub = report.proteinDays ? `有效 ${report.proteinDays} 个饮食日` : '暂无饮食记录';
    const waterSub = report.waterDays ? `有效 ${report.waterDays} 个饮水日` : '暂无饮水记录';
    const weightSub = report.weightDays
      ? `有效 ${report.weightDays} 天${cmp.avgWeightDelta != null ? ` · 较上周 ${cmp.avgWeightDelta > 0 ? '+' : ''}${fmt1(kgToUnit(cmp.avgWeightDelta, weightUnit))} ${weightLabel}` : ''}`
      : '暂无称重';

    stage.appendChild(el('div', { className: 'card col' },
      el('div', { className: 'card__title', text: '周统计与同期对比' }),
      el('div', { className: 'grid-2' },
        metric('日均总摄入', report.avgIntakeKcal == null ? '暂无' : `${fmtKcal(report.avgIntakeKcal)} kcal`, intakeSub),
        metric('蛋白达标', !report.proteinDays ? '—' : `${report.proteinHitDays} / ${report.proteinDays} 天`, proteinSub),
        metric('饮水达标', !report.waterDays ? '—' : `${report.waterHitDays} / ${report.waterDays} 天`, waterSub),
        metric('周均体重', showW(report.avgWeightKg), weightSub),
        metric('完成训练', `${report.trainingSessions} 次`, `较上周 ${cmp.trainingSessionsDelta >= 0 ? '+' : ''}${cmp.trainingSessionsDelta}`),
        metric('训练总时长', `${report.trainingMinutes} 分钟`, `较上周 ${cmp.trainingMinutesDelta >= 0 ? '+' : ''}${cmp.trainingMinutesDelta}`),
      ),
    ));

    // 7 / 30 日趋势图（点击任意日期柱查看明细）
    const maxKcal = Math.max(goals.calorieTarget || 1800, ...trendSeries.map((p) => p.kcal || 0), 1);
    const showDetail = (pt) => {
      detailBox.hidden = false;
      clear(detailBox);
      detailBox.appendChild(el('div', { className: 'row row--between' },
        el('div', { className: 'card__title', text: `${fmtDateCN(pt.date)} 明细` }),
        el('button', { className: 'btn btn--ghost btn--sm', type: 'button', text: '收起', onClick: () => { detailBox.hidden = true; } }),
      ));
      const target = targetsOn(pt.date, today, snapshots, goals);
      detailBox.appendChild(el('div', { className: 'muted', text:
        (pt.date < today && (!snapshots[pt.date] || target.estimated) ? '估算基准' : '当日目标') + ' · ' + target.calorieTarget + ' kcal · 蛋白质 ' + target.protein.g + ' g · 饮水 ' + target.water.ml + ' ml' }));
      detailBox.appendChild(el('div', { className: 'grid-2' },
        el('div', { className: 'muted', text: `总摄入：${pt.kcal == null ? '无记录' : `${pt.kcal} kcal`}` }),
        el('div', { className: 'muted', text: `运动消耗：${pt.burned == null ? '无记录' : `${pt.burned} kcal`}` }),
        el('div', { className: 'muted', text: `饮水：${pt.water == null ? '无记录' : `${pt.water} ml`}` }),
        el('div', { className: 'muted', text: `体重：${showW(pt.weightKg)}` }),
      ));
    };

    const barsWrap = el('div', { className: 'report-bars' },
      trendSeries.map((pt) => {
        const pct = pt.kcal != null ? Math.max(10, Math.round((pt.kcal / maxKcal) * 100)) : 0;
        const barNode = el('button', {
          type: 'button',
          attr: { 'aria-label': `${pt.date} ${pt.kcal == null ? '无记录' : `${pt.kcal} kcal`}`, title: pt.date },
          className: 'report-point',
          onClick: () => showDetail(pt),
        },
          el('span', { className: 'report-track' },
            el('span', { style: {
              height: pt.kcal != null ? `${pct}%` : '5px',
              background: pt.kcal == null ? 'var(--ring-track)' : (pt.kcal > targetsOn(pt.date, today, snapshots, goals).calorieTarget ? 'var(--warn)' : 'var(--brand)'),
            } }),
          ),
          el('span', { text: pt.date.slice(-2) }),
        );
        return barNode;
      }),
    );

    stage.appendChild(el('div', { className: 'card col' },
      el('div', { className: 'card__head', style: { marginBottom: '0' } },
        el('div', { className: 'card__title', text: '摄入趋势' }),
        el('div', { className: 'range-tabs' },
          [7, 30].map((d) => el('button', {
            className: `range-tab${trendDays === d ? ' is-active' : ''}`,
            type: 'button',
            text: d === 7 ? '所选周' : '最近 30 天',
            attr: { 'aria-pressed': String(trendDays === d) },
            onClick: () => { trendDays = d; paint(); },
          })),
        ),
      ),
      trendSeries.some((p) => p.kcal != null || p.weightKg != null || p.water != null || p.burned != null)
        ? barsWrap
        : emptyState('该区间暂无记录'),
      el('div', { className: 'muted', text: `区间：${trendSeries[0]?.date || ''} ~ ${trendSeries.at(-1)?.date || ''}（灰条表示缺测/无记录）` }),
    ));
    stage.appendChild(detailBox);
    stage.appendChild(insightsBox);
  };

  await paint();
}
