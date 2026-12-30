// 饮水页（SPEC §7「饮水」）：大号进度 + 快捷加量 + 自定义 + 撤销。
import { el, ring, toast, openSheet, fmtKcal, markBusy, staggerEnter, armPageMotion } from '../js/ui.js';
import { localDateStr } from '../js/nutrition.js';
import { daySummary, getGoals, addWater, getWaterUndoInfo, undoLastWater, currentAccount } from '../js/store.js';
import { pushWidgetSummary } from '../js/reminders.js';

const go = (hash) => window.HMS.navigate(hash);

export async function render(root) {
  const date = localDateStr();
  const [summary, goals, undoInfo] = await Promise.all([
    daySummary(date),
    getGoals(),
    getWaterUndoInfo(date).catch(() => ({ canUndo: false, lastMl: null, count: 0 })),
  ]);
  const water = Number(summary.water) || 0;
  const target = Number(goals.waterMl) || 2000;
  const done = water >= target;
  currentAccount().then((acc) => {
    pushWidgetSummary({ accountId: acc?.id, waterMl: water, waterTarget: target, kcalSummary: done ? '今日饮水已达标' : `还差 ${target - water} ml` });
  }).catch(() => {});
  const canUndo = Boolean(undoInfo && undoInfo.canUndo && Number(undoInfo.lastMl) > 0);
  const lastAddedMl = canUndo ? Math.round(Number(undoInfo.lastMl)) : null;

  root.appendChild(el('div', { className: 'row row--between' },
    el('div', { className: 'col' },
      el('div', { className: 'h1', text: '饮水' }),
      el('div', { className: 'muted', text: done ? '今天的目标已完成' : `还差 ${target - water} ml 达标` }),
    ),
    el('button', { className: 'btn btn--ghost icon-btn', text: '⚙', attr: { 'aria-label': '设置目标' }, onClick: () => go('#/settings') }),
  ));

  /**
   * 快捷加量 / 撤销。写入本身在 store 层是原子的（同一帧连点两次各记各的，不会互相覆盖），
   * 这里只负责把「正在提交」这件事画出来：按钮在提交期间不可点，操作结束再恢复。
   */
  const apply = async (delta, label, button = null) => {
    const release = markBusy(button);
    try {
      await addWater(date, delta);
      toast(label, 'ok');
      await window.HMS.refresh();
    } catch (err) {
      toast(`操作失败：${err && err.message ? err.message : err}`, 'error');
    } finally {
      release();
    }
  };

  /** 快捷按钮自己当护栏：文本与标签由增量决定，点击时把节点交给 apply。 */
  const quickButton = (text, delta, className) => {
    const button = el('button', { className, text });
    button.addEventListener('click', () => apply(delta, `已记录 ${delta}ml`, button));
    return button;
  };

  const card = el('div', { className: `card col water-card ${done ? 'card--done' : ''}` },
    el('div', { className: 'card__head', style: { marginBottom: '0' } },
      el('div', { className: 'card__title', text: '今日饮水' }),
      el('div', { className: `pill ${done ? 'pill--ok' : ''}`, text: done ? '已达标' : '进行中' }),
    ),
    el('div', { className: 'water-reading' },
      ring({ value: water, max: target, unit: 'ml', color: 'var(--water)' }),
      el('div', {},
        el('div', { className: 'strong', text: `已完成 ${Math.min(100, Math.round((water / target) * 100))}%` }),
        el('div', { className: 'muted', text: `目标 ${fmtKcal(target)} ml` }),
      ),
    ),
    el('div', { className: 'grid-3' },
      quickButton('+200', 200, 'btn btn--ghost btn--block'),
      quickButton('+250', 250, 'btn btn--primary btn--block'),
      quickButton('+500', 500, 'btn btn--ghost btn--block'),
    ),
  );

  // 撤销上一次可靠的成功添加（显示实际毫升数；无可靠历史时禁用，绝不猜测扣减量）。
  const undoButton = el('button', {
    className: 'btn btn--ghost btn--danger',
    text: canUndo ? `撤销 ${lastAddedMl}ml` : '撤销',
    disabled: !canUndo,
    attr: {
      type: 'button',
      'aria-disabled': canUndo ? 'false' : 'true',
      title: canUndo ? `撤销上一次添加的 ${lastAddedMl}ml` : '暂无可靠的添加记录可撤销',
    },
  });
  undoButton.addEventListener('click', async () => {
    if (!canUndo || undoButton.disabled) return;
    const release = markBusy(undoButton);
    try {
      const result = await undoLastWater(date);
      if (result && result.ok) {
        toast(`已撤销 ${result.undoneMl}ml`, 'ok');
      } else {
        toast('暂无可靠的添加记录可撤销', 'error');
      }
      await window.HMS.refresh();
    } catch (err) {
      toast(`撤销失败：${err && err.message ? err.message : err}`, 'error');
    } finally {
      release();
    }
  });

  card.appendChild(el('div', { className: 'row', style: { marginTop: '4px' } },
    el('button', {
      className: 'btn btn--ghost',
      text: '自定义',
      onClick: async () => {
        const input = el('input', { className: 'input', type: 'number', inputmode: 'numeric', min: '1', step: '50', placeholder: '毫升，例如 350' });
        const value = await openSheet({
          title: '自定义加水量',
          content: el('div', { className: 'col' },
            el('div', { className: 'muted', text: `当前 ${water} ml，目标 ${target} ml` }),
            input,
          ),
          actions: [
            { text: '添加', value: 'add', primary: true },
            { text: '取消', value: null },
          ],
        });
        if (value !== 'add') return;
        const ml = Number(input.value);
        if (!Number.isFinite(ml) || ml <= 0 || ml > 5000) {
          toast('请输入 1~5000 之间的毫升数', 'error');
          return;
        }
        await apply(Math.round(ml), `已记录 ${Math.round(ml)}ml`);
      },
    }),
    undoButton,
  ));
  root.appendChild(card);

  root.appendChild(el('div', { className: 'card row row--between' },
    el('span', { className: 'label', text: '饮水设置' }),
    el('button', { className: 'btn btn--ghost btn--sm', text: '修改目标', onClick: () => go('#/settings') }),
  ));

  // 动效接线（与今日页 / 饮食页同一套）：卡片错峰入场 + 页面作用域。
  // 作用域负责点击手感，以及让进度环这一帧从起点（缩放 + 半透明）长到终值 ——
  // DOM 里的 stroke-dasharray 一直是终值，读文本 / 读属性都不受动效影响。
  staggerEnter(Array.from(root.childNodes || []).filter((node) => node.classList && node.classList.contains('card')), { stepMs: 40 });
  armPageMotion(root);
}
