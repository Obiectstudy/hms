/**
 * 2.1.0（C01–C05）训练系统测试套件：计划 CRUD、推拉腿示例、截止时间倒计时、
 * 完成幂等性、关联运动记录同步/防双记、PR 与热身排除、肌群频次重算。
 */
import assert from 'node:assert/strict';
import {
  buildPplPresetPlans,
  duplicatePlan,
  movePlanOrder,
  createSessionFromPlan,
  buildCompletedSession,
  toggleWorkoutPause,
  workoutElapsedMinutes,
  computeRestRemaining,
  createRestTimer,
  extendRestTimer,
  lastPerformanceForExercise,
  computePersonalRecords,
  computeWeeklyTrainingStats,
  migrateTrainingPayload,
} from '../js/training.js';
import * as db from '../js/db.js';
import * as store from '../js/store.js';
import * as accounts from '../js/accounts.js';
import { localDateStr } from '../js/nutrition.js';

function makeFakeIdb() {
  const dbs = new Map();
  let failStore = null;
  const clone = (v) => (v === undefined ? undefined : structuredClone(v));
  const ensure = (n) => { if (!dbs.has(n)) dbs.set(n, { stores: new Map(), seq: new Map() }); return dbs.get(n); };
  const reqOf = (fn) => { const r = { result: undefined, error: null, onsuccess: null, onerror: null }; queueMicrotask(() => fn(r)); return r; };
  const osOf = (dbRec, name, tx) => {
    const m = dbRec.stores.get(name);
    const fin = (cb) => {
      tx._p += 1;
      return reqOf((r) => {
        try { if (!tx.aborted) { r.result = cb(); r.onsuccess?.(); } }
        catch (e) { r.error = tx.error = e; r.onerror?.(); tx.onerror?.(); tx.abort(); }
        finally { tx._p -= 1; tx._c(); }
      });
    };
    return {
      createIndex(k, p, o) { m.idx.set(k, { p, u: Boolean(o?.unique) }); },
      index(k) { const idx = m.idx.get(k); return {
        get: (v) => reqOf((r) => { const h = [...m.data.values()].find((x) => x && x[idx.p] === v); r.result = h ? clone(h) : undefined; r.onsuccess?.(); }),
        getAll: (v) => reqOf((r) => { r.result = [...m.data.values()].filter((x) => (v === undefined ? true : x && x[idx.p] === v)).map(clone); r.onsuccess?.(); }),
      }; },
      get: (k) => fin(() => (m.data.has(k) ? clone(m.data.get(k)) : undefined)),
      getAll: () => fin(() => [...m.data.values()].map(clone)),
      count: () => fin(() => m.data.size),
      put: (o) => fin(() => {
        if (failStore === name) {
          failStore = null;
          throw new DOMException('full', 'QuotaExceededError');
        }
        const rec = clone(o); if (m.ai && rec[m.kp] == null) { const nx = (dbRec.seq.get(name) || 0) + 1; dbRec.seq.set(name, nx); rec[m.kp] = nx; } m.data.set(rec[m.kp], rec); return rec[m.kp]; }),
      delete: (k) => fin(() => { m.data.delete(k); }),
      clear: () => fin(() => { m.data.clear(); }),
    };
  };
  return {
    failNextPut(name) { failStore = name; },
    open: (n) => {
      const r = { result: null, onsuccess: null, onupgradeneeded: null };
      queueMicrotask(() => {
        const isNew = !dbs.has(n); const dbRec = ensure(n);
        r.result = {
          objectStoreNames: { contains: (k) => dbRec.stores.has(k) },
          createObjectStore: (k, o = {}) => { dbRec.stores.set(k, { kp: o.keyPath, ai: Boolean(o.autoIncrement), data: new Map(), idx: new Map() }); return osOf(dbRec, k, { _p: 0, _c() {} }); },
          transaction: (names, mode) => {
            const before = mode === 'readwrite' ? clone(dbRec) : null;
            const tx = {
              _p: 0, _d: false, oncomplete: null, onerror: null,
              objectStore: (k) => {
                assert.ok([names].flat().includes(k), '事务缺少表 ' + k);
                return osOf(dbRec, k, tx);
              },
              abort() {
                if (tx.aborted) return;
                tx.aborted = true;
                if (before) Object.assign(dbRec, before);
                queueMicrotask(() => tx.onabort?.());
              },
              _c() {
                if (!tx.aborted && !tx._d && tx._p === 0) {
                  tx._d = true;
                  queueMicrotask(() => tx.oncomplete?.());
                }
              },
            };
            queueMicrotask(() => tx._c());
            return tx;
          },
          close() {},
        };
        if (isNew) r.onupgradeneeded?.();
        r.onsuccess?.();
      });
      return r;
    },
    deleteDatabase: (n) => reqOf((r) => { dbs.delete(n); r.onsuccess?.(); }),
  };
}

