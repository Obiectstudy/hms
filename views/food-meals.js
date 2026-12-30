import { el, toast, openSheet, confirmDialog, fmtKcal, fmt1, fmtTime } from '../js/ui.js';
import { sumItems } from '../js/nutrition.js';
import { updateMeal, deleteMeal } from '../js/store.js';
import { slotLabel, mealTargetText, mealRecordedText, itemLabel } from './food-common.js';
import { rescaleItem, PORTION_REF_TEXT, unitsOf, foodById, itemUnitHint, renderUnitChips, replaceMealItem, fiberMetaSuffix, fiberPreviewSuffix } from './food-portion.js';
import { openPickFoodSheet } from './food-picker.js';
import { confidencePill } from './food-draft.js';

/** 这一项是不是这餐里最后一个能渲染的条目（后面再没有别的对象条目）。 */
function isLastRenderableItem(items, index) {
  return !(Array.isArray(items) ? items : []).some((it, i) => i !== index && it && typeof it === 'object');
}

/**
 * 删条目的二次确认：列表直删与「修改」面板内删除共用这一份文案 ——
 * 两处说同一句话，改文案只改这一个地方，不会只改到一边。
 */
export function confirmRemoveItem(item, index, items) {
  const name = itemLabel(item) || '这一项';
  return confirmDialog({
    title: '删除这一项？',
    message: isLastRenderableItem(items, index)
      ? `${name} · 这是这一餐的最后一项，整餐会一起删掉`
      : `${name} · ${fmtKcal(item.grams)}g`,
    okText: '删除',
  });
}

/**
 * 删整餐的二次确认：餐卡列表与整日套餐编辑层共用这一份文案 ——
 * 两处说同一句话，改文案只改这一个地方，不会只改到一边。
 */
export function confirmRemoveMeal(meal) {
  return confirmDialog({
    title: '删除这一餐？',
    message: `${slotLabel(meal && meal.slot)} · ${((meal && meal.items) || []).length} 项`,
    okText: '删除',
  });
}

/**
 * 餐卡列表上的直删：删一条不用先打开「修改」面板。
 * 二次确认与面板内删除同源，删除本身也走同一个 removeMealItem ——
 * 「删最后一项连整餐一起删」的提示因此不可能出现两种说法。
 */
async function removeItemFromList(meal, index, reload) {
  const items = Array.isArray(meal.items) ? meal.items : [];
  const item = items[index];
  // 脏记录防御：非对象条目没有可删的内容，提示一句就退（索引仍是原始数组位置）。
  if (!item || typeof item !== 'object') {
    toast('这一项读不出来，刷新后再试', 'error');
    return;
  }
  if (!(await confirmRemoveItem(item, index, items))) return;
  await removeMealItem(meal, index, reload);
}

// 「修改」面板：改克数（单位 chip + 克数 + 实时预览 + 目测参考）/ 替换食物 / 删除这一项。
// index 始终是原始 items 数组里的位置 —— 列表渲染层传进来的索引语义不变。
async function editMealPortion(meal, index, reload) {
  const items = Array.isArray(meal.items) ? meal.items : [];
  const item = items[index];
  // 脏记录防御：非对象条目没有可编辑的内容，提示一句就退，不让 undefined 漏进面板。
  if (!item || typeof item !== 'object') {
    toast('这一项读不出来，刷新后再试', 'error');
    return;
  }
  const grams = el('input', { className: 'input', type: 'number', value: String(item.grams), min: '1', max: '2000', step: '1' });
  const preview = el('div', { className: 'muted portion-preview' });
  const update = () => {
    const next = rescaleItem(item, grams.value);
    // rescaleItem 只缩放已有的键：缺 fiber 的条目预览里也不会凭空出现纤维。
    preview.textContent = `${fmtKcal(next.kcal)} kcal · 碳水 ${fmt1(next.carb)}g · 蛋白质 ${fmt1(next.protein)}g · 脂肪 ${fmt1(next.fat)}g${fiberPreviewSuffix(next)}`;
  };
  // 条目存的是 foodId：能对上库内食物就把它的常用单位摆出来，选中即换算克数。
  const food = foodById(item.foodId);
  const chipRow = renderUnitChips({ units: unitsOf(food), grams, onChange: update });
  grams.addEventListener('input', () => {
    update();
    if (chipRow) chipRow.sync();
  });
  update();

  // 替换食物要先记下面板里的当前克数：选完新食物按它重算，越界才回落新食物的默认份量。
  let gramsAtClose = String(grams.value);
  let closeSheet = () => {};
  const action = await openSheet({
    title: `修改 · ${item.name}`,
    content: ({ close }) => {
      closeSheet = close;
      return el('div', { className: 'col' },
        chipRow ? chipRow.node : null,
        el('label', { className: 'field' }, el('span', { className: 'field__label', text: '克数' }), grams),
        preview,
        el('div', { className: 'portion-ref', text: PORTION_REF_TEXT }),
        el('button', {
          className: 'btn btn--ghost btn--block', type: 'button', text: '替换食物',
          attr: { 'aria-label': `把 ${item.name} 换成别的食物` },
          onClick: () => {
            gramsAtClose = String(grams.value);
            closeSheet('replace');
          },
        }),
      );
    },
    actions: [
      { text: '保存', value: 'save', primary: true },
      { text: '删除这一项', value: 'delete', danger: true },
      { text: '取消', value: null },
    ],
  });
  if (action === 'delete') {
    // 危险操作：先问一句（文案与列表直删共用）。删掉最后一条能渲染的条目后这一餐就空了，连整餐一起删。
    if (!(await confirmRemoveItem(item, index, items))) return;
    await removeMealItem(meal, index, reload);
    return;
  }
  if (action === 'replace') {
    await replaceMealItemFlow(meal, index, item, gramsAtClose, reload);
    return;
  }
  if (action !== 'save') return;
  const nextItems = items.map((it, i) => (i === index ? rescaleItem(it, grams.value) : it));
  try {
    await updateMeal(meal.id, { items: nextItems });
    toast('份量已更新', 'ok');
    await reload();
  } catch (err) {
    toast(`更新失败：${err && err.message ? err.message : err}`, 'error');
  }
}

