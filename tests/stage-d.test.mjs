/**
 * 2.2.0（D01–D04）本地周报、趋势对比与可追溯摘要验证套件。
 */
import assert from 'node:assert/strict';
import {
  weekRangeOf,
  readStreak,
  shiftWeek,
  computeWeeklyReport,
  compareReports,
  buildTrendSeries,
  generateReportInsights,
} from '../js/reports.js';

export async function run() {
  const failures = [];
  let passed = 0;
  const check = async (name, fn) => {
    try { await fn(); passed += 1; } catch (err) { failures.push({ name, error: String(err && err.stack || err).split('\n')[0] }); }
  };

  await check('D01: 周一至周日跨月跨年周范围计算', () => {
    assert.deepEqual(weekRangeOf('2026-12-31'), { start: '2026-12-28', end: '2027-01-03' });
    assert.equal(shiftWeek('2026-12-28', 1), '2027-01-04');
    assert.equal(shiftWeek('2027-01-04', -1), '2026-12-28');
  });

  await check('D01/D02: 无记录日不计为零摄入，进行中周标注截至日期与同期对比', () => {
    const rows = [
      { date: '2026-12-21', kcal: 1800, protein: 100, water: 2200, weightKg: 75.0 },
      { date: '2026-12-14', kcal: 2000, protein: 80, water: 1500, weightKg: 76.0 },
    ];
    const sessions = [{ id: 'w1', status: 'completed', date: '2026-12-21', minutes: 40 }];
    const goals = { calorieTarget: 1800, proteinG: 90, waterMl: 2000 };
    const cur = computeWeeklyReport({ rows, sessions, goals, weekStart: '2026-12-21', today: '2026-12-23' });
    assert.equal(cur.isPartial, true);
    assert.equal(cur.throughDate, '2026-12-23');
    assert.equal(cur.elapsedDays, 3);
    assert.equal(cur.intakeDays, 1, '空日不能默认为零摄入');
    assert.equal(cur.avgIntakeKcal, 1800, '日均应仅除以有效 1 天');
    assert.equal(cur.proteinHitDays, 1);
    assert.equal(cur.waterHitDays, 1);
    assert.equal(cur.trainingSessions, 1);

    const prev = computeWeeklyReport({ rows, sessions: [], goals, weekStart: '2026-12-14', today: '2026-12-23', maxDays: cur.elapsedDays });
    const cmp = compareReports(cur, prev);
    assert.equal(cmp.avgIntakeDelta, -200);
    assert.equal(cmp.avgWeightDelta, -1);
    assert.equal(cmp.trainingSessionsDelta, 1);
    const ins = generateReportInsights(cur, prev);
    assert.ok(ins.length >= 1 && ins.length <= 3);
    assert.ok(ins[0].includes('1800 kcal') && ins[0].includes('-200 kcal'));
  });

  await check('D02/D03: 空周与 30 日趋势缺测保留 null，摘要只说明缺口', () => {
    const empty = computeWeeklyReport({ rows: [], sessions: [], goals: {}, weekStart: '2026-12-07', today: '2026-12-23' });
    assert.equal(empty.avgIntakeKcal, null);
    assert.equal(empty.activeDays, 0);
    const ins = generateReportInsights(empty, null);
    assert.equal(ins.length, 1);
    assert.ok(ins[0].includes('暂无有效记录'));
    const series = buildTrendSeries({ rows: [], days: 30, today: '2026-12-23' });
    assert.equal(series.length, 30);
    assert.ok(series.every((p) => p.kcal === null && p.weightKg === null));
  });

  await check('2.3.4 连续 30 / 56 / 90 / 400 天，跨周、跨年和断档', async () => {
    const dates = Array.from({ length: 402 }, (_, i) => new Date(Date.UTC(2026, 0, 10 - i)).toISOString().slice(0, 10));
    for (const days of [0, 10, 30, 56, 90, 400]) {
      let calls = 0;
      assert.equal(await readStreak(dates[0], async (start, end) => {
        calls++;
        return dates.filter(date => date >= start && date <= end && date !== dates[days]).map(date => ({ date, water: 200 }));
      }), days);
      assert.equal(calls, Math.floor(days / 56) + 1);
    }
  });

  await check('2.3.4 周报使用每日目标原始克数，未满目标不算达标，旧数据标注估算', () => {
    const before = { calorieTarget: 2000, protein: { g: 98 }, water: { ml: 2000 } };
    const after = { calorieTarget: 2000, protein: { g: 125 }, water: { ml: 2500 } };
    const data = { goals: after, snapshots: { '2026-12-21': before, '2026-12-22': before },
      weekStart: '2026-12-21', today: '2026-12-23', rows: [
        { date: '2026-12-21', kcal: 1800, protein: 98, water: 2000 },
        { date: '2026-12-22', kcal: 1800, protein: 97, water: 1999 },
        { date: '2026-12-23', kcal: 1800, protein: 120, water: 2400 },
      ] };
    const report = computeWeeklyReport(data);
    assert.equal(report.proteinHitDays, 1);
    assert.equal(report.waterHitDays, 1);
    assert.match(computeWeeklyReport({ ...data, snapshots: { baseline: before } }).goalsNote, /估算/);
  });

  return { passed, failed: failures.length, failures };
}

if (process.argv?.[1] && process.argv[1].endsWith('stage-d.test.mjs')) {
  const r = await run();
  for (const f of r.failures) console.log('  ✗ ' + f.name + ': ' + f.error);
  console.log(`[stage-d] ${r.passed} passed / ${r.failed} failed`);
  if (r.failed) process.exitCode = 1;
}
