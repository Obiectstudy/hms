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
  const clone = (v) => (v === undefined ? undefined : structuredClone(v));
  const ensure = (n) => { if (!dbs.has(n)) dbs.set(n, { stores: new Map(), seq: new Map() }); return dbs.get(n); };
  const reqOf = (fn) => { const r = { result: undefined, error: null, onsuccess: null, onerror: null }; queueMicrotask(() => fn(r)); return r; };
  const osOf = (dbRec, name, tx) => {
    const m = dbRec.stores.get(name);
    const fin = (cb) => {
      tx._p += 1;
      return reqOf((r) => { try { r.result = cb(); r.onsuccess?.(); } catch (e) { r.error = e; r.onerror?.(); tx.onerror?.(); } finally { tx._p -= 1; tx._c(); } });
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
      put: (o) => fin(() => { const rec = clone(o); if (m.ai && rec[m.kp] == null) { const nx = (dbRec.seq.get(name) || 0) + 1; dbRec.seq.set(name, nx); rec[m.kp] = nx; } m.data.set(rec[m.kp], rec); return rec[m.kp]; }),
      delete: (k) => fin(() => { m.data.delete(k); }),
      clear: () => fin(() => { m.data.clear(); }),
    };
  };
  return {
    open: (n) => {
      const r = { result: null, onsuccess: null, onupgradeneeded: null };
      queueMicrotask(() => {
        const isNew = !dbs.has(n); const dbRec = ensure(n);
        r.result = {
          objectStoreNames: { contains: (k) => dbRec.stores.has(k) },
          createObjectStore: (k, o = {}) => { dbRec.stores.set(k, { kp: o.keyPath, ai: Boolean(o.autoIncrement), data: new Map(), idx: new Map() }); return osOf(dbRec, k, { _p: 0, _c() {} }); },
          transaction: () => { const tx = { _p: 0, _d: false, oncomplete: null, onerror: null, objectStore: (k) => osOf(dbRec, k, tx), _c() { if (!tx._d && tx._p === 0) { tx._d = true; queueMicrotask(() => tx.oncomplete?.()); } } }; queueMicrotask(() => tx._c()); return tx; },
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
    try { await fn(); passed += 1; } catch (err) { failures.push({ name, error: String(err && err.stack || err).split('\n')[0] }); }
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

  return { passed, failed: failures.length, failures };
}

if (process.argv?.[1] && process.argv[1].endsWith('stage-c.test.mjs')) {
  const r = await run();
  for (const f of r.failures) console.log('  ✗ ' + f.name + ': ' + f.error);
  console.log(`[stage-c] ${r.passed} passed / ${r.failed} failed`);
  if (r.failed) process.exitCode = 1;
}
