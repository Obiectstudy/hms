/**
 * 训练计划 / 实时打组 / 休息倒计时 / 历史 / PR / 肌群频次视图（C02–C05）。
 * 挂在 views/training.js 的「训练计划」子页里。
 */
import { el, clear, toast, openSheet, confirmDialog, emptyState, fmtDateCN, fmt1 } from '../js/ui.js';
import { localDateStr, daysAgo } from '../js/nutrition.js';
import { EXERCISES, exerciseById } from '../js/gym.js';
import {
  computeRestRemaining,
  createRestTimer,
  extendRestTimer,
  lastPerformanceForExercise,
  sessionSummary,
  LONG_WORKOUT_MINUTES,
  workoutElapsedMinutes,
  toggleWorkoutPause,
  validWorkoutSet,
  computePersonalRecords,
  computeWeeklyTrainingStats,
  inferExerciseMode,
} from '../js/training.js';
import {
  getTrainingPlans,
  saveTrainingPlan,
  importPplPresets,
  duplicateTrainingPlan,
  reorderTrainingPlan,
  deleteTrainingPlan,
  getWorkoutSessions,
  getActiveWorkoutSession,
  saveWorkoutSession,
  startWorkoutFromPlan,
  startQuickWorkout,
  completeWorkout,
  adjustWorkoutMinutes,
  abandonWorkout,
  deleteWorkoutSession,
  getRestTimer,
  setRestTimer,
  clearRestTimer,
} from '../js/store.js';

let timerInterval = null;
function stopTimerTick() {
  if (timerInterval != null) { clearInterval(timerInterval); timerInterval = null; }
}

