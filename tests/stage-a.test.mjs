/**
 * 1.9.3（A01–A07）回归测试套件：纯逻辑 + 假 IndexedDB 端到端验证。
 * 不依赖真实浏览器，覆盖最近有效体重、导出脱敏、隐私文案、饮水撤销、总/净摄入与路由参数。
 */
import assert from 'node:assert/strict';
import {
  stripExportSecrets,
  isSensitiveKey,
  mergeRemoteIntoLocal,
  normalizeWaterHistory,
  waterUndoInfo,
  recordWaterAdd,
  consumeWaterUndo,
  calorieComparison,
  privacySummaryCopy,
} from '../js/pure.js';
import { localDateStr, daysAgo, kgToUnit } from '../js/nutrition.js';
import * as db from '../js/db.js';
import * as store from '../js/store.js';
import * as accounts from '../js/accounts.js';
import { getRouteParams } from '../app.js';

function makeFakeIdb() {
  const dbs = new Map();
  const clone = (v) => (v === undefined ? undefined : structuredClone(v));
  function ensureDb(name) {
    if (!dbs.has(name)) dbs.set(name, { stores: new Map(), seq: new Map() });
    return dbs.get(name);
  }
  function makeReq(executor) {
    const req = { result: undefined, error: null, onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null };
    queueMicrotask(() => executor(req));
    return req;
  }
  function makeIndex(osData, keyPath) {
    return {
      get(val) {
        return makeReq((req) => {
          const hit = [...osData.values()].find((r) => r && r[keyPath] === val);
          req.result = hit ? clone(hit) : undefined;
          req.onsuccess?.();
        });
      },
      getAll(val) {
        return makeReq((req) => {
          const rows = [...osData.values()].filter((r) => (val === undefined ? true : r && r[keyPath] === val)).map(clone);
          req.result = rows;
          req.onsuccess?.();
        });
      },
    };
  }
  function makeOs(dbRec, name, tx) {
    const meta = dbRec.stores.get(name);
    const data = meta.data;
    const finish = (cb) => {
      tx._pending += 1;
      return makeReq((req) => {
        try {
          req.result = cb();
          req.onsuccess?.();
        } catch (err) {
          req.error = err;
          tx.error = err;
          req.onerror?.();
          tx.onerror?.();
        } finally {
          tx._pending -= 1;
          tx._check();
        }
      });
    };
    return {
      createIndex(idxName, keyPath, opts) { meta.indexes.set(idxName, { keyPath, unique: Boolean(opts?.unique) }); },
      index(idxName) {
        const idx = meta.indexes.get(idxName);
        if (!idx) throw new Error(`missing index ${idxName}`);
        return makeIndex(data, idx.keyPath);
      },
      get(key) { return finish(() => (data.has(key) ? clone(data.get(key)) : undefined)); },
      getAll() { return finish(() => [...data.values()].map(clone)); },
      count() { return finish(() => data.size); },
      put(obj) {
        return finish(() => {
          const rec = clone(obj);
          const kp = meta.keyPath;
          if (meta.autoIncrement && rec[kp] == null) {
            const next = (dbRec.seq.get(name) || 0) + 1;
            dbRec.seq.set(name, next);
            rec[kp] = next;
          }
          for (const idx of meta.indexes.values()) {
            if (!idx.unique) continue;
            for (const [k, existing] of data.entries()) {
              if (k !== rec[kp] && existing && existing[idx.keyPath] === rec[idx.keyPath]) {
                const err = new Error('ConstraintError');
                err.name = 'ConstraintError';
                throw err;
              }
            }
          }
          data.set(rec[kp], rec);
          return rec[kp];
        });
      },
      delete(key) { return finish(() => { data.delete(key); }); },
      clear() { return finish(() => { data.clear(); }); },
    };
  }
  return {
    open(name) {
      const req = { result: null, error: null, onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null };
      queueMicrotask(() => {
        const isNew = !dbs.has(name);
        const dbRec = ensureDb(name);
        const conn = {
          objectStoreNames: { contains: (n) => dbRec.stores.has(n) },
          createObjectStore(n, opts = {}) {
            const rec = { keyPath: opts.keyPath, autoIncrement: Boolean(opts.autoIncrement), data: new Map(), indexes: new Map() };
            dbRec.stores.set(n, rec);
            return makeOs(dbRec, n, { _pending: 0, _check() {} });
          },
          transaction(storeNames) {
            const names = Array.isArray(storeNames) ? storeNames : [storeNames];
            const tx = {
              error: null, oncomplete: null, onerror: null, onabort: null, _pending: 0, _done: false,
              objectStore(n) { return makeOs(dbRec, n, tx); },
              abort() { tx._done = true; tx.onabort?.(); },
              _check() {
                if (tx._done || tx._pending > 0) return;
                tx._done = true;
                queueMicrotask(() => tx.oncomplete?.());
              },
            };
            queueMicrotask(() => tx._check());
            void names;
            return tx;
          },
          close() {},
        };
        req.result = conn;
        if (isNew) req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    },
    deleteDatabase(name) {
      return makeReq((req) => {
        dbs.delete(name);
        req.onsuccess?.();
      });
    },
  };
}

function makeFakeStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
    clear: () => { map.clear(); },
  };
}

