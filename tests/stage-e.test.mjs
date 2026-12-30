/**
 * 2.3.0（E01–E04）快照容量量化、可切换增量同步（双设备离线增改删/幂等/冲突副本/回滚）、
 * 提醒与桌面小组件 Web 降级验证套件。
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { measureSnapshotCapacity, PUSH_BODY_LIMIT_BYTES } from '../js/sync.js';
import {
  INCREMENTAL_SYNC_ENABLED,
  makeChangeOp,
  mergeIncrementalChanges,
  snapshotToChangeBatch,
  rollbackToSnapshot,
} from '../js/sync-incremental.js';
import {
  normalizeReminderPrefs,
  syncRemindersToNative,
  pushWidgetSummary,
  clearWidgetSummary,
} from '../js/reminders.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export async function run() {
  const failures = [];
  let passed = 0;
  const check = async (name, fn) => {
    try { await fn(); passed += 1; } catch (err) { failures.push({ name, error: String(err && err.stack || err).split('\n')[0] }); }
  };

  await check('E01: 量化压缩快照字节数、预警阈值与超限阻断（不丢记录）', async () => {
    const small = await measureSnapshotCapacity({ payload: { weights: [{ date: '2026-12-23', weightKg: 70 }] }, compressor: null });
    assert.equal(small.ok, true);
    assert.equal(small.level, 'ok');

    // 超限测试（禁止压缩模拟老环境临界超限）
    const huge = { meals: Array.from({ length: 1200 }, (_, i) => ({ id: i, date: '2026-12-23', note: '中文载荷测试'.repeat(10) })) };
    const over = await measureSnapshotCapacity({ payload: huge, compressor: null, limitBytes: PUSH_BODY_LIMIT_BYTES });
    assert.equal(over.ok, false);
    assert.equal(over.overLimit, true);
    assert.equal(over.level, 'over');
    assert.equal(over.payload, null, '超限时绝不交出可发载荷');
  });

  await check('E02: 增量同步默认关闭，双设备离线增改删/幂等重试/冲突副本/回滚均正确', () => {
    assert.equal(INCREMENTAL_SYNC_ENABLED, false, '未部署兼容服务端前新协议必须默认关闭');
    const aAdd = makeChangeOp({ opId: 'op-a1', store: 'meals', record: { id: 1, date: '2026-12-23', slot: 'lunch' }, updatedAt: 1000, deviceId: 'A' });
    const bAdd = makeChangeOp({ opId: 'op-b1', store: 'meals', record: { id: 2, date: '2026-12-23', slot: 'dinner' }, updatedAt: 1100, deviceId: 'B' });
    const m1 = mergeIncrementalChanges({ localOps: [aAdd], remoteOps: [bAdd] });
    assert.equal(m1.liveByStore.meals.length, 2);

    // 幂等重试相同 opId 不重复
    const mRetry = mergeIncrementalChanges({ baseRecords: m1.records, remoteOps: [bAdd], appliedOpIds: m1.appliedOpIds, cursor: m1.cursor });
    assert.equal(mRetry.liveByStore.meals.length, 2);

    // 双设备修改同一记录产生冲突副本，不静默丢数据
    const aEdit = makeChangeOp({ opId: 'op-a2', store: 'meals', record: { id: 1, date: '2026-12-23', slot: 'breakfast' }, updatedAt: 2000, deviceId: 'A' });
    const bEdit = makeChangeOp({ opId: 'op-b2', store: 'meals', record: { id: 1, date: '2026-12-23', slot: 'snack' }, updatedAt: 2500, deviceId: 'B' });
    const mConf = mergeIncrementalChanges({ baseRecords: m1.records, localOps: [aEdit], remoteOps: [bEdit], appliedOpIds: m1.appliedOpIds, cursor: m1.cursor });
    assert.equal(mConf.conflicts.length, 1);
    assert.equal(mConf.conflicts[0].winner.slot, 'snack');
    assert.equal(mConf.conflicts[0].loser.slot, 'breakfast');

    // 软删除墓碑
    const aDel = makeChangeOp({ opId: 'op-a3', store: 'meals', record: { id: 2, date: '2026-12-23', slot: 'dinner' }, updatedAt: 3000, deletedAt: 3000, deviceId: 'A' });
    const mDel = mergeIncrementalChanges({ baseRecords: mConf.records, localOps: [aDel], appliedOpIds: mConf.appliedOpIds, cursor: mConf.cursor });
    assert.equal(mDel.liveByStore.meals.length, 1);

    // 旧快照互转与回滚
    const snap = rollbackToSnapshot(mDel.liveByStore, { profile: { nickname: '测试' } });
    assert.equal(snap.weights.length, 0);
    assert.equal(snap.meals.length, 1);
    assert.ok(snapshotToChangeBatch(snap).length === 1);
    assert.ok(existsSync(path.join(ROOT, 'cloud/migrations/002_incremental_sync.sql')));
  });

  await check('E03/E04: Web 端提醒与小组件安全降级，默认关闭，原生文件齐备', () => {
    const prefs = normalizeReminderPrefs({});
    assert.equal(prefs.enabled, false);
    const res = syncRemindersToNative({ accountId: 'a1', prefs });
    assert.equal(res.supported, false);
    assert.ok(res.message.includes('网页端'));
    assert.equal(pushWidgetSummary({ accountId: 'a1', waterMl: 500, waterTarget: 2000 }), false);
    assert.equal(clearWidgetSummary(), false);
    for (const f of [
      'android/app/src/main/java/com/obiectstudy/hms/ReminderScheduler.java',
      'android/app/src/main/java/com/obiectstudy/hms/ReminderReceiver.java',
      'android/app/src/main/java/com/obiectstudy/hms/HmsWidgetProvider.java',
      'android/app/src/main/res/layout/widget_hms.xml',
      'android/app/src/main/res/xml/hms_widget_info.xml',
    ]) assert.ok(existsSync(path.join(ROOT, f)), `缺失原生文件 ${f}`);
  });

  return { passed, failed: failures.length, failures };
}

if (process.argv?.[1] && process.argv[1].endsWith('stage-e.test.mjs')) {
  const r = await run();
  for (const f of r.failures) console.log('  ✗ ' + f.name + ': ' + f.error);
  console.log(`[stage-e] ${r.passed} passed / ${r.failed} failed`);
  if (r.failed) process.exitCode = 1;
}