function fmtSec(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${String(r).padStart(2, '0')}`;
}

async function openPlanEditor(existingPlan, onSaved) {
  const isEdit = Boolean(existingPlan && existingPlan.id);
  const items = isEdit
    ? (existingPlan.items || []).map((it) => ({ ...it }))
    : [{ exerciseId: 'back-squat', sets: 3, targetReps: 10, targetSeconds: 45, restSec: 90, mode: 'weight' }];
  const nameIn = el('input', { className: 'input', type: 'text', value: isEdit ? existingPlan.name : '', placeholder: '例如：我的推日计划' });
  const noteIn = el('input', { className: 'input', type: 'text', value: isEdit ? (existingPlan.note || '') : '', placeholder: '备注（可选）' });
  const itemList = el('div', { className: 'col' });

  const paintItems = () => {
    clear(itemList);
    items.forEach((it, idx) => {
      const exSel = el('select', { className: 'select' },
        EXERCISES.map((ex) => el('option', { value: ex.id, text: `${ex.name}（${ex.group}）` })),
      );
      exSel.value = exerciseById(it.exerciseId) ? it.exerciseId : EXERCISES[0].id;
      exSel.addEventListener('change', () => {
        it.exerciseId = exSel.value;
        it.mode = inferExerciseMode(exSel.value);
      });
      const setsIn = el('input', { className: 'input', type: 'number', min: '1', max: '20', value: String(it.sets || 3), attr: { 'aria-label': '组数' } });
      const restIn = el('input', { className: 'input', type: 'number', min: '10', max: '600', step: '10', value: String(it.restSec || 90), attr: { 'aria-label': '休息秒数' } });
      setsIn.addEventListener('input', () => { it.sets = Number(setsIn.value) || 1; });
      restIn.addEventListener('input', () => { it.restSec = Number(restIn.value) || 90; });
      itemList.appendChild(el('div', { className: 'card col', style: { padding: '10px', gap: '6px' } },
        el('div', { className: 'row row--between' },
          el('span', { className: 'label', text: `动作 ${idx + 1}` }),
          el('button', { className: 'btn btn--ghost btn--sm btn--danger', type: 'button', text: '移除', onClick: () => { items.splice(idx, 1); paintItems(); } }),
        ),
        exSel,
        el('div', { className: 'grid-2' },
          el('label', { className: 'field' }, el('span', { className: 'field__label', text: '目标组数' }), setsIn),
          el('label', { className: 'field' }, el('span', { className: 'field__label', text: '组间休息(秒)' }), restIn),
        ),
      ));
    });
  };
  paintItems();

  const choice = await openSheet({
    title: isEdit ? '编辑训练计划' : '新建训练计划',
    content: el('div', { className: 'col' },
      el('label', { className: 'field' }, el('span', { className: 'field__label', text: '计划名称' }), nameIn),
      el('label', { className: 'field' }, el('span', { className: 'field__label', text: '说明' }), noteIn),
      el('div', { className: 'muted', text: '修改计划不会改变已完成的训练历史。' }),
      itemList,
      el('button', { className: 'btn btn--ghost btn--block', type: 'button', text: '+ 添加动作', onClick: () => {
        items.push({ exerciseId: EXERCISES[0].id, sets: 3, targetReps: 10, targetSeconds: 45, restSec: 90, mode: inferExerciseMode(EXERCISES[0].id) });
        paintItems();
      } }),
    ),
    actions: [
      { text: '保存计划', value: 'save', primary: true },
      { text: '取消', value: null },
    ],
  });
  if (choice !== 'save') return;
  if (!nameIn.value.trim()) { toast('计划名称不能为空', 'error'); return; }
  await saveTrainingPlan({
    ...(isEdit ? { id: existingPlan.id, order: existingPlan.order, active: existingPlan.active } : {}),
    name: nameIn.value.trim(),
    note: noteIn.value.trim(),
    items,
  });
  toast(isEdit ? '计划已更新' : '计划已创建', 'ok');
  if (typeof onSaved === 'function') await onSaved();
}

async function askMinutes(session, editing = false) {
  const elapsed = editing ? session.minutes : workoutElapsedMinutes(session);
  const long = elapsed > LONG_WORKOUT_MINUTES;
  const input = el('input', { className: 'input', type: 'number', inputmode: 'numeric',
    value: long ? '' : String(elapsed), placeholder: '实际训练分钟数', attr: { min: '1', max: '1440', step: '1' } });
  const accepted = await openSheet({
    title: editing ? '修改训练时长' : '确认完成训练',
    content: el('div', { className: 'col' },
      el('div', { text: session.planName + ' · ' + sessionSummary(session).effectiveSets + ' 个有效组' }),
      el('div', { className: 'muted', text: long
        ? '记录时长 ' + elapsed + ' 分钟，超过 3 小时。请扣除离开或忘记结束的时间后手动填写。'
        : '请核对实际训练时长。保存后将按此时长计算运动消耗。' }),
      el('label', { className: 'field' }, el('span', { className: 'field__label', text: '实际时长（分钟）' }), input)),
    actions: [{ text: editing ? '保存修改' : '确认完成', value: true, primary: true }, { text: '取消', value: null }],
  });
  return accepted ? Number(input.value) : null;
}

export async function render(root, context = {}) {
  stopTimerTick();
  const params = (typeof window !== 'undefined' && window.HMS && typeof window.HMS.getRouteParams === 'function')
    ? window.HMS.getRouteParams()
    : {};

  // 若从「动作库 → 开始训练」携带 exerciseId 进入且当前无进行中会话，直接启动该动作训练
  let active = await getActiveWorkoutSession();
  if (!context.skipStart && params.exerciseId && !active && exerciseById(params.exerciseId)) {
    active = await startQuickWorkout(params.exerciseId, localDateStr());
    toast(`已开始：${exerciseById(params.exerciseId).name}`, 'ok');
  }

  const [plans, sessions, initialTimer] = await Promise.all([
    getTrainingPlans(),
    getWorkoutSessions(),
    getRestTimer(),
  ]);
  const completedSessions = sessions.filter((s) => s.status === 'completed');

  const rerender = async () => {
    clear(root);
    await render(root, { ...context, skipStart: true });
  };

  // ---- 1. 进行中训练（实时打组 + 截止时间休息倒计时） ----
  if (active) {
    const timerBox = el('div', { className: 'rest-timer' });
    let timerState = active.pausedAt ? null : initialTimer;
    // 输入框失焦和点击完成可能相邻触发，确保最后一次草稿写入先结束。
    let pending = Promise.resolve();
    const queueSave = task => {
      pending = pending.catch(() => {}).then(task);
      pending.catch(err => toast('保存失败：' + err.message, 'error'));
      return pending;
    };

    const paintTimer = () => {
      const rem = computeRestRemaining(timerState);
      clear(timerBox);
      if (rem <= 0) {
        timerBox.hidden = true;
        stopTimerTick();
        return;
      }
      timerBox.hidden = false;
      timerBox.appendChild(el('span', { text: `休息倒计时 ${fmtSec(rem)}` }));
      timerBox.appendChild(el('div', { className: 'row' },
        el('button', {
          className: 'btn btn--ghost btn--sm', type: 'button', text: '+30s',
          onClick: async () => {
            timerState = extendRestTimer(timerState, 30);
            await setRestTimer(timerState);
            paintTimer();
          },
        }),
        el('button', {
          className: 'btn btn--ghost btn--sm', type: 'button', text: '跳过',
          onClick: async () => {
            timerState = null;
            await clearRestTimer();
            paintTimer();
          },
        }),
      ));
    };

    const ensureTimerLoop = () => {
      stopTimerTick();
      if (computeRestRemaining(timerState) > 0) {
        timerInterval = setInterval(paintTimer, 1000);
      }
    };

    const card = el('div', { className: 'card col' },
      el('div', { className: 'card__head', style: { marginBottom: '0' } },
        el('div', { className: 'card__title', text: `进行中：${active.planName}` }),
        el('span', { className: 'pill pill--ok', text: active.pausedAt ? '已暂停' : '草稿已保存' }),
      ),
      timerBox,
    );

    card.appendChild(el('button', {
      className: 'btn btn--ghost btn--block', type: 'button', text: active.pausedAt ? '继续计时' : '暂停训练',
      onClick: async event => {
        const button = event.currentTarget;
        button.disabled = true;
        try {
          await queueSave(async () => {
            await saveWorkoutSession(toggleWorkoutPause(active));
            await clearRestTimer();
          });
          await rerender();
        } catch { button.disabled = false; }
      },
    }));

    active.items.forEach((item) => {
      const last = lastPerformanceForExercise(sessions, item.exerciseId);
      const exBlock = el('div', { className: 'col', style: { gap: '6px' } },
        el('div', { className: 'row row--between' },
          el('span', { className: 'strong', text: item.name }),
          el('span', { className: 'muted', text: last ? `上次：${last.text}` : '首次记录' }),
        ),
      );
      item.sets.forEach((st, sIdx) => {
        const wIn = el('input', { className: 'input', type: 'number', inputmode: 'decimal', value: String(st.weightKg || ''), placeholder: 'kg', attr: { 'aria-label': `第 ${sIdx + 1} 组重量` } });
        const vIn = el('input', {
          className: 'input', type: 'number', inputmode: 'numeric',
          value: String(item.mode === 'timed' ? (st.seconds || '') : (st.reps || '')),
          placeholder: item.mode === 'timed' ? '秒' : '次',
          attr: { 'aria-label': `第 ${sIdx + 1} 组${item.mode === 'timed' ? '秒数' : '次数'}` },
        });
        const doneBtn = el('button', {
          className: `btn ${st.done ? 'btn--primary' : 'btn--ghost'} btn--sm`,
          type: 'button',
          text: st.done ? '✓' : '完成',
          attr: { 'aria-pressed': String(st.done) },
        });
        wIn.disabled = vIn.disabled = doneBtn.disabled = !!active.pausedAt;
        const readSet = () => {
          st.weightKg = Math.max(0, Number(wIn.value) || 0);
          if (item.mode === 'timed') st.seconds = Math.max(0, Math.round(Number(vIn.value) || 0));
          else st.reps = Math.max(0, Math.round(Number(vIn.value) || 0));
        };
        const syncSet = (startRest = false) => queueSave(async () => {
          await saveWorkoutSession(active);
          if (startRest) {
            timerState = createRestTimer(item.restSec || 90, { exerciseId: item.exerciseId, sessionId: active.id });
            await setRestTimer(timerState);
            paintTimer();
            ensureTimerLoop();
          }
        });
        const changed = () => { readSet(); syncSet(); };
        wIn.addEventListener('change', changed);
        vIn.addEventListener('change', changed);
        doneBtn.addEventListener('click', async () => {
          readSet();
          if (!st.done && !validWorkoutSet(item, st)) {
            toast(item.mode === 'timed' ? '请填写秒数' : item.mode === 'weight' ? '请填写重量和次数' : '请填写次数', 'error');
            return;
          }
          st.done = !st.done;
          st.completedAt = st.done ? Date.now() : null;
          doneBtn.className = `btn ${st.done ? 'btn--primary' : 'btn--ghost'} btn--sm`;
          doneBtn.textContent = st.done ? '✓' : '完成';
          doneBtn.setAttribute('aria-pressed', String(st.done));
          syncSet(st.done);
        });
        exBlock.appendChild(el('div', { className: `set-row${st.done ? ' set-row--done' : ''}` },
          el('span', { className: 'muted', text: `${st.warmup ? '热' : sIdx + 1}` }),
          item.mode === 'weight' ? wIn : el('span', { className: 'muted', text: item.mode === 'timed' ? '计时' : '自重' }),
          vIn,
          doneBtn,
        ));
      });
      if (!active.pausedAt) exBlock.appendChild(el('button', {
        className: 'btn btn--ghost btn--sm', type: 'button', text: '+ 加一组',
        onClick: async () => {
          const prev = item.sets.at(-1) || {};
          item.sets.push({ id: `set_${Date.now()}`, index: item.sets.length, warmup: false, weightKg: prev.weightKg || 0, reps: prev.reps || 10, seconds: prev.seconds || 45, done: false });
          await queueSave(() => saveWorkoutSession(active));
          await rerender();
        },
      }));
      card.appendChild(exBlock);
      card.appendChild(el('div', { className: 'divider' }));
    });

    const finishBtn = el('button', { className: 'btn btn--primary btn--block', type: 'button', text: '完成训练' });
    finishBtn.addEventListener('click', async () => {
      finishBtn.disabled = true;
      try {
        await pending;
        if (!sessionSummary(active).effectiveSets) throw new Error('请至少完成一个有效组，热身组不计入');
        const minutes = await askMinutes(active);
        if (minutes == null) { finishBtn.disabled = false; return; }
        const res = await completeWorkout(active.id, { minutes });
        toast(res.alreadyCompleted ? '该训练已完成' : `训练完成！已计入运动消耗 ${res.session.kcalBurned} kcal`, 'ok');
        if (typeof context.onMutated === 'function') context.onMutated();
        await rerender();
      } catch (err) {
        toast(`完成失败：${err.message || err}`, 'error');
        finishBtn.disabled = false;
      }
    });
    const abandonBtn = el('button', { className: 'btn btn--ghost btn--danger btn--block', type: 'button', text: '放弃这次训练' });
    abandonBtn.addEventListener('click', async () => {
      const ok = await confirmDialog({ title: '放弃这次训练？', message: '未完成的草稿将被标记放弃，不会写入运动消耗。', okText: '放弃' });
      if (!ok) return;
      await pending;
      await abandonWorkout(active.id);
      toast('已放弃未完成训练', 'info');
      await rerender();
    });
    card.appendChild(el('div', { className: 'grid-2' }, finishBtn, abandonBtn));
    root.appendChild(card);
    paintTimer();
    ensureTimerLoop();
  }

  // ---- 2. 训练计划列表 ----
  const planCard = el('div', { className: 'card col' },
    el('div', { className: 'card__head', style: { marginBottom: '0' } },
      el('div', { className: 'card__title', text: '训练计划' }),
      el('button', { className: 'btn btn--primary btn--sm', type: 'button', text: '+ 新建计划', onClick: () => openPlanEditor(null, rerender) }),
    ),
  );
  if (!plans.length) {
    planCard.appendChild(emptyState('还没有训练计划，可新建或导入推/拉/腿演示模板（需自行确认重量与组数）', '导入推/拉/腿示例', async () => {
      await importPplPresets();
      toast('已导入推/拉/腿示例计划', 'ok');
      await rerender();
    }));
  } else {
    planCard.appendChild(el('div', { className: 'list' }, plans.map((plan, idx) => el('div', { className: 'list__item' },
      el('div', { className: 'list__item--main' },
        el('div', { className: 'row' },
          el('span', { className: 'strong', text: plan.name }),
          !plan.active ? el('span', { className: 'pill', text: '已停用' }) : null,
          plan.isPreset ? el('span', { className: 'pill', text: '示例' }) : null,
        ),
        el('div', { className: 'list__item--meta', text: `${plan.items.length} 个动作 · ${(plan.note || '可随时编辑')}` }),
      ),
      el('div', { className: 'row', style: { flexWrap: 'wrap', justifyContent: 'flex-end' } },
        plan.active ? el('button', { className: 'btn btn--primary btn--sm', type: 'button', text: '开始', onClick: async () => {
          await startWorkoutFromPlan(plan.id, localDateStr());
          toast(`已开始：${plan.name}`, 'ok');
          await rerender();
        } }) : null,
        el('button', { className: 'btn btn--ghost btn--sm', type: 'button', text: '编辑', onClick: () => openPlanEditor(plan, rerender) }),
        el('button', { className: 'btn btn--ghost btn--sm', type: 'button', text: '复制', onClick: async () => { await duplicateTrainingPlan(plan.id); toast('已复制计划', 'ok'); await rerender(); } }),
        idx > 0 ? el('button', { className: 'btn btn--ghost btn--sm', type: 'button', text: '↑', attr: { 'aria-label': '上移' }, onClick: async () => { await reorderTrainingPlan(plan.id, -1); await rerender(); } }) : null,
        el('button', { className: 'btn btn--ghost btn--sm', type: 'button', text: plan.active ? '停用' : '启用', onClick: async () => { await saveTrainingPlan({ ...plan, active: !plan.active }); await rerender(); } }),
        el('button', { className: 'btn btn--ghost btn--sm btn--danger', type: 'button', text: '删', attr: { 'aria-label': `删除 ${plan.name}` }, onClick: async () => {
          const ok = await confirmDialog({ title: '删除训练计划？', message: `将删除「${plan.name}」，已完成的历史训练不受影响。`, okText: '删除' });
          if (!ok) return;
          await deleteTrainingPlan(plan.id);
          toast('已删除计划', 'ok');
          await rerender();
        } }),
      ),
    ))));
  }
  root.appendChild(planCard);

  // ---- 3. 本周肌群频次 & 个人最佳成绩 (PR)（C05） ----
  const weekStats = computeWeeklyTrainingStats(completedSessions, { fromDate: daysAgo(6), toDate: localDateStr() });
  const prs = computePersonalRecords(completedSessions).slice(0, 6);
  const statsCard = el('div', { className: 'card col' },
    el('div', { className: 'card__head', style: { marginBottom: '0' } },
      el('div', { className: 'card__title', text: '近 7 天训练统计与 PR' }),
      el('span', { className: 'muted', text: `${weekStats.sessionsCount} 次 · ${weekStats.totalMinutes} 分钟` }),
    ),
    el('div', { className: 'muted', text: `有效组 ${weekStats.totalSets} 组 · 总训练量 ${fmt1(weekStats.totalVolume)} kg（不含热身组）` }),
    Object.keys(weekStats.byGroup).length
      ? el('div', { className: 'row', style: { flexWrap: 'wrap', gap: '6px' } },
        Object.entries(weekStats.byGroup).map(([g, info]) => el('span', { className: 'pill', text: `${g} ${info.sets} 组` })))
      : el('div', { className: 'muted', text: '近 7 天暂无完成记录' }),
    prs.length ? el('div', { className: 'divider' }) : null,
    prs.length ? el('div', { className: 'col' },
      el('div', { className: 'label', text: '个人最佳成绩（PR）' }),
      prs.map((p) => el('div', { className: 'detail-row' },
        el('span', { text: p.name }),
        el('span', {
          className: 'muted',
          text: p.mode === 'timed'
            ? `最长 ${p.bestSeconds} 秒`
            : p.mode === 'bodyweight'
              ? `单组 ${p.bestReps} 次`
              : `最大 ${p.bestWeightKg} kg · 估1RM ${p.bestE1rm} kg`,
        }),
      )),
    ) : null,
  );
  root.appendChild(statsCard);

  // ---- 4. 训练历史（修改/删除自动同步关联的运动记录） ----
  const histCard = el('div', { className: 'card col' },
    el('div', { className: 'card__head', style: { marginBottom: '0' } },
      el('div', { className: 'card__title', text: '训练历史' }),
      el('span', { className: 'muted', text: `${completedSessions.length} 次已完成` }),
    ),
  );
  if (!completedSessions.length) {
    histCard.appendChild(el('div', { className: 'muted', text: '完成一次训练后这里会生成摘要并关联今日运动消耗。' }));
  } else {
    histCard.appendChild(el('div', { className: 'list' }, completedSessions.slice(0, 10).map((s) => {
      const sum = sessionSummary(s);
      return el('div', { className: 'list__item' },
        el('div', { className: 'list__item--main' },
          el('div', { className: 'strong', text: s.planName }),
          el('div', { className: 'list__item--meta', text: `${fmtDateCN(s.date)} · ${s.minutes} 分钟 · ${s.kcalBurned} kcal · ${sum.effectiveSets} 组 / ${sum.totalVolume} kg` }),
        ),
        el('button', { className: 'btn btn--ghost btn--sm', type: 'button', text: '改时长', onClick: async () => {
          const minutes = await askMinutes(s, true);
          if (minutes == null) return;
          try {
            await adjustWorkoutMinutes(s.id, minutes);
            if (typeof context.onMutated === 'function') context.onMutated();
            await rerender();
            toast('已更新训练时长和消耗', 'ok');
          } catch (err) { toast(err.message, 'error'); }
        } }),
        el('button', { className: 'btn btn--ghost btn--sm btn--danger', type: 'button', text: '删除', onClick: async () => {
          const ok = await confirmDialog({ title: '删除这次训练记录？', message: `将同时移除关联的运动消耗（${s.kcalBurned} kcal），并重算 PR 与统计。`, okText: '删除' });
          if (!ok) return;
          await deleteWorkoutSession(s.id);
          toast('已删除训练记录及关联消耗', 'ok');
          if (typeof context.onMutated === 'function') context.onMutated();
          await rerender();
        } }),
      );
    })));
  }
  root.appendChild(histCard);
}