// 删除这一项：剩下的条目里再没有能渲染的对象时，这一餐已经空了，连整餐一起删。
async function removeMealItem(meal, index, reload) {
  const items = Array.isArray(meal.items) ? meal.items : [];
  const rest = items.filter((_, i) => i !== index);
  const hasItemLeft = rest.some((it) => it && typeof it === 'object');
  try {
    if (hasItemLeft) {
      await updateMeal(meal.id, { items: rest });
      toast('已删除这一项', 'ok');
    } else {
      await deleteMeal(meal.id);
      toast('已删除最后一项，整餐已移除', 'ok');
    }
    await reload();
  } catch (err) {
    toast(`删除失败：${err && err.message ? err.message : err}`, 'error');
  }
}

// 替换食物：复用既有的食物搜索弹层（openPickFoodSheet），选中后整项换成新食物。
async function replaceMealItemFlow(meal, index, item, rawGrams, reload) {
  const pick = await openPickFoodSheet({ title: '换成别的食物', mode: 'pick' });
  if (!pick || !pick.food) return;
  const next = replaceMealItem(item, pick.food, pick.food.id ? rawGrams : pick.item?.grams);
  // 只替换原始数组里的这一格，其余条目原样带回去。
  const items = Array.isArray(meal.items) ? meal.items : [];
  const nextItems = items.map((it, i) => (i === index ? next : it));
  try {
    await updateMeal(meal.id, { items: nextItems });
    toast(`已换成 ${next.name}`, 'ok');
    await reload();
  } catch (err) {
    toast(`替换失败：${err && err.message ? err.message : err}`, 'error');
  }
}

export function renderMealCard(meal, reload, mealTarget) {
  const card = el('div', { className: 'card' },
    el('div', { className: 'card__head' },
      el('div', { className: 'row' },
        el('span', { className: 'card__title', text: slotLabel(meal.slot) }),
        el('span', { className: 'pill', text: meal.source === 'ai' ? 'AI' : (Array.isArray(meal.items) && meal.items.some(item => item?.aiEstimated) ? '含 AI 估算' : '手动') }),
      ),
      el('div', { className: 'row' },
        el('span', { className: 'muted', text: meal.createdAt ? fmtTime(meal.createdAt) : '' }),
        el('button', {
          className: 'btn btn--ghost btn--sm btn--danger', text: '删整餐',
          onClick: async () => {
            // 二次确认与整日套餐编辑层里的「删整餐」同源（confirmRemoveMeal），文案不会出现两种说法。
            const ok = await confirmRemoveMeal(meal);
            if (!ok) return;
            try {
              await deleteMeal(meal.id);
              toast('已删除整餐', 'ok');
              await reload();
            } catch (err) {
              toast(`删除失败：${err && err.message ? err.message : err}`, 'error');
            }
          },
        }),
      ),
    ),
  );
  const mealItems = Array.isArray(meal.items) ? meal.items : [];
  // 该餐目标 + 「已记 / 目标」：snack 与降级（拿不到目标）时整块不渲染 —— 不写 0、不写 —。
  const targetText = mealTargetText(mealTarget);
  if (targetText) {
    card.appendChild(el('div', { className: 'col meal-target' },
      el('div', { className: 'label', text: targetText }),
      el('div', { className: 'muted', text: mealRecordedText(sumItems(mealItems).kcal, mealTarget) }),
    ));
  }
  const list = el('div', { className: 'list' });
  mealItems.forEach((item, index) => {
    // 脏记录防御：条目不是对象就跳过渲染（索引仍对应原始数组位置，份量按钮靠它定位原条目）。
    if (!item || typeof item !== 'object') return;
    const itemName = typeof item.name === 'string' ? item.name.trim() : '';
    const itemGrams = Number.isFinite(Number(item.grams)) ? String(item.grams) : '—';
    const hint = itemUnitHint(item);
    list.appendChild(el('div', { className: 'list__item' },
      el('div', { className: 'list__item--main' },
        el('div', { className: 'row' },
          el('span', { className: 'strong', text: itemName }),
          item.aiEstimated ? el('span', { className: 'pill pill--warn', text: 'AI 估算' }) : null,
          item.confidence ? confidencePill(item.confidence) : null,
        ),
        el('div', { className: 'list__item--meta', text: `${itemGrams}g${hint ? `（${hint}）` : ''} · ${fmtKcal(item.kcal)} kcal · 碳 ${fmt1(item.carb)} / 蛋 ${fmt1(item.protein)} / 脂 ${fmt1(item.fat)}${fiberMetaSuffix(item)}` }),
      ),
      // 「修改」旁边给一个直删入口：删一条不该逼用户先打开整张修改面板。
      el('div', { className: 'row item-row__edit' },
        el('button', {
          className: 'btn btn--ghost btn--sm', text: '修改',
          onClick: () => editMealPortion(meal, index, reload),
        }),
        el('button', {
          className: 'btn btn--ghost btn--sm btn--danger', text: '删',
          attr: { 'aria-label': `删除 ${itemName || '这一项'}` },
          onClick: () => removeItemFromList(meal, index, reload),
        }),
      ),
    ));
  });
  card.appendChild(list);
  return card;
}