function makeFakeLs() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), clear: () => m.clear() };
}

async function withEnv(fn) {
  const pIdb = globalThis.indexedDB; const pLs = globalThis.localStorage; const pDb = db.getDbName();
  globalThis.indexedDB = makeFakeIdb(); globalThis.localStorage = makeFakeLs(); db.resetDbConnection();
  try { await accounts.ensureDefaultAccount(); await fn(); } finally {
    try { await db.setDbName(pDb); } catch { /* 忽略 */ }
    db.resetDbConnection(); globalThis.indexedDB = pIdb; globalThis.localStorage = pLs;
  }
}

export async function run() {
  const failures = [];
  let passed = 0;
  const check = async (name, fn) => {
    try { await fn(); passed += 1; } catch (err) { failures.push({ name, error: String(err && err.stack || err) }); }
  };

  await check('C01: migrateTrainingPayload 幂等升级并保留未知字段', () => {
    const res = migrateTrainingPayload({
      trainingPlans: [{ id: 'p1', name: '推日', futureFlag: 42, items: [{ exerciseId: 'barbell-bench-press', sets: 3 }] }],
    });
    assert.equal(res.ok, true);
    assert.equal(res.meta.schemaVersion, 2);
    assert.equal(res.meta.trainingPlans[0].futureFlag, 42);
  });

  await check('C02: 推/拉/腿示例计划、复制、排序及修改计划不改历史', () => {
    const presets = buildPplPresetPlans(1000);
    assert.equal(presets.length, 3);
    const session = createSessionFromPlan(presets[0], { date: '2026-12-23', now: 2000 });
    const dup = duplicatePlan(presets[0], 3000, 3);
    assert.notEqual(dup.id, presets[0].id);
    presets[0].name = '改名后推日';
    assert.equal(session.planName, '示例 · 推日（胸/肩/三头）');
    const moved = movePlanOrder(presets, presets[1].id, -1);
    assert.equal(moved[0].id, presets[1].id);
  });

  await check('C03: 截止时间倒计时在刷新/后台恢复后不重置', () => {
    const t0 = 100000;
    const timer = createRestTimer(90, { now: t0 });
    assert.equal(computeRestRemaining(timer, t0 + 30000), 60);
    const ext = extendRestTimer(timer, 30, t0 + 30000);
    assert.equal(computeRestRemaining(ext, t0 + 30000), 90);
    assert.equal(computeRestRemaining(ext, t0 + 200000), 0);
  });

  await check('C04: 重复完成训练只写一次运动消耗，删除后同步移除', async () => {
    await withEnv(async () => {
      const today = localDateStr();
      await store.importPplPresets();
      const plans = await store.getTrainingPlans();
      const session = await store.startWorkoutFromPlan(plans[0].id, today);
      session.items[0].sets[0] = { ...session.items[0].sets[0], weightKg: 80, reps: 8, done: true, completedAt: Date.now() };
      await store.saveWorkoutSession(session);
      const r1 = await store.completeWorkout(session.id);
      const r2 = await store.completeWorkout(session.id);
      assert.equal(r1.alreadyCompleted, false);
      assert.equal(r2.alreadyCompleted, true);
      const s1 = await store.daySummary(today);
      assert.equal(s1.exercises.length, 1, '绝不重复计入运动记录');
      // 保留普通运动记录
      await store.logExercise({ date: today, type: 'walk', minutes: 20, kcalBurned: 80 });
      await store.deleteWorkoutSession(session.id);
      const s2 = await store.daySummary(today);
      assert.equal(s2.exercises.length, 1, '仅删除关联训练记录，普通运动保留');
      assert.equal(s2.exercises[0].type, 'walk');
    });
  });

  await check('C05: PR 排除热身组并区分负重/自重/计时规则', () => {
    const sessions = [{
      id: 'ws1', status: 'completed', date: '2026-12-23', minutes: 45,
      items: [
        { exerciseId: 'back-squat', name: '深蹲', mode: 'weight', sets: [
          { warmup: true, weightKg: 200, reps: 5, done: true },
          { warmup: false, weightKg: 100, reps: 5, done: true },
        ] },
        { exerciseId: 'plank', name: '平板支撑', mode: 'timed', sets: [{ warmup: false, seconds: 90, done: true }] },
        { exerciseId: 'pull-up', name: '引体向上', mode: 'bodyweight', sets: [{ warmup: false, reps: 12, done: true }] },
      ],
    }];
    const prs = computePersonalRecords(sessions);
    assert.equal(prs.find((p) => p.exerciseId === 'back-squat').bestWeightKg, 100, '热身组 200kg 不得计入 PR');
    assert.equal(prs.find((p) => p.exerciseId === 'plank').bestSeconds, 90);
    assert.equal(prs.find((p) => p.exerciseId === 'pull-up').bestReps, 12);
    assert.ok(lastPerformanceForExercise(sessions, 'back-squat').text.includes('100kg'));
    const stats = computeWeeklyTrainingStats(sessions, { fromDate: '2026-12-20', toDate: '2026-12-23' });
    assert.equal(stats.sessionsCount, 1);
    assert.equal(stats.totalVolume, 500);
  });

  await check('2.3.4 空训练、热身、无重量、无次数和无秒数均不入账', async () => {
    await withEnv(async () => {
      const session = await store.startQuickWorkout('barbell-bench-press');
      await assert.rejects(store.completeWorkout(session.id), /有效组/);
      const item = session.items[0];
      for (const [mode, set] of [['weight', { reps: 5 }], ['weight', { weightKg: 10 }], ['bodyweight', {}], ['timed', {}],
        ['timed', { seconds: 60, warmup: true }]]) {
        item.mode = mode;
        item.sets = [{ ...set, done: true }];
        await store.saveWorkoutSession(session);
        await assert.rejects(store.completeWorkout(session.id), /有效组|检查/);
      }
      assert.equal((await db.getAll('exercises')).length, 0);
      assert.equal((await store.getActiveWorkoutSession()).id, session.id);
    });
  });

  await check('2.3.4 十二小时草稿拒绝自动计入消耗，扣除多次暂停和未恢复的时间', () => {
    const start = Date.now() - 720 * 60000;
    const at = n => start + n * 60000;
    const draft = { startedAt: start, items: [{ exerciseId: 'test', mode: 'timed', sets: [{ done: true, seconds: 45 }] }] };
    assert.throws(() => buildCompletedSession(draft, { now: at(720) }), /3 小时/);
    for (const minutes of [0, -1, 1.5, 1441, NaN]) assert.throws(() => buildCompletedSession(draft, { minutes }), /整数/);
    let paused = toggleWorkoutPause(draft, at(10));
    assert.equal(workoutElapsedMinutes(paused, at(200)), 10);
    paused = toggleWorkoutPause(JSON.parse(JSON.stringify(paused)), at(690));
    paused = toggleWorkoutPause(paused, at(710));
    const result = buildCompletedSession(paused, { now: at(720) }).session;
    assert.equal(result.minutes, 30);
    assert.equal(result.kcalBurned, buildCompletedSession(draft, { minutes: 30 }).session.kcalBurned);
    assert.equal(workoutElapsedMinutes(result, at(730)), 30);
  });

  await check('2.3.4 纠正训练时长同时更新同一条消耗，再次完成不增记', async () => {
    await withEnv(async () => {
      const s = await store.startQuickWorkout('barbell-bench-press');
      s.items[0].sets = [{ weightKg: 50, reps: 10, done: true, seconds: 60 }];
      s.startedAt -= 12 * 3600000;
      await store.saveWorkoutSession(s);
      await assert.rejects(store.completeWorkout(s.id), /3 小时/);
      const first = await store.completeWorkout(s.id, { minutes: 45 });
      const changed = await store.adjustWorkoutMinutes(s.id, 20);
      assert.ok(changed.kcalBurned < first.session.kcalBurned);
      assert.equal((await store.completeWorkout(s.id)).session.minutes, 20);
      const rows = await db.getAll('exercises');
      assert.equal(rows.length, 1);
      assert.equal(rows[0].id, first.session.linkedExerciseId);
      assert.equal(rows[0].minutes, 20);
      assert.equal(rows[0].kcalBurned, changed.kcalBurned);
    });
  });

  await check('2.3.4 同一份蛋白质目标，改比例与补记不改变既往快照', async () => {
    await withEnv(async () => {
      const day = '2020-12-01';
      await store.logWeight({ date: '2020-11-01', weightKg: 70 });
      const auto = { goalKind: 'cut', calorieTarget: 2000, proteinGPerKg: 1.4, proteinPct: 25, fatPct: 25, carbPct: 50, waterMl: 2000 };
      await store.saveGoals(auto);
      assert.equal((await store.currentDailyTargets()).protein.g, 98);
      await store.setWater(day, 2000);
      await store.saveGoals({ ...auto, macroMode: 'manual', waterMl: 2500 });
      await store.setWater(day, 2200);
      assert.equal((await store.currentDailyTargets()).protein.g, 125);
      assert.equal((await store.currentDailyTargets(day)).protein.g, 98);
      assert.equal((await store.getGoalSnapshots())[day].water.ml, 2000);
      assert.equal((await store.exportJSON()).meta.goalSnapshots[day].protein.g, 98);
    });
  });

  await check('2.3.4 覆盖预览不写入，坏备份和同步期间新增数据均不覆盖，成功后能撤销', async () => {
    await withEnv(async () => {
      await store.saveSettings({ apiKey: 'device-only', weightUnit: 'jin' });
      await store.logWeight({ date: '2020-12-01', weightKg: 70 });
      const incoming = { app: 'hms', weights: [], waters: [{ date: '2020-12-03', ml: 250 }], meals: [], exercises: [],
        meta: { settings: { apiKey: 'incoming', weightUnit: 'kg' } } };
      const preview = await store.previewImport(incoming, 'replace');
      assert.ok(preview.summary.some(line => line.includes('1 → 0')));
      assert.equal((await db.getAll('weights')).length, 1);
      await assert.rejects(store.importJSON({ weights: [] }, 'replace'), /数据表/);
      await assert.rejects(store.importJSON({ ...incoming, waters: [{ date: 'bad' }] }, 'replace'), /无效/);
      await assert.rejects(db.loadAll(incoming, 'replace', { expectedChecksum: 'stale' }), /新记录/);
      assert.equal(await store.lastImportTime(), null);
      await db.setMeta('updatedSincePreview', 1);
      await assert.rejects(store.importJSON(incoming, 'replace', preview), /请重新核对/);
      assert.equal((await db.getAll('weights')).length, 1);
      await store.importJSON(incoming, 'replace', await store.previewImport(incoming, 'replace'));
      assert.equal((await db.getAll('weights')).length, 0);
      assert.equal((await db.getAll('waters')).length, 1);
      assert.equal((await store.getSettings()).apiKey, 'device-only');
      assert.ok((await store.lastImportTime()) > 0);
      assert.ok(!JSON.stringify(await db.getMeta('restorePoint')).includes('device-only'));
      assert.ok(!('restorePoint' in (await store.exportJSON()).meta));
      await store.undoImport();
      assert.equal((await db.getAll('weights'))[0].weightKg, 70);
      assert.equal((await db.getAll('waters')).length, 0);
      assert.equal((await store.getSettings()).weightUnit, 'jin');
      assert.equal((await store.getSettings()).apiKey, 'device-only');
    });
  });

  await check('2.3.4 写入中途空间不足，覆盖和训练结算分别回滚，重试不重复记账', async () => {
    await withEnv(async () => {
      await store.logWeight({ date: '2020-11-01', weightKg: 70 });
      await store.setWater('2020-11-01', 500);
      const before = await db.dumpAll();
      const payload = { weights: [], meals: [], exercises: [], waters: [{ date: '2020-11-03', ml: 999 }] };
      globalThis.indexedDB.failNextPut('waters');
      await assert.rejects(store.importJSON(payload, 'replace'), /空间不足/);
      const after = await db.dumpAll();
      assert.deepEqual(after.weights, before.weights);
      assert.deepEqual(after.waters, before.waters);
      assert.deepEqual(after.meta, before.meta);
      assert.equal(await store.lastImportTime(), null);
      const s = await store.startQuickWorkout('barbell-bench-press');
      s.items[0].sets = [{ weightKg: 20, reps: 5, done: true }];
      await store.saveWorkoutSession(s);
      globalThis.indexedDB.failNextPut('exercises');
      await assert.rejects(store.completeWorkout(s.id, { minutes: 20 }), /空间不足/);
      assert.equal((await db.getAll('exercises')).length, 0);
      assert.equal((await store.getActiveWorkoutSession()).id, s.id);
      await store.completeWorkout(s.id, { minutes: 20 });
      assert.equal((await db.getAll('exercises')).length, 1);
      globalThis.indexedDB.failNextPut('meta');
      await assert.rejects(store.adjustWorkoutMinutes(s.id, 40), /空间不足/);
      assert.equal((await db.getAll('exercises'))[0].minutes, 20);
      assert.equal((await store.getWorkoutSessions())[0].minutes, 20);
    });
  });

  return { passed, failed: failures.length, failures };
}

if (process.argv?.[1] && process.argv[1].endsWith('stage-c.test.mjs')) {
  const r = await run();
  for (const f of r.failures) console.log('  ✗ ' + f.name + ': ' + f.error);
  console.log(`[stage-c] ${r.passed} passed / ${r.failed} failed`);
  if (r.failed) process.exitCode = 1;
}