async function withFakeEnv(fn) {
  const prevIdb = globalThis.indexedDB;
  const prevLs = globalThis.localStorage;
  const prevDbName = db.getDbName();
  globalThis.indexedDB = makeFakeIdb();
  globalThis.localStorage = makeFakeStorage();
  db.resetDbConnection();
  try {
    await accounts.ensureDefaultAccount();
    await fn();
  } finally {
    // 恢复原库名与连接状态，避免污染后续套件（例如 ui.smoke 的老库 'hms'）
    try { await db.setDbName(prevDbName); } catch { /* 忽略 */ }
    db.resetDbConnection();
    globalThis.indexedDB = prevIdb;
    globalThis.localStorage = prevLs;
  }
}

export async function run() {
  const failures = [];
  let passed = 0;
  const check = async (name, fn) => {
    try {
      await fn();
      passed += 1;
    } catch (err) {
      failures.push({ name, error: String(err && err.stack || err).split('\n')[0] });
    }
  };

  // --- A01: 最近有效体重查询（排除未来、昨日回溯、今日覆盖、单位换算） ---
  await check('A01: 昨日 78.5kg 今天无记录时取 78.5，排除未来记录', async () => {
    await withFakeEnv(async () => {
      const yesterday = daysAgo(1);
      const today = localDateStr();
      const d = new Date();
      d.setDate(d.getDate() + 2);
      const future = localDateStr(d);
      await store.logWeight({ date: yesterday, weightKg: 78.5 });
      await store.logWeight({ date: future, weightKg: 99.9 });
      const got = await store.latestWeightOnOrBefore(today);
      assert.equal(got?.date, yesterday);
      assert.equal(got?.weightKg, 78.5);
      assert.equal(kgToUnit(got.weightKg, 'jin'), 157);
      // 今日新增后即时生效
      await store.logWeight({ date: today, weightKg: 77.2 });
      const got2 = await store.latestWeightOnOrBefore(today);
      assert.equal(got2?.date, today);
      assert.equal(got2?.weightKg, 77.2);
    });
  });

  // --- A01: 完全无记录返回 null ---
  await check('A01: 无体重记录返回 null 且目标计算走默认 60kg 不抛', async () => {
    await withFakeEnv(async () => {
      assert.equal(await store.latestWeightOnOrBefore(localDateStr()), null);
      const goals = await store.computeDefaultGoals({ sex: 'male', birthday: '1996-01-01', heightCm: 170, activity: 'sedentary' });
      assert.ok(goals.calorieTarget > 800);
    });
  });

  // --- A02: 导出与同步载荷剔除敏感凭据、不刷新 lastExportedAt ---
  await check('A02: 普通 JSON 导出与同步载荷剔除假密钥和令牌，且导入旧文件保留本机凭据', async () => {
    await withFakeEnv(async () => {
      const fakeKey = 'sk-FAKE-TEST-999999';
      const fakeToken = 'tok-FAKE-TOKEN-888888';
      await store.saveSettings({ apiKey: fakeKey, model: 'qwen3-vl-plus', weightUnit: 'jin' });
      await db.setMeta('cloudAuth', { token: fakeToken, username: 'alice' });
      await db.setMeta('pendingRecoveryCode', 'RC-SECRET-123');
      await store.logWeight({ date: localDateStr(), weightKg: 70 });

      // getSyncPayload 只读，不写 lastExportedAt
      const syncPayload = await store.getSyncPayload();
      assert.equal(await db.getMeta('lastExportedAt', null), null, 'getSyncPayload 不得刷新备份时间');
      assert.equal(JSON.stringify(syncPayload).includes(fakeKey), false);
      assert.equal(JSON.stringify(syncPayload).includes(fakeToken), false);
      assert.equal(JSON.stringify(syncPayload).includes('RC-SECRET-123'), false);

      // exportJSON 剔除凭据但保留业务数据并记录 lastExportedAt
      const exported = await store.exportJSON();
      assert.equal(JSON.stringify(exported).includes(fakeKey), false);
      assert.equal(JSON.stringify(exported).includes(fakeToken), false);
      assert.equal(JSON.stringify(exported).includes('RC-SECRET-123'), false);
      assert.equal(exported.weights.length, 1);
      assert.equal(exported.meta.settings.weightUnit, 'jin');
      assert.ok(await db.getMeta('lastExportedAt', null) > 0);

      // 导入含假旧密钥的文件，忽略敏感字段并保留本机凭据
      const legacyImport = {
        ...exported,
        meta: {
          ...exported.meta,
          settings: { apiKey: 'sk-OLD-IMPORT-KEY', token: 'old-tok', weightUnit: 'kg', model: 'qwen3-vl-plus' },
        },
      };
      await store.importJSON(legacyImport, 'replace');
      const afterSettings = await store.getSettings();
      assert.equal(afterSettings.apiKey, fakeKey, '本机 API Key 必须保留');
      assert.equal(afterSettings.weightUnit, 'kg', '普通设置正常恢复');
      assert.equal((await db.get('weights', 1))?.weightKg ?? (await store.recentWeights(1))[0]?.weightKg, 70);
    });
  });

  await check('A02: stripExportSecrets 与 isSensitiveKey 不误伤营养字段', () => {
    assert.equal(isSensitiveKey('protein'), false);
    assert.equal(isSensitiveKey('apiKey'), true);
    assert.equal(isSensitiveKey('accessToken'), true);
    const cleaned = stripExportSecrets({ meta: { settings: { apiKey: 'x', model: 'm' }, secret: 's', profile: { nickname: '小明' } } });
    assert.equal('apiKey' in cleaned.meta.settings, false);
    assert.equal('secret' in cleaned.meta, false);
    assert.equal(cleaned.meta.settings.model, 'm');
    assert.equal(cleaned.meta.profile.nickname, '小明');
    const merged = mergeRemoteIntoLocal({
      remote: { meta: { settings: { apiKey: 'evil', token: 'evil2', model: 'm2' } } },
      local: { meta: { settings: { apiKey: 'mine', model: 'm1' } } },
    });
    assert.equal(merged.meta.settings.apiKey, 'mine');
    assert.equal('token' in merged.meta.settings, false);
    assert.equal(merged.meta.settings.model, 'm2');
  });

  // --- A03: 隐私文案三态 ---
  await check('A03: privacySummaryCopy 准确区分仅本机、云同步与拍照识别且不承诺永不上云', () => {
    const local = privacySummaryCopy({ loggedIn: false });
    assert.equal(local.mode, 'local');
    assert.equal(local.localDetail.includes('永不上云'), false);
    assert.ok(local.visionDetail.includes('压缩'));
    const cloud = privacySummaryCopy({ loggedIn: true, username: 'tester', savedAt: 1700000000000, dirty: true });
    assert.equal(cloud.mode, 'cloud');
    assert.ok(cloud.cloudDetail.includes('tester'));
    assert.ok(cloud.cloudDetail.includes('有未同步改动'));
    assert.ok(cloud.backupDetail.includes('photoCount'));
  });

  // --- A04: 饮水撤销精确回滚、连点串行、跨日/账号隔离、外部覆盖禁用 ---
  await check('A04: 0→+500→撤销回 0；0→+200→+350→撤销剩 200；外部覆盖禁用撤销', async () => {
    await withFakeEnv(async () => {
      const today = localDateStr();
      const yesterday = daysAgo(1);
      // 初始无记录不可撤销
      assert.equal((await store.getWaterUndoInfo(today)).canUndo, false);
      assert.equal((await store.undoLastWater(today)).ok, false);

      // 0 + 500 -> undo -> 0
      assert.equal(await store.addWater(today, 500), 500);
      assert.deepEqual(await store.getWaterUndoInfo(today), { canUndo: true, lastMl: 500, count: 1 });
      const u1 = await store.undoLastWater(today);
      assert.equal(u1.ok, true);
      assert.equal(u1.undoneMl, 500);
      assert.equal(u1.water, 0);
      assert.equal(await store.getWater(today), 0);

      // 0 + 200 + 350 -> undo -> 200
      await store.addWater(today, 200);
      await store.addWater(today, 350);
      assert.equal((await store.getWaterUndoInfo(today)).lastMl, 350);
      const u2 = await store.undoLastWater(today);
      assert.equal(u2.water, 200);
      assert.equal((await store.getWaterUndoInfo(today)).lastMl, 200);

      // 跨日隔离
      await store.addWater(yesterday, 400);
      assert.equal((await store.getWaterUndoInfo(yesterday)).lastMl, 400);
      assert.equal((await store.getWaterUndoInfo(today)).lastMl, 200);

      // 快速连点串行
      await Promise.all([store.addWater(today, 100), store.addWater(today, 150)]);
      assert.equal(await store.getWater(today), 450);

      // 外部覆盖（如同步导入）改变总量后禁用撤销，不猜测扣减量
      const curRow = await db.getOneByIndex('waters', 'by_date', today);
      await db.put('waters', { ...curRow, ml: 1200 });
      const infoAfterExternal = await store.getWaterUndoInfo(today);
      assert.equal(infoAfterExternal.canUndo, false);
      const failUndo = await store.undoLastWater(today);
      assert.equal(failUndo.ok, false);
      assert.equal(await store.getWater(today), 1200);

      // 切账号隔离
      const accB = await accounts.createAccount({ name: 'B账号' });
      await store.switchAccount(accB.id);
      assert.equal(await store.getWater(today), 0);
      assert.equal((await store.getWaterUndoInfo(today)).canUndo, false);
    });
  });

  await check('A04: pure 饮水历史裁剪与无效输入防御', () => {
    const h = normalizeWaterHistory({ 'bad-date': { expectedMl: 500, entries: [500] } });
    assert.deepEqual(h, {});
    const h1 = recordWaterAdd({}, '2026-12-20', 0, 250, 250);
    assert.deepEqual(waterUndoInfo(h1, '2026-12-20', 250), { canUndo: true, lastMl: 250, count: 1 });
    assert.deepEqual(waterUndoInfo(h1, '2026-12-20', 300), { canUndo: false, lastMl: null, count: 0 });
    const c = consumeWaterUndo(h1, '2026-12-20', 250);
    assert.equal(c.ok, true);
    assert.equal(c.nextMl, 0);
  });

  // --- A06: hash 查询参数解析 ---
  await check('A06: getRouteParams 安全解析饮食返回日期与识别设置定位', () => {
    assert.deepEqual(getRouteParams('#/settings?section=vision&returnTo=food&date=2026-12-20'), {
      section: 'vision',
      returnTo: 'food',
      date: '2026-12-20',
    });
    assert.deepEqual(getRouteParams('#/'), {});
  });

  // --- A07: 总摄入 vs 净摄入统一口径 ---
  await check('A07: 目标 1800 / 摄入 1500 / 运动 300 口径与超目标计算', () => {
    const c1 = calorieComparison({ intakeKcal: 1500, burnedKcal: 300, calorieTarget: 1800 });
    assert.equal(c1.intake, 1500);
    assert.equal(c1.intakePct, 83);
    assert.equal(c1.net, 1200);
    assert.equal(c1.netPct, 67);
    assert.equal(c1.remaining, 600);
    assert.equal(c1.isNetOver, false);

    const c2 = calorieComparison({ intakeKcal: 2200, burnedKcal: 200, calorieTarget: 1800 });
    assert.equal(c2.net, 2000);
    assert.equal(c2.isNetOver, true);
    assert.equal(c2.overNet, 200);
    assert.equal(c2.isIntakeOver, true);
    assert.equal(c2.overIntake, 400);

    const c0 = calorieComparison({ intakeKcal: 0, burnedKcal: 0, calorieTarget: 1800 });
    assert.equal(c0.net, 0);
    assert.equal(c0.intakePct, 0);
    assert.equal(c0.remaining, 1800);
  });

  return { passed, failed: failures.length, failures };
}

if (process.argv?.[1] && process.argv[1].endsWith('stage-a.test.mjs')) {
  const r = await run();
  for (const f of r.failures) console.log('  ✗ ' + f.name + ': ' + f.error);
  console.log(`[stage-a] ${r.passed} passed / ${r.failed} failed`);
  if (r.failed) process.exitCode = 1;
}
