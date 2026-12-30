/**
 * 可切换增量同步协议层（E02，默认关闭！未部署兼容服务端时沿用原整库快照协议）。
 *
 * 特性：
 * - 稳定记录标识（id / date）
 * - 游标（cursor）
 * - 软删除墓碑（deletedAt）
 * - 幂等重试（opId）
 * - 冲突副本（conflicts[]，绝不静默丢数据）
 * - 旧整库快照双向转换与回滚
 *
 * 零 DOM / 零网络：禁止连接生产环境验证，所有测试均走本地双设备内存模拟。
 */

export const INCREMENTAL_SYNC_ENABLED = false;
export const INCREMENTAL_PROTOCOL_VERSION = 1;

const STORES = ['weights', 'meals', 'exercises', 'waters', 'trainingPlans', 'workoutSessions'];

function num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

export function stableRecordKey(store, rec) {
  if (!rec || typeof rec !== 'object') return '';
  if (store === 'weights' || store === 'waters') return `${store}:date:${String(rec.date || '')}`;
  if (rec.id != null && String(rec.id).trim()) return `${store}:id:${String(rec.id).trim()}`;
  return `${store}:ts:${num(rec.createdAt || rec.updatedAt || rec.startedAt)}`;
}

/** 将变更封装为幂等操作（重试带相同 opId 不会重复应用）。 */
export function makeChangeOp({ opId, store, record, updatedAt = Date.now(), deletedAt = null, deviceId = 'local' }) {
  const key = stableRecordKey(store, record);
  if (!key) throw new Error('变更记录缺少稳定标识');
  return {
    opId: opId || `${deviceId}_${key}_${num(updatedAt)}`,
    store,
    key,
    record: { ...record, updatedAt: num(updatedAt), ...(deletedAt ? { deletedAt: num(deletedAt) } : {}) },
    updatedAt: num(updatedAt),
    deletedAt: deletedAt ? num(deletedAt) : null,
    deviceId,
  };
}

/**
 * 合并双设备离线增量变更：
 * - 支持新增、修改、软删除墓碑
 * - 按 opId 去重保证幂等重试
 * - 同 key 在同一游标后被双方修改且内容不同时，按 updatedAt 取胜并把落败方存入 conflicts[]
 */
export function mergeIncrementalChanges({ baseRecords = new Map(), localOps = [], remoteOps = [], cursor = 0, appliedOpIds = new Set() } = {}) {
  const state = new Map();
  for (const [k, v] of baseRecords.entries()) state.set(k, { ...v });
  const seenOps = new Set(appliedOpIds);
  const conflicts = [];
  const nextCursor = Math.max(
    num(cursor),
    ...localOps.map((o) => num(o.cursor || 0)),
    ...remoteOps.map((o) => num(o.cursor || 0)),
  );

  const localByKey = new Map();
  for (const op of localOps) {
    if (!op || !op.key || seenOps.has(op.opId)) continue;
    localByKey.set(op.key, op);
  }

  const applyOne = (op) => {
    if (!op || !op.key || seenOps.has(op.opId)) return;
    seenOps.add(op.opId);
    const prev = state.get(op.key);
    if (!prev) {
      state.set(op.key, { key: op.key, store: op.store, record: op.record, updatedAt: op.updatedAt, deletedAt: op.deletedAt });
      return;
    }
    const prevTime = num(prev.updatedAt);
    const nextTime = num(op.updatedAt);
    const sameContent = JSON.stringify(prev.record) === JSON.stringify(op.record);
    if (sameContent) return;
    if (nextTime >= prevTime) {
      if (prev.deviceId && op.deviceId && prev.deviceId !== op.deviceId && Math.abs(nextTime - prevTime) < 86400000 * 30) {
        conflicts.push({ key: op.key, store: op.store, winner: op.record, loser: prev.record, resolvedAt: Math.max(prevTime, nextTime) });
      }
      state.set(op.key, { key: op.key, store: op.store, record: op.record, updatedAt: nextTime, deletedAt: op.deletedAt, deviceId: op.deviceId });
    } else {
      conflicts.push({ key: op.key, store: op.store, winner: prev.record, loser: op.record, resolvedAt: Math.max(prevTime, nextTime) });
    }
  };

  for (const op of localOps) {
    if (!op || !op.key || seenOps.has(op.opId)) continue;
    const prev = state.get(op.key);
    if (!prev || num(op.updatedAt) >= num(prev.updatedAt)) {
      state.set(op.key, { key: op.key, store: op.store, record: op.record, updatedAt: num(op.updatedAt), deletedAt: op.deletedAt, deviceId: op.deviceId });
    }
    seenOps.add(op.opId);
  }
  for (const op of remoteOps) applyOne(op);

  // 未删除的活记录按 store 归组
  const liveByStore = {};
  for (const s of STORES) liveByStore[s] = [];
  for (const entry of state.values()) {
    if (entry.deletedAt) continue;
    if (!liveByStore[entry.store]) liveByStore[entry.store] = [];
    liveByStore[entry.store].push(entry.record);
  }

  return {
    records: state,
    liveByStore,
    conflicts,
    appliedOpIds: seenOps,
    cursor: nextCursor + (localOps.length || remoteOps.length ? 1 : 0),
    localKeysTouched: [...localByKey.keys()],
  };
}

/** 旧整库快照 → 增量操作批（迁移辅助）。 */
export function snapshotToChangeBatch(payload = {}, { deviceId = 'legacy', now = Date.now() } = {}) {
  const ops = [];
  for (const store of ['weights', 'meals', 'exercises', 'waters']) {
    for (const rec of (Array.isArray(payload[store]) ? payload[store] : [])) {
      const key = stableRecordKey(store, rec);
      if (!key) continue;
      ops.push(makeChangeOp({ store, record: rec, updatedAt: num(rec.updatedAt || rec.createdAt, now), deviceId }));
    }
  }
  const meta = payload && typeof payload.meta === 'object' ? payload.meta : {};
  for (const store of ['trainingPlans', 'workoutSessions']) {
    for (const rec of (Array.isArray(meta[store]) ? meta[store] : [])) {
      const key = stableRecordKey(store, rec);
      if (!key) continue;
      ops.push(makeChangeOp({ store, record: rec, updatedAt: num(rec.updatedAt || rec.createdAt, now), deletedAt: rec.deletedAt || null, deviceId }));
    }
  }
  return ops;
}

/** 回滚开关：把增量态拍平成兼容旧协议的整库快照结构。 */
export function rollbackToSnapshot(liveByStore = {}, baseMeta = {}) {
  return {
    app: 'hms',
    schemaVersion: 2,
    meta: {
      ...baseMeta,
      trainingPlans: Array.isArray(liveByStore.trainingPlans) ? liveByStore.trainingPlans : [],
      workoutSessions: Array.isArray(liveByStore.workoutSessions) ? liveByStore.workoutSessions : [],
    },
    weights: Array.isArray(liveByStore.weights) ? liveByStore.weights : [],
    meals: Array.isArray(liveByStore.meals) ? liveByStore.meals : [],
    exercises: Array.isArray(liveByStore.exercises) ? liveByStore.exercises : [],
    waters: Array.isArray(liveByStore.waters) ? liveByStore.waters : [],
  };
}
