/**
 * 训练系统纯数据与计算层（C01–C05，兼顾 E02 稳定 ID / updatedAt / deletedAt 墓碑）。
 * 零 DOM / 零网络 / 零存储：所有计划、会话、组记录校验、PR 与趋势计算均可独立单测。
 */
import { localDateStr, round1, estimateBurn } from './nutrition.js';
import { exerciseById } from './gym.js';

export const TRAINING_SCHEMA_VERSION = 2;
export const TRAINING_PLANS_KEY = 'trainingPlans';
export const WORKOUT_SESSIONS_KEY = 'workoutSessions';
export const REST_TIMER_KEY = 'activeRestTimer';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MODES = ['weight', 'bodyweight', 'timed'];
const STATUSES = ['in_progress', 'completed', 'abandoned'];

function num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function posInt(v, fallback = 0) {
  const n = Math.round(num(v, fallback));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function txt(v) {
  return typeof v === 'string' ? v.trim() : '';
}

function uid(prefix, now = Date.now()) {
  const rand = globalThis.crypto?.randomUUID?.();
  if (rand) return `${prefix}_${rand.slice(0, 12)}`;
  return `${prefix}_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/** 保留旧客户端或未来版本写入的未知字段，绝不静默抹掉（C01）。 */
function keepUnknown(raw, knownKeys) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [k, v] of Object.entries(raw)) {
    if (!knownKeys.has(k) && v !== undefined) out[k] = v;
  }
  return out;
}

const BODYWEIGHT_EQUIP = new Set(['自重']);
const TIMED_IDS = new Set(['plank', 'side-plank', 'dead-hang', 'wall-sit', 'hollow-hold']);

export function inferExerciseMode(exerciseId) {
  if (TIMED_IDS.has(exerciseId)) return 'timed';
  const ex = exerciseById(exerciseId);
  if (ex && BODYWEIGHT_EQUIP.has(ex.equipment)) return 'bodyweight';
  return 'weight';
}

// ---------- C02 · 训练计划（含推/拉/腿可选示例） ----------

const PLAN_ITEM_KEYS = new Set(['id', 'exerciseId', 'sets', 'targetReps', 'targetSeconds', 'restSec', 'mode', 'note']);
const PLAN_KEYS = new Set(['id', 'name', 'note', 'items', 'order', 'active', 'isPreset', 'createdAt', 'updatedAt', 'deletedAt']);

export function normalizePlanItem(raw, now = Date.now()) {
  if (!raw || typeof raw !== 'object') return null;
  const exerciseId = txt(raw.exerciseId);
  if (!exerciseId) return null;
  const mode = MODES.includes(raw.mode) ? raw.mode : inferExerciseMode(exerciseId);
  return {
    ...keepUnknown(raw, PLAN_ITEM_KEYS),
    id: txt(raw.id) || uid('pi', now),
    exerciseId,
    mode,
    sets: Math.max(1, Math.min(20, posInt(raw.sets, 3) || 3)),
    targetReps: Math.max(1, Math.min(200, posInt(raw.targetReps, mode === 'timed' ? 1 : 10) || 10)),
    targetSeconds: Math.max(5, Math.min(3600, posInt(raw.targetSeconds, mode === 'timed' ? 45 : 0) || 45)),
    restSec: Math.max(10, Math.min(600, posInt(raw.restSec, 90) || 90)),
    note: txt(raw.note),
  };
}

export function normalizePlan(raw, index = 0, now = Date.now()) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const name = txt(raw.name);
  if (!name) return null;
  const items = (Array.isArray(raw.items) ? raw.items : [])
    .map((it) => normalizePlanItem(it, now))
    .filter(Boolean);
  return {
    ...keepUnknown(raw, PLAN_KEYS),
    id: txt(raw.id) || uid('plan', now),
    name,
    note: txt(raw.note),
    items,
    order: Number.isFinite(Number(raw.order)) ? Number(raw.order) : index,
    active: raw.active === false ? false : true,
    isPreset: Boolean(raw.isPreset),
    createdAt: num(raw.createdAt, now) || now,
    updatedAt: num(raw.updatedAt, now) || now,
    deletedAt: raw.deletedAt ? num(raw.deletedAt, 0) || null : null,
  };
}

export function normalizePlans(raw, now = Date.now()) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  raw.forEach((p, idx) => {
    const norm = normalizePlan(p, idx, now);
    if (!norm || seen.has(norm.id)) return;
    seen.add(norm.id);
    out.push(norm);
  });
  return out.sort((a, b) => a.order - b.order || a.createdAt - b.createdAt);
}

/** 可选的推 / 拉 / 腿示例计划（仅作功能演示，需用户确认加入）。 */
export function buildPplPresetPlans(now = Date.now()) {
  const mk = (id, name, note, order, exList) => normalizePlan({
    id,
    name,
    note,
    order,
    active: true,
    isPreset: true,
    createdAt: now,
    updatedAt: now,
    items: exList.map(([exerciseId, sets, targetReps, restSec]) => ({
      exerciseId,
      sets,
      targetReps,
      restSec,
      mode: inferExerciseMode(exerciseId),
    })),
  }, order, now);

  return [
    mk('preset-push', '示例 · 推日（胸/肩/三头）', '功能演示模板，可根据自身能力调整重量与组数', 0, [
      ['barbell-bench-press', 4, 8, 120],
      ['overhead-press', 3, 10, 90],
      ['lateral-raise', 3, 12, 60],
      ['push-up', 3, 12, 60],
    ].filter(([id]) => Boolean(exerciseById(id)))),
    mk('preset-pull', '示例 · 拉日（背/二头）', '功能演示模板，注意沉肩与核心稳定', 1, [
      ['pull-up', 3, 8, 120],
      ['dumbbell-row', 4, 10, 90],
      ['seated-row', 3, 12, 90],
      ['bicep-curl', 3, 12, 60],
    ].filter(([id]) => Boolean(exerciseById(id)))),
    mk('preset-legs', '示例 · 腿日（下肢/核心）', '功能演示模板，动作质量优先于重量', 2, [
      ['back-squat', 4, 8, 120],
      ['romanian-deadlift', 3, 10, 120],
      ['glute-bridge', 3, 12, 60],
      ['plank', 3, 1, 60],
    ].filter(([id]) => Boolean(exerciseById(id)))),
  ].filter((p) => p && p.items.length > 0);
}

export function duplicatePlan(plan, now = Date.now(), nextOrder = 0) {
  const src = normalizePlan(plan, nextOrder, now);
  if (!src) throw new Error('计划无效，无法复制');
  return normalizePlan({
    ...src,
    id: uid('plan', now),
    name: `${src.name} 副本`,
    isPreset: false,
    order: nextOrder,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    items: src.items.map((it) => ({ ...it, id: uid('pi', now) })),
  }, nextOrder, now);
}

export function movePlanOrder(plans, planId, dir) {
  const active = normalizePlans(plans).filter((p) => !p.deletedAt);
  const idx = active.findIndex((p) => p.id === planId);
  const target = idx + (dir < 0 ? -1 : 1);
  if (idx < 0 || target < 0 || target >= active.length) return normalizePlans(plans);
  const reordered = active.slice();
  const [moved] = reordered.splice(idx, 1);
  reordered.splice(target, 0, moved);
  const orderMap = new Map(reordered.map((p, i) => [p.id, i]));
  return normalizePlans(plans)
    .map((p) => (orderMap.has(p.id) ? { ...p, order: orderMap.get(p.id) } : p))
    .sort((a, b) => a.order - b.order || a.createdAt - b.createdAt);
}

// ---------- C01/C03 · 训练会话与组记录 ----------

const SET_KEYS = new Set(['id', 'index', 'warmup', 'weightKg', 'reps', 'seconds', 'done', 'completedAt']);
const SESSION_ITEM_KEYS = new Set(['id', 'exerciseId', 'name', 'mode', 'restSec', 'sets', 'note']);
const SESSION_KEYS = new Set([
  'id', 'planId', 'planName', 'date', 'startedAt', 'endedAt', 'status', 'pausedAt', 'pausedMs',
  'minutes', 'kcalBurned', 'linkedExerciseId', 'note', 'items', 'updatedAt', 'deletedAt',
]);

export function normalizeWorkoutSet(raw, index = 0, now = Date.now()) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    ...keepUnknown(raw, SET_KEYS),
    id: txt(raw.id) || uid('set', now),
    index: Number.isFinite(Number(raw.index)) ? Number(raw.index) : index,
    warmup: Boolean(raw.warmup),
    weightKg: Math.max(0, round1(num(raw.weightKg, 0))),
    reps: Math.max(0, posInt(raw.reps, 0)),
    seconds: Math.max(0, posInt(raw.seconds, 0)),
    done: Boolean(raw.done),
    completedAt: raw.completedAt ? num(raw.completedAt, 0) || null : null,
  };
}

export function normalizeSessionItem(raw, now = Date.now()) {
  if (!raw || typeof raw !== 'object') return null;
  const exerciseId = txt(raw.exerciseId);
  if (!exerciseId) return null;
  const ex = exerciseById(exerciseId);
  const mode = MODES.includes(raw.mode) ? raw.mode : inferExerciseMode(exerciseId);
  const sets = (Array.isArray(raw.sets) ? raw.sets : [])
    .map((s, idx) => normalizeWorkoutSet(s, idx, now))
    .filter(Boolean);
  return {
    ...keepUnknown(raw, SESSION_ITEM_KEYS),
    id: txt(raw.id) || uid('si', now),
    exerciseId,
    name: txt(raw.name) || (ex ? ex.name : exerciseId),
    mode,
    restSec: Math.max(10, Math.min(600, posInt(raw.restSec, 90) || 90)),
    note: txt(raw.note),
    sets,
  };
}

export function normalizeWorkoutSession(raw, now = Date.now()) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const date = DATE_RE.test(txt(raw.date)) ? txt(raw.date) : localDateStr(new Date(now));
  const status = STATUSES.includes(raw.status) ? raw.status : 'in_progress';
  const items = (Array.isArray(raw.items) ? raw.items : [])
    .map((it) => normalizeSessionItem(it, now))
    .filter(Boolean);
  return {
    ...keepUnknown(raw, SESSION_KEYS),
    id: txt(raw.id) || uid('ws', now),
    planId: txt(raw.planId) || null,
    planName: txt(raw.planName) || '自由训练',
    date,
    startedAt: num(raw.startedAt, now) || now,
    pausedAt: status === 'in_progress' && num(raw.pausedAt, 0) > 0 ? Number(raw.pausedAt) : null,
    pausedMs: Math.max(0, num(raw.pausedMs, 0)),
    endedAt: raw.endedAt ? num(raw.endedAt, 0) || null : null,
    status,
    minutes: Math.max(0, round1(num(raw.minutes, 0))),
    kcalBurned: Math.max(0, Math.round(num(raw.kcalBurned, 0))),
    linkedExerciseId: raw.linkedExerciseId != null && Number.isFinite(Number(raw.linkedExerciseId))
      ? Number(raw.linkedExerciseId)
      : null,
    note: txt(raw.note),
    items,
    updatedAt: num(raw.updatedAt, now) || now,
    deletedAt: raw.deletedAt ? num(raw.deletedAt, 0) || null : null,
  };
}

export function normalizeWorkoutSessions(raw, now = Date.now()) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const row of raw) {
    const norm = normalizeWorkoutSession(row, now);
    if (!norm || seen.has(norm.id)) continue;
    seen.add(norm.id);
    out.push(norm);
  }
  return out.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
}

export function createSessionFromPlan(plan, { date = localDateStr(), now = Date.now() } = {}) {
  const src = normalizePlan(plan, 0, now);
  if (!src) throw new Error('训练计划无效');
  return normalizeWorkoutSession({
    id: uid('ws', now),
    planId: src.id,
    planName: src.name,
    date,
    startedAt: now,
    status: 'in_progress',
    items: src.items.map((it) => {
      const ex = exerciseById(it.exerciseId);
      const sets = Array.from({ length: it.sets }, (_, i) => ({
        id: uid('set', now + i),
        index: i,
        warmup: false,
        weightKg: 0,
        reps: it.mode === 'timed' ? 0 : it.targetReps,
        seconds: it.mode === 'timed' ? it.targetSeconds : 0,
        done: false,
      }));
      return {
        id: uid('si', now),
        exerciseId: it.exerciseId,
        name: ex ? ex.name : it.exerciseId,
        mode: it.mode,
        restSec: it.restSec,
        sets,
      };
    }),
    updatedAt: now,
  }, now);
}

export function createQuickSession(exerciseId, { date = localDateStr(), now = Date.now() } = {}) {
  const ex = exerciseById(exerciseId);
  const mode = inferExerciseMode(exerciseId);
  return normalizeWorkoutSession({
    id: uid('ws', now),
    planId: null,
    planName: ex ? `${ex.name}训练` : '自由训练',
    date,
    startedAt: now,
    status: 'in_progress',
    items: [{
      id: uid('si', now),
      exerciseId,
      name: ex ? ex.name : exerciseId,
      mode,
      restSec: 90,
      sets: [0, 1, 2].map((i) => ({
        id: uid('set', now + i),
        index: i,
        warmup: false,
        weightKg: 0,
        reps: mode === 'timed' ? 0 : 10,
        seconds: mode === 'timed' ? 45 : 0,
        done: false,
      })),
    }],
    updatedAt: now,
  }, now);
}

/** 截止时间倒计时计算：切后台 / 刷新后按 endsAt 恢复，绝不重置。 */
export function computeRestRemaining(timer, now = Date.now()) {
  if (!timer || typeof timer !== 'object') return 0;
  const endsAt = Number(timer.endsAt);
  if (!Number.isFinite(endsAt) || endsAt <= now) return 0;
  return Math.max(0, Math.ceil((endsAt - now) / 1000));
}

export function createRestTimer(seconds, { exerciseId = '', sessionId = '', now = Date.now() } = {}) {
  const totalSec = Math.max(5, Math.min(600, posInt(seconds, 90) || 90));
  return { endsAt: now + totalSec * 1000, totalSec, exerciseId, sessionId };
}

export function extendRestTimer(timer, extraSec = 30, now = Date.now()) {
  const addMs = Math.max(5, Math.round(num(extraSec, 30))) * 1000;
  const base = timer && Number.isFinite(Number(timer.endsAt)) && Number(timer.endsAt) > now
    ? Number(timer.endsAt)
    : now;
  const totalSec = Math.max(Number(timer?.totalSec) || 0, Math.ceil((base + addMs - now) / 1000));
  return { ...(timer || {}), endsAt: base + addMs, totalSec };
}

/** 某动作最近一次已完成训练中的最佳/代表成绩，用于打组时参考。 */
export function lastPerformanceForExercise(sessions, exerciseId) {
  const completed = normalizeWorkoutSessions(sessions)
    .filter((s) => s.status === 'completed' && !s.deletedAt)
    .sort((a, b) => (b.endedAt || b.startedAt || 0) - (a.endedAt || a.startedAt || 0));
  for (const session of completed) {
    const item = session.items.find((it) => it.exerciseId === exerciseId);
    if (!item) continue;
    const doneSets = item.sets.filter((st) => st.done && !st.warmup);
    if (!doneSets.length) continue;
    const best = doneSets[0];
    if (item.mode === 'timed') return { date: session.date, text: `${best.seconds}秒 × ${doneSets.length}组`, set: best };
    if (item.mode === 'bodyweight') return { date: session.date, text: `${best.reps}次 × ${doneSets.length}组`, set: best };
    return { date: session.date, text: `${best.weightKg}kg × ${best.reps}次`, set: best };
  }
  return null;
}

// ---------- C04 · 完成摘要（幂等） ----------

export const LONG_WORKOUT_MINUTES = 180;

export function workoutElapsedMinutes(session, now = Date.now()) {
  const end = Math.min(session.pausedAt || session.endedAt || now, now);
  return Math.max(1, Math.round((end - session.startedAt - (session.pausedMs || 0)) / 60000));
}

export function toggleWorkoutPause(session, now = Date.now()) {
  const s = normalizeWorkoutSession(session, now);
  if (!s || s.status !== 'in_progress' || s.deletedAt) throw new Error('训练已结束');
  if (s.pausedAt) {
    s.pausedMs += Math.max(0, now - s.pausedAt);
    s.pausedAt = null;
  } else s.pausedAt = now;
  return { ...s, updatedAt: now };
}

export function validWorkoutSet(item, set) {
  return item.mode === 'timed' ? set.seconds > 0
    : set.reps > 0 && (item.mode !== 'weight' || set.weightKg > 0);
}

export function sessionSummary(session) {
  const s = normalizeWorkoutSession(session);
  if (!s) return { completedSets: 0, effectiveSets: 0, warmupSets: 0, totalReps: 0, totalSeconds: 0, totalVolume: 0, byGroup: {} };
  let completedSets = 0;
  let effectiveSets = 0;
  let warmupSets = 0;
  let totalReps = 0;
  let totalSeconds = 0;
  let totalVolume = 0;
  const byGroup = {};
  for (const item of s.items) {
    const ex = exerciseById(item.exerciseId);
    const group = ex ? ex.group : '其他';
    for (const st of item.sets) {
      if (!st.done || !validWorkoutSet(item, st)) continue;
      completedSets += 1;
      if (st.warmup) { warmupSets += 1; continue; }
      effectiveSets += 1;
      const vol = item.mode === 'weight' ? st.weightKg * st.reps : 0;
      totalReps += st.reps;
      totalSeconds += st.seconds;
      totalVolume += vol;
      byGroup[group] = (byGroup[group] || 0) + 1;
    }
  }
  return {
    completedSets,
    effectiveSets,
    warmupSets,
    totalReps,
    totalSeconds,
    totalVolume: round1(totalVolume),
    byGroup,
  };
}

function durationFields(minutes, weightKg) {
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) throw new Error('请输入 1–1440 分钟的整数时长');
  return { minutes, kcalBurned: estimateBurn({ type: 'strength', minutes, weightKg: num(weightKg, 65) || 65 }) };
}

export function correctWorkoutDuration(session, minutes, weightKg) {
  if (session?.status !== 'completed' || session.deletedAt) throw new Error('找不到已完成的训练');
  if (!sessionSummary(session).effectiveSets) throw new Error('该训练无有效组，请核对后删除误记记录');
  return { ...session, ...durationFields(minutes, weightKg), updatedAt: Date.now() };
}

/** 重复完成保持原记录，过长草稿不能直接按墙钟时间计入消耗。 */
export function buildCompletedSession(session, { now = Date.now(), weightKg = 65, minutes } = {}) {
  const s = normalizeWorkoutSession(session, now);
  if (!s || s.deletedAt || s.status === 'abandoned') throw new Error('训练会话无效');
  const summary = sessionSummary(s);
  if (s.status === 'completed') return { session: s, alreadyCompleted: true, summary };
  if (s.items.some(item => item.sets.some(st => st.done && !validWorkoutSet(item, st)))) {
    throw new Error('请检查已完成组的重量、次数或秒数');
  }
  if (!summary.effectiveSets) throw new Error('请至少完成一个有效组，热身组不计入');
  const elapsed = workoutElapsedMinutes(s, now);
  if (minutes === undefined && elapsed > LONG_WORKOUT_MINUTES) throw new Error('训练超过 3 小时，请填写实际训练时长');
  const completed = {
    ...s, ...durationFields(minutes === undefined ? elapsed : minutes, weightKg),
    status: 'completed', endedAt: Math.max(s.startedAt, now), updatedAt: now,
    pausedMs: s.pausedMs + (s.pausedAt ? Math.max(0, now - s.pausedAt) : 0), pausedAt: null,
  };
  return { session: completed, alreadyCompleted: false, summary };
}

// ---------- C05 · PR、肌群频次与训练量趋势 ----------

/** 明确区分负重（1RM/最大重量/单组容量）、自重（最大次数）、计时（最长秒数）；排除热身组。 */
export function computePersonalRecords(sessions) {
  const completed = normalizeWorkoutSessions(sessions).filter((s) => s.status === 'completed' && !s.deletedAt);
  const map = new Map();
  for (const session of completed) {
    for (const item of session.items) {
      const mode = item.mode;
      const cur = map.get(item.exerciseId) || {
        exerciseId: item.exerciseId,
        name: item.name,
        mode,
        bestWeightKg: 0,
        bestE1rm: 0,
        bestSetVolume: 0,
        bestReps: 0,
        bestSeconds: 0,
        date: session.date,
      };
      for (const st of item.sets) {
        if (!st.done || st.warmup) continue;
        if (mode === 'timed') {
          if (st.seconds > cur.bestSeconds) { cur.bestSeconds = st.seconds; cur.date = session.date; }
        } else if (mode === 'bodyweight') {
          if (st.reps > cur.bestReps) { cur.bestReps = st.reps; cur.date = session.date; }
        } else {
          const e1rm = st.reps > 0 ? round1(st.weightKg * (1 + Math.min(st.reps, 12) / 30)) : st.weightKg;
          const vol = round1(st.weightKg * st.reps);
          if (st.weightKg > cur.bestWeightKg) { cur.bestWeightKg = st.weightKg; cur.date = session.date; }
          if (e1rm > cur.bestE1rm) cur.bestE1rm = e1rm;
          if (vol > cur.bestSetVolume) cur.bestSetVolume = vol;
        }
      }
      if (cur.bestWeightKg > 0 || cur.bestReps > 0 || cur.bestSeconds > 0) map.set(item.exerciseId, cur);
    }
  }
  return [...map.values()].sort((a, b) => (b.bestE1rm || b.bestReps || b.bestSeconds) - (a.bestE1rm || a.bestReps || a.bestSeconds));
}

export function computeWeeklyTrainingStats(sessions, { fromDate, toDate } = {}) {
  const rows = normalizeWorkoutSessions(sessions).filter((s) => {
    if (s.status !== 'completed' || s.deletedAt) return false;
    if (fromDate && s.date < fromDate) return false;
    if (toDate && s.date > toDate) return false;
    return true;
  });
  let totalMinutes = 0;
  let totalVolume = 0;
  let totalSets = 0;
  const byGroup = {};
  for (const s of rows) {
    totalMinutes += num(s.minutes);
    const sum = sessionSummary(s);
    totalVolume += sum.totalVolume;
    totalSets += sum.effectiveSets;
    for (const [group, setsCount] of Object.entries(sum.byGroup)) {
      const g = byGroup[group] || { sets: 0, sessions: 0 };
      g.sets += setsCount;
      g.sessions += 1;
      byGroup[group] = g;
    }
  }
  return {
    sessionsCount: rows.length,
    totalMinutes: Math.round(totalMinutes),
    totalSets,
    totalVolume: round1(totalVolume),
    byGroup,
  };
}

/** C01 幂等迁移（失败安全：返回 ok/error 与升级结果，不破坏原数据）。 */
export function migrateTrainingPayload(rawMeta = {}) {
  try {
    const src = rawMeta && typeof rawMeta === 'object' ? { ...rawMeta } : {};
    const plans = normalizePlans(src.trainingPlans);
    const sessions = normalizeWorkoutSessions(src.workoutSessions);
    return {
      ok: true,
      meta: {
        ...src,
        schemaVersion: Math.max(num(src.schemaVersion, 1), TRAINING_SCHEMA_VERSION),
        trainingPlans: plans,
        workoutSessions: sessions,
      },
    };
  } catch (err) {
    return {
      ok: false,
      error: String(err && err.message || err),
      meta: rawMeta,
    };
  }
}
